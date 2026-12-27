"use strict";
window.trajectoryDesktop = (() => {
  const $ = id => document.getElementById(id);
  const providers = [["dsh","DSH"],["claude","Claude Code"],["codex","Codex"],["pi","Pi"],["antigravity","Antigravity"]];
  const collapsed = new Set(), collapsedSearch = new Set();
  let callbacks, rows = [], activeId = null, menuRow = null, renameRow = null, anchor = null;
  const visibilityKey="trajectory-sidebar-visible",foldsKey="trajectory-sidebar-folds",widthKey="trajectory-sidebar-width";
  let introObserver,introQueue=Promise.resolve(),analysisChat,analysisCatalog="",workspace;
  function savePreference(key,value) {
    try{localStorage.setItem(key,JSON.stringify(value));}catch{}
  }
  function readPreference(key) {
    try{return JSON.parse(localStorage.getItem(key));}catch{return null;}
  }

  async function invoke(name, args) {
    try { return await window.__TAURI__.core.invoke(name,args); }
    catch(error) { throw new Error(error?.message || String(error)); }
  }
  const operation = async (op, fields={}) => {
    if(op==="recycle"){
      for(const id of fields.ids){
        const saved=await operation("readAnalysisChat",{id});
        if(saved?.data || analysisChat){
          const chat=analysisChat || (await loadAnalysis()).chat;
          await chat.settleForRecycle(id);
        }
      }
    }
    return invoke("library_operation",{operation:{op,...fields}});
  };
  function unpack(record) {
    return record && {...record,logs:record.logs.map(({text,...log})=>({...log,blob:new Blob([text])}))};
  }
  const mutations=new Set();
  let failedMutations=0;
  function track(job){
    mutations.add(job);
    job.then(value=>{mutations.delete(job);if(value===false)failedMutations++;},()=>{mutations.delete(job);failedMutations++;});
    return job;
  }
  async function waitForMutations(){
    let saved=true;
    while(mutations.size){
      const settled=await Promise.allSettled([...mutations]);
      if(settled.some(r=>r.status==="rejected" || r.value===false))saved=false;
    }
    return saved;
  }
  let bookmarkWrites=Promise.resolve();
  // Entries share the source bytes, parsed rows and most recent branch. Only
  // reuse them after SQLite confirms the manifest in the same read transaction.
  const recentReads=new Map(),MiB=1024*1024;
  function readerBudget(){
    const memory=navigator.deviceMemory || 8,heap=performance.memory;
    const normal=memory<=2?64:memory<=4?144:320;
    if(!heap)return normal*MiB;
    const fraction=heap.usedJSHeapSize/heap.jsHeapSizeLimit;
    return Math.min(normal*MiB,Math.floor(heap.jsHeapSizeLimit/(fraction>.76?48:fraction>.55?24:10)));
  }
  function trimReaders(){
    let total=0;
    for(const item of recentReads.values())total+=item.size;
    const budget=readerBudget();
    while(recentReads.size>6 || total>budget){
      const oldest=recentReads.keys().next().value;
      total-=recentReads.get(oldest).size;recentReads.delete(oldest);
    }
  }
  const utf8=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
  async function openReader(id) {
    const prior=recentReads.get(id);
    const buffer=await invoke("open_reader",{id,knownManifest:prior?.manifest ?? null,lazy:true});
    if(!buffer.byteLength){recentReads.delete(id);return null;}
    const end=buffer.byteLength-4,start=end-new DataView(buffer).getUint32(end,true);
    const {summary,logs,unchanged}=JSON.parse(utf8.decode(new Uint8Array(buffer,start,end-start)));
    let record=prior?.record;
    if(!unchanged){
      let offset=0;
      record={id,logs:logs.map(([meta,length,deferred])=>{
        if(length===null){
          const fetchBytes=async()=>new Uint8Array(await invoke("read_log_slot",{id,slot:meta.slot||"",hash:meta.hash}));
          return {...meta,deferred,fetchBytes,read:async()=>utf8.decode(await fetchBytes())};
        }
        const bytes=new Uint8Array(buffer,offset,length);offset+=length;
        return {...meta,bytes,read:()=>utf8.decode(bytes)};
      })};
    }
    const size=unchanged?prior.size:logs.reduce((sum,[,length,deferred])=>sum+(length??deferred??0),0);
    recentReads.delete(id);
    if(size<=readerBudget() && summary.manifest){
      recentReads.set(id,{manifest:summary.manifest,record,size});
      trimReaders();
    }
    return {summary,record};
  }
  const storage = {
    list:()=>operation("list"),
    family:identity=>operation("family",{identity}),
    body:async (id,rootOnly=false)=>unpack(await operation("body",{id,rootOnly})),
    open:openReader,
    remove:id=>track((async()=>{
      if(!await flushWorkspace())throw Error("请先保存阅读位置和侧聊。");
      await operation("recycle",{ids:[id]});
      await invalidate([id]);
    })()),
    bookmark(id,bookmark) {
      const write=bookmarkWrites.then(()=>operation("bookmark",{id,bookmark}));
      bookmarkWrites=write.catch(()=>{});
      return write;
    },
    async commit(identity,family,summary,logs) {
      const packed=logs && await Promise.all(logs.map(async({blob,...meta})=>({
        ...meta,text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await blob.arrayBuffer())
      })));
      const expected=family.map(({id,revision})=>({id,revision}));
      return operation("commit",{identity,expected,summary:summary||null,logs:packed||null});
    }
  };
  async function flushWorkspace(){
    const saved=await callbacks.beforeClose();
    if(saved===false || await analysisChat?.flush()===false)return false;
    await bookmarkWrites;
    return true;
  }
  async function invalidate(ids,removed=true){
    for(const id of ids)recentReads.delete(id);
    if(removed)analysisChat?.invalidate(ids);
    else analysisChat?.libraryChanged();
    await workspace?.invalidate(ids);
  }
  function element(tag,style,text) {
    const el=document.createElement(tag);
    if(style)el.className=style;
    if(text!=null)el.textContent=text;
    return el;
  }
  function closeMenu(restore=false) {
    $("conversation-menu").hidden=true;
    if(restore && anchor?.isConnected)anchor.focus();
    menuRow=null;anchor=null;
  }
  function setLibraryOpen(open,focus=false) {
    const panel=$("desktop-sidebar"),toggle=$("library-toggle");
    panel.dataset.compact=String(!open);
    toggle.setAttribute("aria-expanded",String(open));
    toggle.title=open?"隐藏侧边栏":"显示侧边栏";
    toggle.setAttribute("aria-label",toggle.title);
    if(!open)closeMenu();
    if(focus)(open?$("library-search"):toggle).focus({preventScroll:true});
  }
  function changeLibraryOpen(open) {
    setLibraryOpen(open,true);
    savePreference(visibilityKey,open);
    render();
  }
  function initSidebarResize(){
    const panel=$("desktop-sidebar"),handle=$("sidebar-resizer"),style=document.body.style;
    const min=parseFloat(getComputedStyle(panel).getPropertyValue("--sidebar-min")),max=()=>Math.min(480,Math.round(innerWidth*.42));
    const preferred=readPreference(widthKey);
    if(Number.isFinite(preferred) && preferred>min && preferred<=480)style.setProperty("--preferred-sidebar-width",preferred+"px");
    const width=()=>Math.round(panel.getBoundingClientRect().width);
    const preferredWidth=()=>style.getPropertyValue("--preferred-sidebar-width");
    function showExpanded(open){
      if((panel.dataset.compact==="false")===open)return;
      setLibraryOpen(open);
      render();
    }
    function resize(value){
      const next=Math.max(min,Math.min(max(),Math.round(value)));
      if(next>min)style.setProperty("--preferred-sidebar-width",next+"px");
      showExpanded(next>min);
      return next;
    }
    function commitWidth(value,previous){
      const next=resize(value);
      if(next>min)savePreference(widthKey,next);
      else style.setProperty("--preferred-sidebar-width",previous);
      savePreference(visibilityKey,next>min);
    }
    function updateRange(){
      handle.setAttribute("aria-valuemin",min);
      handle.setAttribute("aria-valuemax",max());
      handle.setAttribute("aria-valuenow",width());
    }
    new ResizeObserver(updateRange).observe(panel);
    window.addEventListener("resize",updateRange);
    let drag=null;
    handle.onpointerdown=ev=>{
      if(drag || ev.button!==0 || !ev.isPrimary)return;
      drag={id:ev.pointerId,x:ev.clientX,width:width(),preferred:preferredWidth(),open:panel.dataset.compact==="false"};
      ev.preventDefault();handle.focus({preventScroll:true});handle.setPointerCapture(ev.pointerId);
      document.body.classList.add("sidebar-resizing");
    };
    handle.onpointermove=ev=>{
      if(drag?.id!==ev.pointerId)return;
      resize(drag.width+ev.clientX-drag.x);
    };
    function finish(ev,commit){
      if(drag?.id!==ev.pointerId)return;
      const delta=ev.clientX-drag.x;
      if(commit && delta)commitWidth(drag.width+delta,drag.preferred);
      else{
        style.setProperty("--preferred-sidebar-width",drag.preferred);
        showExpanded(drag.open);
      }
      drag=null;document.body.classList.remove("sidebar-resizing");
      if(handle.hasPointerCapture(ev.pointerId))handle.releasePointerCapture(ev.pointerId);
    }
    handle.onpointerup=ev=>finish(ev,true);
    handle.onpointercancel=handle.onlostpointercapture=ev=>finish(ev,false);
    handle.onkeydown=ev=>{
      const target={ArrowLeft:width()-16,ArrowRight:width()+16,Home:min,End:max()}[ev.key];
      if(typeof target!=="number")return;
      ev.preventDefault();ev.stopPropagation();commitWidth(target,preferredWidth());
    };
  }
  function showMenu(button,row) {
    closeMenu();menuRow=row;anchor=button;
    const menu=$("conversation-menu"),rect=button.getBoundingClientRect();
    $("pin-item").textContent=row.pinned?"取消置顶":"置顶";
    menu.hidden=false;
    menu.style.top=Math.max(4,Math.min(rect.bottom+2,innerHeight-menu.offsetHeight-6))+"px";
    menu.style.left=Math.max(4,Math.min(rect.right-menu.offsetWidth,innerWidth-menu.offsetWidth-6))+"px";
    $("rename-item").focus();
  }
  function rowElement(row,nested) {
    const label=callbacks.title(row);
    const path=nested && row.tokenThread?.label;
    const agent=typeof path==="string" && path.split("/").filter(Boolean).at(-1);
    const item=element("div","session-line");
    item.dataset.id=row.id;
    const open=element("button","session-open");open.type="button";open.title=label;
    open.setAttribute("aria-label","打开 "+label);
    if(row.pinned){const pin=element("span","pin-mark","★");pin.setAttribute("aria-label","已置顶");open.append(pin);}
    const intro=element("span","session-intro");
    const caption=agent && !row.customTitle && label==="子代理任务 · "+path?agent:label;
    open.append(element("span","session-name",caption),intro);
    showOpening(open,label,agent?(row.customTitle || agent):row.opening);
    if($("desktop-sidebar").dataset.compact==="true" && row.opening==null)introObserver.observe(item);
    open.onclick=()=>callbacks.open(row.id);
    const more=element("button","session-more","···");more.type="button";
    more.setAttribute("aria-label","管理 "+label);more.setAttribute("aria-haspopup","menu");
    more.onclick=()=>showMenu(more,row);
    item.append(open,more);return item;
  }
  function showOpening(button,label,opening){
    button.querySelector(".session-intro").textContent=opening || label;
    const compact=$("desktop-sidebar").dataset.compact==="true";
    button.title=compact && opening && opening!==label?label+"\n"+opening:label;
    if(compact && opening)button.setAttribute("aria-description",opening);
    else button.removeAttribute("aria-description");
  }
  // Older libraries have only titles. Read one visible legacy row at a time.
  function loadVisibleOpenings(entries){
    for(const {target,isIntersecting} of entries){
      if(!isIntersecting)continue;
      introObserver.unobserve(target);
      introQueue=introQueue.then(async()=>{
        if(!target.isConnected || $("desktop-sidebar").dataset.compact!=="true")return;
        const row=rows.find(r=>r.id===target.dataset.id);
        if(!row || row.opening!=null)return;
        const opening=await callbacks.readOpening(row);
        if(opening==null)return;
        row.opening=opening;
        if(target.isConnected)showOpening(target.querySelector(".session-open"),callbacks.title(row),opening);
      }).catch(()=>{}); // The title stays usable if a legacy log is unavailable.
    }
  }
  function select(id) {
    const reveal=id && id!==activeId;
    activeId=id;
    workspace?.select(id);
    for(const el of $("harness-groups").querySelectorAll(".session-line")){
      const current=el.dataset.id===id;
      el.classList.toggle("active",current);
      const open=el.querySelector(".session-open");
      if(current)open.setAttribute("aria-current","page");else open.removeAttribute("aria-current");
      if(current && reveal){
        const project=el.closest(".project-rows");
        if(project?.hidden)project.previousElementSibling.click();
        for(let group=el.closest(".thread-children");group;group=group.parentElement.closest(".thread-children")){
          if(group.hidden)group.previousElementSibling.querySelector(".thread-fold").click();
        }
      }
    }
  }
  function render(nextRows=rows,id=activeId) {
    if(nextRows!==rows){
      const catalog=JSON.stringify(nextRows.map(row=>[row.id,callbacks.title(row),row.manifest]));
      if(catalog!==analysisCatalog){
        analysisCatalog=catalog;
        analysisChat?.libraryChanged();
      }
    }
    rows=nextRows;
    const empty=rows.length===0,home=$("library-empty");
    home.hidden=false;
    home.querySelector("h2").textContent=empty?"还没有保存的对话":"会话库";
    home.querySelector("p").textContent=empty?"从左下角导入对话，也可以将日志文件拖到这里。":"已保存 "+rows.length+" 条对话";
    $("choose-conversation").hidden=empty;
    closeMenu();
    const compact=$("desktop-sidebar").dataset.compact==="true";
    const search=compact?"":$("library-search").value.trim().toLocaleLowerCase();
    introObserver.disconnect();
    const groups=$("harness-groups"),fragment=document.createDocumentFragment();
    const focused=document.activeElement;
    const focusedGroup=groups.contains(focused)?focused.closest(".harness-group")?.dataset.source:null;
    const focusedRow=focusedGroup && focused.closest(".session-line")?.dataset.id;
    const scroll=groups.scrollTop;
    let matches=0,subagents=0;
    for(const [source,label] of providers){
      const all=rows.filter(row=>row.source===source);
      all.sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned) || b.updated-a.updated || callbacks.title(a).localeCompare(callbacks.title(b)));
      const group=element("section","harness-group");group.dataset.source=source;
      const heading=element("button","harness-heading");
      heading.type="button";heading.title=label;heading.setAttribute("aria-label",label+"，"+all.length+" 个对话");
      const folds=search?collapsedSearch:collapsed,expanded=!folds.has(source);
      heading.setAttribute("aria-expanded",String(expanded));heading.setAttribute("aria-controls","group-"+source);
      heading.append(callbacks.providerMark(source),element("span","harness-label",label),element("span","harness-caret","›"));
      heading.onclick=()=>{
        if(folds.has(source))folds.delete(source);else folds.add(source);
        items.hidden=folds.has(source);
        heading.setAttribute("aria-expanded",String(!items.hidden));
        if(!search)savePreference(foldsKey,[...folds]);
      };
      const items=element("div","session-items");items.id="group-"+source;items.hidden=!expanded;
      const tree=workspace?workspace.renderProjects(items,all,rowElement,search,compact):callbacks.renderThreads(items,all,rowElement,search);
      matches+=tree.matches;subagents+=tree.subagents;
      if(tree.subagents)heading.setAttribute("aria-label",label+"，"+(all.length-tree.subagents)+" 个主对话，"+tree.subagents+" 个子代理");
      group.append(heading,items);fragment.append(group);
    }
    if(subagents)home.querySelector("p").textContent="已保存 "+(rows.length-subagents)+" 条主对话、"+subagents+" 个子代理";
    groups.replaceChildren(fragment);select(id);groups.scrollTop=scroll;
    if(focusedGroup){
      const section=groups.querySelector('[data-source="'+CSS.escape(focusedGroup)+'"]');
      const row=focusedRow && section?.querySelector('[data-id="'+CSS.escape(focusedRow)+'"]');
      const button=focused.classList.contains("thread-fold")?document.getElementById(focused.id):
        row && row.querySelector(focused.classList.contains("session-more")?".session-more":".session-open");
      (button || section?.querySelector(".harness-heading"))?.focus({preventScroll:true});
    }
    $("no-library-match").hidden=!search || !!matches;
  }
  async function organize(op,fields) {
    try {
      const changed=await track(operation(op,fields));await callbacks.refresh();
      if(!changed)callbacks.error("这条对话已从会话库移除。");
      return changed;
    }catch(error){callbacks.error("保存失败 · "+error.message);return false;}
  }
  function initHarnessPicker() {
    const dialog=$("harness-picker"),list=$("picker-groups"),search=$("picker-search");
    const status=$("picker-status"),submit=$("picker-import");
    const antigravityClients=new Map([["antigravity","桌面端 App"],["antigravity-ide","IDE"],["antigravity-cli","CLI"]]);
    const dates=new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
    let groups=[],selected=null,reading=false;
    const query=()=>search.value.trim().toLocaleLowerCase();
    function clearSelection(){selected=null;submit.disabled=true;status.textContent="";}
    function renderProject(state,path,items){
      const block=element("details","picker-project");
      block.open=Boolean(query()) || !state.content.childElementCount;
      const heading=element("summary");
      heading.append(element("span","project-name",path.split(/[\\/]/).filter(Boolean).at(-1) || path),
        element("span","project-count",items.length));
      block.append(heading);
      if(path!==heading.firstChild.textContent)block.append(element("p","project-path",path));
      for(const item of items){
        const row=element("label","picker-thread"),radio=element("input");
        radio.type="radio";radio.name="picker-thread";radio.value=item.id;
        const title=element("span","picker-thread-title",item.title || item.id);
        title.title=item.title || item.id;
        const meta=[item.client,item.forkedFrom && "分叉",item.archived && "已归档",
          Number.isFinite(item.updatedAt) && item.updatedAt>0 && dates.format(item.updatedAt)].filter(Boolean);
        row.append(radio,title);
        if(meta.length)row.append(element("small","picker-thread-meta",meta.join(" · ")));
        radio.onchange=()=>{
          selected={state,item};submit.disabled=false;
          status.textContent="已选择 "+[state.label,item.client,item.title || item.id].filter(Boolean).join(" · ");
        };
        block.append(row);
      }
      return block;
    }
    function renderState(state){
      const {content}=state;
      content.replaceChildren();
      if(state.error){
        content.append(element("p","picker-note",state.error));
        const retry=element("button","btn secondary","重新读取");
        retry.type="button";retry.onclick=()=>loadState(state);
        content.append(retry);return;
      }
      if(!state.rows){content.append(element("p","picker-note","正在读取…"));return;}
      const needle=query(),terms=needle.split(/\s+/).filter(Boolean),projects=new Map();
      for(const item of state.rows){
        if(terms.length){
          const searchable=[state.label,item.client,item.title,item.project,item.id].join(" ").toLocaleLowerCase();
          if(!terms.every(term=>searchable.includes(term)))continue;
        }
        const path=item.project || "未关联项目";
        if(!projects.has(path))projects.set(path,[]);
        projects.get(path).push(item);
      }
      for(const [path,items] of projects)content.append(renderProject(state,path,items));
      if(!projects.size)content.append(element("p","picker-note",needle?"没有匹配的项目或对话。":"本机未找到对话。"));
    }
    async function loadState(state){
      if(state.loading || state.rows)return;
      state.loading=true;state.error="";renderState(state);
      try{
        const rows=await invoke("list_harness_threads",{provider:state.key});
        if(!dialog.open || !groups.includes(state))return;
        state.rows=state.key==="antigravity" ? rows.map(item=>({...item,client:antigravityClients.get(item.id.split("/",1)[0])})) : rows;
        state.count.textContent=String(rows.length);
      }catch(error){state.error=error.message;}
      finally{
        state.loading=false;
        if(dialog.open && groups.includes(state))renderState(state);
      }
    }
    function expand(state,open){
      state.heading.setAttribute("aria-expanded",String(open));state.content.hidden=!open;
      if(open && !state.rows && !state.error)loadState(state);
      if(!open && selected?.state===state){
        const radio=state.content.querySelector("input:checked");if(radio)radio.checked=false;
        clearSelection();
      }
    }
    function openPicker(provider){
      search.value="";search.disabled=false;reading=false;list.inert=false;clearSelection();
      list.replaceChildren();
      groups=providers.map(([key,label])=>{
        const section=element("section","picker-harness"),heading=element("button","harness-heading");
        section.dataset.provider=key;
        const count=element("span","harness-count"),content=element("div","picker-contents");
        content.id="picker-projects-"+key;content.hidden=true;
        heading.type="button";heading.setAttribute("aria-controls",content.id);heading.setAttribute("aria-expanded","false");
        heading.setAttribute("aria-label",label);
        heading.append(callbacks.providerMark(key),element("span","",label),count,element("span","harness-caret","›"));
        section.append(heading,content);list.append(section);
        const state={key,label,heading,count,content,rows:null,error:"",loading:false,opened:false};
        heading.onclick=()=>{const open=content.hidden;if(!query())state.opened=open;expand(state,open);};
        return state;
      });
      dialog.showModal();search.focus();
      if(provider)groups.find(state=>state.key===provider)?.heading.click();
    }
    search.oninput=()=>{
      clearSelection();
      for(const state of groups){
        if(state.rows)renderState(state);
        expand(state,Boolean(query()) || state.opened);
      }
    };
    $("sidebar-harness").onclick=()=>openPicker();
    $("picker-cancel").onclick=()=>dialog.close();
    async function importSelected(){
      if(!selected || reading)return;
      const choice=selected;
      reading=true;list.inert=true;search.disabled=true;submit.disabled=true;
      status.textContent="正在读取选中的对话…";
      try{
        const record=await invoke("read_harness_thread",{provider:choice.state.key,id:choice.item.id});
        if(!dialog.open || selected!==choice)return;
        dialog.close();
        return callbacks.importHarness({...record,title:record.title || choice.item.title,project:choice.item.project,
          sourceHint:{provider:choice.state.key,id:choice.item.id,updatedAt:choice.item.updatedAt}});
      }catch(error){
        if(!dialog.open || selected!==choice)return;
        submit.disabled=false;status.textContent="导入失败 · "+error.message;return false;
      }finally{if(selected===choice){reading=false;list.inert=false;search.disabled=false;}}
    }
    submit.onclick=()=>track(importSelected());
    dialog.addEventListener("close",()=>{
      if(!dialog.open){groups=[];selected=null;list.replaceChildren();}
    });
    return openPicker;
  }
  async function attachAt(session,kind,item,options){
    const {chat}=await loadAnalysis(),current=callbacks.analysisSource();
    if(current?.id===session.id && current.trace===session.trace)
      return chat.attachReference(session,window.TjDAnalysisContext.makeRef(session,kind,item,options));
  }
  function renameConversation(row){
    closeMenu();renameRow=row;
    const input=$("conversation-title-input");input.value=callbacks.title(row);
    $("rename-dialog").showModal();input.focus();input.select();
  }
  function initWindowControls(appWindow,closeWindow) {
    const maximize=$("window-maximize");
    const controls=maximize.parentElement,drag=$("window-drag-region"),theme=$("toolbar-theme-slot");
    const modalFrame=element("div","modal-window-chrome");
    const dialogs=[];
    // A modal dialog makes its siblings inert. Keep the same caption controls in the active top layer.
    const modalChanges=new MutationObserver(records=>{
      for(const {target} of records){
        if(target.tagName!=="DIALOG")continue;
        const index=dialogs.indexOf(target);
        if(index!==-1)dialogs.splice(index,1);
        if(target.matches(":modal"))dialogs.push(target);
      }
      const top=dialogs.at(-1);
      if(top){
        if(top!==modalFrame.parentElement){top.append(modalFrame);modalFrame.append(drag,controls);}
      }else if(modalFrame.parentElement){
        theme.before(drag);theme.after(controls);modalFrame.remove();
      }
    });
    modalChanges.observe(document.body,{subtree:true,attributes:true,attributeFilter:["open"]});
    controls.addEventListener("mousedown",event=>{if(event.button===0)event.preventDefault();});
    const report=error=>callbacks.error("窗口操作失败 · "+String(error));
    let frame=0;
    function refreshMaximized(){
      if(frame)return;
      frame=requestAnimationFrame(async()=>{
        frame=0;
        try{
          const maximized=await appWindow.isMaximized();
          const label=maximized?"还原窗口":"最大化窗口";
          maximize.dataset.maximized=String(maximized);
          maximize.title=label;maximize.setAttribute("aria-label",label);
        }catch(error){report(error);}
      });
    }
    $("window-minimize").onclick=()=>appWindow.minimize().catch(report);
    maximize.onclick=()=>appWindow.toggleMaximize().then(refreshMaximized,report);
    $("window-close").onclick=closeWindow;
    appWindow.onResized(refreshMaximized).then(refreshMaximized,report);
  }
  let analysisReady;
  function loadAnalysis(){
    return analysisReady ??= Promise.all(["analysis-context","analysis-settings","analysis-desktop","analysis"]
      .map(name=>import("./"+name+".js")))
      .then(()=>initAnalysis(callbacks)).catch(error=>{analysisReady=null;throw error;});
  }
  function initAnalysis(actions){
    const settings=window.initTrajectoryAnalysisSettings({invoke});
    const chatRevision=new Map();
    analysisChat=window.initTrajectoryAnalysis({
      source:actions.analysisSource,listSessions:actions.analysisSessions,loadSession:actions.readAnalysisSession,
      openReference:actions.openAnalysisReference,settings:()=>settings.get(),openSettings:()=>settings.open(),invoke,
      async loadChat(id){
        const saved=await operation("readAnalysisChat",{id});
        chatRevision.set(id,saved?.revision ?? 0);
        return saved?.data ?? null;
      },
      async saveChat(id,data){
        const revision=await track(operation("saveAnalysisChat",{id,revision:chatRevision.get(id) ?? 0,data}));
        if(revision!==null)chatRevision.set(id,revision);
      },
    });
    settings.subscribe(()=>analysisChat.settingsChanged());
    return {settings,chat:analysisChat};
  }
  function init(actions) {
    callbacks=actions;
    document.querySelector(".pickers").append($("reader-export"));
    $("toolbar-theme-slot").append($("theme"));
    const folded=readPreference(foldsKey);
    if(Array.isArray(folded))for(const [source] of providers)if(folded.includes(source))collapsed.add(source);
    introObserver=new IntersectionObserver(loadVisibleOpenings,{root:$("harness-groups")});
    setLibraryOpen(readPreference(visibilityKey)!==false);
    initSidebarResize();
    $("empty-add").hidden=true;
    const choose=element("button","btn secondary","选择对话");
    choose.type="button"; choose.id="choose-conversation";
    choose.onclick=()=>changeLibraryOpen(true);
    $("library-empty").querySelector("h2").tabIndex=-1;
    $("library-empty").append(choose);
    const openPicker=initHarnessPicker();
    $("library-toggle").onclick=()=>changeLibraryOpen($("desktop-sidebar").dataset.compact==="true");
    $("analysis-settings-toggle").onclick=()=>loadAnalysis().then(({settings})=>settings.open()).catch(e=>actions.error(e.message));
    $("analysis-chat-toggle").onclick=()=>loadAnalysis().then(({chat})=>chat.toggle()).catch(e=>actions.error(e.message));
    workspace=window.initTrajectoryWorkspace({...actions,invoke,operation,track,loadAnalysis,openPicker,render,organize,flush:flushWorkspace,
      rows:()=>rows,invalidate,readPreference,savePreference,save:(name,contents)=>invoke("save_export",{name,contents})});
    initDesktopContextMenu({...actions,workspace,attachAt,openPicker,closeRowMenu:closeMenu,managedRow:()=>anchor?.closest(".session-line"),rename:renameConversation,
      row:id=>rows.find(row=>row.id===id),pin:row=>organize("pin",{id:row.id,pinned:!row.pinned})});
    const appWindow=window.__TAURI__?.window.getCurrentWindow();
    if(appWindow){
      const prompt=$("close-save-dialog");
      let closing=false;
      async function finishClose(){
        if(closing)return;
        closing=true;
        const beforeFailures=failedMutations;
        try{
          const [positionSaved,chatSaved,changesSaved]=await Promise.all([callbacks.beforeClose(),analysisChat?.flush().catch(()=>false),waitForMutations()]);
          await bookmarkWrites;
          const finished=await waitForMutations();
          if(positionSaved!==false && chatSaved!==false && changesSaved && finished && failedMutations===beforeFailures){await appWindow.destroy();return;}
          const retry=positionSaved===false || chatSaved===false;
          $("close-save-title").textContent=positionSaved===false?"阅读位置未保存":chatSaved===false?"侧边聊天未保存":"更改未保存";
          $("close-save-message").textContent=retry?"可以重试保存，再关闭窗口。":"可以返回会话库重试刚才的操作，或直接退出。";
          $("stay-open").textContent=retry?"继续阅读":"返回会话库";
          $("retry-close").hidden=!retry;
          if(!prompt.open)prompt.showModal();
        }catch(error){callbacks.error("关闭失败 · "+error);if(!prompt.open)prompt.showModal();}
        finally{closing=false;}
      }
      initWindowControls(appWindow,finishClose);
      appWindow.onCloseRequested(event=>{event.preventDefault();return finishClose();})
        .catch(error=>callbacks.error("窗口关闭事件未连接 · "+error));
      $("retry-close").onclick=()=>{prompt.close();finishClose();};
      $("discard-position").onclick=()=>appWindow.destroy().catch(error=>callbacks.error(String(error)));
      $("stay-open").onclick=()=>{prompt.close();if($("retry-close").hidden)actions.home();};
    }
    $("sidebar-home").onclick=actions.home;
    $("sidebar-add").onclick=()=>$("files").click();
    $("library-search").oninput=()=>{collapsedSearch.clear();render();};
    $("rename-item").onclick=()=>renameConversation(menuRow);
    $("cancel-rename").onclick=()=>$("rename-dialog").close();
    $("rename-dialog").addEventListener("close",()=>{renameRow=null;});
    $("rename-form").onsubmit=async event=>{
      event.preventDefault();const id=renameRow?.id,input=$("conversation-title-input"),title=input.value.trim();
      if(!title){input.setCustomValidity("请输入对话标题。");input.reportValidity();return;}
      if(id && await organize("rename",{id,title}))$("rename-dialog").close();
    };
    $("conversation-title-input").oninput=e=>e.target.setCustomValidity("");
    $("pin-item").onclick=()=>{const row=menuRow;closeMenu();organize("pin",{id:row.id,pinned:!row.pinned});};
    $("delete-item").onclick=()=>{const row=menuRow;closeMenu();callbacks.remove(row);};
    document.addEventListener("pointerdown",e=>{
      if(!e.target.closest("#conversation-menu,.session-more"))closeMenu();
    });
    document.addEventListener("keydown",e=>{
      if(e.key==="Escape" && !$("conversation-menu").hidden && !document.querySelector("dialog[open]")){
        e.preventDefault();closeMenu(true);
      }
      if(e.target.closest("#conversation-menu") && ["ArrowDown","ArrowUp"].includes(e.key)){
        e.preventDefault();const buttons=[...$("conversation-menu").querySelectorAll("button")];
        buttons[(buttons.indexOf(document.activeElement)+(e.key==="ArrowUp"?2:1))%3].focus();
      }
    });
    window.addEventListener("resize",()=>closeMenu());
    render();
  }
  return {storage,init,render,select,get workspace(){return workspace;},shareTemplate:()=>invoke("share_template"),track,
    analysisChanged:()=>{trimReaders();analysisChat?.refresh();workspace?.mounted();},
    save:(name,contents)=>invoke("save_export",{name,contents})};
})();
