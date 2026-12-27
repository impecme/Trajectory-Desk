"use strict";

function initDesktopContextMenu(actions){
  const $=id=>document.getElementById(id),menu=$("app-context-menu"),home=menu.parentElement;
  let anchor=null,returnFocus=null;
  const copy=text=>window.copyText(String(text));
  const controlLabel=el=>el?.getAttribute("aria-label") || el?.title || el?.textContent.trim();

  function hide(restore=false){
    if(menu.hidden)return;
    if(menu.matches(":popover-open"))menu.hidePopover();
    menu.hidden=true;menu.replaceChildren();home.append(menu);
    if(restore && returnFocus?.isConnected)returnFocus.focus({preventScroll:true});
    anchor=returnFocus=null;
  }
  function option(label,action,{disabled=false,danger=false}={}){
    if(!label)return;
    const button=document.createElement("button");
    button.type="button";button.setAttribute("role","menuitem");button.textContent=label;
    button.disabled=disabled;if(danger)button.className="destructive";
    button.onclick=async()=>{
      const target=anchor;
      hide(true);
      if(!target?.isConnected)return;
      try{await action();}catch(err){actions.error(err?.message || String(err));}
    };
    menu.append(button);
  }
  function section(){
    if(!menu.childElementCount || menu.lastChild.getAttribute("role")==="separator")return;
    const divider=document.createElement("div");divider.setAttribute("role","separator");menu.append(divider);
  }
  function control(el,label,danger=false){
    if(el)option(label || controlLabel(el),()=>{if(el.isConnected)el.click();},{disabled:el.disabled,danger});
  }
  function copyImage(img){
    const png=img.decode().then(()=>{
      const canvas=document.createElement("canvas");
      canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
      canvas.getContext("2d").drawImage(img,0,0);
      return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(Error("无法复制这张图片。")),"image/png"));
    });
    return navigator.clipboard.write([new ClipboardItem({"image/png":png})]);
  }
  function imports(source){
    control($("sidebar-add"),"从文件导入…");
    option(source?"从 "+source.label+" 导入…":"从 Harness 导入…",()=>actions.openPicker(source?.id));
  }
  function findChat(){
    if($("desktop-sidebar").dataset.compact==="true")$("library-toggle").click();
    $("library-search").focus();$("library-search").select();
  }
  function appMenu(){
    control($("library-toggle"));control($("theme"));control($("analysis-settings-toggle"),"模型与轨迹设置…");
    control($("workspace-search"),"全局搜索…");control($("workspace-manage"),"管理会话…");
    option("备份与恢复…",()=>actions.workspace.tools.open("backup"));
    option("版本与更新…",()=>actions.workspace.tools.open("updates"));
  }
  function sidebarMenu(target){
    const slot=target.closest(".ws-slot");
    if(slot){
      control(slot,"打开子代理");option("复制子代理名称",()=>copy(slot.textContent));
      option("打开主会话",()=>actions.workspace.go({id:slot.dataset.id,slot:""}));return;
    }
    const line=target.closest(".session-line"),row=line && actions.row(line.dataset.id);
    if(row){
      option("打开对话",()=>actions.open(row.id));
      control(line.querySelector(".thread-fold"),line.querySelector(".thread-fold")?.getAttribute("aria-expanded")==="true"?"收起子代理":"展开子代理");
      option("复制对话标题",()=>copy(actions.title(row)));
      section();option("重命名…",()=>actions.rename(row));
      option("设置项目…",()=>actions.workspace.changeProject(row));
      option(row.pinned?"取消置顶":"置顶",()=>actions.pin(row));
      option("更新原始记录",async()=>notice(await actions.workspace.updateSources([row.id])));
      option("关联源文件…",()=>actions.workspace.linkSource(row));
      section();
      option("删除对话…",()=>actions.remove(row),{danger:true});
      return;
    }
    const missing=target.closest(".missing-thread"),harness=target.closest(".harness-group");
    const project=target.closest(".ws-project");
    if(project){control(project,project.getAttribute("aria-expanded")==="true"?"折叠项目":"展开项目");option("复制项目名称",()=>copy(project.title));section();}
    if(missing)control(missing.querySelector(".thread-fold"),"展开或收起子代理");
    if(harness){
      const heading=harness.querySelector(".harness-heading"),label=heading.querySelector(".harness-label").textContent;
      control(heading,(heading.getAttribute("aria-expanded")==="true"?"收起 ":"展开 ")+label);
      imports({id:harness.dataset.source,label});
    }else{
      const button=target.closest("button");
      if(button && !["sidebar-add","sidebar-harness"].includes(button.id))control(button);
      imports();
    }
    section();option("搜索对话",findChat);control($("library-toggle"));
    control($("workspace-manage"),"管理会话…");option("回收站…",()=>actions.workspace.tools.open("trash"));
  }
  function readerMenu(target,pointer){
    const location=actions.analysisAtPointer({...pointer,target});
    if(!location)return imports();
    const {session,event,turn}=location,valid=()=>actions.analysisSource()?.trace===session.trace;
    const ref=(label,kind,item,opts)=>option(label,()=>actions.attachAt(session,kind,item,opts));
    const overview=target.closest(".overview"),detailSection=target.closest(".detail-section");
    const button=target.closest("button");
    if(target.closest(".workspace-view")){
      if(button)control(button);
      option("搜索整个任务",()=>actions.workspace.search.open("","task"));
      option("查看轨迹",()=>$("nav-trace").click());option("导出研究笔记…",()=>actions.workspace.exportNotes());
      section();ref("引用当前会话","session");if(session.persistent)option("引用整个任务",actions.workspace.citeTask);
      return;
    }
    if(event && pointer.selection){
      const text=pointer.selection,field=detailSection?.closest(".result-output")?"output":
        detailSection?.querySelector(".section-label span")?.textContent.startsWith("输入")?"input":"text";
      const opts={selection:text,field,query:$("search").value,version:field==="output"?versionIndex:undefined};
      if(detailSection){
        const range=document.getSelection()?.rangeCount?document.getSelection().getRangeAt(0):null;
        const content=detailSection.querySelector("pre,.prose");
        if(content && range && content.contains(range.startContainer)){
          const before=document.createRange();before.selectNodeContents(content);before.setEnd(range.startContainer,range.startOffset);
          opts.line=before.toString().split("\n").length;
        }
      }
      ref("引用所选内容","event",event,opts);
      option("全库搜索所选内容",()=>actions.workspace.search.open(text,"all"));section();
    }
    if(button?.matches("#analysis-chat-toggle,#prev,#next,#dismiss,[data-child],[data-full],#pager button,#chat-earlier button,#chat-more button"))control(button);
    if(target.matches("img.thumb"))option("复制图片",()=>copyImage(target));
    if(detailSection)control(detailSection.querySelector("button[data-copy]"));
    if(overview){
      control($("zoom-in"),"放大时间轴");control($("zoom-reset"),"还原完整时间轴");
      const scale=$("timeline-scale");
      if(!scale.hidden)option(scale.value==="folded"?"显示完整时间":"跳过所有空档",()=>{
        scale.value=scale.value==="folded"?"wall":"folded";scale.dispatchEvent(new Event("change",{bubbles:true}));
      });
      section();
    }
    if(event){
      const number="#"+(event.index+1);
      option("查看事件 "+number,()=>{if(valid())actions.inspectEvent(event,false);});
      option("查看原始记录",()=>{if(valid())actions.inspectEvent(event,true);});
      option("复制事件序号",()=>copy(number));
      if(event.text)option("复制事件正文",()=>copy(event.text));
      if(session.persistent){
        option("复制事件链接",()=>actions.workspace.copyLink(session,event));
        section();option("收藏或取消收藏",()=>actions.workspace.editEvent(session,event,true));
        option("添加或编辑批注…",()=>actions.workspace.editEvent(session,event));
        option("标为实验里程碑…",()=>actions.workspace.markLab(session,event));
      }
    }else if(turn!=null){
      option("定位到本轮开头",()=>{if(valid())actions.jumpTurn(turn);});
      const title=session.trace.groups.find(g=>g.n===turn)?.title;
      if(title)option("复制轮次标题",()=>copy(title));
      const group=target.closest("[data-turn]");if(group)control(group,group.getAttribute("aria-expanded")==="true"?"折叠本轮事件":"展开本轮事件");
    }else if(target.closest(".ledger")){
      option("搜索事件",()=>{$("search").focus();$("search").select();});
      option("搜索整个任务…",()=>actions.workspace.search.open($("search").value,"task"));control($("collapse"));
    }else if(!overview){
      const metric=target.closest(".metric");
      if(metric)option("复制"+metric.querySelector("dt").textContent,()=>copy(metric.querySelector("dd").textContent));
      const detail=target.closest("#info-body dd");
      if(detail)option("复制字段值",()=>copy(detail.textContent));
      option("复制对话标题",()=>copy(session.title));
      for(const tab of document.querySelectorAll(".view-tab:not([aria-current=page])"))control(tab,"查看"+tab.textContent.trim());
      section();control($("save-html"),"导出只读 HTML…");control($("save-position"),"导出含阅读位置的 HTML…");control($("save-json"),"导出当前 JSONL…");
    }
    section();
    if(event)ref("引用事件 #"+(event.index+1),"event",event,{query:$("search").value});
    if(turn!=null)ref(turn>0?"引用第 "+turn+" 轮":"引用会话上下文","turn",turn);
    ref("引用当前会话","session");
    if(session.persistent && actions.workspace.task().length>1)option("引用整个任务",actions.workspace.citeTask);
  }
  function chatMenu(target){
    const history=target.closest(".tjd-history-row");
    if(history){
      for(const b of history.querySelectorAll("button"))control(b,controlLabel(b),b.textContent==="删除");
      return;
    }
    const message=target.closest(".tjd-message");
    const pre=target.closest("pre");
    if(pre)option("复制此段内容",()=>copy(pre.textContent));
    if(message){
      const body=message.querySelector(".tjd-user-text");
      if(body)option("复制问题",()=>copy(body.textContent));
      for(const b of message.querySelectorAll(".tjd-answer-actions button"))control(b);
    }
    const clicked=target.closest("button");
    if(clicked && !clicked.closest(".tjd-answer-actions") && !["analysis-new","analysis-history-toggle","analysis-chat-close"].includes(clicked.id))control(clicked);
    const summary=target.closest("details")?.querySelector("summary");
    if(summary)control(summary,summary.parentElement.open?"收起明细":"展开明细");
    section();control($("analysis-new"),"新建侧聊");control($("analysis-history-toggle"),"聊天历史");control($("analysis-chat-close"),"关闭侧聊");
  }
  function dialogMenu(target,panel){
    const clicked=target.closest("button,summary");
    if(clicked && !clicked.closest(".window-controls"))control(clicked);
    const check=target.closest("label")?.querySelector("input[type=checkbox]");
    if(check)control(check,(check.checked?"取消勾选":"勾选")+check.labels[0].textContent.trim());
    const thread=target.closest(".picker-thread");
    if(thread){
      const radio=thread.querySelector("input"),name=thread.querySelector(".picker-thread-title").textContent;
      control(radio,"选择这条对话");option("复制对话标题",()=>copy(name));
    }
    const project=target.closest(".picker-project");
    if(project && !clicked?.matches("summary"))control(project.querySelector("summary"),project.open?"折叠项目":"展开项目");
    if(panel.id==="analysis-settings-dialog"){
      for(const b of panel.querySelectorAll("[role=tab]"))if(b!==clicked)control(b);
    }
    if(panel.id==="tjd-quick-models" && clicked!==$("tjd-quick-settings"))control($("tjd-quick-settings"));
    section();
    for(const b of panel.querySelectorAll(".dialog-actions button,footer button")){
      if(b!==clicked && b.getClientRects().length)control(b);
    }
  }
  function editableMenu(field){
    field.focus({preventScroll:true});
    const password=field.type==="password",readOnly=field.readOnly,writable=!readOnly && !field.disabled;
    const from=field.selectionStart,to=field.selectionEnd,hasSelection=from!=null && to>from;
    const selected=hasSelection?field.value.slice(from,to):"",original=field.value;
    const restore=()=>{
      field.focus({preventScroll:true});
      if(field.value===original && from!=null)field.setSelectionRange(from,to);
    };
    const replace=text=>{
      restore();
      if(text?document.execCommand("insertText",false,text):document.execCommand("delete"))return;
      if(field.selectionStart==null)throw Error("请使用系统编辑快捷键。");
      field.setRangeText(text,field.selectionStart,field.selectionEnd,"end");
      field.dispatchEvent(new Event("input",{bubbles:true}));
    };
    if(writable){
      for(const [label,cmd] of [["撤销","undo"],["重做","redo"]])
        option(label,()=>{restore();document.execCommand(cmd);},{disabled:!document.queryCommandEnabled(cmd)});
      section();
      if(!password)option("剪切",async()=>{await copy(selected);if(field.isConnected && field.value===original)replace("");},{disabled:!hasSelection});
    }
    if(!password)option("复制",()=>copy(selected),{disabled:!hasSelection});
    if(writable)option("粘贴",async()=>{
      const text=await navigator.clipboard.readText();
      if(text && field.isConnected && field.value===original)replace(text);
    });
    section();option("全选",()=>{field.focus();field.select();},{disabled:!field.value});
    if(field.type==="search" && writable)option("清空搜索",()=>{
      field.focus();field.select();document.execCommand("delete");
    },{disabled:!field.value});
  }
  function show(target,x,y){
    if(target.closest("#conversation-menu"))target=actions.managedRow() || target;
    hide();actions.closeRowMenu();
    anchor=target;returnFocus=target.closest("button,input,textarea,select,summary,[tabindex]") || document.activeElement;
    const field=target.closest("textarea,input:not([type]),input:is([type=text],[type=search],[type=url],[type=tel],[type=password])");
    const panel=target.closest("dialog[open],:popover-open");
    const selection=document.getSelection(),text=selection?.toString();
    const selected=!field && text && selection.rangeCount && selection.getRangeAt(0).intersectsNode(target);
    if(selected){
      option("复制所选文字",()=>copy(text));section();
    }
    let label="当前位置操作";
    if(field && !field.disabled){label="文本编辑";editableMenu(field);}
    else if(target.closest("select")){
      const select=target.closest("select");
      option("选择选项…",()=>{select.focus();select.showPicker();},{disabled:select.disabled});
      option("复制当前选项",()=>copy(select.selectedOptions[0]?.textContent || ""),{disabled:!select.selectedOptions.length});
    }else if(target.closest(".ws-tab")){
      const id=target.closest(".ws-tab").dataset.id;
      option("切换到此标签页",()=>actions.open(id));
      option("关闭标签页",()=>actions.workspace.closeTab(id));
      section();option("复制对话标题",()=>copy(actions.title(actions.row(id))));
    }else if(target.closest(".window-controls,#window-drag-region,#desktop-toolbar,.modal-window-chrome")){
      if(!panel){appMenu();section();}
      else control($("theme"));
      control($("window-minimize"));control($("window-maximize"));control($("window-close"));
    }else if(panel)dialogMenu(target,panel);
    else if(target.closest("#desktop-sidebar,.library-empty,#library")){
      label="会话库操作";sidebarMenu(target);
    }else if(target.closest("#analysis-chat")){
      label="侧聊操作";chatMenu(target);
    }else if(!$("reader").hidden){
      label="正文引用";readerMenu(target,{clientX:x,clientY:y,selection:selected?text:""});
    }else{imports();section();appMenu();}
    if(menu.lastChild?.getAttribute("role")==="separator")menu.lastChild.remove();
    if(!menu.childElementCount){appMenu();}
    menu.setAttribute("aria-label",label);
    (panel || home).append(menu);menu.hidden=false;menu.showPopover();
    menu.style.left=Math.max(4,Math.min(x,document.documentElement.clientWidth-menu.offsetWidth-5))+"px";
    menu.style.top=Math.max(4,Math.min(y,document.documentElement.clientHeight-menu.offsetHeight-5))+"px";
    menu.querySelector("button:not(:disabled)")?.focus({preventScroll:true});
  }
  document.addEventListener("contextmenu",e=>{
    e.preventDefault();if(menu.contains(e.target))return;
    const box=e.target.getBoundingClientRect();
    show(e.target,e.clientX || box.left,e.clientY || box.bottom);
  });
  document.addEventListener("keydown",e=>{
    if(e.key==="ContextMenu" || e.key==="F10" && e.shiftKey){
      e.preventDefault();e.stopPropagation();if(menu.contains(e.target))return;
      const rect=e.target.getBoundingClientRect();show(e.target,rect.left,rect.bottom);return;
    }
    if(menu.hidden)return;
    if(e.key==="Escape" || e.key==="Tab"){
      if(e.key==="Escape")e.preventDefault();
      e.stopPropagation();hide(true);return;
    }
    if(!["ArrowDown","ArrowUp","Home","End"].includes(e.key))return;
    e.preventDefault();e.stopPropagation();
    const items=[...menu.querySelectorAll("button:not(:disabled)")],at=items.indexOf(document.activeElement);
    const index=e.key==="Home"?0:e.key==="End"?items.length-1:(at+items.length+(e.key==="ArrowDown"?1:-1))%items.length;
    items[index]?.focus();
  },true);
  document.addEventListener("pointerdown",e=>{if(!menu.contains(e.target))hide();},true);
  document.addEventListener("wheel",e=>{if(!menu.contains(e.target))hide();},{capture:true,passive:true});
  document.addEventListener("close",()=>hide(),true);
  window.addEventListener("resize",()=>hide());window.addEventListener("blur",()=>hide());
}
