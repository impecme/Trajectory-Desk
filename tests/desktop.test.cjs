const {sample,sampleFile,sampleBookmark}=require("./fixtures/dsh-sample.cjs");
const {test,beforeEach,afterEach}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const fsp=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const net=require("node:net");
const http=require("node:http");
const {spawn,execFile}=require("node:child_process");
const {promisify}=require("node:util");
const {pathToFileURL}=require("node:url");
const {chromium}=require("playwright");
const exec=promisify(execFile);
const root=path.resolve(__dirname,"..");
const executable=process.env.TRAJECTORY_APP_EXE || path.join(root,"src-tauri","target","release","harness-trajectory-viewer.exe");
let folder;
const fixture=name=>path.join(__dirname,"fixtures",name);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let host,page,connection;

async function freePort(){
  const listener=net.createServer();
  await new Promise((resolve,reject)=>listener.once("error",reject).listen(0,"127.0.0.1",resolve));
  const port=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));return port;
}
async function launch(environment={},application=executable,argv=[]){
  const port=await freePort(),url="http://127.0.0.1:"+port;
  host=spawn(application,argv,{windowsHide:true,stdio:"ignore",env:{...process.env,...environment,
    HARNESS_TRAJECTORY_TEST_PROFILE:path.join(folder,"library"),
    WEBVIEW2_USER_DATA_FOLDER:path.join(folder,"webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+port+" --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows"
  }});
  let failure;host.on("error",err=>{failure=err;});
  for(let i=0;i<150;i++){
    if(failure)throw failure;
    if(host.exitCode!==null)throw Error("Desktop app exited with "+host.exitCode);
    try{const data=await (await fetch(url+"/json/list")).json();if(data.some(x=>x.type==="page"))break;}catch{}
    await sleep(200);
  }
  connection=await chromium.connectOverCDP(url,{timeout:12000, isLocal:true});
  const context=connection.contexts()[0];page=context.pages()[0] || await context.waitForEvent("page");
  page.setDefaultTimeout(15000);
  await page.locator('#library[data-ready="true"]').waitFor({state:argv.length?"attached":"visible"});
  assert(await page.evaluate(()=>Boolean(window.__TAURI__?.core)));
  await exec("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(__dirname,"native-window.ps1"),"-ApplicationProcess",String(host.pid),"-Isolate"],{windowsHide:true});
  return page;
}
async function requestClose(){
  await exec("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(__dirname,"native-window.ps1"),"-ApplicationProcess",String(host.pid),"-CloseWindow"],{windowsHide:true});
}
async function waitForExit(){
  for(let i=0;i<130 && host.exitCode===null;i++)await sleep(100);
  if(host.exitCode===null){
    const status=await page.evaluate(()=>({notice:document.getElementById("notice").textContent,
      dialogs:[...document.querySelectorAll("dialog[open]")].map(el=>el.id),home:!document.getElementById("library").hidden})).catch(()=>null);
    throw Error("Desktop window did not finish closing: "+JSON.stringify(status));
  }
  await connection?.close().catch(()=>{});connection=null;host=null;
}
async function stop(){
  if(!host)return;
  if(host.exitCode===null)await requestClose();
  await waitForExit();
}
async function installedEntry(){
  if(!process.env.TRAJECTORY_APP_EXE)throw Error("Set TRAJECTORY_APP_EXE to the installed application for an upgrade test.");
  const command=`
    $exe=[IO.Path]::GetFullPath($env:TRAJECTORY_APP_EXE)
    $entries=@(Get-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/*' -ErrorAction SilentlyContinue |
      Where-Object {$_.DisplayIcon -and $_.DisplayIcon.Trim([char]34) -ieq $exe})
    if($entries.Count -ne 1){throw 'Expected exactly one uninstall entry for this executable'}
    $entry=$entries[0]
    $shell=New-Object -ComObject WScript.Shell
    $desktopLink=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) ($entry.DisplayName+'.lnk')
    $links=@(foreach($location in 'Programs','DesktopDirectory'){
      $link=Join-Path ([Environment]::GetFolderPath($location)) ($entry.DisplayName+'.lnk')
      if((Test-Path -LiteralPath $link) -and ($shell.CreateShortcut($link).TargetPath -ieq $exe)){$link}
    })
    $icons=@(foreach($link in $links){$shell.CreateShortcut($link).IconLocation})
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    [pscustomobject]@{path=$exe;key=$entry.PSChildName;name=$entry.DisplayName;version=$entry.DisplayVersion;links=$links;icons=$icons;desktopLink=$desktopLink}|ConvertTo-Json -Compress`;
  const {stdout}=await exec("powershell.exe",["-NoProfile","-Command",command],{windowsHide:true});
  const info=JSON.parse(stdout);
  assert.equal(path.resolve(info.path).toLowerCase(),path.resolve(executable).toLowerCase());
  return info;
}
beforeEach(async()=>{folder=fs.mkdtempSync(path.join(os.tmpdir(),"harness-native-test-"));await launch();});
afterEach(async()=>{
  try{await stop();}finally{
    if(host?.exitCode===null)host.kill();
    if(path.dirname(folder)===os.tmpdir() && path.basename(folder).startsWith("harness-native-test-"))
      await fsp.rm(folder,{recursive:true,force:true,maxRetries:6,retryDelay:300});
  }
});
async function importFiles(files,result,fromPicker=false){
  if(fromPicker){
    await showSidebar();
    const opened=page.waitForEvent("filechooser");await page.locator("#sidebar-add").click();
    await (await opened).setFiles(files);
  }else await page.locator("#files").setInputFiles(files);
  try{await page.locator('#library[aria-busy="false"]').waitFor({state:"attached",timeout:60000});}
  catch(error){
    const status=await page.evaluate(()=>({busy:document.getElementById("library").getAttribute("aria-busy"),
      home:!document.getElementById("library").hidden,feedback:document.getElementById("library-feedback").textContent,
      notice:document.getElementById("notice").textContent,dialogs:[...document.querySelectorAll("dialog[open]")].map(el=>el.id)}));
    throw Error("Import did not finish: "+JSON.stringify(status),{cause:error});
  }
  assert.match(await page.locator("#library-feedback").textContent(),result);
}
const group=source=>page.locator('.harness-group[data-source="'+source+'"]');
const names=source=>group(source).locator(".session-name").allTextContents();
async function showSidebar(){
  const toggle=page.locator("#library-toggle");
  if(await toggle.getAttribute("aria-expanded")==="false")await toggle.click();
}
async function goHome(){
  await showSidebar();
  await page.locator("#sidebar-home").click();
}
async function open(source,title){
  await showSidebar();
  await group(source).getByRole("button",{name:"打开 "+title,exact:true}).click();
  await page.locator("#reader:visible #title:not(:empty)").waitFor();
  await group(source).locator('.session-open[aria-current="page"]').filter({hasText:title}).waitFor({state:"attached"});
}
async function menu(source,title,action){
  await showSidebar();
  await group(source).getByRole("button",{name:"管理 "+title,exact:true}).click();
  await page.getByRole("menuitem",{name:action,exact:true}).click();
}
function piFile(title,id,lines=0){
  const rows=[{type:"session",version:3,id,timestamp:"2026-01-01T10:00:00Z"},
    {type:"message",id:"p1",parentId:null,message:{role:"user",content:title}}];
  if(lines)rows.push({type:"message",id:"p2",parentId:"p1",message:{role:"assistant",content:"继续"}});
  const file=path.join(folder,id+".jsonl");fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join("\n"));return file;
}
test("the desktop library organizes conversations and persists them "+(process.env.TRAJECTORY_UPGRADE_INSTALLER?"through an installed upgrade":"after a restart"),async()=>{
  const previous=process.env.TRAJECTORY_UPGRADE_INSTALLER?await installedEntry():null;
  const expectedProviders=previous && previous.version.localeCompare("0.5.0","en",{numeric:true})<0?["dsh","claude","codex","pi"]:["dsh","claude","codex","pi","antigravity"];
  assert.deepEqual(await page.locator("#harness-groups .harness-group").evaluateAll(nodes=>nodes.map(n=>n.dataset.source)),expectedProviders);
  assert.equal(await page.locator("#reader").isVisible(),false);
  await importFiles([fixture("cc.jsonl"),fixture("codex.jsonl"),fixture("dsh-subagents.zip"),piFile("矩阵实验","matrix")],/新增 5/,true);
  assert.equal((await names("dsh")).length,2);
  assert.equal(await page.locator("#reader").isVisible(),false);
  await importFiles(piFile("另一条对话","other"),/新增 1/);
  await open("pi","矩阵实验");
  // Click another saved session, then reselect the current one before SQLite returns.
  await showSidebar();
  await group("pi").evaluate(async node=>{
    const buttons=[...node.querySelectorAll(".session-open")];
    const other=buttons.find(b=>b.getAttribute("aria-label")==="打开 另一条对话"),current=buttons.find(b=>b.getAttribute("aria-label")==="打开 矩阵实验");
    await Promise.all([other.onclick(),current.onclick()]);
  });
  assert.equal(await page.locator("#title").innerText(),"矩阵实验");
  await menu("pi","矩阵实验","重命名");
  await page.getByLabel("对话标题",{exact:true}).fill("矩阵实验记录");
  await page.getByRole("dialog").getByRole("button",{name:"保存",exact:true}).click();
  await page.locator("#title").filter({hasText:"矩阵实验记录"}).waitFor();
  await menu("pi","矩阵实验记录","置顶");
  await group("pi").locator(".pin-mark").waitFor({state:"attached"});
  assert.equal((await names("pi"))[0],"矩阵实验记录");
  await importFiles(piFile("矩阵实验","matrix",1),/更新 1/);
  assert.equal((await names("pi"))[0],"矩阵实验记录");
  const search=page.getByRole("searchbox",{name:"搜索对话标题"});
  await showSidebar();
  await search.fill("矩阵");assert.equal(await page.locator(".session-line:visible").count(),1);
  await group("pi").locator(".harness-heading").click();assert.equal(await group("pi").locator(".session-line:visible").count(),0);
  await group("pi").locator(".harness-heading").click();assert.equal(await group("pi").locator(".session-line:visible").count(),1);
  await search.fill("");await group("pi").locator(".harness-heading").click();
  assert.equal(await group("pi").locator(".session-line:visible").count(),0);
  await group("pi").locator(".harness-heading").click();
  await open("pi","矩阵实验记录");await page.locator("#nav-info").click();
  await stop();
  if(process.env.TRAJECTORY_UPGRADE_INSTALLER){
    const check="$exe=[IO.Path]::GetFullPath($env:TRAJECTORY_APP_EXE);if(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($exe)) -ErrorAction SilentlyContinue | Where-Object Path -eq $exe){throw 'Another application window is open'}";
    await exec("powershell.exe",["-NoProfile","-Command",check],{windowsHide:true});
    await exec(process.env.TRAJECTORY_UPGRADE_INSTALLER,["/S"],{windowsHide:true,timeout:120000});
    const current=await installedEntry();
    assert.ok(current.version.localeCompare(previous.version,"en",{numeric:true})>0);
    assert.equal(current.version,require("../package.json").version);
    assert.equal(current.key,previous.key);
    assert.ok(current.links.includes(current.desktopLink),"Desktop shortcut opens the upgraded executable");
    const installedIcon=path.join(path.dirname(current.path),"Trajectory-Desk-Tj-Porcelain.ico");
    assert.deepEqual(await fsp.readFile(installedIcon),await fsp.readFile(path.join(root,"src-tauri","icons","icon.ico")));
    for(const icon of current.icons)assert.equal(icon.toLowerCase(),(installedIcon+",0").toLowerCase());
    if(previous.version==="0.1.0"){
      assert.match(current.name,/^Trajectory Desk\b/);
      for(const oldLink of previous.links){
        assert.equal(fs.existsSync(oldLink),false);
        assert.ok(current.links.includes(path.join(path.dirname(oldLink),current.name+".lnk")));
      }
    }
  }
  await launch();
  await exec("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",
    path.join(__dirname,"native-window.ps1"),"-ApplicationProcess",String(host.pid),"-CheckIcons"],{windowsHide:true});
  assert.deepEqual(await page.locator("#harness-groups .harness-group").evaluateAll(nodes=>nodes.map(n=>n.dataset.source)),["dsh","claude","codex","pi","antigravity"]);
  assert.equal(await page.locator("#reader").isVisible(),false);
  assert.equal((await names("pi"))[0],"矩阵实验记录");
  await page.locator("#library-toggle").click();
  const renamed=group("pi").getByRole("button",{name:"打开 矩阵实验记录",exact:true});
  await renamed.locator(".session-intro").filter({hasText:/^矩阵实验$/}).waitFor();
  if(previous){
    // The old library had a custom title but no cached opening.
    await page.waitForFunction(async()=>{
      const rows=await window.__TAURI__.core.invoke("library_operation",{operation:{op:"list"}});
      return rows.some(r=>r.customTitle==="矩阵实验记录" && r.opening==="矩阵实验");
    });
  }
  await open("pi","矩阵实验记录");assert.equal(await page.locator("#nav-info").getAttribute("aria-current"),"page");
  await menu("pi","矩阵实验记录","取消置顶");
  await group("pi").locator(".pin-mark").waitFor({state:"detached"});
  await menu("pi","矩阵实验记录","删除");
  assert.match(await page.getByRole("dialog").innerText(),/矩阵实验记录/);
  await page.getByRole("dialog").getByRole("button",{name:"取消"}).click();
  await menu("pi","矩阵实验记录","删除");
  await page.getByRole("dialog").getByRole("button",{name:"删除对话",exact:true}).click();
  await page.locator("#reader").waitFor({state:"hidden"});
  await renamed.waitFor({state:"detached"});
  assert.deepEqual(await names("pi"),["另一条对话"]);
  await stop();await launch();assert.deepEqual(await names("pi"),["另一条对话"]);
});
test("the Harness picker groups and folds projects, saves one named fork and updates it in place",async()=>{
  await stop();
  const codexHome=path.join(folder,"codex-home");
  fs.mkdirSync(codexHome);
  const invalidIndex=path.join(codexHome,"state_5.sqlite");fs.writeFileSync(invalidIndex,"invalid test fixture");
  await launch({CODEX_HOME:codexHome,CLAUDE_CONFIG_DIR:path.join(folder,"claude"),
    PI_CODING_AGENT_DIR:path.join(folder,"pi"),DSH_HOME:path.join(folder,"dsh")});
  await page.locator("#sidebar-harness").click();
  const dialog=page.getByRole("dialog",{name:"从 Harness 中导入"}),codex=dialog.locator('[data-provider="codex"]');
  for(const label of ["Claude Code","Codex","DSH","Pi","Antigravity"]){
    assert.equal(await dialog.getByRole("button",{name:label,exact:true}).getAttribute("aria-expanded"),"false");
  }
  await dialog.getByRole("button",{name:"Codex",exact:true}).click();
  await codex.getByRole("button",{name:"重新读取"}).waitFor();
  fs.unlinkSync(invalidIndex);
  const sessions=path.join(codexHome,"sessions","2026","11","18");
  fs.mkdirSync(sessions,{recursive:true});
  const id="11111111-1111-4111-8111-111111111111",other="22222222-2222-4222-8222-222222222222";
  const parent="33333333-3333-4333-8333-333333333333";
  const title="图标方案",timestamp="2026-11-18T00:00:00Z";
  const file=thread=>path.join(sessions,"rollout-2026-11-18T00-00-00-"+thread+".jsonl");
  const line=(ordinal,type,payload)=>JSON.stringify({timestamp,ordinal,type,payload})+"\n";
  const message=(ordinal,role,text)=>line(ordinal,"response_item",{type:"message",role,content:[{type:role==="user"?"input_text":"output_text",text}]});
  const inherited=line(0,"session_meta",{id:parent,cwd:"/work/shared",history_mode:"paginated"})+
    message(1,"user","分叉之前的需求")+message(2,"assistant","已记录需求");
  fs.writeFileSync(file(parent),inherited+message(3,"user","父对话后来新增的内容"));
  fs.writeFileSync(file(id),line(3,"session_meta",{id,cwd:"/work/icons",history_mode:"paginated",
    forked_from_id:parent,forked_from_ordinal_exclusive:3,
    history_base:{thread_id:parent,end_ordinal_exclusive:3,end_byte_offset:Buffer.byteLength(inherited)}
  })+message(4,"user","请按要求画图标"));
  fs.writeFileSync(file(other),line(0,"session_meta",{id:other,cwd:"/work/decoy"})+message(1,"user","相同标题的另一条对话"));
  fs.writeFileSync(path.join(codexHome,"session_index.jsonl"),[id,other].map(thread=>
    JSON.stringify({id:thread,thread_name:title,updated_at:timestamp})).join("\n"));
  await codex.getByRole("button",{name:"重新读取"}).click();
  const search=dialog.getByRole("searchbox");
  async function select(){
    await search.fill("icons");
    const choice=codex.getByRole("radio");
    await choice.first().waitFor();
    assert.equal(await choice.count(),1);
    assert.equal(await choice.inputValue(),id);
    await choice.check();
    await dialog.getByRole("button",{name:"导入对话"}).click();
    await dialog.waitFor({state:"hidden"});
  }
  await search.fill("找不到");
  await codex.getByText("没有匹配的项目或对话。").waitFor();
  await dialog.getByRole("button",{name:"Pi",exact:true}).click();
  assert.equal(await dialog.getByRole("button",{name:"Pi",exact:true}).getAttribute("aria-expanded"),"false");
  assert.equal(await dialog.getByRole("button",{name:"Codex",exact:true}).getAttribute("aria-expanded"),"true");
  await select();
  await page.locator("#library-feedback").filter({hasText:"新增 1"}).waitFor();
  await open("codex",title);
  assert.equal(await page.locator("#title").innerText(),title);
  await menu("codex",title,"重命名");
  await page.getByLabel("对话标题",{exact:true}).fill("我保存的图标");
  await page.getByRole("dialog").getByRole("button",{name:"保存",exact:true}).click();
  await page.locator("#title").filter({hasText:"我保存的图标"}).waitFor();
  fs.appendFileSync(file(id),message(5,"assistant","图标制作完成"));
  await showSidebar();await page.locator("#sidebar-harness").click();await select();
  await page.locator("#library-feedback").filter({hasText:"更新 1"}).waitFor();
  assert.deepEqual(await names("codex"),["我保存的图标"]);
  await open("codex","我保存的图标");
  await page.locator("#nav-chat").click();
  const chat=page.locator("#chat-body");
  for(const text of ["分叉之前的需求","请按要求画图标","图标制作完成"])await chat.getByText(text,{exact:true}).waitFor();
  assert.doesNotMatch(await chat.innerText(),/父对话后来新增的内容|相同标题的另一条对话/);
});
test("the native Harness picker opens the selected Claude Code, Pi, DSH and Antigravity chats",async()=>{
  await stop();
  const homes={CLAUDE_CONFIG_DIR:path.join(folder,"claude"),PI_CODING_AGENT_DIR:path.join(folder,"pi"),
    DSH_HOME:path.join(folder,"dsh"),CODEX_HOME:path.join(folder,"codex"),TJD_ANTIGRAVITY_ROOT:path.join(folder,"gemini")};
  const id="60000000-0000-4000-8000-000000000001",cwd="/work/picker",timestamp="2026-11-19T10:20:30Z";
  function put(file,rows){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,rows.map(x=>JSON.stringify(x)+"\n").join(""));}
  put(path.join(homes.CLAUDE_CONFIG_DIR,"projects","-work-picker",id+".jsonl"),[
    {type:"user",sessionId:id,uuid:"n1",parentUuid:null,timestamp,cwd,message:{role:"user",content:"核对 Claude 会话"}}
  ]);
  put(path.join(homes.PI_CODING_AGENT_DIR,"sessions","--work-picker--","2026-11-19_"+id+".jsonl"),[
    {type:"session",id,version:3,timestamp,cwd},{type:"message",id:"n1",parentId:null,timestamp,message:{role:"user",content:"核对 Pi 会话"}}
  ]);
  put(path.join(homes.DSH_HOME,"sessions","picker","session-"+id,"session.v4.jsonl"),[
    {type:"session",id:"session-"+id,version:4,createdAt:1000,cwd,isSeeded:false,delegationDepth:0},
    {type:"session/title",seq:0,time:1001,data:{title:"核对 DSH 会话"}},
    {type:"user/message",seq:1,time:1002,data:{turn:1,message:{content:"核对 DSH 会话",source:{kind:"user"}}}}
  ]);
  for(const surface of ["antigravity","antigravity-ide","antigravity-cli"]){
    const base=path.join(homes.TJD_ANTIGRAVITY_ROOT,surface),logs=path.join(base,"brain",id,".system_generated","logs");
    fs.mkdirSync(logs,{recursive:true});
    fs.copyFileSync(fixture("antigravity.jsonl"),path.join(logs,"transcript_full.jsonl"));
    fs.mkdirSync(path.join(base,"cache"),{recursive:true});
    fs.writeFileSync(path.join(base,"cache","last_conversations.json"),JSON.stringify({[cwd]:id}));
  }
  await launch(homes);
  for(const [provider,label,prompt] of [["claude","Claude Code","核对 Claude 会话"],["pi","Pi","核对 Pi 会话"],["dsh","DSH","核对 DSH 会话"],["antigravity","Antigravity","核对 Antigravity 会话"]]){
    await page.locator("#sidebar-harness").click();
    const dialog=page.getByRole("dialog",{name:"从 Harness 中导入"});
    await dialog.getByRole("button",{name:label,exact:true}).click();
    const pane=dialog.locator('[data-provider="'+provider+'"]');
    if(provider==="antigravity"){
      await pane.getByText("picker",{exact:true}).waitFor();
      assert.equal(await pane.locator(".picker-project").count(),1);
      assert.equal(await pane.getByRole("radio").count(),3);
      for(const [term,surface,client] of [["Antigravity IDE","antigravity-ide","IDE"],["CLI","antigravity-cli","CLI"],["桌面端","antigravity","桌面端 App"]]){
        await dialog.locator("#picker-search").fill(term);
        await pane.locator(".picker-thread-meta").filter({hasText:client}).waitFor();
        assert.equal(await pane.getByRole("radio").count(),1);
        assert.equal(await pane.getByRole("radio").inputValue(),surface+"/"+id);
      }
    }
    await pane.getByRole("radio").check();
    await dialog.getByRole("button",{name:"导入对话"}).click();
    await dialog.waitFor({state:"hidden"});
    await group(provider).locator(".session-open").click();await page.locator("#nav-chat").click();
    await page.locator("#chat-body").getByText(prompt,{exact:true}).waitFor();
    await goHome();
  }
  assert.equal(await page.locator("#harness-groups .session-open").count(),4);
});
test("a foreign fork can be saved by selecting its missing parent logs without adding separate chats",async()=>{
  await stop();
  const remote=path.join(folder,"foreign-files"),local=path.join(folder,"local-codex");
  fs.mkdirSync(remote);fs.mkdirSync(local);await launch({CODEX_HOME:local});
  const ids=["80000000-0000-4000-a000-000000000001","80000000-0000-4000-a000-000000000002","80000000-0000-4000-a000-000000000003"];
  const json=(ordinal,type,payload)=>JSON.stringify({timestamp:"2026-11-19T10:20:30Z",ordinal,type,payload})+"\n";
  const meta=(id,ordinal,base)=>json(ordinal,"session_meta",{id,cwd:"/remote/code",history_mode:"paginated",
    ...(base?{forked_from_id:base.thread_id,forked_from_ordinal_exclusive:ordinal,history_base:base}:{})});
  const user=(ordinal,text)=>json(ordinal,"response_item",{type:"message",role:"user",content:[{type:"input_text",text}]});
  const base=(index,ordinal,prefix)=>({thread_id:ids[index],end_ordinal_exclusive:ordinal,end_byte_offset:Buffer.byteLength(prefix)});
  const initial=meta(ids[0],0)+user(1,"远程机器的第一轮");
  const middle=meta(ids[1],2,base(0,2,initial))+user(3,"中间分支");
  const text=[initial+user(2,"根会话之后的内容"),middle+user(4,"中间会话后来继续"),meta(ids[2],4,base(1,4,middle))+user(5,"我要保存的轮次")];
  const files=ids.map((id,i)=>{
    const file=path.join(remote,"rollout-2026-11-19T10-20-30-"+id+".jsonl");fs.writeFileSync(file,text[i]);return file;
  });
  await importFiles(files[2],/失败 1/);
  assert.equal(await page.locator("#harness-groups .session-open").count(),0);
  const chooser=page.waitForEvent("filechooser");
  await page.getByRole("button",{name:"补选父日志"}).click();
  await (await chooser).setFiles(files.slice(0,2));
  await page.locator("#library-feedback").filter({hasText:"新增 1"}).waitFor();
  const saved=page.locator("#harness-groups .session-open");
  assert.equal(await saved.count(),1);await saved.click();
  await page.locator("#nav-chat").click();
  const chat=page.locator("#chat-body");
  for(const message of ["远程机器的第一轮","中间分支","我要保存的轮次"])await chat.getByText(message,{exact:true}).waitFor();
  assert.doesNotMatch(await chat.innerText(),/根会话之后的内容|中间会话后来继续/);
});
test("foreign Claude Code, Pi and DSH forks use only the supplied ancestor path and keep the leaf session",async()=>{
  await stop();
  await launch({CLAUDE_CONFIG_DIR:path.join(folder,"empty-claude"),PI_CODING_AGENT_DIR:path.join(folder,"empty-pi"),DSH_HOME:path.join(folder,"empty-dsh")});
  const parent=path.join(folder,"renamed-parent.jsonl"),leaf=path.join(folder,"renamed-fork.jsonl");
  const timestamp="2026-11-21T14:30:00Z",write=(p,rows)=>fs.writeFileSync(p,rows.map(v=>JSON.stringify(v)+"\n").join(""));
  const cc=(sessionId,uuid,parentUuid,content)=>({type:"user",uuid,parentUuid,sessionId,cwd:"/remote",timestamp,message:{role:"user",content}});
  const pi=(id,parentId,content)=>({type:"message",id,parentId,timestamp,message:{role:"user",content}});
  const piMeta=(id,extra={})=>({type:"session",version:3,id,cwd:"/remote",timestamp,...extra});
  for(const provider of ["claude","pi","dsh"]){
    const root="root-"+provider,child="child-"+provider;
    if(provider==="claude"){
      write(parent,[cc(root,"a",null,"最早的问题"),cc(root,"b","a","共同需求"),cc(root,"c","b","分叉时的内容"),
        cc(root,"other","a","同项目另一个分支"),cc(root,"after","c","父对话继续讨论")]);
      write(leaf,[{...cc(child,"c-copy","b-copy","分叉时的内容"),forkedFrom:{sessionId:root,messageUuid:"c"}},
        cc(child,"d","c-copy","我要保存的分支")]);
    }else if(provider==="pi"){
      write(parent,[piMeta(root),pi("a",null,"最早的问题"),pi("b","a","共同需求"),pi("c","b","分叉时的内容"),
        pi("other","a","同项目另一个分支"),pi("after","c","父对话继续讨论")]);
      write(leaf,[piMeta(child,{parentSession:"/old-machine/sessions/2026-01-02_"+root+".jsonl"}),pi("d","c","我要保存的分支")]);
    }else{
      const header=(id,extra={})=>({type:"session",version:4,id,cwd:"/remote",createdAt:1000,...extra});
      const event=(seq,content)=>({type:"user/message",seq,time:1001+seq,data:{turn:seq+1,message:{content,source:{kind:"user"}}}});
      write(parent,[header(root),event(0,"最早的问题"),event(1,"共同需求"),event(2,"分叉时的内容"),event(3,"父对话继续讨论")]);
      write(leaf,[header(child,{parentSession:root,isSeeded:true}),{type:"session/end-seed",seq:3,time:1004,data:{inherited:true}},event(4,"我要保存的分支")]);
    }
    await importFiles(leaf,/失败 1/);
    assert.equal(await names(provider).then(n=>n.length),0);
    const chooser=page.waitForEvent("filechooser");await page.getByRole("button",{name:"补选父日志"}).click();
    await (await chooser).setFiles(parent);
    await page.locator("#library-feedback").filter({hasText:"新增 1"}).waitFor();
    const saved=group(provider).locator(".session-open");
    assert.equal(await saved.count(),1);await saved.click();await page.locator("#nav-chat").click();
    const chat=page.locator("#chat-body");
    for(const message of ["最早的问题","共同需求","分叉时的内容","我要保存的分支"])
      assert.equal(await chat.getByText(message,{exact:true}).count(),1);
    assert.doesNotMatch(await chat.innerText(),/同项目另一个分支|父对话继续讨论/);
    const info=await page.evaluate(()=>window.__TAURI__.core.invoke("library_operation",{operation:{op:"list"}}));
    assert.ok(info.some(row=>JSON.parse(row.identity)[2]===child));
    await goHome();
  }
  assert.equal(await page.locator("#harness-groups .session-open").count(),3);
});
test("Codex sidebar keeps a searched, pinned or compact child under its own conversation",async()=>{
  const make=(id,title,parent)=>({name:id+".jsonl",mimeType:"application/x-ndjson",buffer:Buffer.from([
    {type:"session_meta",payload:{id,...(parent?{parent_thread_id:parent,agent_path:"/root/"+id}:{})}},
    {type:"event_msg",payload:{type:"user_message",message:title}}].map(r=>JSON.stringify(r)).join("\n"))});
  await importFiles([make("square","检查方阵","gemm"),make("skinny","检查窄矩阵","gemm"),make("gemm","主实验")],/新增 3/);
  await showSidebar();
  const section=group("codex"),family=section.locator(".session-items > .thread-group"),
    fold=family.locator(":scope > .session-line .thread-fold"),children=family.locator(":scope > .thread-children"),
    openChild=children.getByRole("button",{name:"打开 检查方阵",exact:true});
  assert.equal(await section.locator(".session-items > .session-line").count(),0);
  assert.equal(await children.locator(":scope > .session-line").count(),2);
  const mainText=await family.locator(":scope > .session-line .session-name").boundingBox();
  const childText=await openChild.locator(".session-name").boundingBox();
  assert(childText.x-mainText.x>=8);
  await children.getByRole("button",{name:"管理 检查方阵"}).click();await page.locator("#pin-item").click();
  await children.locator(".pin-mark").waitFor();
  assert.equal(await children.locator(".session-name").first().textContent(),"检查方阵");
  await fold.click();assert.equal(await children.isVisible(),false);
  await page.locator("#library-search").fill("square");
  assert.equal(await family.locator(":scope > .session-line .session-name").textContent(),"主实验");
  assert.equal(await children.locator(".session-name").count(),1);await openChild.waitFor();
  await page.locator("#library-search").fill("");assert.equal(await children.isVisible(),false);
  await stop();await launch();await showSidebar();
  const reopened=group("codex"),savedFold=reopened.locator(".thread-fold"),savedChild=reopened.getByRole("button",{name:"打开 检查方阵",exact:true});
  assert.equal(await savedFold.getAttribute("aria-expanded"),"false");
  await page.locator("#library-toggle").click();await savedFold.click();await savedChild.click();
  await page.waitForFunction(()=>trace?.meta.id==="square");
  assert.equal(await savedChild.getAttribute("aria-current"),"page");
  assert.equal(await savedChild.locator(".session-intro").textContent(),"square");
  assert(await reopened.evaluate(e=>[e,...e.querySelectorAll(".thread-children")].every(n=>n.scrollWidth<=n.clientWidth+1)));
});
test("the sidebar groups empty and saved conversations and folds each Harness independently",async()=>{
  const sidebar=page.locator("#desktop-sidebar"), groups=sidebar.locator(".harness-group");
  assert.equal(await sidebar.isVisible(),true);
  assert.deepEqual(await groups.evaluateAll(nodes=>nodes.map(n=>n.dataset.source)),["dsh","claude","codex","pi","antigravity"]);
  const marks=await groups.locator("svg.harness-logo use").evaluateAll(nodes=>nodes.map(node=>{
    const bounds=node.getBBox();
    return bounds.width>0 && bounds.height>0 && node.getAttribute("href");
  }));
  assert.deepEqual(marks,["#mark-dsh","#mark-claude","#mark-codex","#mark-pi","#mark-antigravity"]);
  assert.equal(await groups.locator(".session-open").count(),0);
  assert.equal(await groups.locator(".harness-count:visible").count(),0);
  const dsh=group("dsh").locator(".harness-heading"),pi=group("pi");
  await dsh.locator(".harness-logo").click();
  assert.equal(await dsh.getAttribute("aria-expanded"),"false");
  await importFiles([fixture("cc.jsonl"),fixture("codex.jsonl"),fixture("dsh-subagents.zip"),
    piFile("阅读实现","implementation"),piFile("阅读结果","results")],/新增 6/);
  assert.equal(await groups.locator(".session-open").count(),6);
  assert.equal(await group("dsh").locator(".session-open:visible").count(),0);
  assert.equal(await pi.locator(".session-open:visible").count(),2);
  await dsh.getByText("DSH",{exact:true}).click();
  assert.equal(await group("dsh").locator(".session-open:visible").count(),2);
  await pi.locator(".harness-heading").getByText("Pi",{exact:true}).click();
  assert.equal(await pi.locator(".session-open:visible").count(),0);
  assert.equal(await group("dsh").locator(".session-open:visible").count(),2);
  await pi.locator(".harness-logo").click();
  await open("pi","阅读结果");
  assert.equal(await sidebar.isVisible(),true);
  assert.equal(await pi.getByRole("button",{name:"打开 阅读结果",exact:true}).getAttribute("aria-current"),"page");
  await menu("pi","阅读结果","重命名");
  await page.getByLabel("对话标题",{exact:true}).fill("新标题");
  await page.getByRole("dialog").getByRole("button",{name:"保存",exact:true}).click();
  await menu("pi","新标题","置顶");
  await pi.locator(".session-line").first().filter({hasText:"新标题"}).locator(".pin-mark").waitFor();
  await menu("pi","新标题","删除");
  await page.getByRole("dialog").getByRole("button",{name:"删除对话",exact:true}).click();
  await pi.getByRole("button",{name:"打开 新标题",exact:true}).waitFor({state:"detached"});
  assert.equal(await pi.locator(".session-open").count(),1);
  await page.locator("#reader").waitFor({state:"hidden"});
  await pi.locator(".harness-heading").click();
  await stop();await launch();
  const restored=group("pi").locator(".harness-heading");
  assert.equal(await restored.getAttribute("aria-expanded"),"false");
  assert.equal(await group("dsh").locator(".session-open:visible").count(),2);
  await restored.focus();await page.keyboard.press("Enter");
  assert.equal(await group("pi").locator(".session-open:visible").count(),1);
});
test("model catalogs, inline switching, per-service preferences and effort reach the selected runner",async t=>{
  const requests=[];
  const server=http.createServer((req,res)=>{
    requests.push({method:req.method,path:req.url,key:req.headers.authorization});
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({data:[{id:"api-z"},{id:"api-a"},{id:"api-z"}]}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint="http://127.0.0.1:"+server.address().port+"/nested/chat/completions";
  const key="catalog-"+require("node:crypto").randomUUID();
  const npm=path.join(folder,"runtime"),pkg=path.join(npm,"node_modules","@earendil-works","pi-coding-agent");
  const flags=path.join(folder,"pi-args.json");
  fs.mkdirSync(pkg,{recursive:true});
  fs.writeFileSync(path.join(pkg,"package.json"),JSON.stringify({bin:{pi:"cli.cjs"}}));
  fs.writeFileSync(path.join(pkg,"cli.cjs"),`
    const args=process.argv.slice(2);
    if(args.includes("rpc")) {
      process.stdin.setEncoding("utf8");let data="";
      process.stdin.on("data",chunk=>data+=chunk);
      process.stdin.on("end",()=>{
        const request=JSON.parse(data);
        console.log(JSON.stringify({id:request.id,command:request.type,data:{models:[
          {id:"thoughtful",provider:"demo",reasoning:true,thinkingLevelMap:{off:null,max:"max"}},
          {id:"fast",provider:"demo",reasoning:false}
        ]}}));
      });
    }
    else {
      require("node:fs").writeFileSync(process.env.PI_FIXTURE_FLAGS,JSON.stringify(args));
      process.stdin.resume();process.stdin.on("end",()=>console.log("picker fixture answer"));
    }
  `);
  const environment={CODEX_HOME:path.join(folder,"codex"),PI_FIXTURE_FLAGS:flags,
    PATH:[npm,path.dirname(process.execPath),process.env.PATH].join(path.delimiter)};
  fs.mkdirSync(environment.CODEX_HOME);
  await stop();await launch(environment);
  await page.evaluate(()=>localStorage.setItem("trajectory-analysis-settings-v1",JSON.stringify({provider:"api"})));
  await page.reload();await page.locator('#library[data-ready="true"]').waitFor();
  await page.locator("#analysis-settings-toggle").click();
  let dialog=page.locator("#analysis-settings-dialog");
  await dialog.locator("#tjd-setting-endpoint").fill(endpoint);
  await dialog.locator("#tjd-setting-key").fill(key);
  assert.equal(requests.length,0);
  await dialog.locator("#tjd-fetch-models").click();
  await dialog.locator("#tjd-model-list").selectOption("api-a");
  assert.deepEqual(requests,[{method:"GET",path:"/nested/models",key:"Bearer "+key}]);
  assert.equal(await dialog.locator('#tjd-model-list option[value="api-z"]').count(),1);
  await dialog.locator("#tjd-settings-save").click();
  await importFiles(piFile("模型切换","model-catalog"),/新增 1/);
  await open("pi","模型切换");
  await page.locator("#analysis-chat-toggle").click();
  const button=page.locator("#analysis-chat-settings"),quick=page.locator("#tjd-quick-models");
  await button.click();
  assert.equal(await quick.locator("#tjd-quick-list").inputValue(),"api-a");
  await quick.locator("#tjd-quick-list").selectOption("api-z");
  await quick.locator("#tjd-quick-apply").click();
  await button.filter({hasText:"api-z"}).waitFor();
  await button.click();
  await quick.locator("#tjd-quick-provider").selectOption("pi");
  await quick.locator("#tjd-quick-list").selectOption("demo/thoughtful");
  assert.equal(await quick.locator('#tjd-quick-effort option[value="off"]').count(),0);
  assert.equal(await quick.locator('#tjd-quick-effort option[value="max"]').count(),1);
  await quick.locator("#tjd-quick-effort").selectOption("high");
  await quick.locator("#tjd-quick-apply").click();
  await button.filter({hasText:"demo/thoughtful"}).waitFor();
  await page.locator("#analysis-question").fill("测试模型和推理参数");
  await page.locator("#analysis-submit").click();
  await page.locator("#analysis-answer").filter({hasText:"picker fixture answer"}).waitFor();
  const args=JSON.parse(fs.readFileSync(flags,"utf-8"));
  assert.equal(args[args.indexOf("--model")+1],"demo/thoughtful");
  assert.equal(args[args.indexOf("--thinking")+1],"high");
  await button.click();
  await quick.locator("#tjd-quick-list").selectOption("demo/fast");
  assert.equal(await quick.locator("#tjd-quick-effort-field").isVisible(),false);
  await quick.locator("#tjd-quick-cancel").click();
  await stop();await launch(environment);
  dialog=page.locator("#analysis-settings-dialog");
  await page.locator("#analysis-settings-toggle").click();
  await dialog.locator('#tjd-setting-effort option[value="high"]').waitFor({state:"attached"});
  assert.equal(await dialog.locator("#tjd-setting-effort").inputValue(),"high");
  assert.equal(await dialog.locator("#tjd-setting-model").inputValue(),"demo/thoughtful");
  await dialog.locator("#tjd-setting-provider").selectOption("api");
  assert.equal(await dialog.locator("#tjd-setting-model").inputValue(),"api-z");
  assert.equal(await dialog.locator("#tjd-setting-key").inputValue(),"");
  assert.equal(requests.length,1);
  await dialog.locator("#tjd-settings-cancel").click();
});
test("desktop context menus target the clicked conversation, event, turn and time overview",async()=>{
  const popup=page.locator("#app-context-menu");
  const item=name=>popup.getByRole("menuitem",{name,exact:true});
  const right=async locator=>{await locator.click({button:"right"});await popup.waitFor();};
  await right(page.locator("#library-empty h2"));
  assert.ok(await item("从文件导入…").isEnabled());
  await item("搜索对话").click();
  assert.equal(await page.locator("#library-search").evaluate(el=>el===document.activeElement),true);
  await right(group("pi").locator(".harness-heading"));
  await item("从 Pi 导入…").click();
  assert.equal(await page.locator('.picker-harness[data-provider="pi"] .harness-heading').getAttribute("aria-expanded"),"true");
  await page.locator("#picker-cancel").click();
  await importFiles([piFile("当前会话","first"),piFile("目标会话","target",1)],/新增 2/);
  await open("pi","当前会话");
  await showSidebar();
  const other=group("pi").getByRole("button",{name:"打开 目标会话",exact:true});
  await right(other);await item("置顶").click();
  await other.locator(".pin-mark").waitFor();
  assert.equal(await page.locator("#title").innerText(),"当前会话");
  await right(other);await item("删除对话…").click();
  assert.match(await page.locator("#delete-message").innerText(),/目标会话/);
  await page.locator("#cancel-delete").click();
  await right(other);await item("打开对话").click();
  await page.locator("#title").filter({hasText:"目标会话"}).waitFor();
  const event=page.locator("#rows [data-row]").nth(1);
  const number=await event.locator(".event-no").innerText();
  await right(event);await item("查看原始记录").click();
  assert.match(await page.locator("#inspector .detail-path").innerText(),new RegExp(number+"$"));
  assert.equal(await page.locator('[data-detail="raw"]').getAttribute("aria-pressed"),"true");
  const drawer=page.locator("#dismiss");if(await drawer.isVisible())await drawer.click();
  await right(page.locator("#rows [data-turn]").first());
  assert.equal(await item("引用第 1 轮").count(),1);
  await item("折叠本轮事件").click();
  assert.equal(await page.locator("#rows [data-turn]").first().getAttribute("aria-expanded"),"false");
  await right(page.locator(".overview h2"));assert.ok(await item("放大时间轴").isVisible());
  await page.keyboard.press("Escape");await popup.waitFor({state:"hidden"});
});

test("desktop context menus support keyboard editing and remain usable inside modal dialogs",async()=>{
  const menu=page.locator("#app-context-menu"),item=name=>menu.getByRole("menuitem",{name,exact:true});
  await page.locator("#analysis-settings-toggle").click();
  await page.locator("#tjd-settings-title").click({button:"right"});
  await item("轨迹与提示").click();
  const dialog=page.locator("#analysis-settings-dialog");
  const field=dialog.locator("#tjd-setting-instructions");
  await field.fill("甲乙丙");
  await page.evaluate(()=>{
    const clipboard=navigator.clipboard;
    Object.defineProperty(clipboard,"writeText",{configurable:true,value:async value=>{window.menuCopied=value;}});
    Object.defineProperty(clipboard,"readText",{configurable:true,value:async ()=>"丁"});
    document.querySelector("#tjd-setting-instructions").setSelectionRange(1,2);
  });
  await field.press("Shift+F10");
  assert.equal(await menu.evaluate(el=>el.closest("dialog").id),"analysis-settings-dialog");
  assert.ok(await item("粘贴").isEnabled());
  await item("剪切").click();
  await page.waitForFunction(()=>document.querySelector("#tjd-setting-instructions").value==="甲丙");
  assert.equal(await page.evaluate(()=>window.menuCopied),"乙");
  await field.press("Shift+F10");await item("粘贴").click();
  await page.waitForFunction(()=>document.querySelector("#tjd-setting-instructions").value==="甲丁丙");
  await field.press("Shift+F10");await page.keyboard.press("End");await page.keyboard.press("Enter");
  assert.deepEqual(await field.evaluate(el=>[el.selectionStart,el.selectionEnd]),[0,3]);
  await field.press("Shift+F10");await page.keyboard.press("Escape");await menu.waitFor({state:"hidden"});
  assert.ok(await field.evaluate(el=>el===document.activeElement));
  await dialog.locator("h3:visible").click({button:"right"});await item("取消").click();
  await dialog.waitFor({state:"hidden"});
});

test("desktop context menus copy the selected text or embedded image and stay within the window",async()=>{
  const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGNcAAAAASUVORK5CYII=";
  const file=path.join(folder,"image.jsonl");
  fs.writeFileSync(file,[{type:"session_meta",payload:{id:"image-menu"}},{type:"turn_context",payload:{turn_id:"turn-1"}},
    {type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:"检查图片菜单"}]}},
    {type:"event_msg",payload:{type:"item_completed",turn_id:"turn-1",item:{type:"Extension",id:"make-icon",
      kind:"image_gen.generation",status:"completed",result:png,savedPath:"C:/preview/output.png"}}}
  ].map(row=>JSON.stringify(row)).join("\n"));
  await importFiles(file,/新增 1/);await open("codex","检查图片菜单");await page.locator("#nav-chat").click();
  const popup=page.locator("#app-context-menu");
  await page.evaluate(()=>{
    Object.defineProperty(navigator.clipboard,"writeText",{configurable:true,value:async text=>{window.copiedText=text;}});
    Object.defineProperty(navigator.clipboard,"write",{configurable:true,value:async ([item])=>{
      const image=await item.getType("image/png");window.copiedImage=[image.type,image.size];
    }});
    const prose=document.querySelector(".chat-turn.user .prose"),range=document.createRange();
    range.setStart(prose.firstChild,2);range.setEnd(prose.firstChild,4);
    const selection=document.getSelection();selection.removeAllRanges();selection.addRange(range);
    prose.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:innerWidth-1,clientY:innerHeight-1}));
  });
  const fits=await popup.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight;});
  assert.ok(fits);
  await popup.getByRole("menuitem",{name:"复制所选文字"}).click();
  assert.equal(await page.evaluate(()=>window.copiedText),"图片");
  await page.locator("#chat-body img.thumb").click({button:"right"});
  await popup.getByRole("menuitem",{name:"复制图片"}).click();
  await page.waitForFunction(()=>window.copiedImage?.[1]>0);
  assert.equal(await page.evaluate(()=>window.copiedImage[0]),"image/png");
});

