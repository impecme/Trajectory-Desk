"use strict";
window.initTrajectorySearch=function(host){
  const {$,el,button,source,task,go,rows,descriptors,project,annotations,load,invoke}=host;
  const modal=$("search-dialog"),input=$("ws-query"),scope=$("ws-scope"),results=$("ws-results");
  const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
  let script,turn=0,delay,selection=-1,found=[],running=false;
  function executor(){
    let worker,failed=false,jobId=0;
    const tasks=new Map();
    function failure(){
      failed=true;worker?.terminate();worker=null;
      for(const job of tasks.values())job.reject(Error("无法启动搜索线程。"));
      tasks.clear();
    }
    return async function send(payload,transfer=[]){
      if(!worker && !failed)try{
        worker=new Worker("./trajectory-worker.js");
        worker.onmessage=({data:{id,result,error}})=>{
          const job=tasks.get(id);tasks.delete(id);
          if(job)error?job.reject(Error(error)):job.resolve(result);
        };
        worker.onerror=ev=>{ev.preventDefault();failure();};
        worker.onmessageerror=failure;
      }catch{failure();}
      if(!failed){
        const id=++jobId;
        return new Promise((resolve,reject)=>{
          tasks.set(id,{resolve,reject});
          try{worker.postMessage({id,payload},transfer);}catch(e){tasks.delete(id);reject(e);}
        });
      }
      script ??= import("./analysis-context.js").then(()=>import("./event-index.js"));
      await script;
      return window.TjDIndexJob(payload);
    };
  }
  const readJob=executor(),indexJob=executor();
  function parserEntry(entry){
    const {name,label,child,spawnTask,tokenThreads}=entry;
    return {name,label,child,spawnTask,tokenThreads};
  }
  async function parse(entry,leaf,position,exact){
    try{return await readJob({action:"parse",entry:parserEntry(entry),bytes:entry.bytes,leaf,position,exact});}
    catch{return null;} // parseEntry will surface the original parser's diagnostic.
  }
  async function spawnTasks(entry){
    try{return await readJob({action:"spawns",bytes:entry.bytes});}
    catch{return codexSpawnTasks(readRows(decoder.decode(entry.bytes)));}
  }
  async function parseRows(text){
    const bytes=new TextEncoder().encode(text);
    try{return await readJob({action:"rows",bytes},[bytes.buffer]);}
    catch{return readRows(text);}
  }
  // Serialize index construction, not user navigation. A second worker can
  // still open a conversation while a library search is processing a large log.
  const indexing=new Map(),hashes=new Map();
  let tail=Promise.resolve();
  async function signature(row,d,hash){
    const assignment=row.spawnTask;
    const variant=assignment?await digest(JSON.stringify(assignment)):"";
    return [row.id,d.slot||"",d.leaf||"",hash,variant,"v1.1.0.4"];
  }
  async function ensure(d){
    const row=rows().find(r=>r.id===d.id),slot=d.slot||"";
    const hash=row?.manifest?.find(m=>m.slot===slot)?.hash;
    if(!hash)throw Error("会话没有可用的索引清单。");
    const key=await signature(row,d,hash),token=JSON.stringify(key);
    if(indexing.has(token))return indexing.get(token);
    const work=async()=>{
      let meta=await indexJob({action:"get",key}).catch(()=>null);
      if(!meta){
        const buf=await invoke("read_log_slot",{id:row.id,slot,hash});
        const entry={name:d.name||row.name,label:d.title,child:slot?slot.split("/").at(-1):null,
          spawnTask:slot?null:row.spawnTask,tokenThreads:slot?null:row.sharedTokenThreads};
        meta=await indexJob({action:"index",key,entry,bytes:buf,leaf:d.leaf||null,exact:true},[buf]);
      }
      return {meta,key};
    };
    const job=tail.then(work).finally(()=>indexing.delete(token));
    tail=job.catch(()=>{});indexing.set(token,job);return job;
  }
  async function invalidate(ids){
    if(!ids?.length)return;
    for(const id of ids)hashes.delete(id);
    await tail;
    await indexJob({action:"prune",ids}).catch(()=>{});
  }
  let first=true;
  function libraryChanged(){
    const items=rows(),removed=new Set(hashes.keys());
    for(const r of items){
      const key=JSON.stringify([r.manifest,r.spawnTask]);
      if(hashes.has(r.id) && hashes.get(r.id)!==key)invalidate([r.id]);
      hashes.set(r.id,key);removed.delete(r.id);
    }
    if(removed.size)invalidate([...removed]);
    if(first && $("library").dataset.ready==="true"){
      first=false;
      indexJob({action:"prune",keep:items.map(r=>r.id)}).catch(()=>{});
    }
  }
  function sessions(){
    const s=source();
    if(scope.value==="all" || !s)return descriptors();
    if(scope.value==="task")return task();
    return [{id:s.id,slot:s.slot,leaf:s.leaf,title:s.title,harness:s.harness,name:current?.name}];
  }
  function resultLabel(d){
    const thread=d.thread || d.title || "";
    return (SOURCES[d.harness]||d.harness)+" · "+thread+(d.branch?" · 分支 "+d.branch:"");
  }
  function highlight(text,term){
    const part=el("span","ws-excerpt");
    const p=term?text.toLocaleLowerCase().indexOf(term.toLocaleLowerCase()):-1;
    if(p>=0)part.append(text.slice(0,p),el("mark","",text.slice(p,p+term.length)),text.slice(p+term.length));
    else part.textContent=text;
    return part;
  }
  async function attach(items){
    if(!items.length)return;
    const owner=source();
    if(!owner)throw Error("请先打开要接收引用的会话。");
    const {chat}=await host.loadAnalysis(),refs=[],loaded=new Map();
    for(const {d,e,query} of items){
      const key=JSON.stringify([d.id,d.slot,d.leaf]);
      if(!loaded.has(key))loaded.set(key,await load(d.id,d.slot,d.leaf));
      const session=loaded.get(key),event=resolveEvent(e,session.trace.events);
      if(!event)throw Error("事件已变化，请重新搜索。");
      const ref=window.TjDAnalysisContext.makeRef(session,"event",event,{query,field:e.field,version:e.version,line:e.line});
      refs.push(ref);
    }
    if(source()?.trace!==owner.trace)throw Error("当前对话已切换，请重新选择引用。");
    await chat.attachReferences(owner,refs,loaded.values());
    modal.close();
  }
  async function cite(items){
    $("ws-cite-results").disabled=true;
    try{await attach(items);}catch(e){$("ws-matches").textContent=e.message;}
    finally{$("ws-cite-results").disabled=false;}
  }
  function renderHit(group,d,e,query){
    const field={input:"输入",output:"输出",text:"正文",thinking:"思考",title:"事件"}[e.field]||"内容";
    const row=el("div","ws-hit");row.dataset.number=e.index+1;row.dataset.session=d.id;
    const open=button("",async()=>{
      modal.close();await go(d,e,{field:e.field,version:e.version,needle:e.needle,line:e.line});
    },"ws-open-result");
    const label="#"+(e.index+1)+"  "+e.title+"　"+field+(e.needle?" · 第 "+e.line+" 行":"");
    open.append(el("strong","",label),highlight(e.snippet,e.needle));
    row.append(open);group.append(row);
    const item={d,e,query};found.push(item);
    if(source()?.persistent)row.append(button("引用",()=>cite([item]),"ws-attach"));
  }
  function quick(label,detail,term,onopen){
    const row=button("",()=>{modal.close();return onopen();},"ws-open-result ws-quick");
    row.append(el("strong","",label),highlight(detail,term));results.append(row);
  }
  function groupHeader(d,count){
    const group=el("section","ws-result-group"),h=el("header");
    h.append(el("strong","",resultLabel(d)),el("small","",count+" 个事件"));group.append(h);
    results.append(group);return group;
  }
  async function run(){
    const cursor=++turn,term=input.value.trim(),query=term.toLocaleLowerCase(),list=sessions();
    const live=()=>cursor===turn && modal.open;
    const status=text=>{if(live())$("ws-matches").textContent=text;};
    const matchedThreads=new Set();
    const total=()=>[count+" 个事件",matchedThreads.size?matchedThreads.size+" 个线程":"",
      titles?titles+" 个标题或开头":"",notes?notes+" 条标注":""].filter(Boolean).join(" · ");
    let count=0,titles=0,notes=0,scanned=0,failed=0,transient=false;
    selection=-1;results.replaceChildren();found=[];running=true;
    $("ws-cite-results").hidden=true;
    if(/^tjd:\/\//i.test(query)){
      try{
        const {session,event}=host.parseLink(term);
        quick("前往事件 "+(event.number?"#"+event.number:""),resultLabel(session),"",()=>go(session,event));
        status("事件链接");
      }catch(e){status(e.message);}
      running=false;return;
    }
    const seen=new Set();
    for(const d of list){
      const row=rows().find(r=>r.id===d.id),p=project(row);
      if(!query || [d.title,d.thread,p,d.harness,SOURCES[d.harness],row?.opening].filter(Boolean).join(" ").toLocaleLowerCase().includes(query)){
        if(!query && titles>=50)continue;
        quick(resultLabel(d),[p,row?.opening].filter(Boolean).join(" · ") || d.name || "打开会话",term,()=>go(d));titles++;
      }
    }
    if(!query){
      status(list.length?"输入关键词或 #事件号，也可以粘贴 tjd:// 链接":"暂无可搜索的轨迹");running=false;return;
    }
    for(const d of list){
      if(!live())return;
      try{
        if(!seen.has(d.id)){
          seen.add(d.id);
          for(const note of await annotations(d,true)){
            if(!live())return;
            if(scope.value==="thread" && (note.slot!==d.slot || (note.leaf||null)!==(d.leaf||null)))continue;
            const content=[note.note,...note.tags,note.favorite?"收藏":""].join(" ");
            if(!content.toLocaleLowerCase().includes(query))continue;
            const annotated={...d,slot:note.slot,leaf:note.leaf};
            quick(resultLabel(annotated)+" · 标注 #"+note.number,content,term,()=>go(annotated,note));notes++;
          }
        }
        if(!live())return;
        status("正在搜索 "+(scanned+1)+" / "+list.length+"　"+total());
        const base=await ensure(d);
        const variants=[{...d,leaf:base.meta.leaf}];
        if(scope.value!=="thread" && base.meta.leaves.length>1){
          const leaves=base.meta.leaves;
          variants[0].branch=leaves.indexOf(base.meta.leaf)+1;
          for(const [i,leaf] of leaves.entries())if(leaf!==base.meta.leaf)variants.push({...d,leaf,branch:i+1});
        }
        for(const [i,desc] of variants.entries()){
          if(!live())return;
          const {meta,key}=i?await ensure(desc):base;
          transient ||= !!meta.transient;
          if(!live())return;
          const answer=await indexJob({action:"search",key,query:term});
          if(!live())return;
          if(answer.total){
            matchedThreads.add(JSON.stringify([desc.id,desc.slot]));
            const group=groupHeader(desc,answer.total);
            for(const e of answer.items)renderHit(group,desc,e,term);
            count+=answer.total;
            let offset=answer.items.length;
            if(offset<answer.total){
              const more=button("显示后续结果",async()=>{
                more.disabled=true;
                try{
                  const next=await indexJob({action:"search",key,query:term,offset});
                  if(!live())return;
                  more.remove();
                  for(const e of next.items)renderHit(group,desc,e,term);
                  offset+=next.items.length;
                  if(offset<answer.total)group.append(more);
                  updateCite();
                }finally{more.disabled=false;}
              },"subtle ws-more");
              group.append(more);
            }
          }
        }
      }catch(e){
        if(!live())return;
        failed++;results.append(el("p","ws-error",resultLabel(d)+" · "+e.message));
      }
      scanned++;
    }
    if(!live())return;
    function updateCite(){
      const citeBtn=$("ws-cite-results");
      citeBtn.hidden=!source()?.persistent || !found.length || found.length>24;
      citeBtn.textContent="引用已显示的 "+found.length+" 个事件";
    }
    updateCite();running=false;
    status(total()+(failed?" · "+failed+" 条未搜索":"")+(transient?" · 临时索引":""));
    if(!results.children.length)results.append(el("p","ws-empty","没有匹配结果，可以尝试缩短关键词或扩大搜索范围。"));
  }
  function schedule(now=false){
    ++turn;clearTimeout(delay);running=true;$("ws-cite-results").hidden=true;
    selection=-1;found=[];results.replaceChildren();$("ws-matches").textContent="正在查找…";
    delay=setTimeout(()=>run().catch(e=>{$("ws-matches").textContent=e.message;running=false;}),now?0:180);
  }
  function open(value="",area="all"){
    const current=source();
    for(const o of scope.options)o.disabled=o.value!=="all" && !current?.persistent;
    scope.value=current?.persistent?area:"all";input.value=value;
    if(!modal.open)modal.showModal();
    input.focus();input.select();schedule(true);
  }
  $("workspace-search").onclick=()=>open();
  $("extended-search").onclick=()=>open($("search").value,"task");
  $("ws-cite-results").onclick=()=>cite(found.slice());
  $("ws-clear-index").onclick=async()=>{
    ++turn;clearTimeout(delay);results.replaceChildren();found=[];$("ws-cite-results").hidden=true;
    $("ws-matches").textContent="正在清理…";
    try{await tail;await indexJob({action:"prune"});$("ws-matches").textContent="已清理本机搜索索引，下次搜索时重新生成。";}
    catch(e){$("ws-matches").textContent="清理失败 · "+e.message;}
  };
  input.oninput=()=>schedule();scope.onchange=()=>schedule(true);
  modal.addEventListener("close",()=>{if(modal.open)return;++turn;clearTimeout(delay);results.replaceChildren();found=[];input.value="";});
  modal.addEventListener("keydown",e=>{
    if(e.target!==input || e.isComposing || !["ArrowDown","ArrowUp","Enter"].includes(e.key))return;
    e.preventDefault();
    const options=results.querySelectorAll(".ws-open-result");
    if(!options.length){if(e.key==="Enter"&&!running)schedule(true);return;}
    if(e.key==="Enter"){options[Math.max(0,selection)]?.click();return;}
    options[selection]?.classList.remove("active");
    selection=selection<0?(e.key==="ArrowDown"?0:options.length-1):(selection+(e.key==="ArrowDown"?1:-1)+options.length)%options.length;
    options[selection].classList.add("active");options[selection].scrollIntoView({block:"nearest"});
  });
  return {open,ensure,libraryChanged,invalidate,parse,spawnTasks,parseRows};
};
