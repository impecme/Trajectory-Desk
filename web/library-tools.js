"use strict";

window.initLibraryTools = function (host) {
  const dialog = document.createElement("dialog");
  dialog.id = "library-tools";
  dialog.setAttribute("aria-labelledby","lt-heading");
  dialog.innerHTML = `
    <div class="lt-heading">
      <h2 id="lt-heading">会话库管理</h2>
      <button class="lt-close" id="lt-close" type="button" aria-label="关闭会话库管理">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13"/></svg>
      </button>
    </div>
    <div id="lt-main">
      <nav class="lt-tabs" aria-label="管理功能">
        <button data-section="manage">批量管理</button>
        <button data-section="trash">回收站</button>
        <button data-section="backup">备份与导入</button>
        <button data-section="updates">检查更新</button>
      </nav>
      <section id="lt-collection" hidden>
        <div class="lt-filters">
          <input id="lt-query" type="search" placeholder="搜索标题、项目或会话编号" aria-label="搜索会话">
          <select id="lt-project-filter" aria-label="按项目筛选"></select>
          <select id="lt-source-filter" aria-label="按来源筛选"></select>
        </div>
        <div class="lt-selection">
          <label><input id="lt-all" type="checkbox"><span id="lt-total"></span></label>
          <span id="lt-selected" aria-live="polite"></span>
          <button id="lt-clear" class="lt-link">清除选择</button>
          <button id="lt-empty-trash" class="lt-link lt-danger" hidden>清空回收站</button>
        </div>
        <div id="lt-rows" aria-label="会话列表"></div>
        <div id="lt-manage" class="lt-actions">
          <button id="lt-project" class="btn secondary" data-selected>设置项目</button>
          <button id="lt-pin" class="btn secondary" data-selected>置顶</button>
          <button id="lt-unpin" class="btn secondary" data-selected>取消置顶</button>
          <button id="lt-sync" class="btn secondary" data-selected>从来源更新</button>
          <button id="lt-recycle" class="btn secondary lt-danger lt-end" data-selected>移入回收站</button>
        </div>
        <form id="lt-project-edit" class="lt-actions" hidden>
          <input id="lt-project-name" list="lt-projects" maxlength="280" placeholder="输入项目名或选择已有项目" aria-label="项目名" required>
          <datalist id="lt-projects"></datalist>
          <button id="lt-project-save" class="btn primary" type="submit" data-selected>应用</button>
          <button id="lt-project-reset" class="btn secondary" type="button" data-selected>恢复自动分组</button>
          <button id="lt-project-cancel" class="btn secondary" type="button">取消</button>
        </form>
        <div id="lt-trash" class="lt-actions" hidden>
          <span class="lt-muted">回收站中的会话会一直保留，直到你手动删除。</span>
          <button id="lt-restore" class="btn primary lt-end" data-selected>还原</button>
          <button id="lt-purge" class="btn secondary lt-danger" data-selected>永久删除</button>
        </div>
      </section>
      <section id="lt-backup" class="lt-scroll" hidden>
        <div class="lt-option">
          <div><h3>完整备份会话库</h3><p>保留全部会话、原始日志、子代理、分组、书签、笔记、分析聊天和回收站。应用设置、API 密钥配置和本机文件绑定除外。</p></div>
          <button id="lt-backup-save" class="btn primary">创建备份</button>
        </div>
        <div class="lt-option">
          <div><h3>导出当前任务</h3><p id="lt-current"></p></div>
          <button id="lt-task-save" class="btn secondary">导出任务</button>
        </div>
        <div class="lt-option">
          <div><h3>导入任务或恢复备份</h3><p>合并 .tjd 文件，跳过相同记录，冲突时另存副本。待处理的模型请求和文件授权不会恢复。</p></div>
          <button id="lt-import" class="btn secondary">选择归档文件</button>
        </div>
        <div class="lt-warning">归档未经加密或脱敏，原始记录可能含有私人信息和凭据。请妥善保管，仅导入可信文件。</div>
      </section>
      <section id="lt-updates" class="lt-scroll" hidden>
        <div class="lt-option">
          <div><h3>Trajectory Desk <span id="lt-version"></span></h3>
            <p>点击后向 GitHub 查询公开的最新正式版。不会上传会话，也不会自动下载或安装。</p></div>
          <button id="lt-check" class="btn primary">检查更新</button>
        </div>
        <div class="lt-address">
          <input id="lt-url" readonly aria-label="GitHub 发布页" value="https://github.com/impecme/Trajectory-Desk/releases/latest">
          <button id="lt-copy" class="btn secondary">复制发布页链接</button>
        </div>
        <div id="lt-release" hidden>
          <h3 id="lt-latest"></h3><p id="lt-published"></p>
          <div id="lt-changelog"></div>
        </div>
        <div class="lt-option">
          <div><h3>本版更新 · 1.1.0</h3>
            <p>会话按项目分组，可用标签页切换。按 Ctrl+K 搜索当前线程、整个任务或全部会话。</p>
            <p>协作页展示主线程和子代理的交接。实验页支持里程碑、会话对比、代码演进和 Markdown 报告。</p>
            <p>选中原文可以添加引用或批注。完整任务可以迁移，删除的会话可以从回收站还原，分享前可预览脱敏效果。</p>
          </div>
        </div>
      </section>
    </div>
    <div id="lt-status" role="status" aria-live="polite"></div>`;
  document.body.append(dialog);
  const $ = id => dialog.querySelector("#lt-"+id);
  const tabs = [...dialog.querySelectorAll("[data-section]")];
  const selected = new Set();
  const labels = {codex:"Codex",claude:"Claude Code",dsh:"DSH",pi:"Pi",antigravity:"Antigravity"};
  const project = row => host.project(row) || "未分组";
  const source = row => labels[row.source] || row.source || "其他";
  const options = values => [...new Set(values)].sort((a,b)=>a.localeCompare(b,"zh-CN")).map(text=>new Option(text,text));
  const date = time => Number.isFinite(new Date(time).getTime()) ?
    new Date(time).toLocaleString("zh-CN",{month:"short",day:"numeric",year:"numeric",hour:"2-digit",minute:"2-digit"}) : "";
  let section = "manage", busy = false, rows = [], matches = [];
  $("version").textContent = "v"+host.version;

  function message(text, error=false) {
    $("status").textContent = text;
    $("status").classList.toggle("lt-danger",error);
    if (text && !dialog.open) (error ? host.error : host.notice)(text);
  }
  async function run(label, job) {
    if (busy) return;
    busy = true;
    dialog.setAttribute("aria-busy","true");
    $("main").inert = true;
    $("close").disabled = true;
    if (dialog.open) message(label);
    try {
      const result = await job();
      message(result || "");
      return result;
    } catch (error) {
      message(String(error?.message || error),true);
    } finally {
      busy = false;
      dialog.setAttribute("aria-busy","false");
      $("main").inert = false;
      $("close").disabled = false;
    }
  }
  async function flush() {
    if (await host.flush() === false) throw Error("还有更改未能保存，请先处理后重试。");
  }
  function showProject(show) {
    $("project-edit").hidden = !show;
    $("manage").hidden = show || section !== "manage";
    if (show) {
      const names = [...new Set(rows.filter(row=>selected.has(row.id)).map(row=>row.customProject || ""))];
      $("project-name").value = names.length === 1 ? names[0] : "";
      $("project-name").focus();
      $("project-name").select();
    }
  }
  function selection() {
    let count = 0;
    for (const row of matches) if (selected.has(row.id)) count++;
    $("all").disabled = !matches.length;
    $("all").checked = !!matches.length && count === matches.length;
    $("all").indeterminate = !!count && count !== matches.length;
    $("total").textContent = "全选匹配的 "+matches.length+" 条";
    $("selected").textContent = "已选 "+selected.size+" 条"+(selected.size>count?"（含筛选外 "+(selected.size-count)+" 条）":"");
    $("clear").hidden = !selected.size;
    for (const button of dialog.querySelectorAll("[data-selected]")) button.disabled = !selected.size;
    for (const input of $("rows").querySelectorAll("input")) input.checked = selected.has(input.value);
    if (!selected.size) showProject(false);
  }
  function span(text, className) {
    const node = document.createElement("span");
    node.className = className;
    node.textContent = text;
    node.title = text;
    return node;
  }
  function page(start) {
    const list = $("rows"), fragment = document.createDocumentFragment();
    const end = Math.min(start+100,matches.length);
    for (const row of matches.slice(start,end)) {
      const label = document.createElement("label"), input = document.createElement("input");
      input.type = "checkbox"; input.value = row.id; input.checked = selected.has(row.id);
      input.setAttribute("aria-label",host.title(row));
      input.onchange = () => {
        if (input.checked) selected.add(row.id); else selected.delete(row.id);
        selection();
      };
      const name = document.createElement("div");
      name.append(span((row.pinned?"置顶 · ":"")+host.title(row),"lt-name"),
        span([source(row), row.taskParent ? "子代理" : "",project(row)].filter(Boolean).join("  ·  "),"lt-detail"));
      const time = section === "trash" ? row.deletedAt : row.updated;
      label.append(input,name,span(time ? (section === "trash"?"移入于 ":"")+date(time) : "","lt-time"));
      fragment.append(label);
    }
    if (end < matches.length) {
      const more = document.createElement("button");
      more.className = "lt-more lt-link"; more.textContent = "显示更多（剩余 "+(matches.length-end)+" 条）";
      more.onclick = () => { more.remove();page(end); };
      fragment.append(more);
    }
    if (!end) fragment.append(span(rows.length ? "没有符合筛选条件的会话" :
      section === "trash" ? "回收站为空" : "暂无已保存的会话","lt-blank"));
    list.append(fragment);
  }
  function filter() {
    const terms = $("query").value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const wanted = $("project-filter").value, harness = $("source-filter").value;
    matches = rows.filter(row=>{
      if ((wanted && project(row)!==wanted) || (harness && source(row)!==harness)) return false;
      if (!terms.length) return true;
      const text = [host.title(row),project(row),source(row),row.id,row.identity].join(" ").toLocaleLowerCase();
      return terms.every(term=>text.includes(term));
    });
    $("rows").replaceChildren();$("rows").scrollTop = 0;
    page(0);selection();
  }
  async function refresh(keep=false) {
    selected.clear();
    rows = section === "trash" ? await host.operation("trash") : [...host.rows()].sort((a,b)=>
      Number(!!b.pinned)-Number(!!a.pinned) || (b.updated || 0)-(a.updated || 0));
    $("empty-trash").hidden = section !== "trash" || !rows.length;
    for (const [name, title, field] of [["project-filter","全部项目",project],["source-filter","全部来源",source]]) {
      const select = $(name), prior = keep ? select.value : "";
      select.replaceChildren(new Option(title,""),...options(rows.map(field)));
      if ([...select.options].some(item=>item.value===prior)) select.value = prior;
    }
    $("projects").replaceChildren(...options(rows.map(host.project).filter(Boolean)));
    if (!keep) $("query").value = "";
    showProject(false);
    filter();
  }
  async function mutate(op, fields, result, prompt, ids=[...selected]) {
    if (!ids.length) return;
    if(op==="bulkProject" && host.projectOwner){
      const byId=new Map(rows.map(r=>[r.id,r]));
      ids=[...new Set(ids.map(id=>host.projectOwner(byId.get(id))?.id||id))];
    }
    if (op === "purge" || op === "restore") {
      const revisions = new Map(rows.map(row=>[row.id,row.revision]));
      fields.expected = ids.map(id=>({id,revision:revisions.get(id)}));
    }
    return run("正在处理 "+ids.length+" 条会话…",async()=>{
      if (prompt && !await host.confirm(prompt(ids.length))) return;
      await flush();
      const saved = await host.track(host.operation(op,{ids,...fields}));
      if (!saved) throw Error("所选会话已发生变化，请重新选择。");
      await host.changed(ids,op);
      await refresh(true);
      return result+" "+ids.length+" 条会话。";
    });
  }
  $("all").onchange = () => {
    for (const row of matches) {
      if ($("all").checked) selected.add(row.id); else selected.delete(row.id);
    }
    selection();
  };
  $("query").oninput = $("project-filter").onchange = $("source-filter").onchange = filter;
  $("clear").onclick = () => { selected.clear();selection(); };
  $("project").onclick = () => showProject(true);
  $("project-cancel").onclick = () => showProject(false);
  $("project-edit").onsubmit = event => {
    event.preventDefault();
    const project = $("project-name").value.trim();
    if (!project) { message("请输入项目名，或选择恢复自动分组。",true);return; }
    void mutate("bulkProject",{project},"已设置项目，共");
  };
  $("project-reset").onclick = () => mutate("bulkProject",{project:""},"已恢复自动分组，共",
    n=>"清除选中 "+n+" 条会话的自定义项目，恢复按来源自动分组？");
  $("pin").onclick = () => mutate("bulkPin",{pinned:true},"已置顶");
  $("unpin").onclick = () => mutate("bulkPin",{pinned:false},"已取消置顶");
  $("recycle").onclick = () => mutate("recycle",{},"已移入回收站，共",
    n=>"将选中的 "+n+" 条会话移入回收站？书签、笔记和分析聊天会一并保留。");
  $("restore").onclick = () => mutate("restore",{},"已还原",n=>"将选中的 "+n+" 条会话还原到会话库？");
  const purge = (ids,all) => mutate("purge",{},"已永久删除",
    n=>"永久删除"+(all?"回收站中全部":"选中的")+" "+n+" 条会话及其日志、笔记和分析聊天？此操作无法撤销。",ids);
  $("purge").onclick = () => purge([...selected],false);
  $("empty-trash").onclick = () => purge(rows.map(row=>row.id),true);
  $("sync").onclick = () => run("正在从本机来源检查所选会话…",async()=>{
    await flush();
    const result = await host.updateSources([...selected]);
    await refresh(true);
    return typeof result==="string" ? result : "已完成来源检查。";
  });

  function task() {
    const source = host.source();
    if (!source?.id) return null;
    const items = host.task({allCopies:true}) || [];
    const ids = [...new Set([...items.map(item=>item.id),source.id].filter(Boolean))];
    const saved = new Set(host.rows().map(row=>row.id));
    if (ids.some(id=>!saved.has(id))) return null;
    return {ids,title:items[0]?.title || source.title || "未命名任务"};
  }
  function renderTask() {
    const current = task();
    $("task-save").disabled = !current;
    $("current").textContent = current ? "「"+current.title+"」 · "+current.ids.length+" 条已保存会话，包含日志、笔记和分析聊天。"
      : "请先打开一条已保存的会话。";
    $("current").title = $("current").textContent;
  }
  function filename(title) {
    const now = new Date();
    const stamp = new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,19).replace(/[:T]/g,"-");
    const part = [...title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_")].slice(0,52).join("");
    return "Trajectory-Desk-"+part+"-"+stamp+".tjd";
  }
  function exportArchive(single) {
    return run(single?"正在导出当前任务…":"正在备份会话库…",async()=>{
      const current = single ? task() : null;
      if (single && !current) throw Error("请先打开一条已保存的会话。");
      if (single && !await host.confirm("导出「"+current.title+"」的 "+current.ids.length+
          " 条已保存会话？归档包含未经脱敏的原始日志和分析聊天，可能含有私人信息或凭据。")) return;
      await flush();
      const result = await host.track(host.invoke("library_export",{
        ids:current?.ids || null, name:filename(current?.title || "会话库备份")
      }));
      if (!result) return;
      const size = result.bytes >= 1048576 ? (result.bytes/1048576).toFixed(1)+" MiB" : Math.ceil(result.bytes/1024)+" KiB";
      return (single?"已导出任务":"已创建备份")+"，共 "+result.count+" 条会话、"+result.logs+" 份日志，文件大小 "+size+"。";
    });
  }
  function importArchive() {
    return run("正在读取并校验归档…",async()=>{
      if (!await host.confirm("选择可信的 .tjd 归档合并到本机？相同会话会跳过，冲突记录会另存副本，现有会话将保留。")) return;
      await flush();
      const result = await host.track(host.invoke("library_import",{}));
      if (!result) return;
      if (result.ids.length) await host.changed(result.ids);
      if (dialog.open && section === "backup") renderTask();
      return "已导入 "+result.added+" 条会话"+(result.trash?"（含回收站 "+result.trash+" 条）":"")+
        "，其中冲突副本 "+result.conflicts+" 条，跳过重复 "+result.skipped+" 条。";
    });
  }
  function version(text) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/i.exec(text);
    if (!match) return null;
    const parts = match.slice(1).map(Number);
    return parts.every(Number.isSafeInteger) ? parts : null;
  }
  function check() {
    return run("正在向 GitHub 查询正式版…",async()=>{
      $("release").hidden = true;
      const release = await host.invoke("check_release",{});
      const latest = version(release.tag), installed = version(host.version);
      const delta = latest && installed && latest.map((v,i)=>v-installed[i]).find(Boolean);
      $("latest").textContent = !latest || !installed ? "公开版本 "+release.tag :
        delta>0 ? "发现新版本 "+release.tag : delta<0 ? "本机版本高于公开正式版 "+release.tag : "已是最新正式版 "+release.tag;
      $("published").textContent = [release.name, release.publishedAt && date(release.publishedAt)].filter(Boolean).join("  ·  ");
      $("changelog").textContent = release.body?.trim() || "此版本未提供更新说明。";
      $("release").hidden = false;
      return "上次检查 · "+date(Date.now());
    });
  }
  async function open(next="manage") {
    if (busy) return;
    section = tabs.some(tab=>tab.dataset.section===next) ? next : "manage";
    for (const tab of tabs) tab.setAttribute("aria-pressed",String(tab.dataset.section===section));
    $("collection").hidden = section !== "manage" && section !== "trash";
    $("backup").hidden = section !== "backup";
    $("updates").hidden = section !== "updates";
    $("trash").hidden = section !== "trash";
    $("manage").hidden = section !== "manage";
    $("project-edit").hidden = true;
    message("");
    if (!dialog.open) dialog.showModal();
    if (!$("collection").hidden) {
      $("rows").replaceChildren();rows = [];matches = [];selected.clear();selection();
      await run("正在加载会话…",()=>refresh());
      if (dialog.open) $("query").focus();
    } else if (section === "backup") {
      renderTask();
    }
  }
  for (const tab of tabs) tab.onclick = () => open(tab.dataset.section);
  $("backup-save").onclick = () => exportArchive(false);
  $("task-save").onclick = () => exportArchive(true);
  $("import").onclick = importArchive;
  $("check").onclick = check;
  $("copy").onclick = async()=>{
    try { await navigator.clipboard.writeText($("url").value);message("已复制 GitHub 发布页链接。"); }
    catch { $("url").select();message("已选中发布页链接，请按 Ctrl+C 复制。"); }
  };
  $("close").onclick = () => dialog.close();
  dialog.addEventListener("cancel",event=>{ if (busy) event.preventDefault(); });
  return {
    open,importArchive,
    exportTask:()=>exportArchive(true),
    redact:()=>{ if (dialog.open) dialog.close();return host.redact(); },
    async checkUpdates() { await open("updates");return check(); }
  };
};
