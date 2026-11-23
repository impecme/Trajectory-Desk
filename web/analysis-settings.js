"use strict";

window.initTrajectoryAnalysisSettings = function ({invoke}) {
  const $ = id => document.getElementById(id);
  const providers = {
    codex: {label:"Codex",help:"优先使用 Codex 桌面版自带的运行时，沿用本机登录。"},
    claude: {label:"Claude Code",help:"使用本机 Claude Code 的登录和模型配置。"},
    dsh: {label:"DSH",help:"使用 DSH headless，启动 Trajectory Desk 的环境需配置 DEEPSEEK_API_KEY。"},
    pi: {label:"Pi",help:"使用本机 Pi 的认证和模型配置。"},
    "antigravity-desktop": {label:"Antigravity 桌面端 · 联动",help:"桌面端通过 Sidecar 接收问题，会把对话显示在 Antigravity 中。如需只在 TjD 管理历史，可选择 Codex、Claude Code 或其他本地运行时。"},
    antigravity: {label:"Antigravity CLI",help:"使用独立的 agy 命令行。要使用已经登录的桌面 App，请选「Antigravity 桌面端」。"},
    api: {label:"OpenAI 兼容 API",help:"支持 Chat Completions 接口。远程服务使用 HTTPS，本机服务可使用 HTTP。"}
  };
  const ids = Object.keys(providers);
  const storageKey = "trajectory-analysis-settings-v1";
  const defaultEndpoint = "https://api.openai.com/v1";
  const views = ["auto","summary","detail"];
  const dialog = $("analysis-settings-dialog");
  const form = $("tjd-settings-form");
  const provider = $("tjd-setting-provider"), model = $("tjd-setting-model");
  const endpoint = $("tjd-setting-endpoint"), key = $("tjd-setting-key");
  const view = $("tjd-setting-view"), excerpts = $("tjd-setting-excerpts"), instructions = $("tjd-setting-instructions");
  const status = $("tjd-settings-status");
  const delivery = $("tjd-setting-delivery");
  const tabs = [...dialog.querySelectorAll('[role="tab"]')];
  const listeners = new Set();
  let detected = new Set(), checking = false, detectionError = false, hasDetected = false;
  let apiKey = "", draft, draftKey = "";
  const desktop="antigravity-desktop";
  let connection=null,connectionError="",connectionVersion=0,changingConnection=false;

  function validEndpoint(value) {
    if (!value || value.length > 2048 || /[?#\\\s]/.test(value)) return false;
    try {
      const url = new URL(value);
      if (!/^https?:\/\//i.test(value) || url.username || url.password || !url.hostname) return false;
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      const loopback = host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
      return url.protocol === "https:" || (url.protocol === "http:" && loopback);
    } catch {return false;}
  }
  function validModel(name, id) {
    return typeof name === "string" && name.length <= 240 &&
      !/[\x00-\x1f\x7f]/.test(name) && (id === "api" || !name.startsWith("-"));
  }
  function load() {
    let saved;
    try {saved = JSON.parse(localStorage.getItem(storageKey));} catch {}
    const models = {};
    for (const id of ids) {
      const name = saved?.models?.[id];
      if (validModel(name, id)) models[id] = name.trim();
    }
    return {
      provider:ids.includes(saved?.provider) ? saved.provider : null,
      desktopLinked:saved?.desktopLinked === true,
      models, efforts:saved?.efforts && typeof saved.efforts === "object" && !Array.isArray(saved.efforts) ? saved.efforts : {},
      endpoint:typeof saved?.endpoint === "string" && validEndpoint(saved.endpoint) ? saved.endpoint : defaultEndpoint,
      view:views.includes(saved?.view) ? saved.view : "auto",
      delivery:saved?.delivery === "inline" ? "inline" : "auto",
      toolExcerpts:saved?.toolExcerpts === true,
      instructions:typeof saved?.instructions === "string" ? saved.instructions.slice(0,4000) : ""
    };
  }
  let prefs = load();
  function choice() {
    return prefs.provider || ids.find(id => detected.has(id)) || (hasDetected ? "api" : "codex");
  }
  function get() {
    const id = choice(), modelId = prefs.models[id] || "";
    return {
      provider:id, label:providers[id].label, model:modelId, endpoint:prefs.endpoint, delivery:prefs.delivery,
      effort:prefs.efforts[effortKey(id,modelId)] || "",
      apiKey:id === "api" ? apiKey : "", view:prefs.view, toolExcerpts:prefs.toolExcerpts,
      instructions:prefs.instructions,
      desktopLinked:prefs.desktopLinked,
      available:id===desktop?Boolean(prefs.desktopLinked && detected.has(id) && connection?.enabled):
        id === "api" ? Boolean(modelId) : detected.has(id)
    };
  }
  function notify() {for (const listener of listeners) listener(get());}
  function effortKey(id,name){return JSON.stringify([id,name]);}
  const catalogs=new Map(), pending=new Map();
  let apiCatalog=null;
  const custom="\u0001custom";
  function clonePrefs(){return {...prefs,models:{...prefs.models},efforts:{...prefs.efforts}};}
  function write(next){
    try{localStorage.setItem(storageKey,JSON.stringify(next));}
    catch{throw Error("无法保存设置，请检查本机存储后重试。");}
    prefs=next;
  }
  function makePicker({list,field,levels,levelLine,hint,reload,customLine,modelLabel,modelHelp,state,id,connection:getCredentials}){
    let generation=0, catalog=null, selectingCustom=false;
    function render(){
      const current=state();if(!current)return;
      const service=id(),name=field.value.trim(), rows=catalog?.models || [];
      modelLabel.textContent=service===desktop?"新桌面对话模型":"模型";
      modelHelp.hidden=service!==desktop;
      list.replaceChildren(new Option(service==="api"?"选择模型":service===desktop?"使用桌面端默认模型":"使用 Harness 默认模型",""));
      for(const row of rows)list.add(new Option(row.label,row.id));
      const showCustom=selectingCustom || Boolean(name && !rows.some(m=>m.id===name));
      list.add(new Option("填写自定义 ID…",custom));
      list.value=showCustom?custom:name;
      if(customLine)customLine.hidden=!showCustom;
      const selected=rows.find(m=>m.id===name);
      const choices=selected?.efforts || [];
      const defaultLevel=selected?.defaultEffort ? "模型默认 · "+selected.defaultEffort : "使用模型默认值";
      levels.replaceChildren(new Option(defaultLevel,""),...choices.map(v=>new Option(v,v)));
      levelLine.hidden=choices.length===0;
      levels.value=choices.includes(current.efforts[effortKey(service,name)])?current.efforts[effortKey(service,name)]:"";
    }
    function active(g,service){return generation===g && state() && id()===service;}
    async function load(force=false){
      const g=++generation,service=id();
      const {endpoint,apiKey}=getCredentials();
      catalog=service==="api"?(apiCatalog?.endpoint===endpoint && apiCatalog.key===apiKey?apiCatalog.data:null):catalogs.get(service);
      render();
      hint.textContent=catalog?catalog.source+" · "+catalog.models.length+" 个模型":"";
      reload.disabled=false;
      if(service==="api"){
        if(!force){if(!catalog)hint.textContent="可从此 API 获取模型。";return;}
        if(!validEndpoint(endpoint)){hint.textContent="请先填写有效的 API 地址。";return;}
      }else if(!detected.has(service) && !force){
        hint.textContent=hasDetected?(service===desktop?"未检测到 Antigravity 桌面端。":"未检测到 CLI，可填写模型 ID。"):"正在检测本机运行时…";return;
      }
      if(catalog && !force)return;
      hint.textContent="正在读取模型…";reload.disabled=true;
      try{
        let call=service!=="api" && pending.get(service);
        if(!call){
          call=invoke("list_analysis_models",{provider:service,endpoint:service==="api"?endpoint:null,apiKey:service==="api"?apiKey:null});
          if(service!=="api")pending.set(service,call);
        }
        const result=await call;
        if(!active(g,service))return;
        if(!Array.isArray(result?.models))throw Error("此服务未返回模型列表。");
        if(service==="api")apiCatalog={endpoint,key:apiKey,data:result};else catalogs.set(service,result);
        catalog=result;render();
        hint.textContent=result.source+" · "+result.models.length+" 个模型";
      }catch(error){
        if(active(g,service))hint.textContent=error?.message || String(error);
      }finally{if(service!=="api")pending.delete(service);if(active(g,service))reload.disabled=false;}
    }
    field.oninput=()=>{state().models[id()]=field.value;selectingCustom=true;render();};
    list.onchange=()=>{
      if(list.value===custom){selectingCustom=true;render();field.focus();return;}
      selectingCustom=false;field.value=list.value;state().models[id()]=field.value;render();
    };
    levels.onchange=()=>{
      const k=effortKey(id(),field.value.trim());
      if(levels.value)state().efforts[k]=levels.value;else delete state().efforts[k];
    };
    reload.onclick=()=>load(true);
    return {
      show(){
        selectingCustom=false;field.value=state().models[id()] || "";
        return load();
      },
      reload:()=>load(),cancel:()=>{++generation;catalog=null;}
    };
  }
  const mainPicker=makePicker({list:$("tjd-model-list"),field:model,levels:$("tjd-setting-effort"),levelLine:$("tjd-effort-field"),
    modelLabel:$("tjd-model-list-label"),modelHelp:$("tjd-model-help"),
    hint:$("tjd-model-source"),reload:$("tjd-fetch-models"),state:()=>draft,id:()=>provider.value,
    connection:()=>({endpoint:endpoint.value.trim(),apiKey:draftKey.trim()})});
  const quick=$("tjd-quick-models"), qProvider=$("tjd-quick-provider"), qModel=$("tjd-quick-model");
  let quickDraft=null;
  const quickPicker=makePicker({list:$("tjd-quick-list"),field:qModel,levels:$("tjd-quick-effort"),levelLine:$("tjd-quick-effort-field"),
    modelLabel:$("tjd-quick-model-label"),modelHelp:$("tjd-quick-model-help"),
    hint:$("tjd-quick-source"),reload:$("tjd-quick-fetch"),customLine:$("tjd-quick-custom"),
    state:()=>quickDraft,id:()=>qProvider.value,connection:()=>({endpoint:prefs.endpoint,apiKey})});
  function displayConnection(){
    const button=$("tjd-desktop-enable"),off=$("tjd-desktop-disable");
    button.hidden=Boolean(connection?.enabled);button.disabled=changingConnection || !connection;
    off.hidden=!connection?.enabled;off.disabled=changingConnection;
    $("tjd-desktop-state").textContent=connectionError || (!connection?"正在读取连接状态…":
      connection.enabled?"已启用桌面连接。":"桌面连接尚未启用。");
  }
  async function readConnection(){
    if(changingConnection)return;
    const version=++connectionVersion;
    try{
      const state=await invoke("get_antigravity_desktop_connection");
      if(version!==connectionVersion)return;
      connection=state;connectionError="";
    }catch(error){if(version!==connectionVersion)return;connectionError=String(error?.message || error);}
    displayConnection();notify();
  }
  async function configureConnection(enabled){
    if(changingConnection)return;
    changingConnection=true;++connectionVersion;displayConnection();
    try{
      connection=await invoke("configure_antigravity_desktop_connection",{enabled});
      connectionError="";
    }catch(error){connectionError=String(error?.message || error);}
    finally{changingConnection=false;displayConnection();notify();}
  }
  $("tjd-desktop-enable").onclick=()=>configureConnection(true);
  $("tjd-desktop-disable").onclick=()=>configureConnection(false);
  function availability() {
    const id = provider.value, found = detected.has(id);
    $("tjd-detect").disabled = checking;
    const indicator = $("tjd-runtime-status");
    const runtime=id===desktop?"Antigravity 桌面 App":"本机运行时";
    indicator.textContent = checking ? "正在检测"+runtime+"…" : detectionError ? "检测失败，可重试" : (found?"已检测到":"未检测到")+runtime;
    indicator.dataset.ready = String(found && !checking && !detectionError);
  }
  async function detect() {
    if (checking) return;
    checking = true;
    availability();
    try {
      const results = await invoke("list_analysis_harnesses");
      detected = new Set(results.filter(item => item.available).map(item => item.id));
      detectionError = false;
    } catch {detectionError = true;}
    finally {
      checking = false;
      hasDetected = true;
      if (dialog.open && draft) showProvider(draft.provider || choice());
      else availability();
      if(quickDraft)void quickPicker.reload();
      if(choice()===desktop && !(dialog.open && draft?.provider===desktop))void readConnection();
      notify();
    }
  }
  function switchTab(tab) {
    for (const item of tabs) {
      const selected = item === tab;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
      $(item.getAttribute("aria-controls")).hidden = !selected;
    }
  }
  function showProvider(id) {
    provider.value = id;
    const isApi = id === "api";
    $("tjd-provider-help").textContent = providers[id].help + (id===desktop ? "" : "侧聊历史保存在 TjD，可在输入框下方切换权限。");
    $("tjd-runtime").hidden = isApi;
    $("tjd-endpoint-field").hidden = !isApi;
    $("tjd-key-field").hidden = !isApi;
    $("tjd-desktop-connection").hidden=id!==desktop;
    if(id===desktop){displayConnection();void readConnection();}
    $("tjd-model-label").textContent = isApi ? "模型 ID" : "模型 ID（可选）";
    model.placeholder = isApi ? "填写服务支持的模型 ID" : id===desktop?"使用桌面端默认模型":"使用 Harness 默认模型";
    void mainPicker.show();
    availability();
  }
  function open() {
    if (dialog.open) return;
    draft = clonePrefs();
    draftKey = apiKey;
    $("tjd-desktop-linked").checked=draft.desktopLinked;
    status.textContent = "";
    view.value = draft.view;
    delivery.value = draft.delivery;
    excerpts.checked = draft.toolExcerpts;
    instructions.value = draft.instructions;
    endpoint.value = draft.endpoint;
    key.value = draftKey;
    showProvider(choice());
    switchTab(tabs[0]);
    dialog.showModal();
    tabs[0].focus();
    if (!hasDetected || detectionError) void detect();
  }
  function problem(control, message) {
    switchTab(tabs[0]);
    status.textContent = message;
    control.focus();
  }
  function save(event) {
    event.preventDefault();
    const id = provider.value;
    draft.models[id] = model.value;
    for (const entry of ids) {
      if (!(entry in draft.models)) continue;
      const name = draft.models[entry].trim();
      if (!validModel(name, entry)) {
        draft.provider = entry;
        showProvider(entry);
        return problem(model,"请输入有效的模型 ID。");
      }
      draft.models[entry] = name;
    }
    const url = endpoint.value.trim();
    if (!validEndpoint(url)) {
      draft.provider = "api";
      showProvider("api");
      return problem(endpoint,"请输入有效的 API 地址。请移除地址中的凭据、查询参数和片段。");
    }
    if (id === "api" && !draft.models.api) return problem(model,"请填写 API 模型 ID。");
    draft.provider = id;
    draft.view = view.value;
    draft.desktopLinked=$("tjd-desktop-linked").checked;
    draft.delivery = delivery.value;
    draft.toolExcerpts = excerpts.checked;
    draft.instructions = instructions.value.trim();
    draft.endpoint = url;
    try {write(draft);}catch(error){status.textContent=error.message;return;}
    apiKey = draftKey.trim();
    dialog.close();
    notify();
  }
  for (const id of ids) {
    provider.add(new Option(providers[id].label,id));
    qProvider.add(new Option(providers[id].label,id));
  }
  const quickButton=$("analysis-chat-settings");
  quickButton.onclick=()=>{
    if(quick.matches(":popover-open")){quick.hidePopover();return;}
    quickDraft=clonePrefs();qProvider.value=choice();
    quick.showPopover();
    const anchor=quickButton.getBoundingClientRect();
    quick.style.right=Math.max(8,document.documentElement.clientWidth-anchor.right)+"px";
    quick.style.bottom=Math.min(innerHeight/2,Math.max(8,innerHeight-anchor.top+5))+"px";
    quickButton.setAttribute("aria-expanded","true");void quickPicker.show();qProvider.focus();
  };
  quick.addEventListener("toggle",()=>{
    if(!quick.matches(":popover-open")){quickDraft=null;quickPicker.cancel();quickButton.setAttribute("aria-expanded","false");}
  });
  qProvider.onchange=()=>{quickDraft.provider=qProvider.value;if(qProvider.value===desktop)void readConnection();void quickPicker.show();};
  $("tjd-quick-cancel").onclick=()=>quick.hidePopover();
  $("tjd-quick-settings").onclick=()=>{const service=qProvider.value;quick.hidePopover();open();draft.provider=service;showProvider(service);};
  $("tjd-quick-apply").onclick=()=>{
    const id=qProvider.value,name=qModel.value.trim();
    if(!validModel(name,id) || (id==="api" && !name)){ $("tjd-quick-source").textContent="请选择或填写模型 ID。";return;}
    quickDraft.provider=id;quickDraft.models[id]=name;
    try{write(quickDraft);}catch(error){$("tjd-quick-source").textContent=error.message;return;}
    quick.hidePopover();notify();quickButton.focus();
  };
  for (const [index, tab] of tabs.entries()) {
    tab.onclick = () => switchTab(tab);
    tab.onkeydown = event => {
      let next;
      if (["ArrowDown","ArrowRight"].includes(event.key)) next = tabs[(index + 1) % tabs.length];
      if (["ArrowUp","ArrowLeft"].includes(event.key)) next = tabs[(index + tabs.length - 1) % tabs.length];
      if (event.key === "Home") next = tabs[0];
      if (event.key === "End") next = tabs.at(-1);
      if (!next) return;
      event.preventDefault(); switchTab(next); next.focus();
    };
  }
  provider.onchange = () => {
    status.textContent = "";
    draft.provider = provider.value;
    showProvider(provider.value);
  };
  endpoint.oninput = () => {key.value = ""; draftKey = "";apiCatalog=null;void mainPicker.show();};
  key.oninput = () => {draftKey = key.value;apiCatalog=null;void mainPicker.show();};
  $("tjd-detect").onclick = detect;
  $("tjd-settings-close").onclick = $("tjd-settings-cancel").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (apiCatalog && (apiCatalog.key!==apiKey || apiCatalog.endpoint!==prefs.endpoint)) apiCatalog=null;
    key.value="";draftKey="";draft=null;mainPicker.cancel();
  });
  form.onsubmit = save;
  void detect();
  return {
    get, open,
    subscribe(listener) {listeners.add(listener);return () => listeners.delete(listener);}
  };
};
