"use strict";
window.initTrajectoryWorkspace=function(actions){
  const $=id=>document.getElementById(id);
  const {invoke,operation,track,rows,render,title,readPreference,savePreference,analysisSource:source,
    loadAnalysis,readAnalysisSession:load,open,refresh,error}=actions;
  const say=e=>error(e?.message||String(e));
  function el(name,cls="",value){
    const node=document.createElement(name);
    if(cls)node.className=cls;
    if(value!=null)node.textContent=value;
    return node;
  }
  function button(label,onClick,css="btn secondary"){
    const b=el("button",css,label);b.type="button";
    b.onclick=async event=>{try{await onClick(event);}catch(e){say(e);}};
    return b;
  }
  for(const close of document.querySelectorAll("[data-ws-close]"))close.onclick=()=>close.closest("dialog").close();
  function ask(title,message,initial=null){
    return new Promise(resolve=>{
      const dialog=$("ws-prompt"),input=$("ws-prompt-value");
      $("ws-prompt-title").textContent=title;$("ws-prompt-body").textContent=message;
      input.hidden=initial===null;input.value=initial||"";
      dialog.returnValue="";
      dialog.addEventListener("close",()=>resolve(dialog.returnValue==="accept"?(initial===null?true:input.value.trim()):null),{once:true});
      dialog.showModal();
      if(initial!==null){input.focus();input.select();}
    });
  }
  const confirm=async text=>!!await ask("确认操作",text);
  $("ws-prompt-value").onkeydown=e=>{if(e.key==="Enter" && !e.isComposing){e.preventDefault();$("ws-prompt-ok").click();}};
  const readData=(id,key)=>operation("readData",{id,key});
  async function writeData(id,key,data,expected){
    const ok=await track(operation("writeData",{id,key,data,expected}));
    if(!ok)throw Error("会话已变化，请重新打开后再保存。");
    announceChange();
    return true;
  }
  const hints=new Map(),foldKey="tjd.project-folds";
  const folds=new Set(readPreference(foldKey)||[]);
  let treeRows,projectOwners;
  function projectOwner(row){
    if(!row || row.source!=="codex")return row;
    if(treeRows!==rows()){
      treeRows=rows();projectOwners=new Map();
      for(const root of conversationForest(treeRows).roots){
        const owner=root.row||root.children[0]?.row,stack=[root];
        while(stack.length){
          const node=stack.pop();
          if(node.row)projectOwners.set(node.id,owner);
          stack.push(...node.children);
        }
      }
    }
    return projectOwners.get(row.id)||row;
  }
  function project(row){
    const owner=projectOwner(row);
    return owner?(owner.customProject||owner.project||hints.get(owner.id)||"未分组"):"";
  }
  function projectLabel(path){return path.split(/[\\/]/).filter(Boolean).at(-1)||path;}
  async function groupProject(row){
    row=projectOwner(row);
    const answer=await ask("更改项目","当前对话和下属子代理一起展示。清空名称可恢复源项目。",row.customProject||project(row));
    if(answer!==null)await actions.organize("project",{id:row.id,project:answer});
  }
  function fillProjects(){
    const pending=rows().filter(r=>!r.project && !hints.has(r.id));
    if(!pending.length)return;
    for(const r of pending)hints.set(r.id,"");
    invoke("project_hints",{ids:pending.map(r=>r.id)}).then(map=>{
      for(const [id,label] of Object.entries(map))hints.set(id,label);
      if(Object.keys(map).length)render();
    }).catch(()=>{});
  }
  function renderProjects(parent,items,makeItem,query,compact){
    const forest=conversationForest(items),groups=new Map();
    for(const node of forest.roots){
      const name=project(node.row||node.children[0]?.row);
      if(!groups.has(name))groups.set(name,[]);
      groups.get(name).push(node);
    }
    const makeRow=(row,nested)=>{
      const line=makeItem(row,nested);
      const slots=row.manifest?.filter(m=>m.slot)||[];
      if(!slots.length)return line;
      const group=el("div","thread-group"),children=el("div","thread-children"),key="slots:"+row.id;
      const fold=button("",()=>{
        if(folds.has(key))folds.delete(key);else folds.add(key);
        savePreference(foldKey,[...folds]);update();
      },"thread-fold");
      fold.append(el("span","","›"));fold.id="slot-fold-"+row.id;
      const update=()=>{
        children.hidden=folds.has(key);
        fold.setAttribute("aria-expanded",String(!children.hidden));fold.title=(children.hidden?"展开":"收起")+"子代理";
        fold.setAttribute("aria-label",fold.title);
      };
      update();line.prepend(fold);
      for(const {slot} of slots){
        const name=slot.split("/").at(-1),b=button(name,()=>go({id:row.id,slot}),"ws-slot");
        b.dataset.id=row.id;b.dataset.slot=slot;b.title=slot;children.append(b);
      }
      group.append(line,children);return group;
    };
    let matches=0;
    for(const [name,roots] of groups){
      const target=el("div","project-rows");
      const result=actions.renderThreads(target,items,makeRow,query,{roots,subagents:0});
      if(!target.childElementCount)continue;
      matches+=result.matches;
      if(compact || groups.size===1 && name==="未分组"){
        parent.append(...target.children);continue;
      }
      const id=JSON.stringify([items[0].source,name]);
      const head=button("",()=>{
        target.hidden=!target.hidden;
        head.setAttribute("aria-expanded",String(!target.hidden));
        if(!query){
          if(target.hidden)folds.add(id);else folds.delete(id);
          savePreference(foldKey,[...folds]);
        }
      },"ws-project");
      const label=projectLabel(name);
      head.title=name;head.setAttribute("aria-label","项目 "+label);
      head.append(el("span","ws-chevron","›"),el("span","ws-project-label",label),el("small","",roots.length));
      target.hidden=!query && folds.has(id);head.setAttribute("aria-expanded",String(!target.hidden));
      parent.append(head,target);
    }
    return {matches,subagents:forest.subagents};
  }
  function descriptors(items=rows(),activeLeaves=false){
    const current=source(),out=[];
    for(const row of items){
      const main=title(row),name=row.name;
      for(const {slot=""} of row.manifest || [{slot:""}]){
        const thread=slot?slot.split("/").at(-1):row.tokenThread?.label;
        const isActive=current?.id===row.id && current.slot===slot;
        out.push({id:row.id,slot,leaf:activeLeaves && isActive?current.leaf:null,
          title:slot?main+" / "+thread:main,thread:thread && thread!=="/root"?thread:null,name:slot||name,
          harness:row.source,project:project(row),native:slot||row.tokenThread?.id||row.id});
      }
    }
    return out;
  }
  function task({allCopies=false,id=source()?.id}={}){
    if(!id)return [];
    function flatten(node,items){
      if(node.row)items.push(node.row);
      for(const child of node.children)flatten(child,items);
    }
    for(const node of conversationForest(rows()).roots){
      const group=[];flatten(node,group);
      if(group.some(r=>r.id===id)){
        if(allCopies)return descriptors(group,true);
        const native=new Set(),out=[];
        for(const d of descriptors(group,true)){
          const key=d.harness==="codex"?d.native:JSON.stringify([d.id,d.slot]);
          if(!native.has(key)){native.add(key);out.push(d);}
        }
        return out;
      }
    }
    return [];
  }
  const tabs=[],strip=$("workspace-tabs");
  let selectedId=null,firstRender=true,previousRows=null;
  function closeTab(id){
    const at=tabs.indexOf(id);if(at<0)return;
    tabs.splice(at,1);drawTabs();
    if(id===selectedId)return tabs.length?open(tabs[Math.min(at,tabs.length-1)]):actions.home();
  }
  function drawTabs(){
    const previous=strip.scrollLeft;strip.replaceChildren();
    for(const id of [...tabs]){
      const row=rows().find(r=>r.id===id);
      if(!row){tabs.splice(tabs.indexOf(id),1);continue;}
      const name=title(row),label=row.tokenThread?.label;
      const tab=el("div","ws-tab");tab.dataset.id=id;
      const openBtn=button("",()=>open(id),"ws-tab-open");
      openBtn.title=name;openBtn.setAttribute("aria-label","切换到 "+name);
      openBtn.append(actions.providerMark(row.source),el("span","",label && label!=="/root"?label.split("/").at(-1):name));
      if(id===selectedId){tab.classList.add("current");openBtn.setAttribute("aria-current","page");}
      const close=button("×",()=>closeTab(id),"ws-tab-close");close.title="关闭标签页";close.setAttribute("aria-label","关闭标签页 "+name);
      tab.onauxclick=e=>{if(e.button===1){e.preventDefault();closeTab(id);}};
      tab.append(openBtn,close);strip.append(tab);
    }
    strip.hidden=!tabs.length;strip.scrollLeft=previous;
    const currentTab=strip.querySelector(".current");
    if(currentTab){
      const r=currentTab.getBoundingClientRect(),p=strip.getBoundingClientRect();
      if(r.right>p.right)strip.scrollLeft+=r.right-p.right;else if(r.left<p.left)strip.scrollLeft-=p.left-r.left;
    }
  }
  strip.onwheel=e=>{if(e.deltaY && strip.scrollWidth>strip.clientWidth){e.preventDefault();strip.scrollLeft+=e.deltaY;}};
  function select(id){
    const changed=previousRows!==rows();
    const newTab=id && !tabs.includes(id) && rows().some(r=>r.id===id);
    const redraw=newTab || selectedId!==id || changed;
    selectedId=id;
    if(newTab)tabs.push(id);
    if(redraw)drawTabs();
    if(changed){
      previousRows=rows();fillProjects();search.libraryChanged();
      if(source()?.id===id && id){
        updateMetrics();
        if(view==="task")renderTask().catch(say);
        if(view==="notes")renderNotes().catch(say);
      }
    }
    for(const b of document.querySelectorAll(".ws-slot")){
      b.classList.toggle("current",b.dataset.id===id && b.dataset.slot===source()?.slot);
    }
  }
  function link(session,e){
    const r=e.anchor && typeof e.anchor==="object"?e.anchor:e;
    const p=new URLSearchParams({id:session.id});
    const row=rows().find(row=>row.id===session.id);
    const hash=row?.manifest?.find(m=>m.slot===(session.slot||""))?.hash;
    for(const [key,value] of Object.entries({slot:session.slot,leaf:session.leaf,hash,number:e.number||e.index+1,...eventReference(r)})){
      if(value!=null && value!=="" && String(value)!=="NaN")p.set(key,String(value));
    }
    return "tjd://event?"+p;
  }
  function parseLink(text){
    if(!/^tjd:\/\/event\?/i.test(text) || text.length>8192)throw Error("事件链接格式有误。");
    const p=new URL(text).searchParams,id=p.get("id"),slot=p.get("slot")||"",hash=p.get("hash");
    let row=rows().find(r=>r.id===id);
    if(!row && hash){
      const candidates=rows().filter(r=>r.manifest?.some(m=>m.hash===hash && m.slot===slot));
      if(candidates.length===1)row=candidates[0];
    }
    if(!row)throw Error("库中尚无链接指向的会话，请先导入对应任务。");
    const event={number:Number(p.get("number"))};
    for(const key of ["kind","anchor","recordAnchor","ordinalAnchor","callId"])if(p.has(key))event[key]=p.get(key);
    if(!event.anchor && !event.ordinalAnchor && !event.recordAnchor)throw Error("链接缺少原始事件定位信息。");
    return {session:{id:row.id,slot,leaf:p.get("leaf"),title:title(row),harness:row.source},event};
  }
  async function openStartupLink(){
    if(!firstRender)return;
    firstRender=false;
    setTimeout(()=>search.libraryChanged(),550);
    const uri=await invoke("startup_event").catch(()=>null);if(!uri)return;
    try{
      const {session,event}=parseLink(uri);
      await go(session,event);
    }catch(e){say(e);}
  }
  async function go(d,e,focus){
    if(!d?.id)throw Error("找不到目标会话。");
    if(source()?.id!==d.id && !await open(d.id))throw Error("会话不可用。");
    const now=source();
    if(now?.id!==d.id)return;
    const slot=d.slot||"";
    if(now.slot!==slot || d.leaf && d.leaf!==now.leaf){
      const b=book,s=await load(d.id,slot,d.leaf||null);
      if(book!==b)return;
      const i=b.entries.findIndex(item=>logSlot(item)===slot);
      if(i<0)throw Error("日志中缺少指定的子会话。");
      ++generation;view="trace";mount(b,i,s.trace);
    }
    if(!e){flushReading();return;}
    const target=resolveEvent(typeof e.anchor==="object"?e.anchor:e,trace.events);
    if(!target)throw Error("无法在这份日志中定位原事件。");
    choose(target,{scroll:true,drawer:true});
    $("rows").querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"nearest"});
    focusEvidence(focus);flushReading();
  }
  function focusEvidence(focus){
    if(!focus?.needle)return;
    if(focus.field==="output" && Number.isInteger(focus.version) && selected?.versions?.[focus.version] && focus.version!==versionIndex){
      versionIndex=focus.version;renderInspector();
    }
    const needle=focus.needle,root=$("inspector-body");
    for(const section of root.querySelectorAll(".detail-section")){
      const key=section.querySelector(".section-label span")?.textContent||"";
      if(focus.field==="input" && !key.startsWith("输入") || focus.field==="output" && !section.parentElement.matches(".result-output"))continue;
      const field=section.querySelector("pre,.prose");if(!field)continue;
      section.querySelector("button[data-full]")?.click();
      const text=field.textContent;
      const min=focus.line>1?text.split("\n",focus.line-1).join("\n").length+1:0;
      for(const word of new Set([needle,JSON.stringify(needle).slice(1,-1)])){
        let i=text.indexOf(word,min);
        if(i<0)i=text.indexOf(word);
        if(i<0)continue;
        const marker=el("mark","ws-focus",word);
        field.replaceChildren(text.slice(0,i),marker,text.slice(i+word.length));
        requestAnimationFrame(()=>marker.scrollIntoView({block:"center",inline:"nearest"}));return;
      }
    }
  }
  async function copyLink(s,e){
    await copyText(link(s,e));notice("已复制事件链接，可以粘贴到全局搜索或研究笔记。");
  }
  async function obsidian(name,contents){
    if(!await confirm("请在 Obsidian 已打开的 Vault 中选择 Markdown 文件的保存位置，保存后会在 Obsidian 中打开。"))return false;
    return invoke("save_export",{name,contents,obsidian:true});
  }
  const host={...actions,$,el,button,source,rows,task,load,go,link,parseLink,project,projectOwner,descriptors,annotations,compareTasks,
    sessions:()=>descriptors().filter(d=>!d.slot),readData,writeData,copy:copyText,notice,confirm,obsidian,showLab,
    version:window.trajectoryVersion,changed:async (ids,op)=>{
      if(!["bulkPin","bulkProject"].includes(op))await actions.invalidate(ids);
      await refresh();announceChange();
    }};
  const search=window.initTrajectorySearch(host),io=window.initWorkspaceIO(host);
  const tools=window.initLibraryTools({...host,updateSources:io.updateSources,redact:io.redact});
  const noteKey="workspace.annotations";
  const editor=$("ws-editor"),form=$("ws-note-form");
  let edit=null,noteTurn=0;
  function notesOf(data){
    return (Array.isArray(data)?data:[]).filter(n=>n && Number.isInteger(n.number) && typeof n.anchor==="object" && n.anchor)
      .map(n=>({...n,slot:n.slot||"",leaf:n.leaf||null,note:String(n.note||""),tags:Array.isArray(n.tags)?n.tags.filter(t=>typeof t==="string"):[]}));
  }
  async function annotations(s,all=false){
    if(!s?.id)return [];
    const items=notesOf(await readData(s.id,noteKey));
    if(all)return items;
    return items.filter(n=>n.slot===(s.slot||"") && n.leaf===(s.leaf||null));
  }
  const matchesNote=(s,e)=>n=>n.slot===s.slot && n.leaf===(s.leaf||null) && resolveEvent(n.anchor,[e])===e;
  function entryOf(s,e){
    const excerpt=e.kind==="tool"?e.title:e.kind==="thought"?"思考记录":short(e.text||e.title,200);
    return {number:e.index+1,slot:s.slot||"",leaf:s.leaf??null,anchor:eventReference(e),
      turn:e.turn,excerpt,kind:e.kind,favorite:false,note:"",tags:[],time:Date.now()};
  }
  async function editEvent(s,e,star=false){
    if(!s?.persistent)throw Error("请先将这条会话保存到会话库。");
    const expected=await readData(s.id,noteKey),items=notesOf(expected),find=matchesNote(s,e);
    const old=items.find(find);
    const record={...entryOf(s,e),...old,number:e.index+1};
    const update=async item=>{
      const data=items.filter(n=>!find(n));
      if(item && (item.note || item.favorite || item.tags.length))data.push({...item,time:Date.now()});
      await writeData(s.id,noteKey,data,expected);
      if(view==="notes")await renderNotes();
    };
    if(star){
      await update({...record,favorite:!record.favorite});
      notice(record.favorite?"已取消收藏。":"已收藏事件 #"+record.number+"，可在「标注」查看。");return;
    }
    edit={update,record};$("ws-note-error").textContent="";
    $("ws-editor-title").textContent="标注事件 #"+record.number;
    $("ws-note-event").textContent=short(s.title,60)+" · "+record.excerpt;
    $("ws-star").checked=record.favorite;$("ws-note").value=record.note;
    const choices=[...form.querySelectorAll('[name="mark"]')];
    for(const check of choices)check.checked=record.tags.includes(check.value);
    $("ws-tags").value=record.tags.filter(t=>!choices.some(c=>t===c.value)).join("，");
    $("ws-unmark").hidden=!old;
    editor.showModal();
  }
  async function saveNote(remove){
    if(!edit)return;
    const {update,record}=edit;
    const tags=[...new Set([...form.querySelectorAll('[name="mark"]:checked')].map(c=>c.value)
      .concat($("ws-tags").value.split(/[,，;；]/).map(t=>t.trim()).filter(Boolean)))];
    const note=$("ws-note").value.trim(),favorite=$("ws-star").checked;
    if(!remove && !tags.length && !note && !favorite){$("ws-note-error").textContent="请添加批注、标签或收藏。";return;}
    const controls=[...form.querySelectorAll("button")];for(const b of controls)b.disabled=true;
    try{
      if(remove && !await confirm("删除本条标注及收藏？原始事件会保留。"))return;
      await update(remove?null:{...record,favorite,note,tags});
      editor.close();notice(remove?"已删除标注。":"标注已保存。");
    }catch(e){$("ws-note-error").textContent=e.message;}
    finally{for(const b of controls)b.disabled=false;}
  }
  editor.onclose=()=>{edit=null;form.reset();};
  form.onsubmit=e=>{e.preventDefault();saveNote(false);};
  $("ws-unmark").onclick=()=>saveNote(true);
  async function taskNotes(s){
    const list=task(),ids=new Set(),out=[];
    for(const d of list.length?list:[s]){
      if(ids.has(d.id))continue;
      ids.add(d.id);
      const session=rows().find(r=>r.id===d.id);
      for(const n of await annotations(d,true))
        out.push({s:{...d,title:session?title(session):d.title,slot:n.slot,leaf:n.leaf},n});
    }
    return out;
  }
  const md=text=>String(text??"").replace(/[\\\x60*_{}[\]()<>#+.!|~$]/g,"\\$&").replace(/\r?\n/g,"\n> ");
  async function exportNotes(vault=false){
    const s=source();
    if(!s)return;
    const data=await taskNotes(s);
    if(!data.length){notice("还没有研究标注。右键事件可以收藏或添加批注。");return;}
    const head=task()[0]?.title||s.title;
    const out=["# "+md(head)+" · 研究笔记","",new Date().toISOString().slice(0,10)+"　"+data.length+" 条标注",""];
    for(const {s:d,n} of data){
      out.push("## "+md(d.title)+" · [#"+n.number+"]("+link(d,n)+")"+(n.favorite?" ★":""),"",
        [SOURCES[d.harness],n.slot||"主日志","第 "+n.turn+" 轮",...n.tags].map(md).join(" · "),"");
      if(n.excerpt)out.push("> "+md(n.excerpt),"");
      if(n.note)out.push(md(n.note),"");
    }
    const name=stem(short(head,64))+"-研究笔记.md";
    return (vault?obsidian:host.save)(name,out.join("\n"));
  }
  async function renderNotes(){
    const turn=++noteTurn,s=source(),root=$("notes-view");
    if(!s)return;
    const items=await taskNotes(s);
    if(turn!==noteTurn || view!=="notes" || s.trace!==source()?.trace)return;
    const header=el("div","ws-actions"),search=el("input","ws-text"),tags=el("select");
    search.type="search";search.placeholder="筛选关键词或标签";search.setAttribute("aria-label","搜索标注");
    tags.setAttribute("aria-label","标注类别");
    tags.add(new Option("全部标注",""));tags.add(new Option("仅收藏","★"));
    for(const tag of new Set(items.flatMap(d=>d.n.tags)))tags.add(new Option(tag,tag));
    header.append(el("h2","","任务标注"),search,tags,button("导出 Markdown",()=>exportNotes()),button("在 Obsidian 打开",()=>exportNotes(true)));
    const list=el("div","ws-notes-list");root.replaceChildren(header,list);
    function filter(){
      list.replaceChildren();
      const term=search.value.trim().toLocaleLowerCase(),tag=tags.value;
      for(const {s:d,n} of items){
        if(tag && !(tag==="★"?n.favorite:n.tags.includes(tag)))continue;
        if(term && ![d.title,n.excerpt,n.note,...n.tags].join(" ").toLocaleLowerCase().includes(term))continue;
        const row=el("article","ws-note-card"),bar=el("div","ws-actions");
        bar.append(button((n.favorite?"★ ":"")+"#"+n.number,()=>go(d,n),"ws-link"),
          el("strong","",d.thread||d.title),el("small","","第 "+n.turn+" 轮"));
        for(const tag of n.tags)bar.append(el("span","ws-tag",tag));
        const actions=el("div","ws-actions");
        actions.append(button("编辑",async()=>{
          const loaded=await load(d.id,n.slot,n.leaf);
          const event=resolveEvent(n.anchor,loaded.trace.events);
          if(!event)throw Error("原始事件已变化。");
          return editEvent(loaded,event);
        },"subtle"),button("复制链接",()=>copyLink(d,n),"subtle"));
        row.append(bar,el("p","ws-hint",n.excerpt),el("p","ws-note-text",n.note),actions);list.append(row);
      }
      if(!list.childElementCount)list.append(el("p","ws-empty",items.length?"没有符合筛选条件的标注。":"右键轨迹中的事件即可收藏、批注或标记关键决策。"));
    }
    search.oninput=tags.onchange=filter;filter();
  }
  let labPromise,lab,labSection="experiments",marking=false;
  async function labReady(){
    return labPromise??=import("./lab.js").then(()=>lab=window.initTrajectoryLab({...host,root:$("lab-view"),onSection:v=>{labSection=v;}}))
      .catch(e=>{labPromise=null;throw e;});
  }
  async function showLab(section="experiments"){
    labSection=section;
    if(view!=="lab"){showView("lab",false);flushReading();return;}
    const pane=await labReady();
    if(view==="lab")return pane.show(section);
  }
  async function markLab(s,e){
    marking=true;
    try{
      const pane=await labReady();
      if(source()?.trace!==s.trace)return;
      labSection="experiments";showView("lab",false);await pane.mark(s,e);
    }finally{marking=false;}
  }
  function viewChanged(v){
    if(v==="lab" && !marking)showLab(labSection).catch(say);
    if(v!=="lab")lab?.hide();
    if(v==="notes")renderNotes().catch(say);
    if(v==="task")renderTask().catch(say);
  }
  // A task is a set of explicit thread IDs, never a collection of similarly
  // titled conversations. The wall-clock runtime is a union, not a sum.
  const scope=el("select","ws-scope");
  scope.id="metrics-scope";scope.setAttribute("aria-label","统计范围");
  scope.add(new Option("当前线程","thread"));scope.add(new Option("整个任务","task"));
  $("metrics").before(scope);
  let statsGeneration=0,taskGeneration=0,statsDelay,lastMetricSource,preferredScope=null,rollup=null;
  function currentStats(doc){
    return {events:doc.events.length,tools:doc.events.filter(e=>e.kind==="tool" && e.invoked).length,
      turns:doc.groups.filter(g=>g.n>0).length,span:doc.span,runtime:doc.runtime,
      usage:doc.tokenThread?doc.tokenThread.usage:doc.usage};
  }
  async function familyDetails(family){
    const key=JSON.stringify(family.map(d=>[d.id,d.slot,d.leaf,rows().find(r=>r.id===d.id)?.manifest,rows().find(r=>r.id===d.id)?.spawnTask]));
    if(rollup?.key===key)return rollup.job;
    const job=Promise.resolve().then(async()=>{
      const members=[];
      for(const d of family){
        if(rollup?.key!==key)break;
        try{members.push({d,meta:(await search.ensure(d)).meta});}
        catch(e){members.push({d,error:e.message});}
      }
      return {members,...taskStatistics(members)};
    });
    rollup={key,job};
    return job;
  }
  async function compareTasks(sessions){
    const tasks=[],seen=new Set();
    for(const s of sessions){
      const family=task({id:s.id});
      if(!family.length)throw Error("有会话已经移除，请重新选择对比会话。");
      const key=JSON.stringify(family.map(d=>[d.id,d.slot]).sort());
      if(seen.has(key))continue;
      seen.add(key);
      const members=[];
      for(const d of family){
        if(d.id===s.id && d.slot===s.slot)d.leaf=s.leaf;
        try{members.push({d,meta:(await search.ensure(d)).meta});}
        catch(e){members.push({d,error:e.message});}
      }
      const stats=taskStatistics(members);
      tasks.push({title:family[0].title,harness:family[0].harness,threads:family.length,
        ...stats,errors:members.filter(m=>m.error).map(m=>m.error)});
    }
    return tasks;
  }
  function displayStats(value,all){
    const metrics=$("metrics");metrics.replaceChildren();
    const fields=[["轮次",nfmt(value.turns)],["事件",nfmt(value.events)],["工具调用",nfmt(value.tools)],["记录跨度",interval(value.span)],
      ["运行时长",runtimeValue(value.runtime),all?"各线程活动区间取并集。重叠的时间只计算一次。"+(value.runtime.partial?" 部分时间缺少可用的起止记录。":""):runtimeNote(value.runtime,trace.unfinishedTurns)],
      [all?(value.tokenPartial?"已知 Tokens":"任务 Tokens"):trace.tree?"分支 Tokens":"线程 Tokens",nfmt(value.usage?.total),
        all?"同一线程只计一次，计入子代理。":"仅统计当前线程或当前分支。"]];
    for(const [label,amount,hint] of fields){
      const cell=el("div","metric"),dl=el("dl");
      if(hint)cell.title=hint;
      dl.append(el("dt","",label),el("dd","",amount));cell.append(dl);metrics.append(cell);
    }
    metrics.dataset.scope=all?"task":"thread";
    metrics.removeAttribute("aria-busy");
  }
  function updateMetrics(force=false){
    const s=source();if(!s)return;
    const family=task(),hasFamily=family.length>1 || trace.tokenNodes?.length>1;
    scope.hidden=!hasFamily;
    if(lastMetricSource!==s.id){lastMetricSource=s.id;preferredScope=null;}
    scope.value=hasFamily?preferredScope || (family[0]?.id===s.id && !s.slot?"task":"thread"):"thread";
    const token=++statsGeneration;
    clearTimeout(statsDelay);
    displayStats(currentStats(s.trace),false);
    if(scope.value==="thread")return;
    const metrics=$("metrics");
    metrics.dataset.scope="loading";metrics.setAttribute("aria-busy","true");
    for(const dd of metrics.querySelectorAll("dd"))dd.textContent="…";
    const tokenCell=metrics.querySelector(".metric:last-child");
    tokenCell.querySelector("dt").textContent="任务 Tokens";
    if(s.trace.tokenNodes?.length>1)tokenCell.querySelector("dd").textContent=nfmt(s.trace.usage?.total);
    const loadStats=async()=>{
      if(token!==statsGeneration || s.trace!==source()?.trace)return;
      const stats=await familyDetails(family);
      if(token!==statsGeneration || s.trace!==source()?.trace)return;
      if(!stats.events && trace.events.length){
        displayStats(currentStats(s.trace),false);scope.value="thread";
        notice("任务统计暂不可用 · "+(stats.members[0]?.error||"请重试"),"error");
      }else displayStats(stats,true);
    };
    if(force || rollup)loadStats().catch(say);
    else statsDelay=setTimeout(()=>loadStats().catch(say),320);
  }
  scope.onchange=()=>{preferredScope=scope.value;updateMetrics(true);};
  function threadLabel(d){return d.thread && d.thread!=="/root"?d.thread.replace(/^\/root\//,""):d.title;}
  async function citeTask(){
    const owner=source(),refs=[],{chat}=await loadAnalysis();
    for(const item of task())refs.push(window.TjDAnalysisContext.makeRef({...item,title:threadLabel(item)},"session"));
    if(source()?.trace===owner.trace)await chat.attachReferences(owner,refs);
  }
  async function renderTask(){
    const s=source(),family=task(),turn=++taskGeneration,panel=$("task-view");
    if(!s)return;
    if(!family.length){panel.replaceChildren(el("p","ws-empty","保存会话后可查看协作分析。"));return;}
    panel.replaceChildren(el("p","ws-empty","正在整理各线程的活动区间…"));
    const stats=await familyDetails(family);
    if(view!=="task" || turn!==taskGeneration || source()?.trace!==s.trace)return;
    const {members,min,span}=stats;
    const head=el("div","ws-actions"),lanes=el("div","ws-lanes");
    head.append(el("h2","","协作时间轴"),el("small","",members.length+" 个线程"),
      button("搜索任务",()=>search.open("","task")),button("引用整个任务",citeTask),button("导出任务",tools.exportTask));
    panel.replaceChildren(head);
    if(stats.incomplete)panel.append(el("p","ws-warning","存在缺失或无法读取的子日志。事件和运行时间仅统计可读取部分，Token 仅汇总已知记录。"));
    panel.append(el("p","ws-hint","共同起点 "+(min!=null?dateTime(min):"未记录")+" · 活动区间合并后 "+runtimeValue(stats.runtime)+" · 并行时间只计一次。点击轨道或下方事件可查看原文。"));
    const legend=el("div","ws-legend");
    for(const [kind,name] of [["assign","分配与启动"],["wait","等待与唤醒"],["return","结果与末次回复"],["work","活动区间"]])
      legend.append(el("span","ws-legend-"+kind,name));
    panel.append(legend);
    const axis=el("div","ws-axis");
    for(let i=0;i<=4;i++)axis.append(el("span","",span==null?"—":interval(i*span/4)));
    lanes.append(axis);
    const signals=[];
    const left=t=>Math.min(100,Math.max(0,(t-min)*100/Math.max(1,span||0)));
    const laneId=(d,i)=>d.thread&&d.thread!=="/root"?threadLabel(d):i===0?"主会话":threadLabel(d);
    for(const [i,{d,meta,error:msg}] of members.entries()){
      const line=el("div","ws-lane"),label=button(laneId(d,i),()=>go(d),"ws-link");
      label.title=d.title;
      const track=el("div","ws-track");
      line.append(label,track);lanes.append(line);
      if(!meta){track.append(el("span","ws-warning",msg));continue;}
      if(!meta.lanes.length)track.append(el("span","ws-hint","无时间记录"));
      for(const [a,b] of meta.runtime.ranges || []){
        const bar=el("i","ws-range");bar.style.left=left(a)+"%";bar.style.width=(left(b)-left(a))+"%";track.append(bar);
      }
      for(const point of meta.lanes){
        const bar=button("",()=>go(d,point),"ws-point ws-kind-"+point.kind);
        bar.tabIndex=-1;
        bar.style.left="min("+left(point.start)+"%, calc(100% - 3px))";bar.style.width=Math.max(.22,left(point.end)-left(point.start))+"%";
        bar.title="事件 #"+(point.index+1)+" · "+interval(point.start-min)+" · 此区间 "+point.count+" 个事件";
        bar.setAttribute("aria-label",bar.title);track.append(bar);
      }
      for(const event of meta.signals){
        signals.push({d,event,label:laneId(d,i)});
        if(event.time==null || event.action==="通信")continue;
        const marker=button("",()=>go(d,event),"ws-signal");
        marker.dataset.action=event.action;marker.style.left=left(event.time)+"%";
        marker.title=event.action+" · #"+(event.index+1)+" · "+event.label;marker.setAttribute("aria-label",marker.title);
        track.append(marker);
      }
      const details=el("div","ws-lane-detail");
      for(const [name,value] of [["事件",nfmt(meta.events)],["工具",nfmt(meta.tools)],["运行",runtimeValue(meta.runtime)],["Tokens",nfmt(meta.usage?.total)]])
        details.append(el("span","",name+" "+value));
      lanes.append(details);
    }
    panel.append(lanes);
    signals.sort((a,b)=>(a.event.time??Infinity)-(b.event.time??Infinity));
    const bar=el("div","ws-actions"),filter=el("select"),list=el("div","ws-log");
    filter.setAttribute("aria-label","筛选协作事件");
    if(signals.some(v=>v.event.action!=="通信"))filter.add(new Option("关键节点","key"));
    filter.add(new Option("所有类型（含通信）",""));
    for(const key of new Set(signals.map(v=>v.event.action)))filter.add(new Option(key,key));
    const counter=el("small");
    bar.append(el("h3","","分配、等待与返回"),filter,counter);
    panel.append(bar,list);
    function show(limit=60){
      list.replaceChildren();
      const included=signals.filter(v=>filter.value==="key"?v.event.action!=="通信":!filter.value||v.event.action===filter.value);
      counter.textContent="已筛选 "+included.length+" / "+signals.length+" 条";
      for(const {d,event,label} of included.slice(0,limit)){
        const row=button("",()=>go(d,event),"ws-signal-row");
        row.append(el("time","",event.time!=null?interval(event.time-min):"—"),el("span","ws-tag",event.action),
          el("strong","",label),el("span","",event.label),el("span","ws-link","#"+(event.index+1)));
        list.append(row);
      }
      if(included.length>limit)list.append(button("显示更多",()=>show(limit+60),"subtle"));
      if(!included.length)list.append(el("p","ws-empty","当前日志未记录可识别的代理协作事件。"));
    }
    filter.onchange=()=>show();show();
  }
  $("workspace-manage").onclick=()=>tools.open();
  $("save-task").onclick=()=>{menu(false);tools.exportTask();};
  $("save-redacted").onclick=()=>{menu(false);io.redact();};
  $("save-notes").onclick=()=>{menu(false);exportNotes().catch(say);};
  document.addEventListener("keydown",ev=>{
    if(ev.defaultPrevented || ev.isComposing || !ev.ctrlKey || ev.altKey || document.querySelector("dialog[open]"))return;
    const key=ev.key.toLowerCase();
    if(key==="k"){ev.preventDefault();search.open();}
    if(key==="w" && selectedId){ev.preventDefault();closeTab(selectedId);}
    if(key==="tab" && tabs.length){
      ev.preventDefault();const i=tabs.indexOf(selectedId);
      open(tabs[(i+(ev.shiftKey?-1:1)+tabs.length)%tabs.length]);
    }
  },true);
  function mounted(){
    if(!source()){
      ++statsGeneration;++taskGeneration;++noteTurn;
      clearTimeout(statsDelay);rollup=null;lab?.refresh();
      $("task-view").replaceChildren();$("notes-view").replaceChildren();
      return;
    }
    updateMetrics();select(source().id);
  }
  async function invalidate(ids){
    rollup=null;
    for(const id of ids)hints.delete(id);
    if(ids.includes(source()?.id))lab?.refresh();
    await search.invalidate(ids);
  }
  return {select,mounted,ready:openStartupLink,renderProjects,project,changeProject:groupProject,
    search,tools,task,go,showLab,editEvent,markLab,link,copyLink,focusEvidence,citeTask,viewChanged,
    invalidate,updateMetrics,annotations,exportNotes,closeTab,parse:search.parse,parseRows:search.parseRows,spawnTasks:search.spawnTasks,...io};
};

function taskStatistics(members){
  const stats={turns:0,events:0,tools:0,tokenPartial:false,incomplete:false};
  const times=[],spans=[],usage=new Map(),embedded=new Map();
  let partial=false,estimated=false,measured=false,unplaced=0;
  for(const {d,meta} of members){
    if(!meta){partial=true;stats.incomplete=true;stats.tokenPartial=true;continue;}
    for(const k of ["turns","events","tools"])stats[k]+=meta[k];
    if(meta.min!=null)times.push(meta.min);
    if(meta.max!=null)times.push(meta.max);
    if(meta.usage)usage.set(d.native,meta.usage);else stats.tokenPartial=true;
    for(const n of meta.tokens||[])if(!embedded.has(n.id) || n.usage)embedded.set(n.id,n.usage);
    const runtime=meta.runtime;
    partial ||= runtime.partial || runtime.ms==null;
    estimated ||= runtime.estimated;
    if(runtime.ms==null)continue;
    measured=true;
    let own=0;
    for(const range of runtime.ranges||[]){spans.push(range);own+=range[1]-range[0];}
    if(own<runtime.ms){unplaced=Math.max(unplaced,runtime.ms);if(members.length>1)partial=true;}
  }
  for(const [id,u] of embedded)if(!usage.has(id)){
    if(u)usage.set(id,u);else stats.tokenPartial=true;
    if(!members.some(v=>v.d.native===id))stats.incomplete=true;
  }
  stats.usage=sumTokenUsage([...usage.values()]);
  stats.min=times.length?Math.min(...times):null;
  stats.span=times.length>1?Math.max(...times)-stats.min:null;
  const ranges=mergedRanges(spans);
  const total=Math.max(unplaced,ranges.reduce((sum,[a,b])=>sum+b-a,0));
  stats.runtime={ranges,ms:measured?total:null,partial:partial||stats.incomplete,estimated};
  return stats;
}