test("the single title bar controls the native window from the library and reader",async()=>{
  const toolbar=page.getByRole("toolbar",{name:"应用工具栏"}),drag=toolbar.locator("#window-drag-region");
  const maximize=toolbar.getByRole("button",{name:"最大化窗口",exact:true});
  const restore=toolbar.getByRole("button",{name:"还原窗口",exact:true});
  const minimize=toolbar.getByRole("button",{name:"最小化窗口",exact:true});
  async function native(action,target){
    const coords=target?await target.evaluate(el=>{
      const box=el.getBoundingClientRect();
      return ["-ClientX",String(Math.round((box.x+box.width/2)*devicePixelRatio)),
        "-ClientY",String(Math.round((box.y+box.height/2)*devicePixelRatio))];
    }):[];
    const {stdout}=await exec("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",
      path.join(__dirname,"native-window.ps1"),"-ApplicationProcess",String(host.pid),"-WindowAction",action,...coords],{windowsHide:true});
    if(stdout.trim())return JSON.parse(stdout);
  }
  async function checkToolbar(){
    await maximize.waitFor();
    const bounds=await drag.boundingBox();
    assert.ok(bounds && bounds.width>48 && bounds.height>16,"toolbar has room to move the window");
    assert.equal(await drag.evaluate(n=>getComputedStyle(n).getPropertyValue("app-region")),"drag");
    assert.notEqual(await drag.getAttribute("data-tauri-drag-region"),null);
    assert.equal(await toolbar.locator("button").evaluateAll(buttons=>buttons.every(button=>
      getComputedStyle(button).getPropertyValue("app-region")!=="drag" && !button.closest("[data-tauri-drag-region]"))),true);
    await toolbar.getByRole("button",{name:"关闭窗口",exact:true}).waitFor();
    assert.equal(Math.round((await toolbar.boundingBox()).y),0);
  }
  await checkToolbar();
  assert.equal(await native("CaptionHit",drag),true);
  assert.equal(await native("CaptionHit",toolbar.locator("#library-toggle")),false);
  assert.equal(await native("CaptionHit",maximize),false);
  const normal=await native("Inspect");
  assert.equal(normal.maximized,false);
  assert.ok(normal.topInset<=normal.leftInset+3,"no native caption above the toolbar");
  await maximize.click();
  await restore.waitFor();
  const full=await native("Inspect");
  assert.equal(full.maximized,true);
  assert.notDeepEqual([full.width,full.height],[normal.width,normal.height]);
  await native("Restore");
  await maximize.waitFor();
  await importFiles(piFile("窗口操作","window-controls"),/新增 1/);
  await open("pi","窗口操作");
  await checkToolbar();
  await native("Maximize");
  await restore.click();
  await maximize.waitFor();
  assert.equal((await native("Inspect")).maximized,false);
  // Send the double-click to the real caption hit target without moving the desktop pointer.
  assert.equal(await native("DoubleClickCaption",drag),true);
  await restore.waitFor();
  assert.equal((await native("Inspect")).maximized,true);
  await restore.click();
  await page.locator("#analysis-settings-toggle").click();
  const settings=page.locator("#analysis-settings-dialog");
  await settings.waitFor();
  assert.equal(await native("CaptionHit",settings.locator("#window-drag-region")),true);
  assert.equal(await native("CaptionHit",settings.locator("#window-close")),false);
  await settings.getByRole("button",{name:"最小化窗口",exact:true}).click();
  assert.equal((await native("Inspect")).minimized,true);
  await native("Restore");
  assert.equal((await native("Inspect")).minimized,false);
  await settings.getByRole("tab",{name:"轨迹与提示"}).click();
  await settings.locator("#tjd-setting-instructions").fill("还原窗口以后继续编辑");
  await settings.locator("#tjd-settings-cancel").click();
  await minimize.waitFor();
  await page.locator("#reader:visible").waitFor();
});
test("the top toolbar keeps sidebar, chat settings and theme available on home and in the reader",async()=>{
  const toolbar=page.getByRole("toolbar"),toggle=page.locator("#library-toggle"),sidebar=page.locator("#desktop-sidebar");
  const settings=page.locator("#analysis-settings-toggle"),dialog=page.locator("#analysis-settings-dialog"),theme=page.locator("#theme");
  const palette=()=>page.locator("html").getAttribute("data-theme");
  assert.deepEqual(await toolbar.locator("button").evaluateAll(nodes=>nodes.slice(0,2).map(n=>n.id)),["library-toggle","analysis-settings-toggle"]);
  assert.equal(await toolbar.locator("#theme").isVisible(),true);
  assert.equal(await toggle.getAttribute("aria-label"),"隐藏侧边栏");
  await settings.click();
  await dialog.waitFor();
  assert.equal(await settings.innerText(),"codex for TjD");
  assert.equal(await page.locator("#analysis-chat-toggle").isVisible(),false);
  await dialog.locator("#tjd-setting-provider:visible").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.equal(await settings.evaluate(n=>n===document.activeElement),true);
  await importFiles(piFile("桌面导航","desktop-nav"),/新增 1/);
  await open("pi","桌面导航");
  const turns=page.locator("#turn-icons button").first();
  for(const width of [1420,780]){
    await page.setViewportSize({width,height:width===780?550:900});
    const main=page.locator("#reader .reading-main");
    const viewportFits=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1);
    assert.equal(await viewportFits(),true);
    const chat=page.locator("#analysis-chat");
    const readerChat=page.locator("#reader #analysis-chat-toggle");
    await readerChat.click();await chat.waitFor();
    assert.equal(await viewportFits(),true);
    assert.equal(await readerChat.getAttribute("aria-expanded"),"true");
    if(width>1200){
      const body=await page.locator("main.wrap").boundingBox(),panel=await chat.boundingBox();
      assert.ok(body.x+body.width<=panel.x+2,"wide reader and chat should be side by side");
    }
    await chat.locator("#analysis-chat-close").click();await chat.waitFor({state:"hidden"});
    const withSidebar=await main.boundingBox();
    const sidebarBox=await sidebar.boundingBox(),toolbarBox=await toolbar.boundingBox();
    assert.ok(sidebarBox.y>=toolbarBox.y+toolbarBox.height-1);
    assert.ok(withSidebar.x>=sidebarBox.x+sidebarBox.width-1);
    await toggle.click();
    assert.equal(await sidebar.getAttribute("data-compact"),"true");
    const rail=await sidebar.boundingBox();
    assert.ok(rail.width>=40 && rail.width<=90);
    assert.ok((await main.boundingBox()).x>=rail.x+rail.width-1);
    assert.equal(await sidebar.locator(".harness-logo:visible").count(),5);
    assert.equal(await toggle.getAttribute("aria-expanded"),"false");
    assert.equal(await toggle.getAttribute("aria-label"),"显示侧边栏");
    assert.ok((await main.boundingBox()).width>withSidebar.width+60);
    assert.equal(await viewportFits(),true);
    await page.locator("#nav-chat").click();
    await turns.hover();await page.locator("#turn-links:visible").waitFor();
    await settings.click();
    await dialog.waitFor();
    await dialog.locator("#tjd-settings-cancel").click();await dialog.waitFor({state:"hidden"});
    assert.equal(await sidebar.getAttribute("data-compact"),"true");
    const before=await palette();
    await theme.click();
    assert.ok(["light","dark"].includes(before));
    assert.equal(await palette(),before==="light"?"dark":"light");
    await page.locator("#nav-trace").click();
    assert.equal(await sidebar.getAttribute("data-compact"),"true");
    await toggle.click();
    assert.equal(await sidebar.getAttribute("data-compact"),"false");
    await turns.hover();await page.locator("#turn-links:visible").waitFor();
    assert.equal(await sidebar.isVisible(),true);
    await page.locator("#nav-info").click();
    assert.equal(await sidebar.isVisible(),true);
    await page.locator("#nav-trace").click();
  }
  await toggle.click();
  const preferred=await palette();
  await stop();await launch();
  assert.equal(await page.locator("#desktop-sidebar").getAttribute("data-compact"),"true");
  assert.equal(await page.locator("#library-toggle").getAttribute("aria-label"),"显示侧边栏");
  assert.equal(await palette(),preferred);
  await page.locator("#library-toggle").click();
  await group("pi").getByRole("button",{name:"打开 桌面导航",exact:true}).click();
  await page.locator("#reader:visible").waitFor();
});
test("side chat reads only requested evidence, restores citations and keeps API credentials out of storage",async t=>{
  const calls=[];
  const answer="这两条会话的工具记录已核对。",question="引用中的工具记录有何不同？",instructions="回答时按会话分别列出证据。";
  const server=http.createServer((req,res)=>{
    if(req.url==="/v1/models"){res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({data:[{id:"test-model"}]}));return;}
    const chunks=[];
    req.on("data",chunk=>chunks.push(chunk));
    req.on("end",()=>{
      calls.push({method:req.method,path:req.url,auth:req.headers.authorization,body:JSON.parse(Buffer.concat(chunks).toString("utf8"))});
      const failed=calls.length===1;
      res.writeHead(failed?503:200,{"Content-Type":"application/json","Connection":"close"});
      const reply=calls.length===2?{role:"assistant",content:null,tool_calls:[{id:"read-1",type:"function",
        function:{name:"read_trace",arguments:JSON.stringify({id:"R1.1"})}}]}:{role:"assistant",content:answer};
      res.end(JSON.stringify(failed?{error:{message:"模拟服务暂时不可用"}}:{choices:[{message:reply}]}));
    });
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint="http://127.0.0.1:"+server.address().port+"/v1";
  const key="test-key-"+require("node:crypto").randomUUID();
  await page.locator("#analysis-settings-toggle").click();
  const settings=page.locator("#analysis-settings-dialog");
  await settings.locator("#tjd-setting-provider").selectOption("api");
  await settings.locator("#tjd-setting-endpoint").fill(endpoint);
  await settings.locator("#tjd-setting-model").fill("test-model");
  await settings.locator("#tjd-setting-key").fill(key);
  await settings.getByRole("tab",{name:"轨迹与提示"}).click();
  await settings.locator("#tjd-setting-view").selectOption("detail");
  await settings.locator("#tjd-setting-excerpts").check();
  await settings.locator("#tjd-setting-instructions").fill(instructions);
  await settings.locator("#tjd-settings-save").click();
  await settings.waitFor({state:"hidden"});

  await importFiles([fixture("pi.jsonl"),fixture("codex.jsonl")],/新增 2/);
  await open("pi","根问题");
  await page.getByLabel("切换分支").selectOption("n4");
  const clickedEvent=page.locator("#rows [data-row]").filter({hasText:"read"}).first();
  const eventNumber=await clickedEvent.locator(".event-no").textContent();
  await clickedEvent.click({button:"right"});
  const contextMenu=page.getByRole("menu",{name:"正文引用"});
  await contextMenu.getByRole("menuitem",{name:/引用事件/}).click();
  const chat=page.locator("#analysis-chat");
  await chat.locator("#analysis-refs .tjd-ref-chip").filter({hasText:"事件 "+eventNumber+" ·"}).waitFor();
  const ticks=await page.locator("#ticks span").evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().x));
  assert.ok(ticks.length>1 && ticks.at(-1)-ticks[0]>40,"timeline labels remain spaced when chat is open");
  await clickedEvent.click({button:"right"});await contextMenu.getByRole("menuitem",{name:/引用事件/}).click();
  assert.equal(await chat.locator("#analysis-refs .tjd-ref-chip").count(),1);
  await clickedEvent.click({button:"right"});await contextMenu.getByRole("menuitem",{name:"引用第 2 轮"}).click();
  const picker=chat.locator("#analysis-picker");
  await chat.locator("#analysis-question").focus();
  await page.keyboard.press("@");
  await picker.waitFor();
  await picker.locator('[data-kind="event"]').click();
  await picker.locator("#analysis-picker-search").fill(eventNumber);
  const numbered=picker.locator("#analysis-picker-list [data-ref-event]");
  await numbered.first().waitFor();
  assert.equal(await numbered.count(),1);
  assert.equal(await numbered.getAttribute("data-ref-event"),await clickedEvent.getAttribute("data-row"));
  async function choose(kind,text){
    if(!await picker.isVisible())await chat.locator("#analysis-attach").click();
    await picker.locator('[data-kind="'+kind+'"]').click();
    await picker.locator("#analysis-picker-list button").filter({hasText:text}).first().click();
  }
  await choose("session","只读检查");
  await chat.locator("#analysis-refs .tjd-ref-chip").filter({hasText:"只读检查"}).waitFor();
  if(await picker.isVisible())await picker.locator("#analysis-picker-close").click();

  await chat.locator("#analysis-question").fill(question);
  await chat.locator("#analysis-preview-toggle").click();
  const previewBox=chat.locator("#analysis-preview");
  await previewBox.filter({hasText:question}).waitFor();
  const preview=await previewBox.textContent();
  assert.ok(preview.includes(instructions));
  assert.doesNotMatch(preview,/A 的结果|exec_command/);
  assert.match(preview,/只读检查/);
  await chat.locator("#analysis-available-clips summary").click();
  await chat.locator("#analysis-clip-select").selectOption("R1.1");
  const clip=await chat.locator("#analysis-clip-text").innerText();
  assert.match(clip,/A 的结果/);assert.doesNotMatch(clip,/根回答|方案 B|B 的结果/);
  assert.doesNotMatch(preview,/根回答|方案 B|B 的结果/);
  assert.equal((clip.match(/"工具":"read","状态"/g)||[]).length,1,"selecting a turn and one of its events must not duplicate that event");
  assert.equal(calls.length,0);
  await chat.locator("#analysis-preview-close").click();
  await chat.locator("#analysis-submit").click();
  await chat.locator("#analysis-status").filter({hasText:/503|模拟服务暂时不可用/}).waitFor();
  assert.equal(await chat.locator("#analysis-question").inputValue(),question);
  await chat.locator("#analysis-submit").click();
  await chat.locator("#analysis-answer").filter({hasText:answer}).waitFor();
  assert.equal(calls.length,3);
  for(const call of calls){
    assert.equal(call.method,"POST");
    assert.equal(call.path,"/v1/chat/completions");
    assert.equal(call.auth,"Bearer "+key);
    assert.equal(call.body.model,"test-model");
    assert.equal(call.body.messages[0].content,preview);
    assert.equal(call.body.tools[0].function.name,"read_trace");
    assert.ok(!JSON.stringify(call.body).includes(key));
  }
  assert.equal(JSON.parse(calls[2].body.messages.at(-1).content).text,clip);
  assert.doesNotMatch(JSON.stringify(calls[2].body),/exec_command/,"unrequested second session stays local");
  await chat.locator("#analysis-answer").getByText("已读取 1 个证据片段").waitFor();
  await chat.locator("#analysis-new").click();
  await chat.locator("#analysis-chat-welcome").waitFor();
  await chat.locator("#analysis-history-toggle").click();
  await chat.locator("#analysis-history-list button").filter({hasText:question}).click();
  await chat.locator("#analysis-answer").filter({hasText:answer}).waitFor();
  assert.ok(!await page.evaluate(secret=>[localStorage,sessionStorage].some(s=>JSON.stringify(s).includes(secret)),key));
  await stop();
  const library=path.join(folder,"library","library.sqlite3");
  for(const file of [library,library+"-wal"]){
    if(fs.existsSync(file))assert.ok(!(await fsp.readFile(file)).includes(Buffer.from(key)));
  }
  await launch();
  await page.locator("#analysis-settings-toggle").click();
  await page.locator("#analysis-settings-dialog[open]").waitFor();
  assert.equal(await page.locator("#tjd-setting-provider").inputValue(),"api");
  assert.equal(await page.locator("#tjd-setting-endpoint").inputValue(),endpoint);
  assert.equal(await page.locator("#tjd-setting-model").inputValue(),"test-model");
  assert.equal(await page.locator("#tjd-setting-key").inputValue(),"");
  await page.getByRole("tab",{name:"轨迹与提示"}).click();
  assert.equal(await page.locator("#tjd-setting-view").inputValue(),"detail");
  assert.equal(await page.locator("#tjd-setting-excerpts").isChecked(),true);
  assert.equal(await page.locator("#tjd-setting-instructions").inputValue(),instructions);
  await page.locator("#tjd-settings-cancel").click();
  await open("pi","根问题");
  await page.getByLabel("切换分支").selectOption("n6");
  await page.locator("#analysis-chat-toggle").click();
  const messages=page.locator("#analysis-answer");
  await messages.filter({hasText:answer}).waitFor();
  await messages.locator("button.tjd-ref-chip").filter({hasText:/事件 #/}).click();
  await page.waitForFunction(()=>document.querySelector("#branch").value==="n4" && document.querySelector('#rows [aria-pressed="true"]')?.textContent.includes("read"));
  await messages.locator("button.tjd-ref-chip").filter({hasText:"只读检查"}).click();
  await page.locator("#reader #title").filter({hasText:"只读检查"}).waitFor();
  assert.equal(calls.length,3);
});

test("side chat API reads a selected file and writes a new local output from the composer",async t=>{
  const input=path.join(folder,"实验记录.txt"),output=path.join(folder,"分析结论.md");
  await fsp.writeFile(input,"测试记录 42","utf8");
  const calls=[];
  const server=http.createServer((req,res)=>{
    const chunks=[];
    req.on("data",chunk=>chunks.push(chunk));
    req.on("end",()=>{
      const body=JSON.parse(Buffer.concat(chunks));calls.push(body);
      const actions=[["read_local_file",{id:"F1"}],["write_local_file",{id:"F2",content:"已整理 42"}]];
      const action=actions[calls.length-1];
      const message=action?{role:"assistant",content:null,tool_calls:[{type:"function",id:"file-"+calls.length,
        function:{name:action[0],arguments:JSON.stringify(action[1])}}]}:{role:"assistant",content:"文件已整理。"};
      res.writeHead(200,{"Content-Type":"application/json","Connection":"close"});res.end(JSON.stringify({choices:[{message}]}));
    });
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await page.locator("#analysis-settings-toggle").click();
  await page.locator("#tjd-setting-provider").selectOption("api");
  await page.locator("#tjd-setting-endpoint").fill("http://127.0.0.1:"+server.address().port+"/v1");
  await page.locator("#tjd-setting-model").fill("test-model");
  await page.locator("#tjd-settings-save").click();
  await importFiles([fixture("pi.jsonl")],/新增 1/);await open("pi","根问题");
  await page.locator("#analysis-chat-toggle").click();
  await page.locator("#analysis-file-toggle").click();await page.locator("#analysis-file-path").fill(input);
  await page.locator("#analysis-file-path").press("Enter");await page.locator('#analysis-refs [title]').filter({hasText:path.basename(input)}).waitFor();
  await page.locator("#analysis-question").fill("把实验记录整理进 “"+output+"”。");await page.locator("#analysis-submit").click();
  await page.locator("#analysis-answer").getByText("文件已整理。").waitFor();
  assert.deepEqual(await Promise.all([fsp.readFile(input,"utf8"),fsp.readFile(output,"utf8")]),["测试记录 42","已整理 42"]);
  assert.equal(calls.length,3);assert.ok(calls[1].messages.at(-1).content.includes("测试记录 42"));
  assert.ok(calls.every(body=>!JSON.stringify(body).includes(JSON.stringify(input).slice(1,-1))));
  await page.locator("#analysis-answer").getByText("已写入文件 · 1").waitFor();
  assert.equal(await page.locator('#analysis-refs [title^="本轮可读写"]').count(),0);
});

test("compact sidebar keeps DSH openings clickable and folds only the selected Harness",async()=>{
  const opener="先比较两种封装结构的热阻，再整理成表格。";
  function dshFile(id,title,prompt){
    const rows=[{type:"session",version:4,id,createdAt:1000},{type:"session/title",seq:0,time:1001,data:{title}}];
    if(prompt)rows.push({type:"user/message",seq:1,time:1002,data:{turn:1,message:{content:prompt,source:{kind:"user"}}}});
    else rows.push({type:"assistant/message",seq:1,time:1002,data:{turn:1,message:{content:"已保存"}}});
    const file=path.join(folder,id+".jsonl");fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join("\n"));return file;
  }
  await importFiles([dshFile("thermal","封装评审",opener),dshFile("title-only","仅存标题"),
    piFile("其它组对话","other-harness")],/新增 3/);
  const sidebar=page.locator("#desktop-sidebar"),toggle=page.locator("#library-toggle");
  const dsh=group("dsh"),piRow=group("pi").locator(".session-open");
  const thermal=dsh.getByRole("button",{name:"打开 封装评审",exact:true});
  const noOpening=dsh.getByRole("button",{name:"打开 仅存标题",exact:true});
  assert.equal(await thermal.locator(".session-name").innerText(),"封装评审");
  await toggle.click();
  assert.equal(await sidebar.getAttribute("data-compact"),"true");
  assert.ok(await toggle.evaluate(n=>n===document.activeElement));
  assert.equal(await sidebar.locator(".harness-logo:visible").count(),5);
  assert.equal(await thermal.locator(".session-name").isVisible(),false);
  assert.equal(await thermal.locator(".session-intro").isVisible(),true);
  assert.ok((await thermal.locator(".session-intro").innerText()).startsWith("先比较"));
  assert.ok((await noOpening.locator(".session-intro").innerText()).startsWith("仅存标题"));
  await thermal.click();
  await page.locator("#reader:visible #title").filter({hasText:"封装评审"}).waitFor();
  assert.equal(await thermal.getAttribute("aria-current"),"page");
  assert.equal(await sidebar.getAttribute("data-compact"),"true");
  const logo=dsh.locator(".harness-logo");await logo.click();
  assert.equal(await dsh.locator(".session-open:visible").count(),0);
  assert.ok(await piRow.isVisible());
  await logo.click();
  await noOpening.click();
  await page.locator("#reader:visible #title").filter({hasText:"仅存标题"}).waitFor();
  assert.equal(await noOpening.getAttribute("aria-current"),"page");
  await toggle.click();
  assert.equal(await thermal.locator(".session-intro").isVisible(),false);
  assert.equal(await thermal.locator(".session-name").isVisible(),true);
});
test("both sidebar import actions stay at the bottom while conversations scroll in either mode",async()=>{
  await page.setViewportSize({width:980,height:550});
  await importFiles(Array.from({length:24},(_,i)=>piFile("测试对话 "+i,"footer-"+i)),/新增 24/);
  const footer=page.getByRole("group",{name:"导入对话"});
  const files=footer.getByRole("button",{name:"从文件导入"}),harness=footer.getByRole("button",{name:"从 Harness 导入"});
  const nav=page.locator("#harness-groups"),sidebar=page.locator("#desktop-sidebar");
  for(const compact of [false,true]){
    if(compact)await page.locator("#library-toggle").click();
    const a=await files.boundingBox(),b=await harness.boundingBox(),panel=await sidebar.boundingBox();
    assert.ok(a.y+a.height<=b.y && Math.abs(a.x-b.x)<1);
    assert.ok(Math.abs(panel.y+panel.height-b.y-b.height)<=12);
    assert.equal(await files.locator("span").isVisible(),!compact);
    assert.equal(await harness.locator("span").isVisible(),!compact);
    assert.ok(await nav.evaluate(n=>{n.scrollTop=n.scrollHeight;return n.scrollTop>0;}));
    assert.deepEqual(await harness.boundingBox(),b);
    await harness.click();
    await page.getByRole("dialog",{name:"从 Harness 中导入"}).waitFor();
    await page.locator("#picker-cancel").click();
  }
  const chooser=page.waitForEvent("filechooser");
  await files.click();await (await chooser).setFiles(piFile("窄栏导入","compact-import"));
  await group("pi").getByRole("button",{name:"打开 窄栏导入",exact:true}).waitFor({state:"attached"});
  assert.equal(await sidebar.getAttribute("data-compact"),"true");
});

test("sidebar resizing reflows the reader and remembers its expanded width after restart",async()=>{
  await page.setViewportSize({width:1420,height:900});
  await importFiles(piFile("宽度测试","resize"),/新增 1/);await open("pi","宽度测试");
  const width=async()=>Math.round((await page.locator("#desktop-sidebar").boundingBox()).width);
  const splitter=page.locator("#sidebar-resizer"),toggle=page.locator("#library-toggle");
  assert.equal(await splitter.getAttribute("role"),"separator");
  const previous=await width(),box=await splitter.boundingBox();
  const start=box.x+box.width/2,y=box.y+box.height/2;
  await page.mouse.move(start,y);await page.mouse.down();
  await page.mouse.move(start+395-previous,y,{steps:8});await page.mouse.up();
  const dragged=await width();assert.ok(Math.abs(dragged-395)<=2,"dragged width was "+dragged);
  await splitter.focus();await page.keyboard.press("ArrowLeft");
  const smaller=await width();assert.ok(smaller<dragged);
  await page.keyboard.press("ArrowRight");assert.equal(await width(),dragged);
  await page.keyboard.press("Home");assert.equal(await width(),64);
  assert.equal(await toggle.getAttribute("aria-expanded"),"false");
  assert.equal(await splitter.getAttribute("aria-valuemin"),"64");
  await page.keyboard.press("End");assert.equal(await width(),480);
  await page.setViewportSize({width:780,height:550});
  assert.ok(Math.abs(await width()-780*.42)<=1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.setViewportSize({width:1420,height:900});
  assert.equal(await width(),480);
  await toggle.click();assert.ok(await width()<90);
  assert.equal(await splitter.isVisible(),true);
  await toggle.click();assert.equal(await width(),480);
  const dragTo=async target=>{
    const size=await width(),grip=await page.locator("#sidebar-resizer").boundingBox(),x=grip.x+grip.width/2,y=grip.y+grip.height/2;
    await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+target-size,y,{steps:12});await page.mouse.up();
  };
  await dragTo(108);assert.equal(await width(),108);
  await dragTo(65);
  const nav=page.locator("#harness-groups");
  assert.equal(await nav.evaluate(n=>n.scrollWidth<=n.clientWidth),true);
  await dragTo(108);
  await dragTo(54);assert.equal(await width(),64);
  assert.equal(await toggle.getAttribute("aria-expanded"),"false");
  await stop();await launch();
  await page.setViewportSize({width:1420,height:900});
  assert.equal(await width(),64);
  await page.locator("#library-toggle").click();assert.equal(await width(),108);
  await page.locator("#library-toggle").click();
  await dragTo(124);
  assert.equal(await width(),124);
  assert.equal(await page.locator("#library-toggle").getAttribute("aria-expanded"),"true");
});
test("startup defers service detection and reopening reuses parsed logs until their contents change",async()=>{
  const serviceRequests=()=>page.evaluate(()=>performance.getEntriesByType("resource").filter(r=>r.name.includes("list_analysis_harnesses")).length);
  assert.equal(await serviceRequests(),0);
  await importFiles(piFile("重开测试","reopen-cache"),/新增 1/);
  await open("pi","重开测试");
  await page.evaluate(()=>{window.firstRows=current.input;});
  await goHome();await open("pi","重开测试");
  assert.equal(await page.evaluate(()=>current.input===window.firstRows),true);
  await goHome();
  await importFiles(piFile("重开测试","reopen-cache",1),/更新 1/);
  await open("pi","重开测试");
  assert.equal(await page.evaluate(()=>current.input!==window.firstRows && trace.events.some(e=>e.text==="继续")),true);
});

test("a delayed conversation open leaves a newly reopened library search in focus",async()=>{
  await importFiles(piFile("慢速读取","slow-drawer"),/新增 1/);
  await showSidebar();
  await page.evaluate(()=>{
    const storage=window.trajectoryDesktop.storage,read=storage.open;
    let resume,started;
    const gate=new Promise(resolve=>{resume=resolve;});
    window.readStarted=new Promise(resolve=>{started=resolve;});
    window.resumeRead=resume;
    storage.open=async id=>{started();await gate;storage.open=read;return read(id);};
  });
  await group("pi").getByRole("button",{name:"打开 慢速读取",exact:true}).click();
  await page.evaluate(()=>window.readStarted);
  await page.locator("#library-toggle").click();
  await showSidebar();
  const search=page.getByRole("searchbox",{name:"搜索对话标题"});
  await search.fill("慢速");
  await page.evaluate(()=>window.resumeRead());
  await page.locator("#reader:visible #title").filter({hasText:"慢速读取"}).waitFor();
  await page.waitForFunction(()=>pendingOpen===null);
  assert.equal(await page.locator("#desktop-sidebar").isVisible(),true);
  assert.equal(await search.evaluate(el=>el===document.activeElement),true);
});
test("deleting a conversation cancels its in-flight open and the sidebar returns to the library",async()=>{
  await importFiles(piFile("待删除对话","delete-race"),/新增 1/);
  await page.evaluate(()=>{
    const storage=window.trajectoryDesktop.storage,open=storage.open;
    let received,release;window.hasRead=new Promise(r=>{received=r;});
    const gate=new Promise(r=>{release=r;});window.releaseRead=release;
    storage.open=async id=>{const item=await open(id);received();await gate;storage.open=open;return item;};
  });
  await showSidebar();
  await group("pi").getByRole("button",{name:"打开 待删除对话",exact:true}).click();
  await page.evaluate(()=>window.hasRead);await menu("pi","待删除对话","删除");
  await page.getByRole("dialog").getByRole("button",{name:"删除对话",exact:true}).click();
  await group("pi").getByRole("button",{name:"打开 待删除对话",exact:true}).waitFor({state:"detached"});
  await page.evaluate(()=>window.releaseRead());await page.waitForFunction(()=>pendingOpen===null);
  assert.equal(await page.locator("#reader").isVisible(),false);
  await importFiles(piFile("返回测试","home-test"),/新增 1/);await open("pi","返回测试");
  await goHome();
  await page.locator("#library:visible").waitFor();
});
test("a failed final bookmark keeps the window open and can be retried before exit",async()=>{
  await importFiles(piFile("书签重试","retry"),/新增 1/);await open("pi","书签重试");
  await page.evaluate(()=>{
    const storage=window.trajectoryDesktop.storage,save=storage.bookmark;
    storage.bookmark=async()=>{throw Error("模拟保存失败");};window.restorePositionWrites=()=>{storage.bookmark=save;};
  });
  await page.locator("#nav-info").click();await page.getByRole("button",{name:"关闭窗口",exact:true}).click();
  await page.getByRole("dialog",{name:"阅读位置未保存"}).waitFor();
  await page.evaluate(()=>window.restorePositionWrites());
  await page.getByRole("button",{name:"重试并退出"}).click();
  await waitForExit();await launch();await open("pi","书签重试");
  assert.equal(await page.locator("#nav-info").getAttribute("aria-current"),"page");
});
test("a failed bookmark can be retried from the library after leaving the reader",async()=>{
  await importFiles(piFile("离库后重试","left-retry"),/新增 1/);await open("pi","离库后重试");
  await page.evaluate(()=>{
    const storage=window.trajectoryDesktop.storage,original=storage.bookmark;
    storage.bookmark=async()=>{throw Error("模拟保存失败");};window.restorePositionWrites=()=>{storage.bookmark=original;};
  });
  await page.locator("#nav-info").click();await goHome();
  await page.locator("#library:visible").waitFor();await requestClose();
  await page.getByRole("dialog",{name:"阅读位置未保存"}).waitFor();
  await page.evaluate(()=>window.restorePositionWrites());
  await page.getByRole("button",{name:"重试并退出"}).click();
  await waitForExit();await launch();await open("pi","离库后重试");
  assert.equal(await page.locator("#nav-info").getAttribute("aria-current"),"page");
});
test("closing during import leaves a failed item available for temporary reading",async()=>{
  await page.evaluate(()=>{
    const storage=window.trajectoryDesktop.storage,commit=storage.commit;
    let started,release;window.waitingForSave=new Promise(r=>{started=r;});const gate=new Promise(r=>{release=r;});
    window.failSave=release;storage.commit=async()=>{started();await gate;storage.commit=commit;throw Error("模拟写入失败");};
  });
  await page.locator("#files").setInputFiles(piFile("暂存轨迹","failed-import"));await page.evaluate(()=>window.waitingForSave);
  await requestClose();await page.evaluate(()=>window.failSave());
  await page.getByRole("dialog",{name:"更改未保存"}).getByRole("button",{name:"返回会话库"}).click();
  await page.getByRole("button",{name:"临时打开"}).click();
  await page.locator("#reader:visible #title").filter({hasText:"暂存轨迹"}).waitFor();
  await goHome();await page.locator("#library:visible").waitFor();
});
test("an update that commits while the older log is open refreshes the reader at its position",async()=>{
  await importFiles(piFile("正在增长","live"),/新增 1/);
  await page.evaluate(()=>{
    const storage=window.trajectoryDesktop.storage,commit=storage.commit;
    let waiting,resume;window.atCommit=new Promise(r=>{waiting=r;});const gate=new Promise(r=>{resume=r;});
    window.resumeCommit=resume;storage.commit=async(...args)=>{waiting();await gate;storage.commit=commit;return commit(...args);};
  });
  await page.locator("#files").setInputFiles(piFile("正在增长","live",1));
  await page.evaluate(()=>window.atCommit);
  await open("pi","正在增长");await page.locator("#nav-chat").click();
  assert.equal(await page.getByText("继续",{exact:true}).count(),0);
  await page.evaluate(()=>window.resumeCommit());await page.locator('#library[aria-busy="false"]').waitFor({state:"attached"});
  await page.getByText("继续",{exact:true}).waitFor();
  assert.equal(await page.locator("#nav-chat").getAttribute("aria-current"),"page");
});
test("closing the app waits for a confirmed pin to finish its SQLite transaction",async()=>{
  await importFiles(piFile("等待置顶","pin-lock"),/新增 1/);
  const {DatabaseSync}=require("node:sqlite"),lock=new DatabaseSync(path.join(folder,"library","library.sqlite3"));
  lock.exec("BEGIN IMMEDIATE");
  try{
    await menu("pi","等待置顶","置顶");await requestClose();await sleep(500);
    assert.equal(host.exitCode,null);
  }finally{lock.exec("ROLLBACK");lock.close();}
  await waitForExit();await launch();
  assert.equal(await group("pi").locator(".session-line").filter({hasText:"等待置顶"}).locator(".pin-mark").count(),1);
});
test("DSH updates merge in SQLite and the save dialog exports a standalone bookmark",async()=>{
  await importFiles(sampleFile(),/新增 1/);
  const title="采样日志检查";
  await open("dsh",title);
  assert.deepEqual(await page.locator("#turn-icons button").allTextContents(),["01","02","03","04","05","06"]);
  await page.locator("#turn-icons button").first().hover();
  await page.locator("#turn-links:visible").waitFor();
  assert.equal(await page.locator("#turn-links button:visible").count(),6);
  await goHome();
  await importFiles(sampleFile(true),/更新 1/);
  await importFiles(sampleFile(),/重复 1/);
  await importFiles(sampleBookmark(),/重复 1/);
  assert.equal((await names("dsh")).filter(n=>n===title).length,1);
  await open("dsh",title);
  assert.equal(await page.getByLabel("搜索事件").inputValue(),"sample.txt");
  assert.match(await page.locator("#inspector-body").innerText(),/18 ms/);
  assert.match(await page.locator(".detail-path").innerText(),/轮次 0?5.+步骤 15/);
  const out=path.join(folder,"selected-event.html");
  await page.getByRole("button",{name:"导出",exact:true}).click();
  await page.getByRole("button",{name:"从当前位置打开",exact:true}).click();
  await exec("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(__dirname,"native-window.ps1"),
    "-ApplicationProcess",String(host.pid),"-SavePath",out],{windowsHide:true,timeout:35000});
  for(let i=0;i<100 && !fs.existsSync(out);i++)await sleep(100);
  const file=await fsp.readFile(out,"utf8");
  assert.ok(!file.includes('src="desktop.js"') && !file.includes('矩阵实验记录'));
  const chromiumApp=await chromium.launch({channel:"msedge"});
  try{
    const external=await chromiumApp.newPage({offline:true});
    await external.goto(pathToFileURL(out).href);
    await external.locator("#reader:visible #title:not(:empty)").waitFor();
    const records=await external.locator("#payload").evaluate(node=>JSON.parse(node.textContent).entries[0].text.trim().split(/\r?\n/).filter(s=>s.trim()).length);
    assert.equal(records,sample(true).length);
    assert.equal(await external.locator("#library,#open,input[type=file],#back-library,#reader-export,#desktop-sidebar,#analysis-chat").count(),0);
    assert.equal(await external.evaluate(()=>typeof loadFiles),"undefined");
    assert.match(await external.locator("#inspector-body").innerText(),/18 ms/);
    assert.match(await external.locator(".detail-path").innerText(),/轮次 0?5.+步骤 15/);
    assert.equal(await external.locator("#turn-icons button").count(),8);
    await external.locator("#turn-icons button").first().hover();
    await external.locator("#turn-links:visible").waitFor();
    assert.equal(await external.locator("#turn-links button:visible").count(),8);
  }finally{await chromiumApp.close();}
});

test("side chat permissions, history and fork remain local across service changes",async()=>{
  await page.addInitScript(()=>{
    window.analysisCalls=[];
    async function invoke(name,{request}={}){
      if(name==="list_analysis_harnesses")return [{id:"codex",available:true}];
      if(name==="list_analysis_models")return {source:"fixture",models:[]};
      if(!["analyze_trajectory","codex_analysis_turn"].includes(name))throw Error("Unexpected analysis command "+name);
      window.analysisCalls.push({name,request:structuredClone(request)});
      if(name==="analyze_trajectory")return {answer:"API_PRIVATE_ANSWER",reads:[]};
      return {answer:"Native answer for "+request.question,threadId:"native-"+request.chatId,reads:[],
        limitedReads:request.question==="本侧聊第一个 Codex 问题"?[request.clips[0].id]:[]};
    }
    // Exercise both production UI controllers with a captured IPC boundary.
    for(const name of ["initTrajectoryAnalysis","initTrajectoryAnalysisSettings"]){
      let init;
      Object.defineProperty(window,name,{
        set(factory){init=host=>factory({...host,invoke});},
        get(){return init;}
      });
    }
  });
  await page.reload();
  await page.locator('#library[data-ready="true"]').waitFor();
  await page.locator("#analysis-settings-toggle").click();
  const settings=page.locator("#analysis-settings-dialog");
  await settings.locator("#tjd-setting-provider").selectOption("api");
  await settings.locator("#tjd-setting-model").fill("fixture-model");
  await settings.locator("#tjd-settings-save").click();
  await importFiles(piFile("侧聊归属","mixed-provider"),/新增 1/);
  await open("pi","侧聊归属");
  await page.locator("#analysis-chat-toggle").click();
  const chat=page.locator("#analysis-chat");
  async function send(question,answer){
    await chat.locator("#analysis-question").fill(question);
    await chat.locator("#analysis-submit").click();
    await chat.locator("#analysis-answer").getByText(answer,{exact:true}).waitFor();
  }
  await send("API_PRIVATE_QUESTION","API_PRIVATE_ANSWER");
  await chat.locator("#analysis-chat-settings").click();
  await page.locator("#tjd-quick-provider").selectOption("codex");
  await page.locator("#tjd-quick-apply").click();
  const first="本侧聊第一个 Codex 问题",next="续问原项目",sibling="独立侧聊问题";
  const permission=chat.getByLabel("当前侧聊权限");
  assert.equal(await permission.inputValue(),"full");await permission.selectOption("read");
  await send(first,"Native answer for "+first);
  await send(next,"Native answer for "+next);
  await chat.locator("#analysis-new").click();
  await send(sibling,"Native answer for "+sibling);

  const calls=await page.evaluate(()=>window.analysisCalls);
  assert.deepEqual(calls.map(c=>c.name),["analyze_trajectory",...Array(3).fill("codex_analysis_turn")]);
  assert.equal(calls[0].request.provider,"api");
  const [a,b,c]=calls.slice(1).map(call=>call.request);
  assert.deepEqual([a.question,b.question,c.question],[first,next,sibling]);
  assert.deepEqual([a.permission,b.permission,c.permission],["read","read","full"]);
  assert.deepEqual(a.history,[{q:"API_PRIVATE_QUESTION",a:"API_PRIVATE_ANSWER"}]);
  assert.deepEqual(b.history,[...a.history,{q:first,a:"Native answer for "+first}]);
  assert.deepEqual(c.history,[]);
  assert.equal(a.chatId,b.chatId);assert.notEqual(a.chatId,c.chatId);

  await chat.locator("#analysis-history-toggle").click();
  await chat.locator("#analysis-history-list .tjd-history-row").filter({hasText:"API_PRIVATE_QUESTION"}).locator("button").first().click();
  const responses=chat.locator(".tjd-answer-actions");
  await page.evaluate(()=>{
    window.testCopied=null;
    Object.defineProperty(navigator.clipboard,"writeText",{configurable:true,value:async text=>{window.testCopied=text;}});
    Object.defineProperty(navigator.clipboard,"write",{configurable:true,value:async ([item])=>{window.testCopied=await (await item.getType("text/plain")).text();}});
  });
  const chatMenu=page.getByRole("menu",{name:"侧聊操作"});
  await responses.nth(1).click({button:"right"});
  await chatMenu.getByRole("menuitem",{name:"复制回答"}).click();
  await page.waitForFunction(()=>window.testCopied!==null);
  assert.equal(await page.evaluate(()=>window.testCopied),"Native answer for "+first);
  await responses.nth(1).click({button:"right"});
  await chatMenu.getByRole("menuitem",{name:"从这条回答创建分支"}).click();
  assert.equal(await responses.count(),2);
  assert.equal(await permission.inputValue(),"read");
  await send("分支独立追问","Native answer for 分支独立追问");
  const branched=await page.evaluate(()=>window.analysisCalls.at(-1).request);
  assert.deepEqual(branched.history,b.history);assert.notEqual(branched.chatId,a.chatId);
  await chat.locator("#analysis-history-toggle").click();
  const originalRows=chat.locator("#analysis-history-list .tjd-history-row");
  const forkRow=originalRows.filter({hasText:"（分支）"});
  await forkRow.click({button:"right"});
  await chatMenu.getByRole("menuitem",{name:/重命名聊天/}).click();
  await chat.getByRole("textbox",{name:"聊天名称"}).fill("独立分析");
  await chat.getByRole("button",{name:"保存聊天名称"}).click();
  await stop();await launch();await open("pi","侧聊归属");await page.locator("#analysis-chat-toggle").click();
  await page.locator("#analysis-history-toggle").click();
  const stored=page.locator("#analysis-history-list .tjd-history-row");
  await stored.filter({hasText:"独立分析"}).getByRole("button",{name:/删除聊天/}).click();
  await page.getByRole("button",{name:"确认删除聊天"}).click();
  if(await page.locator("#analysis-history").isHidden())await page.locator("#analysis-history-toggle").click();
  await stored.filter({hasText:"API_PRIVATE_QUESTION"}).locator("button").first().click();
  assert.equal(await page.locator(".tjd-answer-actions").count(),3);
  const limited=page.getByText("本轮额度内未读取 1 个片段",{exact:true});
  await limited.click();
  assert.match(await limited.locator("..").innerText(),/R1\.\w+ · /);
  for (let count=2;count>0;count--) {
    await page.locator("#analysis-history-toggle").click();
    await stored.filter({has:page.locator('button[aria-pressed="true"]')}).getByRole("button",{name:/删除聊天/}).click();
    await page.getByRole("button",{name:"确认删除聊天"}).click();
    await page.waitForFunction(()=>document.querySelector("#analysis-history").hidden);
  }
  assert.equal(await page.locator(".tjd-answer-actions").count(),0);
  assert.equal(await page.getByLabel("当前侧聊权限").inputValue(),"full");

});

test("API side chat keeps evidence tool feedback and gets a final answer after ten tool batches",async t=>{
  const bodies=[];
  const server=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    bodies.push(body);
    const ids=bodies.length===1?["R1","R2","R3","R4","R5","R6"]:["R1","R7"];
    const message=body.tools?{role:"assistant",tool_calls:ids.map(id=>({id:bodies.length+"-"+id,type:"function",
      function:{name:"read_trace",arguments:JSON.stringify({id})}}))}:{role:"assistant",content:"partial answer"};
    res.writeHead(200,{"Content-Type":"application/json","Connection":"close"});
    res.end(JSON.stringify({choices:[{message}]}));
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const request={provider:"api",endpoint:"http://127.0.0.1:"+server.address().port,model:"fixture",prompt:"Read evidence",
    clips:Array.from({length:7},(_,i)=>({id:"R"+(i+1),title:"fixture",text:"x".repeat(32*1024)}))};
  const reply=await page.evaluate(request=>window.__TAURI__.core.invoke("analyze_trajectory",{request}),request);
  assert.equal(reply.answer,"partial answer");
  assert.equal(reply.reads.length,6);
  assert.deepEqual(reply.limitedReads,["R7"]);
  assert.equal(bodies.length,11);
  const results=bodies.at(-1).messages.filter(m=>m.role==="tool").map(m=>JSON.parse(m.content));
  assert.equal(results.filter(r=>r.text).length,6);
  assert.equal(results.filter(r=>r.status==="already_read").length,9);
  assert.equal(results.filter(r=>r.status==="budget_exceeded").length,9);
});

test("private Codex app-server restores history and completes turns across evidence limits", {skip:!process.env.TRAJECTORY_TEST_CODEX_RUNTIME,timeout:120000}, async t=>{
  const seen=[];
  const batches=[["R1","R2","R3","R4","R5","R6"],["R1","R7","unknown"]];
  let evidenceStep=0;
  const server=http.createServer((req,res)=>{
    const chunks=[];
    req.on("data",chunk=>chunks.push(chunk));
    req.on("end",()=>{
      seen.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200,{"Content-Type":"text/event-stream","Connection":"close"});
      const batch=JSON.stringify(seen.at(-1).input).includes("exercise evidence budget") ? batches[evidenceStep++] : null;
      const items=batch?batch.map((id,i)=>({id:"fc_"+evidenceStep+"_"+i,call_id:"call_"+evidenceStep+"_"+i,
        type:"function_call",name:"read_trace",arguments:JSON.stringify({id}),status:"completed"})):
        [{id:"msg_fixture",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"Test OK",annotations:[]}]}];
      for(const [type,data] of [
        ["response.created",{response:{id:"resp_fixture",status:"in_progress"}}],
        ...items.flatMap((item,index)=>[
          ["response.output_item.added",{output_index:index,item:{...item,status:"in_progress"}}],
          ...(batch?[]:[["response.output_text.delta",{output_index:index,content_index:0,item_id:item.id,delta:"Test OK"}]]),
          ["response.output_item.done",{output_index:index,item}]
        ]),
        ["response.completed",{response:{id:"resp_fixture",status:"completed",output:items,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}]
      ]) res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
      res.end();
    });
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const profile=path.join(folder,"isolated-codex");
  await fsp.mkdir(profile);
  await fsp.writeFile(path.join(profile,"config.toml"),'model_provider = "fixture"\nmodel = "test-model"\n[model_providers.fixture]\nname = "fixture"\nwire_api = "responses"\nbase_url = "http://127.0.0.1:'+server.address().port+'/v1"\n');
  await stop();await launch({CODEX_HOME:profile,OPENAI_API_KEY:"",CODEX_API_KEY:"",CHATGPT_TOKEN:""});
  for(const permission of ["full","workspace","read"]){
    const request={sourceId:"synthetic-private",sourceHarness:"pi",sourceTitle:"Private fixture",chatId:"private-chat",question:"fixture",prompt:"Reply Test OK.",
      clips:[],model:"test-model",permission,history:[{q:"restored question",a:"restored answer"}]};
    const result=await page.evaluate(request=>window.__TAURI__.core.invoke("codex_analysis_turn",{request}),request);
    assert.equal(result.answer,"Test OK");assert.equal(result.threadId,undefined);
    assert.ok(JSON.stringify(seen.at(-1).input).includes("restored answer"));
  }
  const codes=Array.from({length:7},()=>require("node:crypto").randomBytes(4).toString("hex"));
  const request={sourceId:"synthetic-private",sourceHarness:"dsh",sourceTitle:"Evidence fixture",chatId:"budget-chat",question:"fixture",
    prompt:"exercise evidence budget",clips:codes.map((code,i)=>({id:"R"+(i+1),title:"fixture",text:(code+"\n").padEnd(32*1024," ")})),
    model:"test-model",permission:"read"};
  const invoke=request=>page.evaluate(request=>window.__TAURI__.core.invoke("codex_analysis_turn",{request}),request);
  const reply=await invoke(request);
  assert.equal(reply.answer,"Test OK");
  assert.deepEqual(reply.reads.sort(),batches[0]);
  assert.deepEqual(reply.limitedReads,["R7"]);
  assert.equal(evidenceStep,3);
  const outputs=seen.at(-1).input.filter(item=>item.type==="function_call_output");
  for(const [i,id] of batches[0].entries()){
    const output=outputs.find(item=>item.call_id==="call_1_"+i);
    assert.ok(output && JSON.stringify(output.output).includes(codes[i]),"model received the code for "+id);
  }
  assert.ok(!JSON.stringify(outputs).includes(codes[6]),"unread evidence stayed local");
  for(const [i,status] of ["already_read","budget_exceeded","unknown_id"].entries()){
    const output=outputs.find(item=>item.call_id==="call_2_"+i);
    assert.ok(output && JSON.stringify(output.output).includes(status),"model received "+status);
  }
  evidenceStep=0;
  const next=await invoke({...request,history:[{q:"fixture",a:reply.answer}],clips:request.clips.map(c=>({...c,text:"short"}))});
  assert.equal(next.answer,"Test OK");
  assert.deepEqual(next.limitedReads,[]);
  assert.equal(next.reads.length,7);
  const files=await fsp.readdir(profile,{recursive:true});
  assert.ok(!files.some(name=>/^rollout-.*\.jsonl$/.test(path.basename(name))));
});

test("installed Claude and DSH answer locally in full and read-only modes", {skip:!process.env.TRAJECTORY_TEST_CLAUDE_DSH,timeout:150000}, async t=>{
  const seen=[];
  const server=http.createServer((req,res)=>{
    const chunks=[];
    req.on("data",chunk=>chunks.push(chunk));req.on("end",()=>{
      if(req.method!=="POST"){res.writeHead(404);res.end();return;}
      const body=JSON.parse(Buffer.concat(chunks)),anthropic=req.url.includes("/messages");
      const model=body.model || "fixture";
      const tools=(body.tools || []).map(tool=>tool.name || tool.function?.name);
      seen.push({anthropic,tools});
      const headers={"Content-Type":body.stream?"text/event-stream":"application/json","Connection":"close"};
      res.writeHead(200,headers);
      if(anthropic){
        const msg={id:"msg_tjd",type:"message",role:"assistant",model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
        if(!body.stream){res.end(JSON.stringify({...msg,content:[{type:"text",text:"Offline OK"}],stop_reason:"end_turn"}));return;}
        for(const [type,data] of [["message_start",{message:msg}],["content_block_start",{index:0,content_block:{type:"text",text:""}}],
          ["content_block_delta",{index:0,delta:{type:"text_delta",text:"Offline OK"}}],["content_block_stop",{index:0}],
          ["message_delta",{delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:1}}],["message_stop",{}]])
          res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
        res.end();return;
      }
      const response={id:"tjd",model,created:1,object:"chat.completion"};
      if(!body.stream){res.end(JSON.stringify({...response,choices:[{index:0,message:{role:"assistant",content:"Offline OK"},finish_reason:"stop"}]}));return;}
      for(const [delta,finish_reason] of [[{role:"assistant",content:"Offline OK"},null],[{},"stop"]])
        res.write("data: "+JSON.stringify({...response,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason}]})+"\n\n");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint="http://127.0.0.1:"+server.address().port;
  await stop();await launch({CLAUDE_CONFIG_DIR:path.join(folder,"claude"),ANTHROPIC_BASE_URL:endpoint,ANTHROPIC_API_KEY:"fixture",
    ANTHROPIC_AUTH_TOKEN:"",CLAUDE_CODE_OAUTH_TOKEN:"",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",
    DEEPSEEK_API_KEY:"fixture",DEEPSEEK_BASE_URL:endpoint,DSH_TELEMETRY_MODE:"OFF"});
  for(const provider of ["claude","dsh"]){
    for(const permission of ["full","read"]){
      const request={sourceId:"isolated-native",provider,permission,prompt:"Return Offline OK for this synthetic fixture without calling tools.",clips:[]};
      const last=seen.length;
      const result=await page.evaluate(request=>window.__TAURI__.core.invoke("analyze_trajectory",{request}),request);
      assert.equal(result.answer,"Offline OK");
      const calls=seen.slice(last);assert.ok(calls.length);
      if(provider==="claude")assert.equal(calls.some(c=>c.tools.includes("Bash")),permission==="full");
    }
  }
});

async function useDesktopFixture(handler){
  await page.exposeFunction("tjdDesktopFixture",handler);
  await page.addInitScript(()=>{
    for(const name of ["initTrajectoryAnalysis","initTrajectoryAnalysisSettings"]){
      let init;
      Object.defineProperty(window,name,{
        set(factory){init=host=>factory({...host,invoke:window.tjdDesktopFixture});},
        get(){return init;}
      });
    }
  });
  await page.reload();await page.locator('#library[data-ready="true"]').waitFor();
}

test("Antigravity desktop side chat restores pending replies to the original chat without the CLI",async()=>{
  const calls=[],replies=new Map(),sessions=new Map(),creationModels=new Map();
  const question="单独解释我引用的这条提问",otherQuestion="这个问题稍后重新编辑";
  const answer="桌面端返回的第一条回答",lateAnswer="已取消的旧回答";
  const firstSession="11111111-1111-4111-8111-111111111111",secondSession="22222222-2222-4222-8222-222222222222";
  let heldRequest,resolveHeldPoll,pollStarted=false,connected=false;
  const heldPoll=new Promise(resolve=>{resolveHeldPoll=resolve;});
  async function installDesktopMock(){
    await useDesktopFixture((command,args={})=>{
      calls.push({command,args});
      if(command==="list_analysis_harnesses")return [{id:"antigravity-desktop",available:true},{id:"antigravity",available:false}];
      if(command==="get_antigravity_desktop_connection" || command==="configure_antigravity_desktop_connection"){
        if(command==="configure_antigravity_desktop_connection"){
          assert.deepEqual(Object.keys(args),["enabled"]);connected=args.enabled;
        }
        return {enabled:connected,online:connected};
      }
      if(command==="list_analysis_models")return {source:"fixture",models:args.provider==="antigravity-desktop"?
        [{id:"pro",label:"Pro"},{id:"flash",label:"Flash"}]:[]};
      if(command==="get_antigravity_desktop_chat_model"){
        const key=JSON.stringify([args.sourceId,args.chatId]);
        return {bound:sessions.has(key),requestedModel:creationModels.get(key) || null};
      }
      if(command==="begin_antigravity_desktop"){
        assert.ok(!("projectId" in args) && !("previousSession" in args));
        const key=JSON.stringify([args.sourceId,args.chatId]);
        if(!sessions.has(key)){
          sessions.set(key,sessions.size?secondSession:firstSession);
          creationModels.set(key,args.model);
        }
        return {mode:"sent",sessionId:sessions.get(key),projectId:"project-"+args.sourceId,projectName:"Tj-Pi-"+args.sourceTitle,requestedModel:creationModels.get(key)};
      }
      if(command==="poll_antigravity_desktop"){
        if(args.requestId===heldRequest){pollStarted=true;return heldPoll;}
        return replies.get(args.requestId) || {status:"waiting"};
      }
      if(command==="finish_antigravity_desktop")return null;
      throw Error("Unexpected analysis command "+command);
    });
  }
  const startCalls=()=>calls.filter(c=>c.command==="begin_antigravity_desktop").map(c=>c.args);
  const sent=()=>page.locator("#analysis-desktop-pending:visible #analysis-desktop-cancel:enabled").waitFor();
  await installDesktopMock();
  await page.locator("#analysis-settings-toggle").click();
  const settings=page.locator("#analysis-settings-dialog");
  assert.match(await settings.locator('#tjd-setting-provider option[value="antigravity-desktop"]').innerText(),/Antigravity.*桌面端/);
  await settings.locator("#tjd-setting-provider").selectOption("antigravity-desktop");
  const models=settings.locator("#tjd-model-list");
  assert.equal(await models.inputValue(),"");
  assert.equal(await models.locator('option[value=""]').innerText(),"使用桌面端默认模型");
  await models.selectOption("pro");
  assert.equal(await settings.locator("#tjd-desktop-project").count(),0);
  await settings.locator("#tjd-desktop-linked").check();
  await settings.locator("#tjd-desktop-enable").click();
  await settings.locator("#tjd-desktop-state").filter({hasText:"已启用桌面连接"}).waitFor();
  await settings.locator("#tjd-settings-save").click();
  assert.equal(startCalls().length,0,"enabling the connection must not create a project or chat");
  await importFiles(fixture("pi.jsonl"),/新增 1/);await open("pi","根问题");
  await page.getByLabel("切换分支").selectOption("n4");
  await page.locator("#rows [data-row]").filter({hasText:"方案 A"}).first().click({button:"right"});
  await page.getByRole("menu",{name:"正文引用"}).getByRole("menuitem",{name:/引用事件/}).click();
  const chip=await page.locator("#analysis-refs .tjd-ref-name").innerText();
  assert.match(chip,/事件 #/);
  await page.locator("#analysis-question").fill(question);await page.locator("#analysis-submit").click();
  await sent();
  const [first]=startCalls();
  assert.equal(first.model,"pro");
  assert.ok(first.sourceId && first.chatId);
  assert.equal(first.sourceHarness,"pi");assert.equal(first.sourceTitle,"根问题");assert.equal(first.chatTitle,question);
  assert.match(first.requestId,/^[a-f0-9-]{36}$/i);assert.ok(first.prompt.includes(question));
  assert.match(JSON.stringify(first),/方案 A/);
  assert.doesNotMatch(JSON.stringify(first),/根回答|B 的结果/);

  await page.locator("#analysis-new").click();
  await page.locator("#analysis-desktop-pending").waitFor({state:"hidden"});
  let modelButton=page.locator("#analysis-chat-settings"),quick=page.locator("#tjd-quick-models");
  await modelButton.click();
  assert.equal(await quick.locator("#tjd-quick-list").inputValue(),"pro");
  await quick.locator("#tjd-quick-list").selectOption({label:"填写自定义 ID…"});
  await quick.locator("#tjd-quick-model").fill("custom-desktop-model");
  await quick.locator("#tjd-quick-apply").click();
  await page.locator("#analysis-question").fill(otherQuestion);await page.locator("#analysis-submit").click();
  await sent();
  const second=startCalls()[1];
  assert.equal(second.model,"custom-desktop-model");
  assert.equal(second.sourceId,first.sourceId);assert.notEqual(second.chatId,first.chatId);
  assert.equal(second.chatTitle,otherQuestion);
  assert.notEqual(first.requestId,second.requestId);
  heldRequest=second.requestId;
  await page.locator("#analysis-desktop-refresh").click();
  for(let i=0;i<70 && !pollStarted;i++)await sleep(100);
  assert.ok(pollStarted,"a desktop status check is in flight");
  await page.locator("#analysis-desktop-cancel").click();
  await page.locator("#analysis-desktop-pending").waitFor({state:"hidden"});
  assert.equal(await page.locator("#analysis-question").inputValue(),otherQuestion);
  replies.set(second.requestId,{status:"done",sessionId:secondSession,answer:lateAnswer});
  heldRequest=null;resolveHeldPoll(replies.get(second.requestId));

  await stop();await launch();await installDesktopMock();
  modelButton=page.locator("#analysis-chat-settings");quick=page.locator("#tjd-quick-models");
  await open("pi","根问题");await page.locator("#analysis-chat-toggle").click();
  await page.waitForFunction(q=>document.querySelector("#analysis-question").value===q,otherQuestion);
  async function chooseThread(title){
    await page.locator("#analysis-history-toggle").click();
    await page.locator("#analysis-history-list button").filter({hasText:title}).click();
  }
  await chooseThread(question);await page.locator("#analysis-desktop-pending").waitFor();
  replies.set(first.requestId,{status:"done",sessionId:firstSession,answer});
  const log=page.locator("#analysis-answer");
  await log.getByText(answer,{exact:true}).waitFor();
  await log.getByText(question,{exact:true}).waitFor();
  await log.getByText(chip,{exact:true}).waitFor();
  await log.getByText("Antigravity 项目 · Tj-Pi-根问题",{exact:true}).waitFor();
  await log.getByText("创建时请求的模型 · pro",{exact:true}).waitFor();
  assert.doesNotMatch(await log.innerText(),new RegExp(lateAnswer));
  await chooseThread(otherQuestion);
  assert.doesNotMatch(await log.innerText(),new RegExp(answer+"|"+lateAnswer));
  assert.equal(await page.locator("#analysis-question").inputValue(),otherQuestion);
  assert.equal(startCalls().length,2,"restarting must not reopen the desktop app or duplicate a request");
  await chooseThread(question);
  await modelButton.filter({hasText:"创建时请求 pro"}).waitFor();
  await modelButton.click();
  assert.equal(await quick.locator("#tjd-quick-model").inputValue(),"custom-desktop-model");
  assert.match(await quick.locator("#tjd-quick-model-help").innerText(),/已有桌面对话/);
  await quick.locator("#tjd-quick-list").selectOption("");
  await quick.locator("#tjd-quick-apply").click();
  await modelButton.filter({hasText:"创建时请求 pro"}).waitFor();
  await page.locator("#analysis-question").fill("在同一桌面会话继续分析");await page.locator("#analysis-submit").click();
  await sent();
  const followup=startCalls()[2];
  assert.equal(followup.model,null,"changing the new-chat model must not request another model on a bound conversation");
  assert.deepEqual([followup.sourceId,followup.chatId,followup.chatTitle],[first.sourceId,first.chatId,question]);
  await menu("pi","根问题","删除");
  await page.getByRole("dialog").getByRole("button",{name:"删除对话",exact:true}).click();
  await page.locator("#reader").waitFor({state:"hidden"});
  await group("pi").getByRole("button",{name:"打开 根问题",exact:true}).waitFor({state:"detached"});
  const finishes=()=>calls.filter(c=>c.command==="finish_antigravity_desktop").map(c=>c.args.requestId);
  for(let i=0;i<70 && !finishes().includes(followup.requestId);i++)await sleep(100);
  assert.deepEqual(finishes().sort(),[first.requestId,second.requestId,followup.requestId].sort());
  assert.equal(startCalls().length,3,"deleting a pending source must not send it again");
  await importFiles(piFile("另一条来源","legacy-desktop-source"),/新增 1/);
  const oldRequest="b0000000-0000-4000-8000-000000000001",oldQuestion="升级前未完成的问题",oldAnswer="旧项目的回复";
  const oldChat="c0000000-0000-4000-8000-000000000001";
  await page.evaluate(async({oldRequest,oldQuestion,oldChat})=>{
    const op=operation=>window.__TAURI__.core.invoke("library_operation",{operation});
    const [row]=await op({op:"list"});
    await op({op:"saveAnalysisChat",id:row.id,revision:0,data:{version:1,activeId:oldChat,threads:[{
      id:oldChat,refs:[],messages:[],draft:oldQuestion,
      pendingDesktop:{requestId:oldRequest,q:oldQuestion,refs:[],projectId:"old-manual-project"}
    }]}});
  },{oldRequest,oldQuestion,oldChat});
  replies.set(oldRequest,{status:"done",sessionId:firstSession,answer:oldAnswer});
  await open("pi","另一条来源");await page.locator("#analysis-chat-toggle").click();
  await log.getByText(oldAnswer,{exact:true}).waitFor();
  assert.equal(startCalls().length,3,"a legacy pending reply is collected without a second dispatch");
  await page.locator("#analysis-question").fill("继续分析这条轨迹");await page.locator("#analysis-submit").click();
  await sent();
  const migrated=startCalls()[3];
  assert.equal(migrated.model,null,"the desktop default omits a requested model");
  assert.notEqual(migrated.sourceId,first.sourceId);
  assert.equal(migrated.sourceTitle,"另一条来源");assert.equal(migrated.chatId,oldChat);
  await page.locator("#analysis-desktop-cancel").click();
  await page.locator("#analysis-desktop-pending").waitFor({state:"hidden"});
  await log.getByText(oldAnswer,{exact:true}).waitFor();
  assert.ok(!calls.some(c=>c.command==="codex_analysis_turn" || c.command==="analyze_trajectory"));
  assert.ok(calls.some(c=>c.command==="list_analysis_models" && c.args.provider==="antigravity-desktop"));
});

test("Antigravity desktop side chat recovers interrupted finish after an answer and cancellation",async()=>{
  const calls=[],answers=new Map(),unsettled=new Set();
  let failFinish=true;
  const mock=(command,args={})=>{
    calls.push({command,id:args.requestId});
    if(command==="list_analysis_harnesses")return [{id:"antigravity-desktop",available:true}];
    if(command==="get_antigravity_desktop_connection")return {enabled:true};
    if(command==="get_antigravity_desktop_chat_model")return {bound:false,requestedModel:null};
    if(command==="begin_antigravity_desktop"){
      assert.equal(unsettled.size,0,"the previous native request must be settled before dispatch");
      unsettled.add(args.requestId);
      return {mode:"queued"};
    }
    if(command==="poll_antigravity_desktop")return answers.get(args.requestId) || {status:"waiting"};
    if(command==="finish_antigravity_desktop"){
      if(failFinish)throw Error("simulated interrupted finish");
      unsettled.delete(args.requestId);
      return;
    }
    throw Error("Unexpected analysis command "+command);
  };
  await useDesktopFixture(mock);
  await page.locator("#analysis-settings-toggle").click();
  await page.locator("#tjd-setting-provider").selectOption("antigravity-desktop");
  await page.locator("#tjd-desktop-linked").check();
  await page.locator("#tjd-settings-save").click();
  await importFiles(piFile("恢复投递","desktop-recovery"),/新增 1/);
  await open("pi","恢复投递");await page.locator("#analysis-chat-toggle").click();
  async function send(q){
    await page.locator("#analysis-question").fill(q);await page.locator("#analysis-submit").click();
    await page.locator("#analysis-desktop-pending:visible #analysis-desktop-cancel:enabled").waitFor();
    return calls.filter(c=>c.command==="begin_antigravity_desktop").at(-1).id;
  }
  async function waitForJournal(id){
    await page.waitForFunction(async target=>{
      const op=operation=>window.__TAURI__.core.invoke("library_operation",{operation});
      const [source]=await op({op:"list"});
      const state=(await op({op:"readAnalysisChat",id:source.id}))?.data.threads[0];
      return state && !state.pendingDesktop && (target?state.desktopToFinish?.includes(target):!state.desktopToFinish?.length);
    },id);
  }
  async function reopen(){
    await stop();await launch();await useDesktopFixture(mock);
    await open("pi","恢复投递");await page.locator("#analysis-chat-toggle").click();
  }
  const answer="已收取的答复",first=await send("第一问");
  answers.set(first,{status:"done",answer,sessionId:"11111111-1111-4111-8111-111111111111"});
  await page.locator("#analysis-desktop-refresh").click();
  await page.locator("#analysis-answer").getByText(answer,{exact:true}).waitFor();
  await waitForJournal(first);
  await page.locator("#analysis-question").fill("还在编辑的追问");
  await reopen();
  await page.locator("#analysis-status").filter({hasText:"simulated interrupted finish"}).waitFor();
  assert.equal(await page.locator("#analysis-question").inputValue(),"还在编辑的追问");
  assert.equal(calls.filter(c=>c.command==="begin_antigravity_desktop").length,1);
  failFinish=false;
  const second=await send("第二问");
  assert.equal(calls.filter(c=>c.command==="begin_antigravity_desktop").length,2);
  assert.ok(!unsettled.has(first));
  failFinish=true;
  await page.locator("#analysis-desktop-cancel").click();
  await waitForJournal(second);
  failFinish=false;
  await reopen();await waitForJournal(null);
  await page.locator("#analysis-answer").getByText(answer,{exact:true}).waitFor();
  assert.equal(await page.locator("#analysis-question").inputValue(),"第二问");
  assert.equal(unsettled.size,0);
  assert.equal(calls.filter(c=>c.command==="begin_antigravity_desktop").length,2);
});

test("Antigravity desktop native agentapi creates one project per source and resumes each side chat after restart", {timeout:150000}, async()=>{
  await stop();
  const uuid=()=>require("node:crypto").randomUUID();
  const manualProject=uuid(), first=uuid(), follow=uuid(), otherChat=uuid(), otherSource=uuid();
  const sourceA={sourceId:uuid(),sourceHarness:"dsh",sourceTitle:"矩阵实验"};
  const sourceB={...sourceA,sourceId:uuid()};
  const mainChat={...sourceA,chatId:uuid(),chatTitle:"检查计算结果"};
  const gemini=path.join(folder,"gemini"), profile=path.join(folder,"library");
  const local=path.join(folder,"local"), app=path.join(local,"Programs","antigravity");
  const bin=path.join(app,"resources","bin"), runner=path.join(bin,"language_server.exe");
  const shim=path.join(folder,"injected");
  for(const directory of [bin,shim,path.join(gemini,"config","projects")]) await fsp.mkdir(directory,{recursive:true});
  await fsp.writeFile(path.join(app,"Antigravity.exe"),"synthetic app marker");
  await fsp.writeFile(path.join(gemini,"agentapi-synthetic-fixture"),"local test");
  const projectDir=path.join(gemini,"config","projects");
  const userProject=JSON.stringify({id:manualProject,name:"Existing manual project"});
  await fsp.writeFile(path.join(projectDir,manualProject+".json"),userProject);
  await fsp.writeFile(path.join(shim,"agentapi.bat"),'@echo off\r\n"'+runner+'" agentapi %*\r\n');
  const compiler=path.join(process.env.WINDIR,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
  await exec(compiler,["/nologo","/target:exe","/codepage:65001","/r:System.Web.Extensions.dll","/out:"+runner,fixture("antigravity-agentapi.cs")],{windowsHide:true});
  const environment={TJD_ANTIGRAVITY_ROOT:gemini,LOCALAPPDATA:local};
  const invoke=(name,args={})=>page.evaluate(([n,a])=>window.__TAURI__.core.invoke(n,a),[name,args]);
  const poll=(requestId)=>invoke("poll_antigravity_desktop",{requestId});
  const oldApplication=process.env.TRAJECTORY_ANTIGRAVITY_V060, oldRequest=uuid();
  if(oldApplication){
    await launch(environment,oldApplication);
    await invoke("configure_antigravity_desktop_connection",{enabled:true,projectId:manualProject});
    await invoke("begin_antigravity_desktop",{requestId:oldRequest,projectId:manualProject,prompt:"Before the upgrade"});
    assert.equal((await poll(oldRequest)).status,"queued");
    await stop();
  }
  await launch(environment);
  assert.equal((await invoke("get_antigravity_desktop_connection")).enabled,Boolean(oldApplication));
  const delivered=async requestId=>{
    let result;
    for(let i=0;i<140;i++){
      result=await poll(requestId);
      if(result.status==="done")return result;
      assert.ok(["queued","waiting","working","candidate"].includes(result.status),result.message || result.status);
      await sleep(100);
    }
    assert.fail("Timed out waiting for desktop transcript: "+result?.status);
  };
  assert.equal((await poll(first)).status,"missing");
  const connected=await invoke("configure_antigravity_desktop_connection",{enabled:true});
  assert.equal(connected.enabled,true);
  assert.deepEqual(await fsp.readdir(projectDir),[manualProject+".json"]);
  const send=args=>invoke("begin_antigravity_desktop",{desktopLinked:true,permission:"full",...args});
  const chatModel=({sourceId,chatId})=>invoke("get_antigravity_desktop_chat_model",{sourceId,chatId});
  const catalog=await invoke("list_analysis_models",{provider:"antigravity-desktop"});
  for(const id of ["flash_lite","flash","pro"])assert.ok(catalog.models.some(m=>m.id===id),"desktop tier "+id);
  assert.equal((await chatModel(mainChat)).bound,false);
  const previousApplication=process.env.TRAJECTORY_ANTIGRAVITY_V061;
  if(previousApplication){await stop();await launch(environment,previousApplication);}
  const begin={...mainChat,requestId:first,prompt:"Synthetic question",model:"synthetic-model",clips:[{id:"R1.1",title:"selected event",text:"LOCAL-ONLY-SYNTHETIC"}]};
  const a=await send(begin);
  if(previousApplication){await stop();await launch(environment);}
  await assert.rejects(send({...begin,model:"flash_lite"}));
  assert.equal((await poll(first)).requestedModel,"synthetic-model");
  const siblingArgs={...sourceA,chatId:uuid(),chatTitle:"另一条侧聊",requestId:otherChat,prompt:"Verify project evidence directory",model:"pro",
    clips:[{id:"R1.index1",title:"索引",text:"R1.1"},{id:"R1.1",title:"工具调用",text:"LOCAL-ONLY-SYNTHETIC"}]};
  await assert.rejects(send({...siblingArgs,desktopLinked:false}));
  await assert.rejects(send({...siblingArgs,permission:"workspace"}));
  const sibling=await send(siblingArgs);
  const separate=await send({...sourceB,chatId:mainChat.chatId,chatTitle:"同标题的另一条轨迹",requestId:otherSource,prompt:"Different source"});
  assert.equal(a.projectId,sibling.projectId);
  assert.notEqual(separate.projectId,a.projectId);
  assert.notEqual(a.projectId,manualProject);
  const registered=async id=>JSON.parse(await fsp.readFile(path.join(projectDir,id+".json"),"utf8"));
  assert.equal((await registered(a.projectId)).name,"Tj-DSH-矩阵实验");
  assert.equal((await registered(separate.projectId)).name,"Tj-DSH-矩阵实验 (2)");
  assert.deepEqual((await fsp.readdir(projectDir)).sort(),[manualProject,a.projectId,separate.projectId].map(id=>id+".json").sort());
  assert.equal((await poll(first)).status,"queued");
  const workers=[];
  async function startWorker(projectId,legacy=false){
    const sidecarId=legacy?"trajectory-desk":"trajectory-desk-"+projectId;
    const config=JSON.parse(await fsp.readFile(path.join(gemini,"config","config.json"),"utf8"));
    assert.equal(config.sidecars[sidecarId].projectId,projectId);
    assert.equal(config.sidecars[sidecarId].enabled,true);
    const manifest=JSON.parse(await fsp.readFile(path.join(gemini,"config","sidecars",sidecarId,"sidecar.json"),"utf8"));
    assert.match(path.basename(manifest.command),/^tjd-antigravity-[a-f0-9]{64}\.exe$/);
    const env={...process.env,...environment,ANTIGRAVITY_EXECUTABLE_DATA_DIR:shim,TJD_FIXTURE_PROJECT:config.sidecars[sidecarId].projectId};
    if(!legacy) {
      const project=await registered(projectId);
      env.TJD_FIXTURE_WORKSPACE=require("node:url").fileURLToPath(project.projectResources.resources[0].folderUri.replace(/%3a/i,":"));
      assert.ok(project.permissionGrants.permissionGrants.allow.includes("read_file(*)"));
      assert.ok(project.permissionGrants.permissionGrants.allow.includes("write_file(*)"));
      assert.equal(project.settings.fileAccessPolicy,"AGENT_SETTING_POLICY_ALLOW");
      assert.equal(project.settings.permissionPreset,"AGENT_PERMISSION_PRESET_TURBO");
    }
    if(legacy)env.TJD_FIXTURE_OLD_SIDECAR="1";
    const pathKey=Object.keys(env).find(k=>k.toLowerCase()==="path");
    env[pathKey]=shim+path.delimiter+env[pathKey];
    const proc=spawn(manifest.command,manifest.args,{env,stdio:"ignore",windowsHide:true});
    const exited=new Promise((resolve,reject)=>proc.once("exit",resolve).once("error",reject));
    workers.push({proc,exited});
  }
  const sentOnce=async id=>{
    const lines=(await fsp.readFile(path.join(gemini,"dispatch-"+id+".jsonl"),"utf8")).trim().split("\n");
    assert.equal(lines.length,1,"one native delivery for "+id);
    return JSON.parse(lines[0]);
  };
  try{
    if(oldApplication)await startWorker(manualProject,true);
    await startWorker(a.projectId);
    await startWorker(separate.projectId);
    await stop();
    await launch(environment);
    const reply=await delivered(first);
    if(oldApplication){
      const oldReply=await delivered(oldRequest);
      assert.equal((await sentOnce(oldRequest)).project,manualProject);
      assert.notEqual(oldReply.sessionId,reply.sessionId);
      await invoke("finish_antigravity_desktop",{requestId:oldRequest});
    }
    assert.equal(reply.answer,"reply to new-conversation with evidence");
    const otherReply=await delivered(otherSource), siblingReply=await delivered(otherChat);
    assert.equal(siblingReply.answer,"reply to new-conversation with evidence");
    assert.equal(new Set([reply.sessionId,otherReply.sessionId,siblingReply.sessionId]).size,3);
    assert.deepEqual(await sentOnce(first),{operation:"new-conversation",project:a.projectId,conversation:reply.sessionId,title:mainChat.chatTitle,model:"synthetic-model"});
    assert.equal(reply.requestedModel,"synthetic-model");
    assert.equal(siblingReply.requestedModel,"pro");
    assert.equal((await sentOnce(otherChat)).model,"pro");
    assert.equal((await sentOnce(otherSource)).model,null);
    assert.equal((await sentOnce(otherSource)).project,separate.projectId);
    assert.equal((await sentOnce(otherChat)).title,siblingArgs.chatTitle);
    const projectEvidence=requestId=>path.join(profile,"Antigravity Projects",a.projectId,"TjD Requests",requestId,"evidence");
    const evidence=previousApplication?path.join(profile,"antigravity-analysis",first,"evidence"):projectEvidence(first);
    await fsp.writeFile(path.join(evidence,"foreign-notes.txt"),"test user note");
    await invoke("finish_antigravity_desktop",{requestId:first});
    assert.equal((await poll(first)).status,"missing");
    assert.ok(!fs.existsSync(path.join(evidence,"R1.1.txt")));
    assert.equal(await fsp.readFile(path.join(evidence,"foreign-notes.txt"),"utf8"),"test user note");
    await stop();await launch(environment);
    const continuation={...mainChat,sourceTitle:"用户重命名的轨迹",requestId:follow,prompt:"Follow up",
      previousSession:otherReply.sessionId}; // A stale 0.6.0 client hint must not redirect this chat.
    assert.deepEqual(await chatModel(mainChat),{bound:true,requestedModel:"synthetic-model"});
    assert.deepEqual(await chatModel(siblingArgs),{bound:true,requestedModel:"pro"});
    await assert.rejects(send({...continuation,requestId:uuid(),model:"flash_lite"}));
    assert.equal((await send(continuation)).projectId,a.projectId);
    await send(continuation);
    const followReply=await delivered(follow);
    assert.equal(followReply.answer,"reply to send-message");
    assert.equal(followReply.sessionId,reply.sessionId);
    assert.equal(followReply.requestedModel,"synthetic-model");
    assert.deepEqual(await sentOnce(follow),{operation:"send-message",project:a.projectId,conversation:reply.sessionId,title:null,model:null});
    assert.equal((await fsp.readdir(projectDir)).length,3);
    for(const requestId of [follow,otherChat,otherSource])await invoke("finish_antigravity_desktop",{requestId});
    const lower=uuid();
    await send({...continuation,requestId:lower,permission:"workspace"});
    const lowered=await registered(a.projectId);
    assert.equal(lowered.settings.permissionPreset,"AGENT_PERMISSION_PRESET_DEFAULT");
    assert.equal(lowered.settings.fileAccessPolicy,"AGENT_SETTING_POLICY_ASK");
    assert.ok(!lowered.permissionGrants.permissionGrants.allow.includes("write_file(*)"));
    assert.equal((await delivered(lower)).sessionId,reply.sessionId);
    await invoke("finish_antigravity_desktop",{requestId:lower});
    await invoke("configure_antigravity_desktop_connection",{enabled:false});
    for(let i=0;i<90 && workers.some(w=>w.proc.exitCode===null);i++)await sleep(100);
    assert.ok(workers.every(w=>w.proc.exitCode===0),"all project workers exit on disable");
    assert.equal(await fsp.readFile(path.join(projectDir,manualProject+".json"),"utf8"),userProject);
  }finally{
    for(const {proc} of workers)if(proc.exitCode===null)proc.kill();
    await Promise.all(workers.map(w=>w.exited));
  }
});

// Integration checks below always use the isolated WebView and SQLite profile
// prepared by beforeEach. These tests do not require a model or a real Vault.
async function nativePath(file,save=true){
  await exec("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(__dirname,"native-window.ps1"),
    "-ApplicationProcess",String(host.pid),"-SavePath",file],{windowsHide:true,timeout:35000});
  if(save){
    for(let i=0;i<180 && !fs.existsSync(file);i++)await sleep(100);
    assert.ok(fs.existsSync(file),"File was not created by the save dialog");
  }
}
function syntheticTask(child=false){
  const id=child?"little-test-worker":"test-owner";
  const stamp=n=>new Date(1720000000000+n*1000).toISOString();
  const type=(type,payload,n)=>({type,payload,timestamp:stamp(n)});
  const rows=[
    type("session_meta",{id,cwd:"D:\\research\\matrix",...(child?{parent_thread_id:"test-owner",agent_path:"/root/worker"}:{})},0),
    type("event_msg",{type:"task_started",turn_id:id},1),
    type("event_msg",{type:"user_message",message:child?"核对数值":"矩阵工作区测试"},2),
    type("response_item",{type:"function_call",call_id:id+"-tool",name:"exec_command",
      arguments:JSON.stringify({cmd:child?"echo start\n"+"x ".repeat(500)+"\nlate_evidence_1234\nprintf done":"echo independent"})},3),
    type("response_item",{type:"function_call_output",call_id:id+"-tool",output:child?"PASS workload=matrix 0.75 ms":"ok"},4),
    type("token_usage_record",{response_id:id+"-response",thread_token_usage:{total_tokens:child?20:30}},5),
    type("event_msg",{type:"task_complete",turn_id:id,duration_ms:child?5000:6000},child?6:7)
  ];
  return {name:id+".jsonl",mimeType:"application/x-ndjson",buffer:Buffer.from(rows.map(v=>JSON.stringify(v)).join("\n"))};
}

test("workspace: task stats, indexed search, cited lines, project tabs, notes, links and lab",async()=>{
  const faults=[];page.on("pageerror",e=>faults.push(e.message));
  const second={name:"tab-pi.jsonl",mimeType:"application/x-ndjson",buffer:fs.readFileSync(piFile("第二个会话","tab-pi",1))};
  await importFiles([syntheticTask(),syntheticTask(true),second],/新增 3/);
  await page.locator(".ws-report-open").click();
  assert.equal(await page.locator("#ws-audit .ws-report-item").count(),3);
  await page.locator("#ws-audit [data-ws-close]").click();
  await open("codex","矩阵工作区测试");
  await page.locator('.ws-project[title*="matrix"]').waitFor();
  await page.locator("#nav-task").click();
  await page.locator('.ws-lane').nth(1).waitFor();
  await page.locator('#metrics[data-scope=task]').waitFor();
  const values=()=>page.locator("#metrics dd").allTextContents();
  assert.equal((await values()).at(-1),"50");
  await page.locator("#metrics-scope").selectOption("thread");
  assert.equal((await values()).at(-1),"30");
  await page.keyboard.press("Control+k");
  await page.locator("#ws-scope").selectOption("thread");
  await page.locator("#ws-query").fill("late_evidence_1234");
  await page.locator("#ws-matches").filter({hasText:/^0 个事件/}).waitFor();
  await page.locator("#ws-scope").selectOption("task");
  await page.locator(".ws-hit").waitFor();
  assert.equal(await page.locator(".ws-hit").count(),1);
  assert.match(await page.locator(".ws-hit").textContent(),/第 3 行/);
  await page.locator("#ws-cite-results").click();
  await page.locator("#analysis-preview-toggle").click();
  await page.waitForFunction(()=>document.querySelector("#analysis-match-text").textContent.includes("late_evidence_1234"));
  await page.locator("#analysis-chat-close").click();
  await page.keyboard.press("Control+k");await page.locator("#ws-query").fill("late_evidence_1234");
  await page.locator(".ws-hit .ws-open-result").click();
  await page.locator(".ws-focus").waitFor();
  assert.equal(await page.locator(".ws-focus").innerText(),"late_evidence_1234");
  const uri=await page.evaluate(()=>desktop.workspace.link(analysisSource(),selected));
  assert.ok(uri.startsWith("tjd://event?"));assert.ok(!uri.includes("late_evidence"));
  await page.locator(".ws-focus").evaluate(node=>{
    const range=document.createRange();range.selectNodeContents(node);
    const s=getSelection();s.removeAllRanges();s.addRange(range);
    node.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:250}));
  });
  await page.getByRole("menuitem",{name:"引用所选内容"}).waitFor();await page.keyboard.press("Escape");
  await page.locator('#rows [aria-pressed=true]').click({button:"right"});
  await page.getByRole("menuitem",{name:"添加或编辑批注…"}).click();
  await page.locator("#ws-star").check();await page.locator('#ws-editor [value="关键决策"]').check();
  await page.locator("#ws-tags").fill("矩阵，CUDA");await page.locator("#ws-note").fill("验证 XYZNote4321");
  await page.locator("#ws-note-form [type=submit]").click();
  await page.locator("#ws-editor").waitFor({state:"hidden"});
  await page.locator("#nav-notes").click();
  await page.locator(".ws-note-card").waitFor();
  assert.match(await page.locator(".ws-note-card").innerText(),/关键决策/);
  await open("pi","第二个会话");
  assert.equal(await page.locator(".ws-tab").count(),3);
  await page.keyboard.press("Control+k");await page.locator("#ws-query").fill("XYZNote4321");
  await page.locator("#ws-results .ws-quick").filter({hasText:"XYZNote4321"}).click();
  await page.waitForFunction(()=>selected?.kind==="tool" && trace.tokenThread?.parent==="test-owner");
  await page.locator("#nav-lab").click();
  await page.locator('[data-lab-section="compare"]').click();
  await page.getByLabel("选择对比会话",{exact:true}).selectOption({index:1});
  await page.getByRole("button",{name:"加入对比",exact:true}).click();
  await page.locator("#lab-view table").first().waitFor();
  await page.getByRole("button",{name:"比较整个任务",exact:true}).click();
  await page.locator("#lab-view table").nth(1).waitFor();
  assert.match(await page.locator("#lab-view table").nth(1).innerText(),/任务 Tokens/);
  assert.match(await page.locator("#lab-view table").nth(1).innerText(),/\b50\b/);
  await page.locator("#nav-trace").click();
  await page.locator("#nav-lab").click();
  await page.locator('#lab-view [data-lab-section="compare"][aria-pressed="true"]').waitFor();
  assert.equal(await page.locator("#lab-view table").count(),2);
  await page.getByRole("button",{name:"导出报告",exact:true}).click();
  await page.getByRole("button",{name:"保存 Markdown",exact:true}).click();
  const comparison=path.join(folder,"comparison.md");
  await nativePath(comparison);
  const contents=fs.readFileSync(comparison,"utf8");
  assert.match(contents,/## 任务总量/);assert.match(contents,/XYZNote4321/);
  await page.locator('[data-lab-section="diff"]').click();
  await page.locator('[data-lab-section="experiments"]').click();
  await page.getByRole("button",{name:"导出报告",exact:true}).click();
  await page.locator("#lab-view dialog[open] #window-close").waitFor();await page.keyboard.press("Escape");
  await stop();await launch();
  await page.keyboard.press("Control+k");await page.locator("#ws-query").fill(uri);
  await page.locator("#ws-results .ws-quick").filter({hasText:"前往事件"}).click();
  await page.waitForFunction(()=>selected?.kind==="tool" && trace.tokenThread?.parent==="test-owner");
  await page.locator("#nav-notes").click();
  await page.locator(".ws-note-card").filter({hasText:"XYZNote4321"}).waitFor();
  await stop();await launch({},executable,[uri]);
  await page.waitForFunction(()=>selected?.kind==="tool" && trace.tokenThread?.parent==="test-owner");
  assert.equal(await page.evaluate(()=>view),"trace");
  assert.deepEqual(faults,[]);
});

test("workspace: research confirmations, valid best, target and code changes survive restart",async()=>{
  const id="local-bench";
  const rows=[],faults=[];
  page.on("pageerror",e=>faults.push(e.message));
  const event=(type,payload)=>rows.push({type,payload,timestamp:new Date(1740000000000+rows.length*1000).toISOString()});
  event("session_meta",{id,cwd:"D:\\test"});
  event("event_msg",{type:"task_started",turn_id:id});
  event("event_msg",{type:"user_message",message:"对照微基准"});
  function tool(name,input,output){
    const call_id=id+rows.length;
    event("response_item",{type:"function_call",call_id,name,arguments:JSON.stringify(input)});
    event("response_item",{type:"function_call_output",call_id,output});
  }
  for(const [n,latency,ok] of [[16,8,true],[32,5,true],[64,1,false]]){
    tool("write_file",{path:"bench.cu",content:"int tile = "+n+";\n"},"saved");
    tool("exec_command",{cmd:"run-test --tile "+n},"workload=A latency_ms="+latency+" correct="+ok);
    event("token_usage_record",{response_id:"r"+n,thread_token_usage:{total_tokens:n*7}});
  }
  event("event_msg",{type:"task_complete",turn_id:id,duration_ms:19000});
  await importFiles({name:"bench.jsonl",mimeType:"application/x-ndjson",buffer:Buffer.from(rows.map(v=>JSON.stringify(v)).join("\n"))},/新增 1/);
  await open("codex","对照微基准");
  await page.locator("#nav-lab").click();
  const lab=page.locator("#lab-view");
  await lab.locator(".lab-item").nth(2).waitFor();
  assert.equal(await lab.locator(".lab-item").count(),3);
  assert.match(await lab.locator(".lab-metrics").innerText(),/0 \/ 3/);
  for(const latency of [8,5,1]){
    await lab.locator(".lab-item").filter({hasText:latency+" ms"}).first().click();
    await lab.getByRole("button",{name:"核对并确认",exact:true}).click();
    await lab.getByRole("button",{name:"确认并保存",exact:true}).click();
    await lab.locator("dialog[open]").waitFor({state:"detached"});
  }
  await lab.getByLabel("目标值",{exact:true}).fill("6");
  await lab.getByRole("button",{name:"应用",exact:true}).click();
  await lab.locator(".lab-metrics").filter({hasText:"3 / 0"}).waitFor();
  assert.match(await lab.locator(".lab-metrics").innerText(),/5 ms/);
  await lab.getByLabel("曲线横轴",{exact:true}).selectOption("tokens");
  await lab.getByLabel("曲线内容",{exact:true}).selectOption("best");
  await lab.locator('[data-lab-section="diff"]').click();
  await lab.getByLabel("版本 A",{exact:true}).selectOption("0");
  await lab.getByLabel("版本 B",{exact:true}).selectOption("2");
  const diff=await lab.locator(".lab-diff-row").allTextContents();
  assert.match(diff.join("\n"),/int tile = 16/);assert.match(diff.join("\n"),/int tile = 64/);
  await stop();await launch();
  await open("codex","对照微基准");await page.locator("#nav-lab").click();
  await page.locator('[data-lab-section="experiments"]').click();
  await page.locator(".lab-metrics").filter({hasText:"3 / 0"}).waitFor();
  assert.equal(await page.getByLabel("目标值",{exact:true}).inputValue(),"6");
  assert.match(await page.locator(".lab-metrics").innerText(),/5 ms/);
  await page.locator('[data-lab-section="diff"]').click();
  await page.getByLabel("版本 A",{exact:true}).selectOption("0");
  await page.getByLabel("版本 B",{exact:true}).selectOption("2");
  assert.deepEqual(await page.locator(".lab-diff-row").allTextContents(),diff);
  assert.deepEqual(faults,[]);
});

test("workspace: native task archive, recycling, restoration and duplicate-safe import",async()=>{
  await importFiles([syntheticTask(),syntheticTask(true)],/新增 2/);
  await open("codex","矩阵工作区测试");
  const file=path.join(folder,"task.tjd");
  await page.locator("#export-toggle").click();await page.locator("#save-task").click();
  await page.locator("#ws-prompt-ok").click();
  await nativePath(file);
  await page.locator("#notice").filter({hasText:"已导出任务"}).waitFor();
  await page.locator("#workspace-manage").click();await page.locator("#lt-all").check();
  await page.locator("#lt-recycle").click();await page.locator("#ws-prompt-ok").click();
  await page.waitForFunction(()=>libraryRows.length===0);
  await page.locator('#lt-main [data-section="trash"]').click();
  await page.waitForFunction(()=>document.querySelectorAll("#lt-rows input[type=checkbox]").length===2);
  await page.locator("#lt-all").check();await page.locator("#lt-restore").click();await page.locator("#ws-prompt-ok").click();
  await page.waitForFunction(()=>libraryRows.length===2);await page.locator("#lt-close").click();
  await stop();
  // Use a separate, fresh SQLite folder for the same-machine transfer.
  const next=path.join(folder,"empty-profile");fs.mkdirSync(next);
  const first=folder;folder=next;
  try{
    await launch();
    await page.locator("#workspace-manage").click();await page.locator('#lt-main [data-section="backup"]').click();
    for(let i=0;i<2;i++){
      await page.locator("#lt-import").click();await page.locator("#ws-prompt-ok").click();
      await nativePath(file,false);
      await page.waitForFunction(()=>document.querySelector("#library-tools").getAttribute("aria-busy")!=="true");
      await page.waitForFunction(()=>libraryRows.length===2);
    }
    await page.locator("#lt-close").click();
    await open("codex","矩阵工作区测试");
    assert.equal(await page.locator(".thread-children .session-line").count(),1);
    assert.equal(await page.evaluate(()=>desktop.workspace.task().length),2);
  }finally{folder=first;}
});

test("workspace: an explicitly linked file updates only its matching branch and retains personal data",async()=>{
  const file=piFile("增量实验","local-update");
  await importFiles(file,/新增 1/);await open("pi","增量实验");
  await page.evaluate(async()=>{await desktop.workspace.editEvent(analysisSource(),selected,true);});
  await page.locator("#nav-info").click();
  await page.locator("#ws-current-audit").getByRole("button",{name:"关联源文件…"}).click();
  await nativePath(file,false);
  await page.locator("#ws-current-audit").getByText("解除关联",{exact:true}).waitFor();
  const other=piFile("不同会话","other-session");
  await page.locator("#ws-current-audit").getByRole("button",{name:"关联源文件…"}).click();
  await nativePath(other,false);
  await page.waitForFunction(()=>document.getElementById("notice").textContent.includes("不包含这条会话"));
  const stored=await page.evaluate(()=>__TAURI__.core.invoke("local_source",{id:book.id,action:"status"}));
  assert.equal(stored.path.toLowerCase(),file.toLowerCase());
  piFile("增量实验","local-update",1);
  await page.getByRole("button",{name:"检查来源"}).click();
  await page.getByRole("button",{name:"读取新增内容"}).click();
  await page.waitForFunction(()=>trace.events.some(e=>e.text==="继续"));
  assert.equal(await page.evaluate(()=>libraryRows.length),1);
  assert.equal(await page.evaluate(async()=> (await desktop.workspace.annotations(analysisSource(),true)).length),1);
  fs.writeFileSync(file,fs.readFileSync(file,"utf8").replace("增量实验","有分歧的内容"));
  const status=await page.evaluate(async()=>desktop.workspace.updateSources([book.id]));
  assert.match(status,/分歧/);
  assert.equal(await page.evaluate(()=>trace.events.find(e=>e.kind==="user").text),"增量实验");
  await page.getByRole("button",{name:"解除关联"}).click();await page.locator("#ws-prompt-ok").click();
  await page.locator("#ws-current-audit").getByText("已解除关联。").waitFor();
});

test("workspace: redacted HTML never contains secret text, source paths, editable controls or other chats",async()=>{
  const file=piFile("分享验收","safe-share",1);
  const text=fs.readFileSync(file,"utf8").replace("继续","正在检查 C:\\\\Users\\\\Happy\\\\pin.md").replace('"role":"user"','"role":"user","api_key":"share-sensitive"');
  fs.writeFileSync(file,text);await importFiles(file,/新增 1/);await open("pi","分享验收");
  await page.locator("#export-toggle").click();await page.locator("#save-redacted").click();
  await page.locator("#ws-literals").fill("分享验收");await page.locator("#ws-share-preview").click();
  await page.locator("#ws-share-save:enabled").click();
  const out=path.join(folder,"redacted.html");await nativePath(out);
  const html=fs.readFileSync(out,"utf8");
  for(const secret of ["share-sensitive","Happy","分享验收","ws-share-preview","workspace-manage","analysis-question"])
    assert.ok(!html.includes(secret),secret);
  assert.ok(html.includes("data-reader-only"));
  assert.equal(await page.evaluate(()=>trace.events.some(e=>e.text==="分享验收")),true);
});
