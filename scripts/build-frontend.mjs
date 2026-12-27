import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
const root = new URL("../", import.meta.url);
const file = name => new URL(name, root);
await mkdir(file("dist/"), {recursive:true});
const template = await readFile(file("web/viewer.html"), "utf8");
const fragments = await Promise.all(["sidebar.html","workspace.html","analysis-settings.html","analysis-chat.html"].map(name=>readFile(file("web/"+name),"utf8")));
const styles=["desktop.css","analysis-settings.css","analysis-chat.css","workspace.css","library-tools.css","lab.css"];
const scripts=["analysis-context.js","analysis-settings.js","analysis-desktop.js","analysis.js","desktop.js","event-index.js","lab.js"];
const boot=["context-menu.js","library-tools.js","workspace-search.js","workspace-io.js","workspace.js","desktop.js"];
const [sheet,head,analysis,index,pkg]=await Promise.all([
  Promise.all(styles.map(name=>readFile(file("web/"+name),"utf8"))).then(parts=>parts.join("\n")),
  Promise.all(boot.map(name=>readFile(file("web/"+name),"utf8"))).then(parts=>parts.join("\n")),
  readFile(file("web/analysis-context.js"),"utf8"),
  readFile(file("web/event-index.js"),"utf8"),
  readFile(file("package.json"),"utf8").then(JSON.parse)
]);
function slice(start,end){
  const i=template.indexOf(start),j=template.indexOf(end,i);
  if(i<0||j<=i)throw Error("Shared parser boundary not found: "+start);
  return template.slice(i,j);
}
const worker='"use strict";\n'+slice("const SOURCES =","</script>")+slice("function eventReference(","function resolveEvent(")+
  "\n((window)=>{"+analysis+"})(self);\n"+index;
if(/<\/script/i.test(head))throw Error("Unexpected closing script in the desktop bundle");
const nav='<button class="view-tab" id="nav-task" data-view="task"><i data-icon="branch"></i>协作</button>'+
  '<button class="view-tab" id="nav-lab" data-view="lab"><i data-icon="layers"></i>实验</button>'+
  '<button class="view-tab" id="nav-notes" data-view="notes"><i data-icon="file"></i>标注</button>';
const panels=['task','lab','notes'].map(id=>'<section class="workspace-view" id="'+id+'-view" hidden></section>').join("");
const chatButton='<button type="button" id="analysis-chat-toggle" aria-controls="analysis-chat" aria-expanded="false" title="打开侧边聊天" aria-label="打开侧边聊天"><i data-icon="chat"></i><span>聊天</span></button>';
const shell = template
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
  .replace("</head>",()=>'<style>'+sheet+'</style><script>window.trajectoryVersion='+JSON.stringify(pkg.version)+';\n'+head+'</script></head>')
  .replace("<body>", ()=>'<body class="desktop-app">'+fragments.join("\n"))
  .replace('<button class="view-tab" id="nav-info"',nav+'$&')
  .replace('<section id="info-view"',panels+'$&')
  .replace('<button id="save-json">','<button id="save-redacted"><i data-icon="layout"></i>脱敏分享 HTML…</button><button id="save-task"><i data-icon="branch"></i>完整任务归档…</button><button id="save-notes"><i data-icon="file"></i>研究笔记 Markdown…</button>$&')
  .replace('<label class="search"><i data-icon="search"></i><input id="search"', '<button class="btn secondary" id="extended-search" title="跨线程搜索 Ctrl+K"><i data-icon="branch"></i>范围</button>$&')
  .replace('<div class="metrics" id="metrics"></div>', '$&'+chatButton);
await Promise.all([
  writeFile(file("dist/index.html"),shell),
  writeFile(file("dist/trajectory-worker.js"),worker),
  ...[...styles,...scripts,"viewer.html"].map(name=>copyFile(file("web/"+name),file("dist/"+name)))
]);
