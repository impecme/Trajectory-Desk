"use strict";
// Keep source updates on the normal import path: IDs, branch history, conflict
// checks and optimistic revisions must all still agree before writing.
window.initWorkspaceIO=function(host){
  const {$,el,button,rows,source,title,invoke,track,notice,project,confirm}=host;
  const selectedSource=(id,action="status",saved=null)=>invoke("local_source",{id,action,saved});
  function catalog(row,cache){
    if(!cache.has(row.source))cache.set(row.source,invoke("list_harness_threads",{provider:row.source}));
    return cache.get(row.source);
  }
  function nativeMatch(row,items){
    let id;
    try{
      const [type,harness,native]=JSON.parse(row.identity);
      if(type==="session" && harness===row.source)id=String(native);
    }catch{}
    const hint=row.sourceHint;
    const selected=hint?.provider===row.source && items.find(x=>x.id===hint.id);
    if(selected)return selected;
    if(!id)return null;
    const possible=items.filter(x=>x.id===id || x.id.endsWith("/"+id));
    return possible.length===1?possible[0]:null;
  }
  async function checkRow(row,cache){
    const linked=await selectedSource(row.id);
    if(linked)return {linked,changed:linked.changed,label:linked.path};
    const item=nativeMatch(row,await catalog(row,cache));
    if(!item)throw Error("本机未找到对应的原始日志，可手动关联源文件。");
    return {item,changed:row.sourceHint?.updatedAt!==item.updatedAt,label:item.project || item.id};
  }
  async function incomingFor(row,checked){
    if(checked.linked){
      const {path,stamp}=checked.linked;
      const bytes=await invoke("read_source_file",{id:row.id,expected:stamp,candidate:!!checked.candidate});
      const file=new File([bytes],path.split(/[\\/]/).at(-1));
      for(const g of await importGroups(file)){
        if(g.error)throw Error(g.error);
        const incoming=await prepareConversation({...g,bookmark:null});
        if(incoming.identity===row.identity)return incoming;
      }
      throw Error("源文件不包含这条会话，已保留原记录。");
    }
    const {item}=checked,provider=row.source;
    const chat=await invoke("read_harness_thread",{provider,id:item.id});
    return prepareConversation({name:chat.name,entries:chat.entries,harnessTitle:chat.title || item.title,project:item.project,
      sourceHint:{provider,id:item.id,updatedAt:item.updatedAt}});
  }
  async function updateOne(row,checked){
    const incoming=await incomingFor(row,checked);
    if(incoming.identity!==row.identity)throw Error("原始会话 ID 不同，未更新。");
    if(incoming.issues.some(x=>x.kind==="bad"))throw Error("原始日志存在无法解析的行。请在日志写入完成后重新检查。");
    for(let attempt=0;attempt<3;attempt++){
      const family=await readFamily(row.identity),current=family.find(x=>x.id===row.id);
      if(!current)throw Error("会话已移除。");
      const plan=await compareConversation(incoming,current);
      if(!plan || plan.kind==="conflict")throw Error("本机日志与已保存分支有分歧，未覆盖。可从文件另存副本。");
      const next=importSummaryRow(incoming,plan);
      if(next && !await store.commit(incoming.identity,family,next,plan.logs))continue;
      if(incoming.spawnTasks?.length)await updateSpawnChildren(incoming);
      if(checked.linked)await selectedSource(row.id,checked.candidate?"accept":"acknowledge",checked.linked.stamp);
      return plan.kind;
    }
    throw Error("更新时会话正在变化，请稍后再试。");
  }
  async function sync(ids,candidate=null){
    if(!await host.flush())throw Error("请先保存阅读位置和侧聊。");
    const cache=new Map(),changed=[],errors=[];
    let same=0;
    for(const id of new Set(ids)){
      const row=rows().find(r=>r.id===id);if(!row)continue;
      try{
        const result=await updateOne(row,candidate?{linked:candidate,candidate:true}:await checkRow(row,cache));
        if(result==="updated")changed.push(row.id);else same++;
      }catch(e){errors.push(short(title(row),50)+" · "+e.message);}
    }
    if(changed.length)await host.invalidate(changed,false);
    await host.refresh();announceChange();
    return "已更新 "+changed.length+" 条，未新增 "+same+" 条"+(errors.length?"，未完成 "+errors.length+" 条\n"+errors.join("\n"):"");
  }
  function updateSources(ids){return track(sync(ids));}
  async function linkSource(row){
    const selected=await selectedSource(row.id,"choose");if(!selected)return;
    try{notice(await track(sync([row.id],selected)));}
    finally{await selectedSource(row.id,"cancel").catch(()=>{});}
    if(source()?.id===row.id && view==="info")showInfo();
  }
  function audit(row){
    const issues=[];
    const add=(text,id)=>issues.push({text,id});
    const threads=new Set(rows().map(r=>r.tokenThread?.id).filter(Boolean)),t=row.tokenThread;
    if(t?.parent && !threads.has(t.parent))add("缺少父会话 · "+t.parent,t.parent);
    if(row.taskParent && !row.spawnTask?.body)add(row.spawnTask?.encrypted?"父任务正文为加密内容，无法还原。":"未找到父会话的任务正文。");
    for(const child of t?.children || [])if(!threads.has(child.id))add("缺少子代理日志 · "+(child.label || child.id),child.id);
    for(const issue of row.issues||[]){
      const label=issue.slot?issue.slot+" · ":"";
      if(issue.kind==="bad")add(label+issue.count+" 行解析失败，行号 "+issue.lines.join("、")+(issue.count>issue.lines.length?"…":""));
      if(issue.kind==="short")add(label+issue.count+" 个截短步骤");
    }
    return issues;
  }
  function receipt(root,counts,issues){
    const report=button("完整性报告",()=>{
      const dialog=$("ws-audit"),body=dialog.querySelector(".ws-report-body");
      body.replaceChildren(el("p","ws-hint","仅检查已提供的日志和可识别的关联。模型未记录的内容、缺失的独立文件无法推断。"));
      for(const entry of counts.receipts||[]){
        const row=rows().find(r=>r.identity===entry.identity);
        const section=el("section","ws-report-item");
        section.append(el("h3","",row?title(row):entry.name));
        if(row){
          const problems=audit(row);
          section.append(el("p","ws-hint",(row.manifest?.length||1)+" 份日志 · "+nfmt(row.records)+" 条主日志记录"));
          for(const item of problems)section.append(el("p","ws-warning",item.text));
          if(!problems.length)section.append(el("p","ws-pass","未发现解析错误或缺失的关联日志"));
          section.append(button("打开核对",()=>{dialog.close();return host.open(row.id);},"subtle"));
          if(problems.some(p=>p.id))section.append(button("补充关联日志…",()=>{dialog.close();host.openPicker(row.source);},"subtle"));
        }
        body.append(section);
      }
      for(const issue of issues){
        if(issue.counts && issue.counts!==counts)continue;
        body.append(el("p","ws-warning",issue.name+" · "+issue.message));
      }
      dialog.showModal();
    },"subtle ws-report-open");
    root.append(report);
  }
  function showInfo(){
    const s=source(),row=rows().find(r=>r.id===s?.id);if(!row)return;
    const target=$("info-body");
    $("ws-current-audit")?.remove();
    const panel=el("section","ws-info");panel.id="ws-current-audit";
    panel.append(el("h3","","完整性与来源"));
    const issues=audit(row);
    if(!row.issues?.length && s.trace.bad.length)issues.push({text:s.trace.bad.length+" 行解析失败，详见日志信息。"});
    if(!row.issues?.length && s.trace.truncatedSteps)issues.push({text:s.trace.truncatedSteps+" 个截短步骤"});
    const openCalls=s.trace.events.filter(e=>e.kind==="tool"&&e.invoked&&!e.hasOutput);
    if(openCalls.length)issues.push({text:openCalls.length+" 个调用没有对应返回（可能仍在运行） · "+openCalls.slice(0,8).map(e=>"#"+(e.index+1)).join("、")});
    if(s.trace.unfinishedTurns?.length)issues.push({text:"未记录结束的轮次 · "+s.trace.unfinishedTurns.slice(0,20).join("、")});
    for(const {text} of issues)panel.append(el("p","ws-warning",text));
    if(!issues.length)panel.append(el("p","ws-pass","当前日志未发现解析错误或缺失的关联记录。"));
    const status=el("p","ws-hint",project(row)+" · "+(row.sourceHint?"从本机 Harness 导入":"可关联原始文件或检查本机 Harness"));
    const actions=el("div","ws-actions");
    const run=async fn=>{
      for(const b of actions.children)b.disabled=true;
      status.textContent="正在检查…";
      try{const msg=await fn();if(msg)status.textContent=msg;}
      catch(e){status.textContent=e.message;}
      finally{for(const b of actions.children)b.disabled=false;}
    };
    const forget=button("解除关联",()=>run(async()=>{
      if(!await confirm("解除当前文件关联？会话和源文件都会保留。"))return "已取消。";
      await selectedSource(row.id,"forget");forget.hidden=true;return "已解除关联。";
    }));forget.hidden=true;
    const syncButton=button("增量更新",()=>run(async()=>{
      const msg=await updateSources([row.id]);notice(msg);return msg;
    }));
    const check=button("检查来源",()=>run(async()=>{
      const c=await checkRow(row,new Map());forget.hidden=!c.linked;
      syncButton.textContent=c.changed?"读取新增内容":"增量更新";
      return (c.changed?"来源时间或文件大小已变化，可增量核对":"未检测到变化")+" · "+c.label;
    }));
    actions.append(check,syncButton,button("关联源文件…",()=>run(async()=>{await linkSource(row);return status.isConnected?"已完成文件选择。":"";})),forget);
    if(issues.some(p=>p.id))actions.append(button("补充关联日志…",()=>host.openPicker(row.source)));
    panel.append(status,actions);target.prepend(panel);
    selectedSource(row.id).then(linked=>{
      if(!linked || !panel.isConnected)return;
      forget.hidden=false;status.textContent=(linked.changed?"源文件已变化 · ":"已关联 · ")+linked.path;
    }).catch(e=>{status.textContent=e.message;forget.hidden=false;});
  }
  const dialog=$("ws-share"),preview=$("ws-preview"),stats=$("ws-share-stats"),save=$("ws-share-save");
  let session=null,draft=null,epoch=0;
  function reset(){
    epoch++;draft=null;save.disabled=true;preview.textContent="";preview.hidden=true;stats.textContent="";
  }
  dialog.addEventListener("input",reset);
  dialog.addEventListener("close",()=>{reset();session=null;$("ws-literals").value="";});
  function redact(){
    if(!book)return;
    session={b:book,start:active};reset();dialog.showModal();
  }
  async function prepare(){
    const {b,start}=session;
    reset();const generation=epoch;
    const mask=makeTrajectoryRedactor({secret:$("ws-secret").checked,paths:$("ws-path").checked,
      literals:$("ws-literals").value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)});
    const entries=[];
    for(const [i,e] of b.entries.entries()){
      const text=await materialize(e),lines=text.split(/\r?\n/);
      for(let j=0;j<lines.length;j++){
        if(j%450===0){
          if(epoch!==generation)return;
          stats.textContent="正在检查日志 "+(i+1)+" / "+b.entries.length+"　"+j+" / "+lines.length+" 行";
          await new Promise(r=>setTimeout(r,0));
        }
        if(!lines[j].trim())continue;
        let record;
        try{record=JSON.parse(lines[j]);}catch{throw Error("第 "+(j+1)+" 行无法安全解析，请先修复源文件。");}
        lines[j]=JSON.stringify(mask.clean(record));
      }
      const cleaned=lines.join("\n");
      const name=mask.clean(e.name.split(/[\\/]/).at(-1));
      const item={name,label:mask.clean(e.label),child:mask.clean(e.child),text:cleaned,spawnTask:mask.clean(e.spawnTask)};
      const parsed=readRows(cleaned);
      normalise(parsed,item);
      entries.push(item);
    }
    if(epoch!==generation)return;
    const summary=mask.summary();
    draft={mode:"snapshot",name:"共享轨迹",harnessTitle:mask.clean(b.harnessTitle),entries,active:start};
    stats.textContent=summary.count+" 处替换 · "+entries.length+" 份日志 · 已通过解析检查";
    preview.textContent=summary.examples.join("\n\n")||"未发现需替换的内容。请确认自定义规则。";preview.hidden=false;
    save.disabled=false;
  }
  $("ws-share-preview").onclick=async()=>{
    const button=$("ws-share-preview");button.disabled=true;
    try{await prepare();}catch(e){stats.textContent="无法导出 · "+e.message;draft=null;save.disabled=true;}
    finally{button.disabled=false;}
  };
  save.onclick=async()=>{
    if(!draft)return;
    save.disabled=true;
    try{
      const prepared=draft,template=await desktop.shareTemplate();if(prepared!==draft)return;
      if(await host.save("trajectory-redacted.html",readerHtml(template,prepared))){dialog.close();notice("已导出脱敏只读 HTML。");}
    }catch(e){stats.textContent=e.message;}
    finally{save.disabled=!draft;}
  };
  return {receipt,showInfo,linkSource,updateSources,redact,audit};
};

