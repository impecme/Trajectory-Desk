"use strict";
// Bundled with the same parser as the standalone reader. No raw JSON, images
// or tool credentials are needed to search an indexed conversation.
(() => {
  const context=globalThis.TjDAnalysisContext;
  const safe=value=>context.safeText(String(value ?? "")).replace(/\r\n?/g,"\n");
  const cap=(s,n=110)=>short(s,n).toWellFormed();
  function eventFields(e) {
    const parts=[];
    if(e.hasInput)parts.push(["input",context.fieldText(e.input,"input")]);
    if(e.hasOutput){
      if(e.versions?.length)e.versions.forEach((version,i)=>parts.push(["output",context.fieldText(version.output,"output"),i]));
      else parts.push(["output",context.fieldText(e.output,"output"),0]);
    }
    if(e.text)parts.push(["text",safe(e.text)]);
    if(e.thinking && e.thinking!==e.text)parts.push(["thinking",safe(e.thinking)]);
    for(const x of e.echoes || [])parts.push(["text",safe(x.text)]);
    parts.push(["title",safe([e.title,TYPES[e.kind]?.[0],e.callId,e.child,e.status].filter(Boolean).join(" "))]);
    return parts;
  }
  function describe(trace) {
    const lanes=[],signals=[],times=[],missing=[];
    const signal=(e,action,label,time)=>signals.push({...eventReference(e),index:e.index,turn:e.turn,time,action,label:cap(safe(label))});
    for(const e of trace.events){
      const time=e.start ?? e.end;
      if(time!=null)times.push([time,e.end ?? e.start,e.index,e.kind==="tool"?1:e.kind==="agent"?2:0]);
      if(e.kind==="tool" && e.invoked && !e.hasOutput)missing.push(e.index+1);
      if(e.kind==="agent"){
        const state=e.child?String(e.text).trim():"";
        const reported=/^(?:finished|completed|failed|stopped|closed|done)$/i.test(state);
        const action=reported?"返回":/^started$/i.test(state)?"启动":e.taskSource?"接收":
          trace.source==="dsh" && e.child?"分配":"通信";
        signal(e,action,e.title+" · "+cap(e.text),time);
      }else if(e.kind==="tool"){
        if(/(?:^|[.:/])(?:spawn_agent|fork_agent|delegate|task|agent|launch_subagent)$/i.test(e.title)){
          const input=parsed(e.input);
          signal(e,"分配",input?.task_name || input?.description || input?.message || e.title,time);
        }else if(/(?:^|[.:/])wait(?:_for)?(?:_agents?)?$/i.test(e.title)){
          signal(e,"等待",e.title,time);
          if(e.end!=null && e.hasOutput){
            const output=textOf(e.output)||pretty(e.output);
            const label=parsed(e.output)?.timed_out || /"timed_out":\s*true/.test(output)?"超时":"唤醒";
            signal(e,label,e.title+" · "+cap(output),e.end);
          }
        }else if(/(?:^|[.:/])(?:send_message|followup_task|send_input|resume_agent|close_agent|interrupt_agent)$/i.test(e.title)){
          signal(e,"通信",e.title+" · "+cap(pretty(e.input)),time);
        }
      }
    }
    const last=trace.events.findLast(e=>e.kind==="assistant");
    if(last && trace.tokenThread?.parent && !signals.some(s=>s.index===last.index))signal(last,"末次回复",last.text,last.end ?? last.start);
    // Collapse adjacent points into visual buckets, retaining a source event
    // for navigation. Statistics below always come from all events.
    const buckets=new Map();
    for(const [a,b,i,kind] of times){
      const bucket=Math.floor((a-trace.min)*360/Math.max(1,trace.span || 0));
      const v=buckets.get(bucket);
      if(v){v[1]=Math.max(b,v[1]);v[3]=Math.max(kind,v[3]);v[4]++;}
      else buckets.set(bucket,[a,b,i,kind,1]);
    }
    for(const [a,b,index,kind,count] of buckets.values()){
      lanes.push({start:a,end:b,kind,count,index,...eventReference(trace.events[index])});
    }
    return {
      leaf:trace.leaf ?? null,leaves:trace.tree?.leaves || [],min:trace.min,max:trace.max,span:trace.span,
      runtime:{...trace.runtime,ranges:trace.runtimeRanges||trace.runtime.ranges},usage:trace.tokenThread?trace.tokenThread.usage:trace.usage,
      tokens:trace.tokenNodes?.map(n=>({id:n.id,usage:n.usage,reason:n.reason})),
      tools:trace.events.filter(e=>e.kind==="tool" && e.invoked).length,events:trace.events.length,
      turns:trace.groups.filter(g=>g.n>0).length,lanes,signals,
      audit:{bad:trace.bad.length,lines:trace.bad.slice(0,20),short:trace.truncatedSteps||0,
        missing:missing.length,missingExamples:missing.slice(0,15),unfinished:trace.unfinishedTurns,
        parent:trace.taskParent,assignment:!!trace.spawnTask?.body}
    };
  }
  function* chunks(doc){
    let block=[],chars=0;
    for(const e of doc.events){
      const fields=eventFields(e);
      for(const [,value] of fields)chars+=value.length;
      block.push({...eventReference(e),index:e.index,turn:e.turn,title:cap(safe(e.title)),fields});
      if(chars>=384*1024 || block.length>=192){yield block;block=[];chars=0;}
    }
    if(block.length)yield block;
  }
  const idbRequest=r=>new Promise((resolve,reject)=>{
    r.onsuccess=()=>resolve(r.result);
    r.onerror=()=>reject(r.error);
  });
  const finished=t=>new Promise((resolve,reject)=>{
    t.oncomplete=()=>resolve();
    t.onabort=t.onerror=()=>reject(t.error || Error("搜索索引无法写入。"));
  });
  let connection;
  async function open(){
    if(!connection){
      const request=indexedDB.open("trajectory-event-index",1);
      request.onupgradeneeded=()=>{for(const name of ["catalog","blocks"])request.result.createObjectStore(name);};
      connection=idbRequest(request).then(db=>{
        db.onversionchange=()=>{db.close();connection=null;};return db;
      }).catch(error=>{connection=null;throw error;});
    }
    return connection;
  }
  const range=prefix=>IDBKeyRange.bound(prefix,[...prefix,[]]);
  const memory=new Map();
  async function prune(ids,keep){
    for(const [key,value] of memory)if(ids?.includes(value.key[0]) || keep && !keep.includes(value.key[0]))memory.delete(key);
    const db=await open();
    const tx=db.transaction(["catalog","blocks"],"readwrite"),done=finished(tx);
    const selected=ids?new Set(ids):null,allowed=keep?new Set(keep):null;
    for(const name of ["catalog","blocks"]){
      const store=tx.objectStore(name);
      if(selected){for(const id of selected)store.delete(range([id]));}
      else if(allowed){
        const request=store.openKeyCursor();
        request.onsuccess=()=>{const c=request.result;if(!c)return;if(!allowed.has(c.key[0]))store.delete(c.key);c.continue();};
      }else store.clear();
    }
    await done;
  }
  async function get(key){
    const cached=memory.get(JSON.stringify(key));
    if(cached)return cached.meta;
    try{
      const db=await open();
      return await idbRequest(db.transaction("catalog").objectStore("catalog").get(key)) ?? null;
    }catch{return null;}
  }
  async function put(key,doc){
    const meta=describe(doc);
    try{
      const db=await open();
      const tx=db.transaction(["catalog","blocks"],"readwrite"),done=finished(tx);
      const catalog=tx.objectStore("catalog"),blocks=tx.objectStore("blocks");
      // One transaction means closing the app halfway through cannot leave a
      // valid-looking catalog record and only part of the corresponding text.
      try{
        catalog.delete(range(key.slice(0,3)));blocks.delete(range(key.slice(0,3)));
        let count=0;
        for(const block of chunks(doc))blocks.put(block,[...key,count++]);
        meta.count=count;
        catalog.put(meta,key);
      }catch(err){tx.abort();await done.catch(()=>{});throw err;}
      await done;
    }catch{
      // IndexedDB can be unavailable (quota, read-only profile). Keep only
      // the most recently requested index in memory and signal the fallback.
      meta.transient=true;
      memory.clear();memory.set(JSON.stringify(key),{key,meta,blocks:[...chunks(doc)]});
    }
    return meta;
  }
  function searchBlock(block,query,number,result,offset,limit){
    for(const {fields,...e} of block){
      if(number!=null && e.index+1!==number)continue;
      for(const [field,text,version] of fields){
        const pos=number==null?text.toLocaleLowerCase().indexOf(query):0;
        if(pos<0)continue;
        if(result.total++>=offset && result.items.length<limit){
          const start=Math.max(0,pos-50),end=Math.min(text.length,pos+query.length+95);
          let line=1;
          for(let i=text.indexOf("\n");i>=0 && i<pos;i=text.indexOf("\n",i+1))line++;
          const snippet=(start?"…":"")+text.slice(start,end).trim().toWellFormed()+(end<text.length?"…":"");
          result.items.push({...e,field,version,line,snippet,needle:number==null?text.slice(pos,pos+query.length):""});
        }
        break;
      }
    }
  }
  async function search({key,query,offset=0,limit=80}){
    const result={total:0,items:[]},m=/^(?:事件\s*)?[#＃]\s*(\d+)$/.exec(query.trim()),number=m?Number(m[1]):null;
    const scan=block=>searchBlock(block,query.toLocaleLowerCase(),number,result,offset,limit);
    const cached=memory.get(JSON.stringify(key));
    if(cached){for(const block of cached.blocks)scan(block);return result;}
    const db=await open();
    const tx=db.transaction(["blocks","catalog"]),done=finished(tx);
    const request=tx.objectStore("blocks").openCursor(range(key));
    let count=0;
    request.onsuccess=()=>{const c=request.result;if(!c)return;scan(c.value);count++;c.continue();};
    const meta=await idbRequest(tx.objectStore("catalog").get(key));
    await done;
    if(!meta || count!==meta.count)throw Error("索引已失效，请重新搜索。");
    return result;
  }
  async function job(payload){
    const {action,key,entry,bytes,leaf,position,exact}=payload;
    if(action==="get")return get(key);
    if(action==="prune")return prune(payload.ids,payload.keep);
    if(action==="search")return search(payload);
    const input=readRows(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes));
    if(action==="spawns")return codexSpawnTasks(input);
    if(action==="rows")return input;
    const doc=normalise(input,entry,leaf,position,exact);
    if(action==="parse")return {input,doc};
    if(action==="index")return put(key,doc);
    throw Error("未知的后台读取请求。");
  }
  globalThis.TjDIndexJob=job;
  if(typeof WorkerGlobalScope!=="undefined" && self instanceof WorkerGlobalScope){
    let queue=Promise.resolve();
    self.onmessage=({data:{id,payload}})=>{
      queue=queue.then(async()=>{
        try{self.postMessage({id,result:await job(payload)});}
        catch(e){self.postMessage({id,error:e?.message || String(e)});}
      });
    };
  }
})();
