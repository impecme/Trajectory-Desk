"use strict";

// Keep the request attached to its original chat even when the reader moves elsewhere.
window.initAntigravityChat = function ({invoke, save, update, report}) {
  const jobs = new Map();
  const finishing = new Map();
  const active = j => jobs.get(j.pending.requestId) === j && j.chat.pendingDesktop === j.pending;
  const jobOf = chat => jobs.get(chat?.pendingDesktop?.requestId);
  const finish = requestId => invoke("finish_antigravity_desktop",{requestId});
  const chatModel = (store,chat) => invoke("get_antigravity_desktop_chat_model",{sourceId:store.id,chatId:chat.id});

  function markForFinish(chat,id){
    const ids=chat.desktopToFinish ??= [];
    if(!ids.includes(id))ids.push(id);
  }
  function unmark(chat,id){
    const remaining=chat.desktopToFinish?.filter(item=>item!==id);
    if(remaining?.length)chat.desktopToFinish=remaining;
    else delete chat.desktopToFinish;
  }
  function finishSaved(store,chat,id){
    if(finishing.has(id))return finishing.get(id);
    const run=(async()=>{
      await finish(id);
      unmark(chat,id);
      try{await save(store);}
      catch(error){markForFinish(chat,id);throw error;}
    })().finally(()=>finishing.delete(id));
    finishing.set(id,run);
    return run;
  }
  function finishAllSaved(store,chat){
    return Promise.all((chat.desktopToFinish || []).map(id=>finishSaved(store,chat,id)));
  }

  function makeJob(store,chat) {
    const j = {store,chat,pending:chat.pendingDesktop,status:"waiting",message:"",candidate:"",timer:0,busy:false};
    jobs.set(j.pending.requestId,j);
    return j;
  }
  function schedule(j,delay) {
    clearTimeout(j.timer);
    if (active(j)) j.timer=setTimeout(()=>poll(j),delay);
  }
  function rememberRoute(pending,reply) {
    let changed=false;
    for(const key of ["sessionId","projectId","projectName"]){
      if(reply[key] && reply[key]!==pending[key]){
        pending[key]=reply[key];
        changed=true;
      }
    }
    if("requestedModel" in reply && reply.requestedModel!==pending.requestedModel){
      pending.requestedModel=reply.requestedModel;changed=true;
    }
    return changed;
  }
  async function complete(j,answer) {
    if (!active(j) || j.finishing) return;
    j.finishing=true;
    clearTimeout(j.timer);
    const {pending:p,chat,store}=j;
    if (answer) chat.messages.push({q:p.q,a:answer,refs:p.refs,provider:"antigravity-desktop",permission:p.permission,
      evidence:window.TjDAnalysisContext.receipt(p.evidence,answer),
      desktopRequestId:p.requestId,desktopSessionId:p.sessionId,desktopProjectId:p.projectId,projectName:p.projectName,requestedModel:p.requestedModel});
    delete chat.pendingDesktop;
    const files=chat.draftFiles;
    if (answer) delete chat.draftFiles;
    chat.draft=answer?"":p.q;
    markForFinish(chat,p.requestId);
    try {
      await save(store);
    } catch(error) {
      unmark(chat,p.requestId);
      if (answer) chat.messages=chat.messages.filter(m=>m.desktopRequestId!==p.requestId);
      chat.pendingDesktop=p;chat.draft=p.q;
      if (files) chat.draftFiles=files;
      j.message=String(error?.message || error);j.finishing=false;
      schedule(j,7000);update(chat);return;
    }
    jobs.delete(p.requestId);
    update(chat,true);
    try {await finishSaved(store,chat,p.requestId);}
    catch(error) {report(chat,"清理此次桌面连接的临时材料失败："+String(error?.message || error));}
  }
  async function poll(j) {
    if (!active(j) || j.busy || j.finishing) return;
    j.busy=true;
    clearTimeout(j.timer);
    try {
      const result=await invoke("poll_antigravity_desktop",{requestId:j.pending.requestId,sessionId:j.pending.sessionId || null});
      if (!active(j)) return;
      if (result.status==="missing") {
        const reason=j.launchError || "未找到这次桌面请求的本地记录，问题已保留在草稿中。";
        await complete(j,null);
        report(j.chat,reason);return;
      }
      if (rememberRoute(j.pending,result)) {
        await save(j.store);
        if (!active(j)) return;
      }
      if (result.status==="done" && result.answer?.trim()) {
        await complete(j,result.answer);return;
      }
      j.status=result.status;
      j.candidate=result.status==="candidate"?result.answer || "":"";
      j.message=result.message || "";
    } catch(error) {
      if (active(j)) {j.status="error";j.message=j.launchError || String(error?.message || error);}
    } finally {
      j.busy=false;
      if (active(j)) {update(j.chat);schedule(j,j.status==="error"?12000:2500);}
    }
  }
  async function start(store,chat,{q,refs,prompt,clips,route,model,permission,desktopLinked,evidence}) {
    if (!desktopLinked) {report(chat,"请先在设置中开启 Antigravity 桌面联动。");return;}
    const p={requestId:crypto.randomUUID(),q,refs,permission,evidence};
    chat.pendingDesktop=p;chat.draft=q;
    const j=makeJob(store,chat);
    j.status="starting";j.busy=true;update(chat,true);
    try {
      let selection;
      try {
        await save(store);
        await finishAllSaved(store,chat);
        selection=await chatModel(store,chat);
      }
      catch(error){
        if(active(j)){
          jobs.delete(p.requestId);delete chat.pendingDesktop;
          try{await save(store);}catch{/* The pending UUID can also recover as missing on restart. */}
          report(chat,"发送准备失败，草稿已保留："+String(error?.message || error));
          update(chat,true);
        }
        return;
      }
      if(!active(j))return;
      const reply=await invoke("begin_antigravity_desktop",{requestId:p.requestId,prompt,clips,...route,permission,desktopLinked,model:selection.bound?null:model || null});
      if (!active(j)) {
        if (!store.invalidated) await finish(p.requestId);
        return;
      }
      j.status=reply.mode==="queued"?"queued":"waiting";
      if(rememberRoute(p,reply))await save(store);
    } catch(error) {
      // The native command owns delivery deduplication. Keep the UUID if dispatch might already have succeeded.
      j.status="error";j.message=j.launchError=String(error?.message || error);
    } finally {
      j.busy=false;
      if(active(j)){update(chat);schedule(j,800);}
    }
  }
  return {
    start,chatModel,
    detach(store) {
      // Recycling a source pauses polling. Restore resumes the saved request.
      for (const [key,j] of jobs) if (j.store===store) {
        clearTimeout(j.timer);jobs.delete(key);
      }
    },
    async settleForRemoval(store,chat) {
      const j=jobOf(chat);
      if(j?.status==="starting")throw Error("正在投递桌面请求，投递完成后可以删除。");
      if(j)await complete(j,null);
      if(chat.pendingDesktop)throw Error("暂时无法停止桌面请求，请稍后重试。");
      await finishAllSaved(store,chat);
    },
    async discardSource(id,data) {
      const pending=new Set((data?.threads || []).flatMap(t=>[t.pendingDesktop?.requestId,...(t.desktopToFinish || [])]).filter(Boolean));
      for(const [key,j] of jobs){
        if(j.store.id!==id)continue;
        clearTimeout(j.timer);jobs.delete(key);pending.add(key);
      }
      await Promise.all([...pending].map(key=>finishing.get(key) || finish(key)));
    },
    resume(store,chat) {
      if(chat.pendingDesktop?.requestId && !jobOf(chat))schedule(makeJob(store,chat),0);
      if(chat.desktopToFinish?.length)finishAllSaved(store,chat).catch(error=>{
        report(chat,"恢复桌面连接时清理上次请求失败："+String(error?.message || error));
      });
    },
    info:jobOf,
    check(chat){const j=jobOf(chat);if(j)poll(j);},
    cancel(chat){const j=jobOf(chat);if(j && j.status!=="starting")complete(j,null);},
    accept(chat){const j=jobOf(chat);if(j?.candidate)complete(j,j.candidate);}
  };
};