function makeTrajectoryRedactor({secret=true,paths=true,literals=[]}={}){
  const examples=[];
  let count=0;
  const hidden="〔已隐藏〕",pathMask="〔本地路径〕",attachment="〔已移除附件〕";
  const sensitive=/^(?:(?:proxy-)?authorization|(?:x-)?api[_-]?key|(?:[\w-]+[_-])?(?:token|secret|password|passwd|cookie)|accessToken|refreshToken|private[_-]?key|clientSecret|set-cookie|sessionCookie|credentials?)$/i;
  const encoded=/^(?:encrypted_content|b64_json|base64|image(?:s|_url)?|imageData|attachments?|audio|signature|binary|raw_bytes)$/i;
  function replace(text,pattern,value){
    return text.replace(pattern,(...args)=>{count++;return typeof value==="function"?value(...args):value;});
  }
  function string(initial){
    let text=initial;
    for(const token of literals){
      if(!token || !text.includes(token))continue;
      const parts=text.split(token);count+=parts.length-1;text=parts.join(hidden);
    }
    text=replace(text,/data:[^,\s<>"]*;base64,[A-Za-z0-9+/=_-]+/gi,attachment);
    text=replace(text,/[A-Za-z0-9+/_=-]{160,}/g,attachment);
    if(secret){
      text=replace(text,/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/g,hidden);
      text=replace(text,/\b(?:Bearer|Basic)\s+[A-Za-z0-9+./_~=-]+/gi,hidden);
      text=replace(text,/(?:\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]+|AKIA[A-Z0-9]{16})\b|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g,hidden);
      text=replace(text,/\b((?:(?:proxy-)?authorization|(?:[\w-]+[_-])?(?:api[_-]?key|token|password|passwd|secret)|accessToken|refreshToken|clientSecret|private[_-]?key|(?:set-)?cookie)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"',;}\]]+)/gi,(_,prefix)=>prefix+hidden);
      text=replace(text,/(--(?:api[_-]?key|password|token|secret|access[_-]?token)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi,(_,prefix)=>prefix+hidden);
      text=replace(text,/\b((?:set-)?cookie\s*:\s*)[^\r\n]*/gi,(_,prefix)=>prefix+hidden);
      text=replace(text,/\b(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi,(_,prefix)=>prefix+hidden+"@");
    }
    if(paths){
      text=replace(text,/(?:file:\/{2,3})?(?:[a-zA-Z]:[\\/]+|\\\\(?:\?\\)?[^\\\s]+\\)[^"'<>\r\n|;]*/g,pathMask);
      text=replace(text,/(^|[\s=:("'`\[])((?:file:\/\/)?(?:~\/|\/(?!\/))[^"'\s<>:;,)\]}]+)/gm,(_,prefix)=>prefix+pathMask);
    }
    if(text!==initial && examples.length<8){
      const at=text.indexOf("〔");examples.push(text.slice(Math.max(0,at-35),Math.max(0,at)+90).toWellFormed());
    }
    return text;
  }
  function clean(value,depth=0){
    if(depth>70){count++;return hidden;}
    if(Array.isArray(value))return value.map((v,i)=>{
      if(secret && i>0 && typeof value[i-1]==="string" && value[i-1].startsWith("--") && sensitive.test(value[i-1].slice(2))){count++;return hidden;}
      return clean(v,depth+1);
    });
    if(value && typeof value==="object"){
      const obj=Object.create(null);
      for(const [key,v] of Object.entries(value)){
        const k=string(key);
        if((secret && sensitive.test(key)) || encoded.test(key) || key==="data" && /^(?:base64|image|image_url|input_image|document|input_audio)$/i.test(value.type)){
          count++;obj[k]=encoded.test(key)?attachment:hidden;
        }else obj[k]=clean(v,depth+1);
      }
      return obj;
    }
    if(typeof value!=="string")return value;
    if(/^\s*[\[{]/.test(value)){
      let parsed;try{parsed=JSON.parse(value);}catch{}
      if(parsed && typeof parsed==="object")return JSON.stringify(clean(parsed,depth+1));
    }
    return string(value);
  }
  return {clean,summary:()=>({count,examples})};
}
