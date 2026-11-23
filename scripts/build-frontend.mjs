import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
const root = new URL("../", import.meta.url);
const file = name => new URL(name, root);
await mkdir(file("dist/"), {recursive:true});
const template = await readFile(file("web/viewer.html"), "utf8");
const fragments = await Promise.all(["sidebar.html","analysis-settings.html","analysis-chat.html"].map(name=>readFile(file("web/"+name),"utf8")));
const styles=["desktop.css","analysis-settings.css","analysis-chat.css"];
const scripts=["analysis-context.js","analysis-settings.js","analysis-desktop.js","analysis.js","desktop.js"];
const [sheet,desktop]=await Promise.all([
  Promise.all(styles.map(name=>readFile(file("web/"+name),"utf8"))).then(parts=>parts.join("\n")),
  readFile(file("web/desktop.js"),"utf8")
]);
const chatButton='<button type="button" id="analysis-chat-toggle" aria-controls="analysis-chat" aria-expanded="false" title="打开侧边聊天" aria-label="打开侧边聊天"><i data-icon="chat"></i><span>聊天</span></button>';
const shell = template
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
  .replace("</head>",()=>`<style>${sheet}</style><script>${desktop}</script></head>`)
  .replace("<body>", '<body class="desktop-app">'+fragments.join("\n"))
  .replace('<div class="metrics" id="metrics"></div>', '$&'+chatButton);
await Promise.all([
  writeFile(file("dist/index.html"),shell),
  ...[...styles,...scripts,"viewer.html"].map(name=>copyFile(file("web/"+name),file("dist/"+name)))
]);
