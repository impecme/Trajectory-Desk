const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const viewer = process.env.VIEWER_HTML || path.join(__dirname, "..", "web", "viewer.html");
const {sample,sampleFile,sampleBookmark}=require("./fixtures/dsh-sample.cjs");
let browser;
before(async () => {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : "chromium") });
});
after(async () => { await browser?.close(); });

async function openPage(t, file = viewer, width = 1480) {
  const context = await browser.newContext({ offline: true, viewport: { width, height: 960 }, acceptDownloads: true });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(pathToFileURL(path.resolve(file)).href);
  await page.locator('#library[data-ready="true"]:visible, #title:not(:empty):visible').first().waitFor();
  return page;
}
async function addAndOpen(page,file,name) {
  await page.locator("#files").setInputFiles(file);
  const row=page.locator(".library-row").filter({has:page.locator(".row-meta").filter({hasText:name})});
  await row.locator(".open-conversation").click();
  await page.waitForFunction(name=>!document.getElementById("reader").hidden && document.getElementById("file-name").textContent===name,name);
}
async function loadSession(page,file){await addAndOpen(page,file,path.basename(file));}
async function hoverTurns(page){
  await page.locator("#turn-icons button").first().hover();
  const nav=page.getByRole("navigation",{name:"轮次目录"});
  await nav.waitFor();
  return nav;
}

test("Antigravity file and directory ZIP retain times, tool inputs and returns, and the final revision of each step",async t=>{
  const dir=path.join(__dirname,"fixtures");
  for(const filename of ["antigravity.jsonl","antigravity.zip"]){
    const page=await openPage(t);
    await loadSession(page,path.join(dir,filename));
    const state=await page.evaluate(async()=>({
      source:trace.source,id:trace.meta.id,turns:trace.groups.filter(g=>g.n>0).length,
      users:trace.events.filter(e=>e.kind==="user").map(e=>e.text),
      answers:trace.events.filter(e=>e.kind==="assistant").map(e=>e.text),
      tools:trace.events.filter(e=>e.kind==="tool").map(e=>[e.title,e.input,e.output,e.status,e.start,e.end]),
      raw:await materialize(current)
    }));
    assert.equal(state.source,"antigravity");
    assert.equal(state.turns,2);
    assert.deepEqual(state.users,["核对 Antigravity 会话","继续复核"]);
    assert.deepEqual(state.answers,["已核对文件"]);
    assert.deepEqual(state.tools,[
      ["view_file",{AbsolutePath:"/work/demo.txt"},"示例文件内容","returned",Date.parse("2026-11-19T10:20:31.020Z"),Date.parse("2026-11-19T10:20:32.040Z")],
      ["run_command",{CommandLine:"synthetic-check"},"模拟错误","error",Date.parse("2026-11-19T11:20:31.020Z"),Date.parse("2026-11-19T11:20:32.040Z")]
    ]);
    assert.equal(state.raw,fs.readFileSync(path.join(dir,"antigravity.jsonl"),"utf8"));
    if(filename.endsWith(".zip")){
      assert.equal(state.id,"12345678-1234-4321-abcd-1234567890ab");
      const shared=await openPage(t,await exportView(page,t,"保存完整会话"));
      const offline=await shared.evaluate(async()=>[trace.meta.id,await materialize(current)]);
      assert.deepEqual(offline,[state.id,state.raw]);
    }
  }
});

test("Antigravity preserves distinct prompts when a rewind reuses a step index, and flags a truncated export",async t=>{
  const page=await openPage(t);
  const [first]=fixture("antigravity");
  const later={...first,created_at:"2026-11-19T10:22:01Z",content:"<USER_REQUEST>重新提问</USER_REQUEST>",truncated_fields:["content"]};
  await loadRows(page,"transcript.jsonl",[first,later,first]);
  const prompts=await page.evaluate(()=>trace.events.filter(e=>e.kind==="user").map(e=>[e.text,e.ordinalAnchor]));
  assert.deepEqual(prompts.map(row=>row[0]),["核对 Antigravity 会话","重新提问"]);
  assert.notEqual(prompts[0][1],prompts[1][1]);
  assert.match(await page.locator("#notice").textContent(),/截短了 1 个步骤/);
});

test("each turn has a numbered shortcut with hover details, keyboard and direct touch navigation",async t=>{
  const page=await openPage(t);
  await loadSession(page,path.join(__dirname,"fixtures","cc.jsonl"));
  const icons=page.locator("#turn-icons button");
  assert.deepEqual(await icons.allTextContents(),["01","02"]);
  const nav=page.getByRole("navigation",{name:"轮次目录"});
  for(const [width,height] of [[1420,900],[780,550]]){
    await page.setViewportSize({width,height});
    assert.equal(await nav.isVisible(),false);
    const before=await page.locator(".reading-main").boundingBox();
    await hoverTurns(page);
    const link=nav.locator("[data-jump]").first();
    await link.hover();
    assert.equal(await nav.isVisible(),true);
    assert.deepEqual(await page.locator(".reading-main").boundingBox(),before);
    await page.mouse.move(width-5,2);
    await nav.waitFor({state:"hidden"});
    await icons.last().focus();
    await page.keyboard.press("ArrowRight");
    assert.ok(await nav.locator('[data-jump="2"]').evaluate(el=>el===document.activeElement));
    await page.keyboard.press("Escape");
    assert.ok(await icons.last().evaluate(el=>el===document.activeElement));
    await page.keyboard.press("Enter");
    assert.equal(await icons.last().getAttribute("aria-current"),"location");
    assert.match(await page.locator(".detail-path").innerText(),/轮次 02/);
    await page.keyboard.press("Escape");
  }
  const touch=await browser.newContext({offline:true,hasTouch:true,viewport:{width:390,height:680}});
  t.after(()=>touch.close());
  const mobile=await touch.newPage();
  await mobile.goto(pathToFileURL(path.resolve(viewer)).href);
  await loadSession(mobile,path.join(__dirname,"fixtures","cc.jsonl"));
  const touchIcon=mobile.locator('#turn-icons [data-jump="2"]');
  await touchIcon.tap();
  await mobile.getByRole("navigation",{name:"轮次目录"}).waitFor();
  assert.equal(await touchIcon.getAttribute("aria-current"),"location");
  await mobile.locator('#turn-links [data-jump="1"]').tap();
  assert.equal(await mobile.locator('#turn-icons [aria-current]').innerText(),"01");
  await mobile.locator("#turn-nav").waitFor({state:"hidden"});
});
test("restoring a saved info view reveals the selected turn when returning to the trace",async t=>{
  const page=await openPage(t);
  await page.setViewportSize({width:780,height:550});
  const rows=[{type:"session",version:3,id:"many-turns",timestamp:"2026-01-01T00:00:00Z"}];
  for(let i=1;i<=100;i++){
    rows.push({type:"message",id:"n"+i,parentId:i===1?null:"n"+(i-1),timestamp:"2026-01-01T00:00:00Z",
      message:{role:i%2?"user":"assistant",content:"记录 "+i}});
  }
  await loadRows(page,"fifty-turns.jsonl",rows);
  await page.locator('#turn-icons [data-jump="50"]').click();
  await page.locator("#nav-info").click();
  await page.locator("#back-library").click();
  await page.locator(".open-conversation").click();
  await page.locator("#nav-info[aria-current]").waitFor();
  await page.locator("#nav-trace").click();
  const active=page.locator("#turn-icons [aria-current]");
  assert.equal(await active.textContent(),"50");
  const list=await page.locator("#turn-icons").boundingBox(), item=await active.boundingBox();
  assert.ok(item.y>=list.y-1 && item.y+item.height<=list.y+list.height+1,"Active turn is visible in the rail");
});
function sampleTest(name, fn) {
  test(name, async t => {
    const page = await openPage(t);
    await addAndOpen(page,sampleFile(),"sample.jsonl");
    await fn(page, t);
  });
}

sampleTest("DSH title and turn navigation expose the end of the session", async page => {
  assert.equal(await page.locator("#title").innerText(), "采样日志检查");
  const directory = await hoverTurns(page);
  const turns = directory.getByRole("button");
  assert.equal(await turns.count(), 6);
  assert.match(await turns.nth(0).innerText(), /Token 上限/);
  assert.match(await turns.nth(1).innerText(), /已完成/);
  assert.match(await turns.nth(4).innerText(), /用户中断/);
  assert.match(await turns.nth(5).innerText(), /未记录结束/);
  await turns.nth(5).click();
  assert.match(await page.locator("#inspector-body").innerText(), /汇总样本读数/);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await hoverTurns(page);
  await turns.nth(5).click();
  const target = page.getByText("汇总样本读数", { exact: true }).last();
  await target.waitFor();
  const box = await target.boundingBox();
  const tabs=await page.locator(".view-nav").boundingBox();
  assert.ok(box.y < 960 && box.y >= tabs.y+tabs.height-1);
});

sampleTest("DSH prune keeps every output version under one invocation", async page => {
  await page.getByLabel("筛选事件类型").selectOption("tool");
  assert.match(await page.locator("#count").innerText(), /^210\s*\//);
  await page.getByLabel("搜索事件").fill("sample-compact");
  assert.equal(await page.locator("#rows .event-row").count(), 1);
  await page.locator("#rows .event-row").click();
  const versions=page.getByLabel("返回版本");
  assert.equal(await versions.locator("option").count(), 2);
  const first=await page.locator("#inspector-body .result-output pre").innerText();
  await versions.selectOption({index:1});
  const second=await page.locator("#inspector-body .result-output pre").innerText();
  assert.ok(second.length>0 && first.length>second.length);
  assert.match(await page.locator("#inspector-body").innerText(), /19 ms/);
  await page.getByRole("button",{name:"原始记录",exact:true}).click();
  const labels=await page.locator("#inspector-body .section-label>span").allTextContents();
  const rows=sample();
  const versionsInSource=r=>r.type==="tool/result" && r.data.message.toolCallId==="sample-compact";
  const original=rows.findIndex(versionsInSource),replacement=rows.findLastIndex(versionsInSource);
  assert.ok([original,replacement].every(n=>labels.includes("JSONL 第 "+(n+1)+" 行")));
  await page.getByRole("button",{name:"会话信息",exact:true}).click();
  assert.match(await page.locator("#info-body").innerText(),/压缩后返回\s+1/);
});

for(const source of ["cc","pi"]){
  test(source+" sibling branches have independent conversation and totals",async t=>{
    const page=await openPage(t);
    await loadSession(page,path.join(__dirname,"fixtures",source+".jsonl"));
    const select=page.getByLabel("切换分支",{exact:true});
    assert.equal(await select.locator("option").count(),2);
    const totals=page.locator("#metrics");
    assert.match(await totals.innerText(),/工具调用\s+2\s/);
    assert.match(await totals.innerText(),/分支 Tokens\s+22/);
    await page.getByRole("button",{name:"对话",exact:true}).click();
    assert.deepEqual(await page.locator(".chat-turn.user .prose").allTextContents(),["根问题","方案 B"]);
    await select.selectOption("n4");
    await page.getByText("A 的结果",{exact:true}).waitFor();
    assert.deepEqual(await page.locator(".chat-turn.user .prose").allTextContents(),["根问题","方案 A"]);
    assert.match(await totals.innerText(),/工具调用\s+1\s/);
    assert.match(await totals.innerText(),/分支 Tokens\s+12/);
  });
}

test("Codex times execution separately from the request and response",async t=>{
  const page=await openPage(t);
  await loadSession(page,path.join(__dirname,"fixtures","codex.jsonl"));
  await page.getByLabel("筛选事件类型").selectOption("tool");
  assert.equal(await page.locator("#rows .event-row").count(),1);
  await page.locator("#rows .event-row").click();
  const details=await page.locator("#inspector-body").innerText();
  assert.match(details,/工具执行\s+3 s/);
  assert.match(details,/调用往返\s+6 s/);
  assert.match(details,/exec_command_end\.duration/);
  await page.getByRole("button",{name:"原始记录",exact:true}).click();
  assert.equal(await page.locator("#inspector-body .section-label>span").count(),4);
});

sampleTest("long unrecorded gaps fold without changing the measured event",async page=>{
  const mode=page.getByLabel("时间轴显示方式");
  assert.equal(await mode.inputValue(),"folded");
  assert.match(await page.locator("#gap-notes").innerText(),/2 小时/);
  await page.getByLabel("搜索事件").fill("sample-selected");
  await page.locator("#rows .event-row").click();
  assert.match(await page.locator("#inspector-body").innerText(),/调用往返\s+18 ms/);
  await page.getByRole("button",{name:"放大时间轴"}).click();
  await mode.selectOption("wall");
  assert.equal(await page.locator("#gap-notes").isVisible(),false);
  assert.match(await page.locator("#metrics").innerText(),/2h 0m/);
  assert.match(await page.locator("#metrics").innerText(),/600/);
  assert.equal(await page.getByRole("button",{name:"还原完整时间轴"}).isEnabled(),true);
});

test("runtime merges overlapping turns, skips human waits and retains parallel execution",async t=>{
  const page=await openPage(t),base=1700000000000;
  const row=(type,offset,turn,data={})=>({type,time:base+offset,data:{turn,...data}});
  const rows=[{type:"session",version:4,createdAt:base},
    row("turn/start",0,1),row("tool/call",1000,1,{callId:"q",name:"request_user_input"}),
    row("tool/call",2000,1,{callId:"cmd",name:"run"}),row("tool/result",4000,1,{callId:"cmd",result:"ok"}),
    row("tool/result",8000,1,{callId:"q",result:"yes"}),row("turn/start",9000,2),
    row("turn/end",10000,1),row("turn/end",12000,2),
    row("turn/start",3600000,3),row("turn/end",3601000,3)];
  await loadRows(page,"runtime.jsonl",rows);
  const runtime=page.locator("#metrics .metric").filter({hasText:"运行时长"});
  assert.equal(await runtime.locator("dd").innerText(),"8 s");
  assert.match(await page.locator("#metrics").innerText(),/记录跨度\s+1h 0m/);
  await page.getByLabel("时间轴显示方式").selectOption("wall");
  assert.equal(await runtime.locator("dd").innerText(),"8 s");
  const shared=await openPage(t,await exportView(page,t,"保存完整会话"));
  assert.match(await shared.locator("#metrics").innerText(),/运行时长\s+8 s/);
});

test("runtime uses native Codex completions, tracks unfinished turns, and distinguishes missing timestamps",async t=>{
  const page=await openPage(t),base=1700000000000;
  const event=(offset,payload)=>({type:"event_msg",timestamp:new Date(base+offset).toISOString(),payload});
  const measure=rows=>page.evaluate(rows=>normalise(readRows(rows.map(r=>JSON.stringify(r)).join("\n")),{name:"test"}).runtime,rows);
  const head={type:"session_meta",payload:{id:"timing"}};
  const closed=[head,event(0,{type:"task_started",turn_id:"one"}),
    event(10500,{type:"task_complete",turn_id:"one",duration_ms:10200}),
    event(4010000,{type:"turn_aborted",turn_id:"two",started_at:1700004000,completed_at:1700004003,duration_ms:3100})];
  assert.deepEqual(await measure(closed),{ms:13300,estimated:false,partial:false});
  assert.deepEqual(await measure([...closed,event(5000000,{type:"task_started",turn_id:"open"}),
    event(5001000,{type:"agent_message",message:"仍在运行"})]),{ms:14300,estimated:true,partial:true});
  assert.deepEqual(await measure([head,event(0,{type:"user_message",message:"只有提问"})]),{ms:null,estimated:false,partial:true});
  assert.deepEqual(await measure([head,event(0,{type:"task_started",turn_id:"zero"}),event(0,{type:"task_complete",turn_id:"zero",duration_ms:0})]),{ms:0,estimated:false,partial:false});
  assert.deepEqual(await measure([head,event(0,{type:"task_started"}),event(1000,{type:"task_complete"}),
    event(3600000,{type:"task_started"}),event(3602000,{type:"task_complete"})]),{ms:3000,estimated:false,partial:false});
});

test("Codex fork replay clocks do not downgrade a native duration; unfinished snapshots identify their turn",async t=>{
  const page=await openPage(t),base=1700000000000,replay=base+86400000;
  const row=(offset,type,payload)=>({timestamp:new Date(replay+offset).toISOString(),type,payload});
  const rows=[row(0,"session_meta",{id:"materialized-fork"}),
    row(0,"event_msg",{type:"task_started",turn_id:"parent-turn",started_at:base/1000}),
    row(1,"response_item",{type:"function_call",call_id:"q",name:"request_user_input",arguments:"{}"}),
    row(2,"response_item",{type:"function_call_output",call_id:"q",output:"OK"}),
    row(3,"event_msg",{type:"task_complete",turn_id:"parent-turn",completed_at:base/1000+4,duration_ms:3799})];
  await loadRows(page,"fork.jsonl",rows);
  const metric=page.locator("#metrics .metric").filter({hasText:"运行时长"});
  assert.doesNotMatch(await metric.innerText(),/约|部分/);
  rows.push(row(1000,"event_msg",{type:"task_started",turn_id:"open"}),
    row(4000,"event_msg",{type:"agent_message",message:"处理中"}));
  const snapshot=await openPage(t);
  await loadRows(snapshot,"open.jsonl",rows);
  const partial=snapshot.locator("#metrics .metric").filter({hasText:"运行时长"});
  assert.match(await partial.innerText(),/约.*部分/s);
  assert.match(await partial.getAttribute("title"),/第 2 轮.*结束记录/);
});

test("Codex tool status uses the native command exit code over text printed by the command",async t=>{
  const page=await openPage(t);
  const rows=[{type:"session_meta",payload:{id:"exit-codes"}}];
  for(const [id,code,type] of [["failed",1,"item_completed"],["printed",0,"item_completed"],["legacy",0,"exec_command_end"]]){
    rows.push({type:"response_item",payload:{type:"function_call",name:"exec_command",call_id:id,arguments:"{}"}},
      {type:"response_item",payload:{type:"function_call_output",call_id:id,output:"example\nExit code: 9"}});
    rows.push({type:"event_msg",payload:type==="item_completed"?{type,item:{type:"CommandExecution",id,
      status:code?"failed":"completed",exit_code:code}}:{type,call_id:id,exit_code:code}});
  }
  const statuses=await page.evaluate(rows=>normalise(readRows(rows.map(r=>JSON.stringify(r)).join("\n")),{name:"codes"})
    .events.filter(e=>e.kind==="tool").map(e=>[e.callId,e.status==="error",statusLabel(e)]),rows);
  assert.deepEqual(statuses.map(x=>x.slice(0,2)),[["failed",true],["printed",false],["legacy",false]]);
  assert.match(statuses[0][2],/退出码 1/);
});

test("Claude native runtime belongs to its branch and message-only Pi turns exclude the gap between prompts",async t=>{
  const page=await openPage(t);
  const cc=fixture("cc"),pi=fixture("pi");
  cc.push({type:"system",subtype:"turn_duration",uuid:"timing-a",parentUuid:"n4",sessionId:"cc-check",
    timestamp:"2026-11-18T00:00:04.000Z",durationMs:800});
  cc.push({type:"system",subtype:"turn_duration",uuid:"timing-b",parentUuid:"n6",sessionId:"cc-check",
    timestamp:"2026-11-18T00:00:06.000Z",durationMs:450});
  const durations=await page.evaluate(({cc,pi})=>{
    function measure(rows,leaf){return normalise(readRows(rows.map(r=>JSON.stringify(r)).join("\n")),{name:"branch"},leaf).runtime;}
    return [measure(cc,"timing-a"),measure(cc,"timing-b"),measure(pi,"n6")];
  },{cc,pi});
  assert.deepEqual(durations.map(r=>r.ms),[1800,1450,2000]);
  assert.ok(durations.every(r=>r.estimated));
});

test("Claude's reported active duration does not deduct an already excluded user wait twice",async t=>{
  const page=await openPage(t),base=1700000000000;
  const entry=(type,offset,fields)=>({type,timestamp:new Date(base+offset).toISOString(),sessionId:"native",...fields});
  await loadRows(page,"ask.jsonl",[
    entry("user",0,{message:{role:"user",content:"开始"}}),
    entry("assistant",1000,{message:{role:"assistant",content:[{type:"tool_use",name:"AskUserQuestion",id:"ask",input:{}}]}}),
    entry("user",57000,{message:{role:"user",content:[{type:"tool_result",tool_use_id:"ask",content:"继续"}]}}),
    entry("assistant",60000,{message:{role:"assistant",content:"完成"}}),
    entry("system",60000,{subtype:"turn_duration",durationMs:4000})]);
  assert.match(await page.locator("#metrics").innerText(),/运行时长\s+4 s/);
});

async function exportView(page,t,name){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"trajectory-export-"));
  const file=path.join(root,"snapshot.html");
  t.after(()=>{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(root);});
  await page.getByRole("button",{name:"导出",exact:true}).click();
  const pending=page.waitForEvent("download");
  await page.getByRole("button",{name,exact:true}).click();
  const download=await pending;
  await download.saveAs(file);
  return file;
}
sampleTest("a shared position reopens offline at the same event and real time range",async(page,t)=>{
  const id="sample-selected";
  await page.getByLabel("筛选事件类型").selectOption("tool");
  await page.getByLabel("搜索事件").fill(id);
  await page.locator("#rows .event-row").click();
  await page.getByRole("button",{name:"放大时间轴"}).click();
  const range=await page.locator("#ticks").innerText();
  const file=await exportView(page,t,"从当前位置打开");
  const reopened=await openPage(t,file,412);
  assert.equal(await reopened.getByLabel("搜索事件").inputValue(),id);
  assert.equal(await reopened.getByLabel("筛选事件类型").inputValue(),"tool");
  assert.equal(await reopened.locator("#ticks").innerText(),range);
  assert.equal(await reopened.getByRole("button",{name:"还原完整时间轴"}).isEnabled(),true);
  assert.match(await reopened.locator("#inspector-body").innerText(),/sample\.txt/);
  assert.match(await reopened.locator("#inspector-body").innerText(),/18 ms/);
  assert.equal(await reopened.getByRole("complementary",{name:"事件详情"}).getByRole("button",{name:"关闭详情"}).isVisible(),true);
  const complete=await openPage(t,await exportView(page,t,"保存完整会话"));
  const mark=complete.locator("#provider use");
  assert.equal(await mark.getAttribute("href"),"#mark-dsh");
  assert.ok(await mark.evaluate(use=>use.getBBox().width>0));
  assert.equal(await complete.getByLabel("搜索事件").inputValue(),"");
  assert.equal(await complete.getByRole("button",{name:"还原完整时间轴"}).isDisabled(),true);
  assert.match(await complete.locator(".detail-title").innerText(),/用户消息/);
});

sampleTest("turn links return to the beginning and synchronize trace and chat",async page=>{
  await page.getByLabel("搜索事件").fill("sample-selected");
  const nav=await hoverTurns(page);
  await nav.getByRole("button").nth(4).click();
  assert.equal(await page.getByLabel("搜索事件").inputValue(),"");
  assert.match(await page.locator(".detail-path").innerText(),/轮次 05.*步骤 1(?:\D|$)/);
  await page.getByRole("button",{name:"对话",exact:true}).click();
  await hoverTurns(page);
  await nav.getByRole("button").nth(5).click();
  await page.getByRole("button",{name:"轨迹",exact:true}).click();
  assert.equal(await page.locator('#rows .event-row[aria-pressed="true"]').count(),1);
  assert.match(await page.locator("#inspector-body").innerText(),/汇总样本读数/);
});
sampleTest("sharing a chat turn restores the conversation at that turn",async(page,t)=>{
  await page.getByRole("button",{name:"对话",exact:true}).click();
  const directory=await hoverTurns(page);
  await directory.getByRole("button").nth(5).click();
  const opened=await openPage(t,await exportView(page,t,"从当前位置打开"));
  assert.match(await opened.title(),/ · Trajectory Desk$/);
  assert.equal(await opened.getByRole("button",{name:"对话",exact:true}).getAttribute("aria-current"),"page");
  assert.equal(await opened.locator("#turn-nav").isVisible(),false);
  const nav=await hoverTurns(opened);
  assert.match(await nav.locator("[aria-current]").innerText(),/轮次 06/);
  const target=opened.locator(".chat-turn.user .prose").getByText("汇总样本读数",{exact:true});
  const box=await target.boundingBox();assert.ok(box && box.y<960 && box.y+box.height>0);
});

async function loadRows(page,name,rows){
  await addAndOpen(page,{name,mimeType:"application/x-ndjson",buffer:Buffer.from(rows.map(r=>JSON.stringify(r)).join("\n"))},name);
}
test("event numbers locate the same record across pages, chat, filters and offline export",async t=>{
  const page=await openPage(t);
  const header={type:"session",id:"numbered-events",version:3,cwd:"/example"};
  const messages=Array.from({length:150},(_,i)=>({type:"message",id:"m"+i,parentId:i?"m"+(i-1):null,
    message:{role:i%75===0?"user":"assistant",content:"记录 "+(i+1)}}));
  await loadRows(page,"numbered.jsonl",[header,...messages]);
  const first=page.locator("#rows .event-row").first();
  assert.equal(await first.locator(".event-no").textContent(),"#1");
  await page.getByRole("button",{name:"下一页",exact:true}).click();
  assert.equal(await first.locator(".event-no").textContent(),"#136");
  await page.getByLabel("筛选事件类型").selectOption("assistant");
  const search=page.getByLabel("搜索事件");
  await search.fill("#14");
  assert.equal(await page.locator("#rows .event-row").count(),1);
  assert.equal(await first.locator(".event-no").textContent(),"#14");
  await search.fill("事件 #148");
  assert.match(await first.innerText(),/记录 148/);
  assert.match(await page.locator(".detail-path").textContent(),/事件 #148\b/);
  await search.fill("#999");assert.equal(await page.locator("#rows .event-row").count(),0);
  await search.fill("#148");
  const shared=await openPage(t,await exportView(page,t,"从当前位置打开"),390);
  assert.equal(await shared.getByLabel("搜索事件").inputValue(),"#148");
  assert.equal(await shared.locator("#rows .event-row .event-no").textContent(),"#148");
  assert.match(await shared.locator(".detail-path").textContent(),/事件 #148\b/);
  const fits=await shared.locator("#rows .event-row").evaluate(row=>{
    const number=row.querySelector(".event-no"),content=row.querySelector(".contentcell");
    return number.scrollWidth<=number.clientWidth && content.clientWidth>0 && row.scrollWidth<=row.clientWidth+1;
  });
  assert.ok(fits,"the event number and summary fit in a narrow reader");
  await page.locator("#nav-chat").click();
  const jump=page.getByRole("button",{name:"查看事件 #148",exact:true});
  assert.equal(await jump.textContent(),"#148");
  await jump.click();
  assert.equal(await page.locator("#nav-trace").getAttribute("aria-current"),"page");
  assert.match(await page.locator("#inspector-body").innerText(),/记录 148/);
});
function fixture(name){
  return fs.readFileSync(path.join(__dirname,"fixtures",name+".jsonl"),"utf8").trim().split(/\r?\n/).map(line=>JSON.parse(line));
}
test("Claude commands, automatic turns and service errors keep native chat roles and old bookmarks",async t=>{
  const page=await openPage(t);
  const msg=(type,content,extra={})=>({type,sessionId:"cc-roles",message:{role:type,content},...extra});
  const command=name=>"<command-name>/"+name+"</command-name><command-message>"+name+"</command-message><command-args>"+(name==="goal"?"first\nsecond":"")+"</command-args>";
  const typed="<local-command-stdout>my example</local-command-stdout>";
  await loadRows(page,"roles.jsonl",[
    msg("user",command("goal"),{promptId:"a"}),
    msg("user","<local-command-stdout>Goal set: first</local-command-stdout>",{promptId:"a",turnOrigin:"human",turnPosition:{turnIndex:1,promptIndex:1}}),
    msg("assistant",[],{message:{id:"m",role:"assistant",model:"real",content:[{type:"tool_use",id:"c",name:"Read",input:{}}],usage:{input_tokens:12}}}),
    msg("user",[{type:"tool_result",tool_use_id:"c",content:"ok"}]),
    msg("user",command("model"),{promptId:"b"}),msg("user","<local-command-stdout>selected</local-command-stdout>",{promptId:"b"}),
    msg("user","Goal set: continue",{origin:{kind:"auto-continuation"},promptSource:"system",turnPosition:{turnIndex:2,promptIndex:1}}),
    msg("assistant","API Error: 503",{isApiErrorMessage:true,message:{role:"assistant",model:"<synthetic>",content:"API Error: 503"}}),
    msg("user",typed,{promptSource:"typed",turnPosition:{turnIndex:3,promptIndex:2}}),
    msg("user","[Request interrupted by user for tool use]",{interruptedMessageId:"m"}),
    msg("assistant","",{message:{role:"assistant",model:"<synthetic>",content:"No response requested."}})
  ]);
  const stats=await page.evaluate(()=>({
    turns:trace.groups.map(g=>g.n),model:trace.meta.model,opening:trace.opening,
    echo:resolveEvent({anchor:"2:user:0",kind:"user"},trace.events)?.lines.length,
    tool:resolveEvent({anchor:"3:assistant:0",kind:"assistant"},trace.events)?.usage?.total
  }));
  assert.deepEqual(stats,{turns:[1,2,3],model:"real",opening:"/goal first second",echo:2,tool:12});
  const restored=await page.evaluate(()=>{
    mount(book,active,trace,{version:1,view:"trace",selection:{anchor:"7:user:0",kind:"user"},filter:"user",query:"Goal set"});
    return selected?.chatStatus;
  });
  assert.equal(restored,"目标自动续跑");
  await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,"../web/analysis-context.js"),"utf8")});
  const citation=await page.evaluate(()=>{
    const session={id:"cc-roles",trace};
    const ref={sessionId:session.id,kind:"event",anchor:{kind:"user",anchor:"6:user:0"}};
    const evidence=window.TjDAnalysisContext.evidence({refs:[ref],sessions:new Map([[session.id,session]])});
    return evidence.clips.map(c=>c.text).join("\n");
  });
  assert.match(citation,/selected/);
  await page.locator("#nav-chat").click();
  assert.deepEqual(await page.locator(".chat-turn.user .prose").allTextContents(),["/goal first\nsecond",typed]);
  assert.equal(await page.locator(".chat-turn.assistant").count(),0);
  assert.equal(await page.locator(".chat-turn.tool").count(),1);
  assert.match(await page.locator("#chat-body").innerText(),/服务错误/);
  assert.match(await page.locator("#chat-body").innerText(),/selected/);
  const reopened=await openPage(t,await exportView(page,t,"从当前位置打开"));
  assert.deepEqual(await reopened.locator(".chat-turn.user .prose").allTextContents(),["/goal first\nsecond",typed]);
  assert.equal(await reopened.locator("#nav-chat").getAttribute("aria-current"),"page");
  await backToLibrary(page);
  const before=await page.evaluate(async()=>{
    const [row]=await libraryRead("summaries",s=>s.getAll());
    delete row.claudeDisplayVersion;
    Object.assign(row,{title:"<command-name>/goal",harnessTitle:"<command-name>/goal",opening:"<command-name>/goal",customTitle:"我的目标",pinned:true});
    await transaction(["summaries"],"readwrite",(tx,done)=>{tx.objectStore("summaries").put(row);done(true);});
    return row;
  });
  await page.reload();
  await page.waitForFunction(()=>libraryRows.some(r=>r.claudeDisplayVersion===1));
  const [after]=await page.evaluate(()=>libraryRead("summaries",s=>s.getAll()));
  assert.equal(after.title,stats.opening);assert.equal(after.opening,stats.opening);assert.equal(after.customTitle,"我的目标");assert.ok(after.pinned);
  assert.equal(after.id,before.id);assert.deepEqual(after.manifest,before.manifest);assert.deepEqual(after.bookmark,before.bookmark);
});
test("Claude forks can restart the native turn counter in an inherited conversation",async t=>{
  const page=await openPage(t);
  const prompt=(uuid,parentUuid,sessionId,turnIndex)=>({uuid,parentUuid,sessionId,type:"user",message:{role:"user",content:uuid},promptSource:"typed",turnPosition:{turnIndex}});
  const rows=[prompt("p1",null,"parent",1),prompt("p2","p1","parent",2),prompt("c1","p2","child",1)];
  await loadRows(page,"forked-cc.jsonl",rows);
  assert.deepEqual(await page.evaluate(()=>trace.events.map(e=>[e.text,e.turn])),[["p1",1],["p2",2],["c1",3]]);
});
test("Codex distinguishes human input, harness context and fork boundaries in the reader and saved library",async t=>{
  const page=await openPage(t);
  const context='<codex_internal_context source="goal">继续执行目标</codex_internal_context>';
  const boundary="Side conversation boundary.\n\nEverything before this boundary is inherited history from the parent thread. It is reference context only.";
  const user=(text,provenance,ordinal)=>({type:"response_item",ordinal,payload:{type:"message",role:"user",
    content:[{type:"input_text",text}],internal_chat_message_metadata_passthrough:provenance?{content_item_metadata:[{provenance:{type:provenance}}]}:{}}});
  const rows=[{type:"session_meta",payload:{id:"fork",forked_from_id:"parent"}},
    {type:"trajectory_codex_history",payload:{version:1,inheritedRecords:3}},
    {type:"turn_context",payload:{turn_id:"a"}},user(context,"harness",7),user("父对话的问题","user",8),
    user(boundary,null,9),{type:"turn_context",payload:{turn_id:"b"}},user("分支的问题","user",10),
    {type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:context},{type:"input_text",text:"补充问题"}],
      internal_chat_message_metadata_passthrough:{content_item_metadata:[{provenance:{type:"harness"}},{provenance:{type:"user"}}]}}},
    {type:"event_msg",payload:{type:"item_completed",turn_id:"b",item:{type:"UserMessage",id:"ui",content:[{type:"text",text:"补充问题"}]}}},
    user(context,"user",12),
    {type:"event_msg",payload:{type:"item_completed",turn_id:"b",item:{type:"DynamicToolCall",id:"call-1",namespace:"native",tool:"read_thread",
      arguments:{id:"child"},success:false,content_items:[{type:"inputText",text:"missing thread"}],duration:{secs:1,nanos:0}}}}];
  await loadRows(page,"fork.jsonl",rows);
  const result=await page.evaluate(()=>({title:trace.title,opening:conversationOpening(trace),users:trace.events.filter(e=>e.kind==="user").map(e=>e.text),
    restored:resolveEvent({kind:"user",ordinalAnchor:"7:user:0"},trace.events)?.text,
    tools:trace.events.filter(e=>e.kind==="tool").map(e=>[e.title,e.status,e.executionMs])}));
  assert.equal(result.title,"分支的问题");
  assert.equal(result.opening,"分支的问题");
  assert.deepEqual(result.users,["父对话的问题","分支的问题","补充问题",context]);
  assert.equal(result.restored,context);
  assert.deepEqual(result.tools,[["native.read_thread","error",1000]]);
  await page.locator("#nav-chat").click();
  assert.equal(await page.locator(".chat-turn.user").count(),4);
  await backToLibrary(page);
  const before=await page.evaluate(async()=>{
    const [row]=await libraryRead("summaries",s=>s.getAll()),original={id:row.id,manifest:row.manifest,bookmark:row.bookmark};
    row.codexDisplayVersion=1;
    Object.assign(row,{title:"Side conversation boundary. Everything before this boundary is inherited history",opening:"<codex_internal_context",customTitle:"手动标题",pinned:true});
    await transaction(["summaries"],"readwrite",(tx,done)=>{tx.objectStore("summaries").put(row);done(true);});
    return original;
  });
  await page.reload();
  await page.waitForFunction(()=>libraryRows.some(r=>r.codexDisplayVersion===5));
  const [after]=await page.evaluate(()=>libraryRead("summaries",s=>s.getAll()));
  assert.equal(after.title,"分支的问题");assert.equal(after.opening,"分支的问题");assert.equal(after.customTitle,"手动标题");assert.ok(after.pinned);
  assert.equal(after.id,before.id);assert.deepEqual(after.manifest,before.manifest);assert.deepEqual(after.bookmark,before.bookmark);
});
test("Codex recovers native goals before automatic turns without inventing human messages",async t=>{
  const page=await openPage(t);
  const objective="在 C500 上验证 GEMM 的所有 workload。\n"+"验收条件。".repeat(60);
  const goal=(objective,status)=>({type:"event_msg",payload:{type:"thread_goal_updated",threadId:"gemm",goal:{threadId:"gemm",objective,status}}});
  const task=(type,turn_id,trigger)=>({type:"event_msg",payload:{type,turn_id,turn_attribution:{turn_trigger:trigger}}});
  const user=text=>({type:"response_item",payload:{type:"message",role:"user",content:text}});
  const rows=[{type:"session_meta",payload:{id:"gemm"}},user('<codex_internal_context source="user_goal">[objective omitted; exceeds the evidence limit]</codex_internal_context>'),
    goal(objective,"active"),task("task_started","one","goal"),goal(objective,"active"),task("task_complete","one"),
    goal(objective,"paused"),goal(objective,"active"),task("task_started","two","goal"),task("task_complete","two"),
    task("task_started","three","user"),user("/goal 更新验收条件"),goal("更新验收条件","active"),task("task_complete","three"),
    task("task_started","four","composer"),goal("目标先到","active"),user("/goal 目标先到"),task("task_complete","four")];
  await loadRows(page,"gemm.jsonl",rows);
  assert.deepEqual(await page.evaluate(()=>({opening:trace.opening,turns:trace.groups.filter(g=>g.n).map(g=>g.title),
    users:trace.events.filter(e=>e.kind==="user").length,goals:trace.events.filter(e=>e.codexGoal).map(e=>[e.turn,e.text])})),
    {opening:objective.replace(/\s+/g," ").slice(0,110),turns:[objective.replace(/\s+/g," ").slice(0,110),"目标自动续跑","/goal 更新验收条件","/goal 目标先到"],users:2,goals:[[1,objective]]});
  await page.locator("#nav-chat").click();
  assert.equal(await page.locator(".chat-turn.system .prose").filter({hasText:"在 C500 上"}).textContent(),objective);
  assert.ok(await page.locator(".chat-turn").filter({hasText:"目标已暂停"}).count());
});
test("Codex child chats distinguish readable assignments and encrypted payloads",async t=>{
  const page=await openPage(t);
  const child="/root/skinny_dot";
  const assemble=encrypted=>[{type:"session_meta",payload:{id:"child",parent_thread_id:"parent",agent_path:child}},
    {type:"event_msg",payload:{type:"task_started",turn_id:"one"}},
    {type:"response_item",payload:{type:"agent_message",author:"/root",recipient:child,
      content:[{type:"input_text",text:"Message Type: NEW_TASK\nTask name: "+child+"\nSender: /root\nPayload:\n"},
        encrypted?{type:"encrypted_content",encrypted_content:"opaque"}:{type:"input_text",text:"验证第 14 条 workload"}]}}];
  await loadRows(page,"child.jsonl",assemble(true));
  assert.deepEqual(await page.evaluate(()=>[trace.opening,trace.groups.at(-1).title,trace.events.filter(e=>e.kind==="user").length]),
    ["子代理任务 · "+child,"子代理任务 · "+child,0]);
  await page.locator("#nav-chat").click();
  assert.match(await page.locator(".chat-turn.agent .prose").textContent(),/正文已加密/);
  const plain=await page.evaluate(rows=>normalise(readRows(rows.map(x=>JSON.stringify(x)).join("\n")),{name:"child.jsonl"}).opening,assemble(false));
  assert.equal(plain,"验证第 14 条 workload");
});
test("the library nests imported agents under their owner and preserves them when the parent is removed",async t=>{
  const page=await openPage(t);
  const transcript=(id,title,parent)=>[{type:"session_meta",payload:{id,...(parent?{parent_thread_id:parent,agent_path:"/root/"+id}:{})}},
    {type:"event_msg",payload:{type:"user_message",message:title}}];
  await loadRows(page,"agent.jsonl",transcript("agent","子任务 A","parent"));await backToLibrary(page);
  assert.equal(await page.locator(".missing-thread").count(),1);
  await loadRows(page,"leaf.jsonl",transcript("leaf","子任务 B","agent"));await backToLibrary(page);
  const parent=transcript("parent","主任务");
  parent.push({type:"event_msg",payload:{type:"item_completed",item:{type:"SubAgentActivity",kind:"started",agent_thread_id:"older"}}});
  await loadRows(page,"parent.jsonl",parent);await backToLibrary(page);
  await loadRows(page,"older.jsonl",transcript("older","旧格式子任务"));await backToLibrary(page);
  const tree=page.locator("#library-list > .thread-group");
  assert.equal(await page.locator(".missing-thread").count(),0);
  assert.equal(await tree.locator(":scope > .library-row .row-title").textContent(),"主任务");
  assert.deepEqual((await tree.locator(":scope > .thread-children > .library-row .row-title").allTextContents()),["旧格式子任务"]);
  assert.equal(await tree.locator(".thread-children .thread-children .row-title").textContent(),"子任务 B");
  const fold=tree.locator(":scope > .library-row .thread-fold");
  await fold.click();
  assert.equal(await tree.getByRole("button",{name:"打开 子任务 A"}).count(),0);
  await page.reload();await page.locator("#library-list .thread-group").first().waitFor();
  assert.equal(await fold.getAttribute("aria-expanded"),"false");await fold.click();
  await deleteRow(page,"主任务",true);
  assert.equal(await page.locator(".missing-thread").count(),1);
  assert.equal(await page.locator(".missing-thread + .thread-children .row-title").count(),2);
  await page.getByRole("button",{name:"打开 子任务 A",exact:true}).click();
  await page.waitForFunction(()=>trace?.meta.id==="agent" && !$("reader").hidden);
  assert.equal(await page.locator("#title").textContent(),"子任务 A");
});
test("Codex main chat shows the token total for distinct descendant threads and exports its breakdown",async t=>{
  const page=await openPage(t);
  const meta=(id,parent)=>({type:"session_meta",payload:{id,...(parent?{parent_thread_id:parent,agent_path:"/root/"+id}:{})}});
  const usage=(id,n,response_id,cumulative=true)=>({type:"token_usage_record",payload:{thread_id:id,response_id,
    usage:{total_tokens:n},...(cumulative?{thread_token_usage:{input_tokens:n-1,output_tokens:1,cached_input_tokens:n-3,total_tokens:n}}:{})}});
  const act=(id,kind)=>({type:"event_msg",payload:{type:"item_completed",item:{type:"SubAgentActivity",agent_thread_id:id,agent_path:"/root/"+id,kind}}});
  const old=n=>({type:"event_msg",payload:{type:"token_count",info:{total_token_usage:{total_tokens:n}}}});
  const root=[meta("root"),old(60),usage("root",100,"r1"),act("a","started"),act("a","started"),act("b","started"),act("other","interacted"),old(90)];
  await loadRows(page,"parent.jsonl",root);
  assert.match(await page.locator("#metrics").innerText(),/已知 Tokens\s+100/);
  await backToLibrary(page);
  await loadRows(page,"a.jsonl",[meta("a","root"),act("root","interacted"),usage("a",20,"a1",false),usage("a",20,"a1",false),usage("a",8,"a2",false),act("c","started")]);
  await backToLibrary(page);
  await loadRows(page,"b.jsonl",[meta("b","root"),old(21),old(26),old(26)]);
  await backToLibrary(page);
  await loadRows(page,"c.jsonl",[meta("c","a"),usage("c",5,"c1")]);
  await backToLibrary(page);
  const rootId=await page.evaluate(()=>libraryRows.find(r=>r.tokenThread?.id==="root").id);
  await page.evaluate(id=>openStored(id),rootId);
  assert.match(await page.locator("#metrics").innerText(),/总 Tokens（含子代理）\s+159/);
  await page.locator("#nav-info").click();
  assert.match(await page.locator("#info-body").innerText(),/当前线程\s+100/);
  assert.deepEqual(await page.evaluate(()=>trace.tokenNodes.map(n=>[n.id,n.usage.total])),[["root",100],["a",28],["b",26],["c",5]]);
  const offline=await openPage(t,await exportView(page,t,"从当前位置打开"));
  assert.match(await offline.locator("#metrics").innerText(),/总 Tokens（含子代理）\s+159/);
  assert.equal(await offline.evaluate(()=>trace.tokenPartial),false);
  const combined=[meta("root"),{type:"trajectory_codex_history",payload:{version:1,inheritedRecords:1}},usage("root",900,"inherited"),
    usage("root",100,"r1"),act("a","started"),usage("a",28,"a1"),usage("other",50,"unrelated")];
  const result=await page.evaluate(rows=>{const d=normalise(readRows(rows.map(v=>JSON.stringify(v)).join("\n")),{name:"joined.jsonl"});
    const before=d.usage.total;
    applyCodexTokenTotals(d,[28,31].map(total=>({source:"codex",tokenThread:{id:"a",usage:{total},children:[]}})));
    return [before,d.usage.total,d.tokenPartial,d.tokenNodes[1].reason];
  },combined);
  assert.deepEqual(result,[128,100,true,"副本用量不一致"]);
});
test("Codex links spawn arguments by child ID in either import order and keeps them in offline HTML",async t=>{
  const parent="gemm",task="验证第 14 条 workload。\n"+"逐项记录中间结果。".repeat(40);
  const request=(id,body)=>({type:"response_item",payload:{type:"function_call",name:"spawn_agent",call_id:id,arguments:JSON.stringify({task_name:"reused",message:body})}});
  const target=(id,child)=>({type:"event_msg",payload:{type:"item_completed",item:{type:"SubAgentActivity",kind:"started",id,agent_thread_id:child}}});
  const childRows=id=>[{type:"session_meta",payload:{id,parent_thread_id:parent,agent_path:"/root/reused"}},
    {type:"event_msg",payload:{type:"task_started",turn_id:"t"}},
    {type:"response_item",payload:{type:"agent_message",author:"/root",recipient:"/root/reused",content:[
      {type:"input_text",text:"Message Type: NEW_TASK\nTask name: /root/reused\nSender: /root\nPayload:\n"},{type:"encrypted_content",encrypted_content:"sealed"}]}}];
  const parentRows=[{type:"session_meta",payload:{id:parent}}, request("A",task),request("B","gAAAA"+"b".repeat(90)),
    target("B","second"),target("A","first"), request("C","不能串到别的子会话"),target("C","somebody")];
  const page=await openPage(t);
  await loadRows(page,"first.jsonl",childRows("first"));await backToLibrary(page);
  await loadRows(page,"gemm.jsonl",parentRows);await backToLibrary(page);
  const saved=await page.evaluate(async()=>{const [r]=await readFamily(JSON.stringify(["session","codex","first"]));await openStored(r.id);return r;});
  assert.equal(saved.opening,task.replace(/\s+/g," ").slice(0,110));assert.equal(saved.spawnTask.body,task);
  await page.locator("#nav-chat").click();
  assert.ok((await page.locator(".chat-turn.agent .prose").textContent()).endsWith(task));
  assert.match(await page.locator(".chat-turn.agent").textContent(),/spawn_agent · JSONL 第 2 行 · A/);
  const offline=await openPage(t,await exportView(page,t,"从当前位置打开"));
  assert.ok((await offline.locator(".chat-turn.agent .prose").textContent()).endsWith(task));
  assert.equal(await offline.evaluate(()=>trace.events.find(e=>e.taskSource).lines[0].v.payload.content[1].type),"encrypted_content");
  await backToLibrary(page); await loadRows(page,"second.jsonl",childRows("second"));await page.locator("#nav-chat").click();
  const sealed=await page.locator(".chat-turn.agent").textContent();
  assert.match(sealed,/父会话中的任务正文也已加密/);assert.ok(!sealed.includes("gAAAA"));assert.ok(!sealed.includes(task));
  await backToLibrary(page);
  const readableParent=parentRows.map(r=>r.payload.call_id==="B"?request("B","第二项的原始派发正文"):r);
  await page.locator("#files").setInputFiles({name:"clear-copy.jsonl",mimeType:"application/x-ndjson",
    buffer:Buffer.from(readableParent.map(r=>JSON.stringify(r)).join("\n"))});
  await page.getByRole("button",{name:"另存副本"}).click();
  await page.waitForFunction(()=>libraryRows.some(r=>r.spawnTask?.body==="第二项的原始派发正文"));
  await page.evaluate(async()=>{const [row]=await readFamily(JSON.stringify(["session","codex","second"]));return openStored(row.id);});
  await page.locator("#nav-chat").click();
  assert.ok((await page.locator(".chat-turn.agent .prose").textContent()).endsWith("第二项的原始派发正文"));
  await backToLibrary(page);await loadRows(page,"unknown.jsonl",childRows("unknown"));
  assert.equal(await page.evaluate(()=>trace.spawnTask),undefined);
});
test("Codex setup and automatic compaction preserve the first native task and real user text",async t=>{
  const page=await openPage(t);
  const user=text=>({type:"response_item",payload:{type:"message",role:"user",content:text}});
  const rows=[{type:"session_meta",payload:{id:"bootstrap",originator:"persistence_check"}},
    {type:"turn_context",payload:{turn_id:"auto-compact-0"}},
    {type:"response_item",payload:{...user("Codex persistence verification only.").payload,internal_chat_message_metadata_passthrough:{turn_id:"auto-compact-0"}}},
    {type:"event_msg",payload:{type:"task_started",turn_id:"real"}},
    user("你好"),{type:"event_msg",payload:{type:"task_complete",turn_id:"real",duration_ms:45}}];
  await loadRows(page,"bootstrap.jsonl",rows);
  assert.deepEqual(await page.evaluate(()=>[trace.title,trace.groups.filter(g=>g.n>0).map(g=>g.n),trace.events.filter(e=>e.kind==="user").map(e=>e.text)]),
    ["你好",[1],["你好"]]);
});
test("Codex completed items preserve the displayed reply and generated picture through offline sharing",async t=>{
  const page=await openPage(t);
  const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGNcAAAAASUVORK5CYII=";
  const completed=item=>({type:"event_msg",payload:{type:"item_completed",turn_id:"turn-1",item}});
  const message=(role,id,body)=>({type:"response_item",payload:{type:"message",role,id,
    content:[{type:role==="user"?"input_text":"output_text",text:body}]}});
  const rows=[{type:"session_meta",payload:{id:"icon-design"}},{type:"turn_context",payload:{turn_id:"turn-1"}},
    message("user","request-line","设计一个图标"),
    completed({type:"UserMessage",id:"client-request",content:[{type:"text",text:"设计一个图标"}]}),
    completed({type:"ImageView",id:"view-image",path:"C:/preview/source.png"}),
    completed({type:"CommandExecution",id:"exec-image",command:["render","--icon"],status:"completed",aggregated_output:"render complete",exit_code:0,duration:{secs:1,nanos:0}}),
    completed({type:"Extension",id:"make-icon",kind:"image_gen.generation",status:"completed",result:png,savedPath:"C:/preview/output.png"}),
    completed({type:"AgentMessage",id:"status",content:[{type:"text",text:"正在准备文件"}],phase:"commentary"}),
    completed({type:"AgentMessage",id:"final",content:[{type:"text",text:"图标已完成"}],phase:"final_answer"}),
    message("assistant","final","图标已完成")];
  await loadRows(page,"icon.jsonl",rows);
  await page.locator("#nav-chat").click();
  assert.equal(await page.locator(".chat-turn.user").count(),1);
  assert.deepEqual(await page.locator(".chat-turn.assistant .prose").allTextContents(),["正在准备文件","图标已完成"]);
  assert.equal(await page.locator(".chat-turn.tool").count(),3);
  const pic=page.locator("#chat-body img.thumb");
  await pic.waitFor();
  assert.equal(await pic.evaluate(img=>img.decode().then(()=>img.naturalWidth)),1);
  assert.ok(!(await page.locator("#chat-body").textContent()).includes(png));
  const saved=await openPage(t,await exportView(page,t,"从当前位置打开"));
  assert.equal(await saved.locator("#chat-body img.thumb").evaluate(img=>img.decode().then(()=>img.naturalWidth)),1);
});
test("Codex keeps a visible reply and its saved position as response rows arrive",async t=>{
  const page=await openPage(t), name="growing-icon.jsonl";
  const body="回复中的书签";
  const canonical=content=>({type:"response_item",payload:{type:"message",id:"reply-id",role:"assistant",content}});
  const rows=[{type:"session_meta",payload:{id:"growing-icon"}},{type:"turn_context",payload:{turn_id:"t"}},
    {type:"response_item",payload:{type:"message",role:"user",content:"画图请求"}},
    {type:"event_msg",payload:{type:"item_completed",turn_id:"t",item:{type:"AgentMessage",id:"reply-id",content:[{type:"text",text:body}]}}}];
  await loadRows(page,name,rows);
  await page.locator("#rows .event-row").filter({hasText:body}).click();
  await backToLibrary(page);
  for(const content of [[],[{type:"output_text",text:body}]]){
    rows.push(canonical(content));
    await addFiles(page,rowsFile(name,rows),/更新 1/);
    await openRow(page,"画图请求");
    assert.match(await page.locator("#inspector-body").innerText(),/回复中的书签/);
    assert.equal(await page.locator("#rows .event-row").filter({hasText:body}).count(),1);
    await backToLibrary(page);
  }
});
test("Codex command completion merges execution events and retains its recorded duration",async t=>{
  const page=await openPage(t), make=(type,payload)=>({type,payload});
  const rows=[make("session_meta",{id:"codex-command"}),make("turn_context",{turn_id:"t"})];
  for(const id of ["native-only","response-call"]){
    if(id==="response-call")rows.push(make("response_item",{type:"function_call",call_id:id,name:"exec_command",arguments:'{"cmd":"echo hello"}'}));
    rows.push(make("event_msg",{type:"exec_command_begin",call_id:id,command:["echo","hello"]}),
      make("event_msg",{type:"item_completed",turn_id:"t",item:{type:"CommandExecution",id,command:["echo","hello"],status:"completed",exit_code:0,aggregated_output:"hello",duration:{secs:0,nanos:55000000}}}));
    if(id==="native-only")rows.push(make("event_msg",{type:"exec_command_end",call_id:id,exit_code:0,aggregated_output:"hello"}));
  }
  await loadRows(page,"command.jsonl",rows);
  const tools=page.locator("#rows .event-row").filter({hasText:"exec_command"});
  assert.equal(await tools.count(),2);
  for(const row of await tools.all()){
    await row.click();
    assert.match(await page.locator("#inspector-body").innerText(),/工具执行\s+55 ms/);
  }
});
test("Codex local shell IDs preserve execution, round trip and a deferred result",async t=>{
  const page=await openPage(t);
  const rows=fixture("codex");
  const input=rows.find(r=>r.payload.type==="function_call");
  input.payload.type="local_shell_call";input.payload.id=input.payload.call_id;delete input.payload.call_id;
  const output=rows.find(r=>r.payload.type==="function_call_output");
  output.payload.type="local_shell_call_output";output.payload.id=output.payload.call_id;delete output.payload.call_id;
  output.timestamp=output.timestamp.replace("00:00:07","02:00:07");
  rows.at(-1).timestamp=rows.at(-1).timestamp.replace("00:00:08","02:00:08");
  await loadRows(page,"local-shell.jsonl",rows);
  await page.getByLabel("筛选事件类型").selectOption("tool");
  assert.equal(await page.locator("#rows .event-row").count(),1);
  await page.locator("#rows .event-row").click();
  assert.match(await page.locator("#inspector-body").innerText(),/工具执行\s+3 s/);
  assert.match(await page.locator("#inspector-body").innerText(),/调用往返\s+2h 0m/);
  assert.equal(await page.getByLabel("时间轴显示方式").isVisible(),true);
  const end=rows.find(r=>r.payload.type==="exec_command_end");
  end.timestamp=end.timestamp.replace("00:00:05","02:00:05");end.payload.duration={secs:7203,nanos:0};
  rows[0].payload.id="long-execution";
  await loadRows(page,"long-execution.jsonl",rows);
  assert.equal(await page.getByLabel("时间轴显示方式").inputValue(),"folded");
  // The full 7208-second trace includes 7203 seconds of confirmed execution.
  const gaps=page.locator("#gap-notes");
  assert.match(await gaps.locator("summary").innerText(),/共 5 s\b/);
  await gaps.locator("summary").click();
  await gaps.locator(".gap-list").waitFor();
  assert.deepEqual(await gaps.locator(".gap-list span").allTextContents(),[
    "∥0 s 处 · 空档 1 s","∥1 s 处 · 空档 1 s","∥2h 0m 处 · 空档 2 s","∥2h 0m 处 · 空档 1 s"
  ]);
});
test("Pi keeps usage-only siblings outside the default conversation",async t=>{
  const page=await openPage(t), rows=fixture("pi").slice(0,3);
  rows.push({type:"usage",id:"usage-only",parentId:"n2",usage:{input:900,output:0}});
  rows.push({type:"message",id:"convo",parentId:"n2",message:{role:"assistant",content:"末条消息",usage:{input:10,output:0}}});
  await loadRows(page,"usage-branch.jsonl",rows);
  assert.match(await page.locator("#metrics").innerText(),/分支 Tokens\s+12/);
  const picker=page.getByLabel("切换分支");
  assert.equal(await picker.locator("option").count(),2);
  await picker.selectOption("usage-only");
  await page.waitForFunction(()=>document.getElementById("metrics").innerText.includes("902"));
});

sampleTest("clearing search keeps the selected tool on the visible ledger page",async page=>{
  const search=page.getByLabel("搜索事件");
  await search.fill("sample-selected");
  await page.locator("#rows .event-row").click();
  await search.fill("");
  assert.equal(await page.locator('#rows .event-row[aria-pressed="true"]').count(),1);
  assert.match(await page.locator("#inspector-body").innerText(),/sample\.txt/);
});
sampleTest("compressed result selection and original JSONL survive export",async(page,t)=>{
  await page.getByLabel("搜索事件").fill("sample-compact");
  await page.locator("#rows .event-row").click();
  await page.getByLabel("返回版本").selectOption({index:1});
  const content=await page.locator("#inspector-body .result-output pre").innerText();
  await page.getByRole("button",{name:"原始记录",exact:true}).click();
  const opened=await openPage(t,await exportView(page,t,"从当前位置打开"));
  assert.equal(await opened.getByRole("button",{name:"原始记录",exact:true}).getAttribute("aria-pressed"),"true");
  await opened.getByRole("button",{name:"详情",exact:true}).click();
  assert.equal(await opened.getByLabel("返回版本").inputValue(),"1");
  assert.equal(await opened.locator(".result-output pre").innerText(),content);
  const raw=await exportView(page,t,"导出当前会话 JSONL");
  assert.equal(await opened.locator("#payload").evaluate(el=>JSON.parse(el.textContent).entries[0].text),fs.readFileSync(raw,"utf8"));
  assert.deepEqual(fs.readFileSync(raw),sampleFile().buffer);
});
test("both HTML exports are offline readers without library access or file import",async t=>{
  const library=await openPage(t);
  await loadSession(library,path.join(__dirname,"fixtures","pi.jsonl"));
  const title=await library.locator("#title").innerText();
  for(const action of ["保存完整会话","从当前位置打开"]){
    const file=await exportView(library,t,action);
    const reader=await library.context().newPage();
    const errors=[];
    reader.on("pageerror",err=>errors.push(err.message));
    await reader.addInitScript(()=>{
      window.libraryAccess=[];
      for(const key of ["indexedDB","BroadcastChannel"]){
        Object.defineProperty(window,key,{get(){window.libraryAccess.push(key);throw Error(key);}});
      }
    });
    await reader.goto(pathToFileURL(file).href);
    await reader.locator("#title:visible").waitFor();
    assert.equal(await reader.locator("#title").innerText(),title);
    assert.equal(await reader.locator("#library,#back-library,input[type=file],#open,#drag,#delete-dialog,#reader-export").count(),0);
    assert.equal(await reader.evaluate(()=>{
      const dataTransfer=new DataTransfer();
      dataTransfer.items.add(new File(["{}"],"other.jsonl"));
      return ["dragover","drop"].every(type=>!document.dispatchEvent(new DragEvent(type,{dataTransfer,bubbles:true,cancelable:true})));
    }),true);
    assert.equal(reader.url(),pathToFileURL(file).href);
    assert.equal(await reader.evaluate(()=>typeof loadFiles),"undefined");
    await reader.keyboard.press("/");
    assert.equal(await reader.getByLabel("搜索事件").evaluate(el=>el===document.activeElement),true);
    await reader.keyboard.press("Escape");
    await reader.getByRole("button",{name:"会话信息",exact:true}).click();
    assert.equal(await reader.locator("#nav-info").getAttribute("aria-current"),"page");
    assert.deepEqual(await reader.evaluate(()=>window.libraryAccess),[]);
    assert.deepEqual(errors,[]);
    await reader.close();
    const destination=await openPage(t);
    await destination.locator("#files").setInputFiles(file);
    await destination.locator(".open-conversation").click();
    await destination.locator("#title:visible").waitFor();
    assert.equal(await destination.locator("#title").innerText(),title);
  }
});

test("exporting from a multi-file library isolates the selected conversation and branch on a narrow screen",async t=>{
  const page=await openPage(t);
  await page.locator("#files").setInputFiles(["pi","cc"].map(n=>path.join(__dirname,"fixtures",n+".jsonl")));
  await page.locator(".library-row").filter({hasText:"cc.jsonl"}).locator(".open-conversation").click();
  await page.waitForFunction(()=>document.getElementById("provider").textContent==="Claude Code");
  await page.getByLabel("切换分支").selectOption("n4");
  await page.waitForFunction(()=>document.getElementById("metrics").textContent.includes("12"));
  await page.getByRole("button",{name:"会话信息",exact:true}).click();
  const opened=await openPage(t,await exportView(page,t,"从当前位置打开"),390);
  assert.equal(await opened.getByLabel("切换会话").isVisible(),false);
  assert.deepEqual(await opened.locator("#payload").evaluate(el=>JSON.parse(el.textContent).entries.map(e=>e.name)),["cc.jsonl"]);
  assert.equal(await opened.getByLabel("切换分支").inputValue(),"n4");
  assert.equal(await opened.getByRole("button",{name:"会话信息",exact:true}).getAttribute("aria-current"),"page");
  await opened.getByRole("button",{name:"对话",exact:true}).click();
  const directory=await hoverTurns(opened);
  await directory.locator('[data-jump="2"]').click();
  await opened.getByText("方案 A",{exact:true}).last().waitFor();
  assert.equal(await opened.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
});

test("unpaired returns stay separate and a compacted version can be expanded and copied",async t=>{
  const page=await openPage(t);
  const long="压缩文本".repeat(7000);
  const result=(seq,id,text,extra={})=>({seq,time:1000+seq,type:"tool/result",data:{turn:1,message:{toolCallId:id,content:[{type:"text",text}]}},...extra});
  await loadRows(page,"versions.jsonl",[
    {type:"session",version:4,createdAt:1000},{type:"turn/start",seq:0,time:1000,data:{turn:1}},
    {type:"tool/call",seq:1,time:1001,data:{turn:1,callId:"A",name:"read",arguments:{}}},
    result(2,"A","原文"),{type:"compaction/prune",seq:3,time:1003,data:{shadowedSeqs:[2]}},
    result(4,"A",long,{sourceEventSeqs:[2],surfaceOp:{op:"replace",startSeq:2,endSeq:2}}),
    result(5,"A","额外返回"),result(6,"B","缺少调用")
  ]);
  await page.getByLabel("筛选事件类型").selectOption("tool");
  assert.equal(await page.locator("#rows .event-row").count(),1);
  await page.locator("#rows .event-row").click();
  await page.getByLabel("返回版本").selectOption({index:1});
  const panel=page.locator(".result-output");
  await panel.getByRole("button",{name:/显示全部/}).click();
  assert.equal(await panel.locator("pre").innerText(),long);
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.copiedResult=text;}}}));
  await panel.getByRole("button",{name:"复制"}).click();
  assert.equal(await page.evaluate(()=>window.copiedResult),long);
  await page.getByLabel("筛选事件类型").selectOption("unpaired");
  assert.equal(await page.locator("#rows .event-row").count(),2);
});
test("Codex round trip alone does not certify continuous execution",async t=>{
  const page=await openPage(t);
  const rows=fixture("codex").filter(r=>!["exec_command_begin","exec_command_end"].includes(r.payload.type));
  rows.find(r=>r.payload.type==="function_call_output").timestamp=rows.at(-1).timestamp.replace("00:00:08","02:00:08");
  await loadRows(page,"roundtrip-only.jsonl",rows);
  assert.equal(await page.getByLabel("时间轴显示方式").isVisible(),true);
  await page.getByLabel("筛选事件类型").selectOption("tool");
  await page.locator("#rows .event-row").click();
  const detail=await page.locator("#inspector-body").innerText();
  assert.match(detail,/调用往返\s+2h/);assert.ok(!detail.includes("工具执行"));
});

test("skipping idle time preserves active tool widths and drag-zoom wall coordinates",async t=>{
  const page=await openPage(t);
  const base=1700000000000,hour=3600000;
  const rows=[{type:"session",version:4,createdAt:base}];
  function record(type,offset,data){
    rows.push({type,seq:rows.length,time:base+offset,data:{turn:1,...data}});
  }
  const call=(id,offset)=>record("tool/call",offset,{callId:id,name:id,arguments:{}});
  const result=(id,offset)=>record("tool/result",offset,{message:{toolCallId:id,content:[{type:"text",text:"ok"}]}});
  record("user/message",0,{message:{content:"开始",source:{kind:"user"}}});
  call("first",0);call("nested",200);result("nested",400);result("first",1000);
  call("second",1001);result("second",2001);
  call("third",22001);result("third",23001);
  call("fourth",4*hour+23001);result("fourth",4*hour+24001);
  await loadRows(page,"idle-and-overlap.jsonl",rows);

  const scale=page.getByLabel("时间轴显示方式"),chart=page.locator("#timeline");
  assert.equal(await scale.inputValue(),"folded");
  const box=await chart.boundingBox();
  const at=fraction=>3+fraction*(box.width-6);
  // Each outer tool contributes one second, including the time shared with the nested tool.
  for(const [fraction,name] of [[.125,"first"],[.375,"second"],[.625,"third"],[.875,"fourth"]]){
    await chart.click({position:{x:at(fraction),y:45}});
    assert.equal(await page.locator(".detail-title").innerText(),name);
  }
  // A middle-of-tool selection does not include any skipped time.
  await page.mouse.move(box.x+at(.56),box.y+45);
  await page.mouse.down();
  await page.mouse.move(box.x+at(.69),box.y+45);
  await page.mouse.up();
  const reset=page.getByRole("button",{name:"还原完整时间轴"});
  assert.ok(await reset.isEnabled());
  const ticks=page.locator("#ticks span");
  await scale.selectOption("wall");
  const wallTicks=await ticks.allTextContents();
  assert.match(wallTicks[0],/^22\.[123] s$/);
  assert.match(wallTicks.at(-1),/^22\.[678] s$/);
  assert.equal(await page.locator("#gap-notes").isVisible(),false);
  await reset.click();
  assert.match(await ticks.last().innerText(),/^4h 0m$/);
});

test("a one-millisecond idle interval alone enables skipping",async t=>{
  const page=await openPage(t);
  const rows=fixture("cc").slice(0,2);
  const start=Date.parse("2026-01-01T00:00:00Z");
  rows.forEach((r,i)=>{r.timestamp=new Date(start+i).toISOString();});
  await loadRows(page,"one-ms.jsonl",rows);
  const mode=page.getByLabel("时间轴显示方式");
  assert.ok(await mode.isVisible());
  assert.equal(await mode.inputValue(),"folded");
  await mode.selectOption("wall");
  assert.equal(await page.locator("#ticks span").last().innerText(),"1 ms");
});

async function loadThreePoints(page){
  const rows=fixture("cc").slice(0,3);
  const start=Date.parse("2026-01-01T00:00:00Z");
  const offsets=[0,1,7200000];
  rows.forEach((r,i)=>{r.timestamp=new Date(start+offsets[i]).toISOString();});
  await loadRows(page,"point-only.jsonl",rows);
}

test("point-only events stay individually selectable and can zoom around the middle point",async t=>{
  const page=await openPage(t);
  await loadThreePoints(page);
  const chart=page.locator("#timeline");
  const box=await chart.boundingBox();
  await chart.click({position:{x:box.width/2,y:28}});
  assert.match(await page.locator("#inspector-body").innerText(),/根回答/);
  const ticks=page.locator("#ticks span");
  const edges=async()=>[await ticks.first().innerText(),await ticks.last().innerText()];
  const original=await edges();
  await page.getByRole("button",{name:"放大时间轴"}).click();
  assert.notDeepEqual(await edges(),original,"zooming reduces the real-time range");
  await page.getByRole("button",{name:"还原完整时间轴"}).click();
  await chart.click({position:{x:box.width-3,y:11}});
  assert.match(await page.locator("#inspector-body").innerText(),/方案 A/);
  await chart.click({position:{x:3,y:11}});
  assert.match(await page.locator("#inspector-body").innerText(),/根问题/);
  await page.getByLabel("时间轴显示方式").selectOption("wall");
  assert.equal(await page.locator("#ticks span").last().innerText(),"2h 0m");
});

test("switching back from an empty wall-clock selection shows a point on the folded plot",async t=>{
  const page=await openPage(t);
  await loadThreePoints(page);
  const mode=page.getByLabel("时间轴显示方式");
  await mode.selectOption("wall");
  const chart=page.locator("#timeline"),box=await chart.boundingBox();
  await page.mouse.move(box.x+box.width*.4,box.y+10);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*.6,box.y+10);
  await page.mouse.up();
  const pointCanBeHovered=()=>chart.evaluate(canvas=>{
    const box=canvas.getBoundingClientRect(),tip=document.getElementById("plot-tip");
    for(const y of [11,28]){
      for(let x=2;x<box.width;x+=4){
        canvas.dispatchEvent(new PointerEvent("pointermove",{clientX:box.x+x,clientY:box.y+y}));
        if(!tip.hidden)return true;
      }
    }
    return false;
  });
  assert.ok(await page.getByRole("button",{name:"还原完整时间轴"}).isEnabled());
  assert.equal(await pointCanBeHovered(),false);
  await mode.selectOption("folded");
  assert.ok(await pointCanBeHovered(),"at least one actual message is visible and hoverable");
});

test("a tool remains clickable at its plotted position on both time scales",async t=>{
  const page=await openPage(t);
  const base=1700000000000, hour=3600000;
  const row=(type,seq,offset,data)=>({type,seq,time:base+offset,data:{turn:1,...data}});
  const call=(seq,offset,id)=>row("tool/call",seq,offset,{callId:id,name:id,arguments:{}});
  const out=(seq,offset,id)=>row("tool/result",seq,offset,{message:{toolCallId:id,content:[{type:"text",text:"ok"}]}});
  await loadRows(page,"folded-hit.jsonl",[
    {type:"session",version:4,createdAt:base},row("turn/start",0,0,{}),
    row("user/message",1,0,{message:{content:"开始",source:{kind:"user"}}}),
    call(2,1000,"first"),out(3,2000,"first"),call(4,4*hour,"middle-run"),out(5,4*hour+30000,"middle-run"),
    call(6,4*hour+600000,"last"),out(7,4*hour+601000,"last")
  ]);
  const positions=[];
  for(const mode of ["folded","wall"]){
    await page.getByLabel("时间轴显示方式").selectOption(mode);
    const search=page.getByLabel("搜索事件");
    await search.fill("middle-run");
    const chart=page.locator("#timeline");
    const point=await chart.evaluate(canvas=>{
      const rect=canvas.getBoundingClientRect(),scale=canvas.width/rect.width;
      // A tool sharing a plotted edge with its neighbor may use any tool-lane slot.
      for(const y of [45,41,49]){
        const values=canvas.getContext("2d").getImageData(0,Math.round(y*scale),canvas.width,1).data;
        const pixels=[];
        for(let x=0;x<canvas.width;x++){
          const [r,g,b]=values.subarray(4*x,4*x+3);
          if(r<100 && g>130 && g<195 && b>105 && b<180)pixels.push(x);
        }
        if(pixels.length)return {x:pixels[Math.floor(pixels.length/2)]/scale,y};
      }
      return null;
    });
    assert.ok(point,"the filtered tool is painted on the "+mode+" time scale");
    positions.push(point.x);
    await search.fill("");
    await page.locator("#rows .event-row.user").first().click();
    await chart.click({position:point});
    assert.equal(await page.locator(".detail-title").innerText(),"middle-run");
    assert.match(await page.locator("#inspector-body").innerText(),/调用往返\s+30 s/);
  }
  assert.ok(positions[1]>positions[0]+100);
});


test("first launch opens an empty library and imports a saved row", async t => {
  const page = await openPage(t);
  await page.getByRole("heading", { name: "会话库", exact: true }).waitFor();
  assert.equal(await page.locator("#reader").isVisible(), false);
  assert.equal(await page.locator("#library-list .library-row").count(), 0);
  await page.locator("#files").setInputFiles(path.join(__dirname,"fixtures","pi.jsonl"));
  await page.locator("#library-list .library-row").waitFor();
  assert.equal(await page.locator("#reader").isVisible(), false);
  await page.locator(".open-conversation").click();
  await page.locator("#reader:not([hidden]) #provider").filter({hasText:"Pi"}).waitFor();
  await backToLibrary(page);await deleteRow(page,"根问题",true);
  assert.equal(await page.locator("#library-empty").isVisible(),true);
  assert.equal(await page.locator("#library-feedback").isVisible(),false);
});


const fixtureFile=name=>path.join(__dirname,"fixtures",name);
function textFile(name,text){return {name,mimeType:"text/plain",buffer:Buffer.from(text)};}
function rowsFile(name,rows){return textFile(name,rows.map(r=>JSON.stringify(r)).join("\n"));}
function smallDsh(id,title){
  return [{type:"session",version:4,id,createdAt:1000},{type:"session/title",data:{title}},
    {type:"user/message",seq:1,time:1001,data:{turn:1,message:{content:title,source:{kind:"user"}}}}];
}
function htmlFile(name,seed,extra=""){
  const json=JSON.stringify(seed).replaceAll("<","\\u003c");
  return textFile(name,'<!doctype html>'+extra+'<script type="application/json" id="payload">'+json+'</script>');
}
async function addFiles(page,files,summary){
  await page.locator("#files").setInputFiles(files);
  await page.locator('#library[aria-busy="false"]:visible').waitFor({timeout:40000});
  if(summary)assert.match(await page.locator("#library-feedback").innerText(),summary);
}
async function openRow(page,match){
  await page.locator(".library-row").filter({hasText:match}).locator(".open-conversation").click();
  await page.locator("#reader:visible #title:not(:empty)").waitFor();
}
async function backToLibrary(page){await page.getByRole("button",{name:"返回会话库"}).click();await page.locator("#library:visible").waitFor();}
async function deleteRow(page,text,confirm){
  await page.locator(".library-row").filter({hasText:text}).locator(".delete-conversation").click();
  assert.match(await page.getByRole("dialog").innerText(),new RegExp(text));
  await page.getByRole("dialog").getByRole("button",{name:confirm?"删除对话":"取消",exact:true}).click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  if(confirm)await page.locator(".library-row").filter({hasText:text}).waitFor({state:"detached"});
}
test("a full offline browser restart keeps the library, positions and confirmed deletions", async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),"trajectory-profile-"));
  let context;
  t.after(async()=>{
    await context?.close();
    if(path.dirname(profile)===os.tmpdir() && path.basename(profile).startsWith("trajectory-profile-"))
      fs.rmSync(profile,{recursive:true,force:true,maxRetries:3});
  });
  async function launch(){
    context=await chromium.launchPersistentContext(profile,{channel:process.env.PLAYWRIGHT_CHANNEL||(process.platform==="win32"?"msedge":"chromium"),offline:true,viewport:{width:390,height:844}});
    const page=context.pages()[0];
    await page.goto(pathToFileURL(path.resolve(viewer)).href);
    await page.locator('#library[data-ready="true"]:visible').waitFor();
    return page;
  }
  let page=await launch();
  assert.equal(await page.locator("#library-empty").isVisible(),true);
  await addFiles(page,[fixtureFile("cc.jsonl"),fixtureFile("codex.jsonl")],/新增 2/);
  await openRow(page,"cc.jsonl");await page.getByRole("button",{name:"会话信息",exact:true}).click();
  await backToLibrary(page);await openRow(page,"codex.jsonl");
  await context.close();context=null;
  page=await launch();
  assert.equal(await page.locator("#reader").isVisible(),false);
  assert.equal(await page.locator(".library-row").count(),2);
  await openRow(page,"cc.jsonl");
  assert.equal(await page.getByRole("button",{name:"会话信息",exact:true}).getAttribute("aria-current"),"page");
  await backToLibrary(page);await deleteRow(page,"根问题",false);
  assert.equal(await page.locator(".library-row").count(),2);
  await deleteRow(page,"根问题",true);
  await page.reload();await page.locator(".library-row").waitFor();
  assert.match(await page.locator(".library-row").innerText(),/Codex/);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const lastTitle=await page.locator(".row-title").innerText();
  await deleteRow(page,lastTitle,true);await context.close();context=null;
  page=await launch();
  assert.equal(await page.locator(".library-row").count(),0);
  assert.equal(await page.locator("#library-empty").isVisible(),true);
});
test("conflicting versions require an explicit copy and repeat imports find the correct copy",async t=>{
  const page=await openPage(t);
  const first=rowsFile("same.jsonl",smallDsh("shared","原会话"));
  const second=rowsFile("same.jsonl",smallDsh("shared","不同记录"));
  await addFiles(page,first,/新增 1/);
  await addFiles(page,second,/待处理 1/);
  assert.equal(await page.locator(".row-title").innerText(),"原会话");
  await page.getByRole("button",{name:"另存副本"}).click();
  await page.getByText("不同记录（副本）",{exact:true}).waitFor();
  await addFiles(page,second,/重复 1/);
  const extension=[...smallDsh("shared","不同记录"),{type:"turn/end",data:{turn:1}}];
  await addFiles(page,rowsFile("renamed.jsonl",extension),/更新 1/);
  assert.equal(await page.locator(".library-row").count(),2);
  assert.match(await page.locator(".library-row").filter({hasText:"副本"}).innerText(),/4 条记录/);
  await addFiles(page,first,/重复 1/);
});
test("a mixed batch saves valid items, names failures and deduplicates content with no native ID",async t=>{
  const page=await openPage(t);
  const rows=smallDsh(undefined,"无 ID 的日志");
  await addFiles(page,[rowsFile("first.jsonl",rows),textFile("broken.txt","bad"),rowsFile("alias.jsonl",rows)],/新增 1 · 重复 1 · 失败 1/);
  assert.match(await page.locator("#library-feedback").innerText(),/broken\.txt.*导入失败/);
  assert.equal(await page.locator(".library-row").count(),1);
  await addFiles(page,rowsFile("first.jsonl",smallDsh(undefined,"独立日志")),/新增 1/);
  assert.equal(await page.locator(".library-row").count(),2);
});
test("a denied write rolls back both stores and leaves a readable temporary copy",async t=>{
  const page=await openPage(t);
  const old=smallDsh("quota","已经保存");
  await addFiles(page,rowsFile("ok.jsonl",old),/新增 1/);
  await page.evaluate(()=>{
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
      const request=put.apply(this,args);
      if(this.name==="payloads")request.addEventListener("success",()=>this.transaction.abort());
      return request;
    };
  });
  await addFiles(page,rowsFile("update.jsonl",[...old,{type:"session/title",data:{title:"暂存版本"}}]),/未保存 1/);
  assert.equal(await page.locator(".row-title").innerText(),"已经保存");
  await page.getByRole("button",{name:"临时打开"}).click();
  await page.locator("#title").filter({hasText:"暂存版本"}).waitFor();
  assert.match(await page.locator("#notice").innerText(),/尚未保存/);
  await page.reload();await openRow(page,"已经保存");assert.equal(await page.locator("#title").innerText(),"已经保存");
});
test("concurrent tabs serialize an identical import and never roll back newer content",async t=>{
  const first=await openPage(t),second=await first.context().newPage();
  await second.goto(first.url());await second.locator('#library[data-ready="true"]').waitFor();
  const small=smallDsh("tabs","两个窗口"),old=rowsFile("old.jsonl",small);
  await Promise.all([addFiles(first,old),addFiles(second,old)]);
  assert.equal(await first.locator(".library-row").count(),1);
  const medium=rowsFile("med.jsonl",[...small,{type:"turn/end",data:{turn:1}}]);
  const longer=rowsFile("new.jsonl",[...small,{type:"turn/end",data:{turn:1}},{type:"session/title",data:{title:"最新版本"}}]);
  await Promise.all([addFiles(first,medium),addFiles(second,longer)]);
  await first.reload();await first.locator(".library-row").waitFor();
  assert.equal(await first.locator(".row-title").innerText(),"最新版本");
  assert.match(await first.locator(".row-meta").innerText(),/5 条记录/);
});
test("legacy HTML splits independent roots, restores the attached child and never executes imported markup",async t=>{
  const page=await openPage(t);
  const log=(id,title)=>smallDsh(id,title).map(r=>JSON.stringify(r)).join("\n");
  const seed={name:"mixed",entries:[
    {name:"foreign.jsonl",text:log("never-export-this-id","无关会话")},
    {name:"session.v4.jsonl",label:"bundle.zip / 主会话",text:log("family","主会话样本")},
    {name:"subagents/worker/session.v4.jsonl",child:"worker",label:"worker",text:log("worker","子会话样本")}
  ],active:2,position:{version:1,view:"info"}};
  const marker='<script>window.importedScriptRan=true</script><img src="bad" onerror="window.importedScriptRan=true">';
  await addFiles(page,htmlFile("old.html",seed,marker),/新增 2/);
  assert.equal(await page.evaluate(()=>window.importedScriptRan),undefined);
  await openRow(page,"bundle.zip");assert.equal(await page.locator("#title").innerText(),"子会话样本");
  assert.equal(await page.getByLabel("切换会话").inputValue(),"1");
  assert.equal(await page.locator("#nav-info").getAttribute("aria-current"),"page");
  const out=await exportView(page,t,"从当前位置打开");
  assert.equal(fs.readFileSync(out,"utf8").includes("never-export-this-id"),false);
  const shared=await openPage(t,out);assert.equal(await shared.locator("#title").innerText(),"子会话样本");
  assert.equal(await shared.getByRole("button",{name:"返回会话库"}).count(),0);
  await backToLibrary(page);
  await addFiles(page,fixtureFile("dsh-subagents.zip"),/新增 1 · 重复 1/);
  assert.equal(await page.locator(".library-row").count(),3);
  await addFiles(page,rowsFile("root-only.jsonl",[...smallDsh("family","主会话样本"),{type:"turn/end",data:{turn:1}}]),/更新 1/);
  await openRow(page,"root-only.jsonl");assert.equal(await page.locator("#title").innerText(),"子会话样本");
  await page.getByLabel("切换会话").selectOption("0");
  await page.locator("#title").filter({hasText:"主会话样本"}).waitFor();
});
test("the original and extended DSH fixture and a legacy HTML bookmark share one row",async t=>{
  const page=await openPage(t);
  await addFiles(page,sampleFile(),/新增 1/);
  assert.match(await page.locator(".row-meta").innerText(),new RegExp(sample().length+" 条记录"));
  await addFiles(page,sampleFile(true),/更新 1/);
  await addFiles(page,sampleFile(),/重复 1/);
  assert.equal(await page.locator(".library-row").count(),1);
  assert.match(await page.locator(".row-meta").innerText(),new RegExp(sample(true).length+" 条记录"));
  await addFiles(page,sampleBookmark(),/重复 1/);
  await openRow(page,sample(true).length+" 条记录");
  assert.equal(await page.getByLabel("搜索事件").inputValue(),"sample.txt");
  assert.match(await page.locator("#inspector-body").innerText(),/18 ms/);
  assert.match(await page.locator(".detail-path").innerText(),/轮次 0?5.+步骤 15/);
  await backToLibrary(page);await page.reload();
  await page.locator(".library-row").waitFor();
  assert.equal(await page.locator(".library-row").count(),1);
  assert.match(await page.locator(".row-meta").innerText(),new RegExp(sample(true).length+" 条记录"));
});


test("a bookmarked branch remains selected when both of its sibling branches grow",async t=>{
  const page=await openPage(t),rows=fixture("pi");
  await addAndOpen(page,rowsFile("tree.jsonl",rows),"tree.jsonl");
  await page.getByLabel("切换分支").selectOption("n4");
  await page.getByRole("button",{name:"对话",exact:true}).click();
  await page.getByText("方案 A",{exact:true}).last().waitFor();
  await backToLibrary(page);
  const leaf=(id,parentId,content)=>({type:"message",id,parentId,message:{role:"user",content}});
  const grown=[...rows,leaf("a-later","n4","A 继续"),leaf("b-later","n6","B 继续")];
  await addFiles(page,rowsFile("tree.jsonl",grown),/更新 1/);
  await openRow(page,"tree.jsonl");
  assert.equal(await page.getByLabel("切换分支").inputValue(),"a-later");
  await page.getByText("方案 A",{exact:true}).last().waitFor();
});
test("a disabled database offers temporary reading and reports that the file did not save",async t=>{
  const page=await openPage(t);
  await page.addInitScript(()=>Object.defineProperty(window,"indexedDB",{get(){throw new DOMException("存储已禁用","SecurityError");}}));
  await page.reload();
  await addFiles(page,fixtureFile("codex.jsonl"),/未保存 1/);
  await page.getByRole("button",{name:"临时打开"}).click();await page.locator("#reader:visible").waitFor();
  assert.equal(await page.locator("#provider").innerText(),"Codex");
  assert.match(await page.locator("#notice").innerText(),/尚未保存/);
});


test("one invalid main log or child in a legacy file leaves its independent conversations importable",async t=>{
  const page=await openPage(t),entry={name:"good.jsonl",text:smallDsh("good","可读会话").map(r=>JSON.stringify(r)).join("\n")};
  const extra={name:"root-b.jsonl",text:entry.text.replaceAll("good","bad-child")};
  await addFiles(page,htmlFile("mixed.html",{entries:[entry,{name:"invalid.jsonl",text:null},extra,{name:"worker.jsonl",child:"worker",text:17}]}),/新增 1 · 失败 2/);
  assert.equal(await page.locator(".row-title").innerText(),"可读会话");
});
test("equivalent files and their bookmarked positions survive changes in physical line numbers",async t=>{
  const page=await openPage(t);
  const rows=smallDsh("line-shifts","日志标题");
  function user(seq,text){return {type:"user/message",seq,time:1000+seq,data:{turn:seq,message:{content:text,source:{kind:"user"}}}};}
  rows.push(user(2,"中间用户"),user(3,"下一个用户"));
  const text=rows.map(r=>JSON.stringify(r)).join("\n");
  await addFiles(page,textFile("plain.jsonl",text),/新增 1/);
  const moved="\n"+text;
  const oldPosition={version:1,view:"trace",selection:{anchor:"5:user:0",kind:"user"}};
  await addFiles(page,htmlFile("shifted.html",{entries:[{name:"shifted.jsonl",text:moved}],position:oldPosition}),/重复 1/);
  await openRow(page,"plain.jsonl");
  assert.match(await page.locator("#inspector-body").innerText(),/中间用户/);
  await backToLibrary(page);
  await addFiles(page,textFile("extended.jsonl","\n\n"+text+"\n"+JSON.stringify(user(4,"最后用户"))),/更新 1/);
  await openRow(page,"extended.jsonl");
  assert.match(await page.locator("#inspector-body").innerText(),/中间用户/);
});
test("rotating Codex roots and hydrated forks update in place and keep ordinal bookmarks",async t=>{
  for(const fork of [false,true]){
    const page=await openPage(t);
    const id=fork?"fork-example":"root-example";
    const message=(ordinal,text)=>({type:"response_item",ordinal,payload:{type:"message",role:"user",content:[{type:"input_text",text}]}});
    const header=ordinal=>({type:"session_meta",ordinal,payload:{id,history_mode:"paginated",
      ...(ordinal?{history_base:{thread_id:"previous-segment",end_ordinal_exclusive:ordinal,end_byte_offset:250}}:{})}});
    const marker=inheritedRecords=>({type:"trajectory_codex_history",payload:{version:1,inheritedRecords}});
    const first=message(1,"对话起点"),bookmarked=message(fork?3:2,"保存的阅读位置");
    const beginning=fork?[header(2),marker(1),first,bookmarked]:[header(0),first,bookmarked];
    await addFiles(page,rowsFile("first.jsonl",beginning),/新增 1/);
    await openRow(page,"first.jsonl");
    await page.locator("#rows .event-row").filter({hasText:"保存的阅读位置"}).click();
    await backToLibrary(page);
    const boundary=bookmarked.ordinal+1;
    const rotated=[header(boundary),marker(2),first,bookmarked,message(boundary+1,"轮转后新增的消息")];
    await addFiles(page,rowsFile("latest.jsonl",rotated),/更新 1/);
    assert.equal(await page.locator(".library-row").count(),1);
    await openRow(page,"latest.jsonl");
    assert.match(await page.locator("#inspector-body").innerText(),/保存的阅读位置/);
    await backToLibrary(page);
    await addFiles(page,rowsFile("older.jsonl",beginning),/重复 1/);
    const diverged=[header(boundary+2),marker(3),first,message(bookmarked.ordinal,"不相容的消息"),...rotated.slice(-1),message(boundary+3,"新内容")];
    await addFiles(page,rowsFile("different.jsonl",diverged),/待处理 1/);
    assert.equal(await page.locator(".library-row").count(),1);
  }
});
test("failure to save a reading position is visible on returning to the library",async t=>{
  const page=await openPage(t);await loadSession(page,fixtureFile("codex.jsonl"));
  await page.evaluate(()=>{
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
      const request=put.apply(this,args);
      if(this.name==="summaries")request.addEventListener("success",()=>this.transaction.abort());
      return request;
    };
  });
  await page.getByRole("button",{name:"会话信息",exact:true}).click();
  await backToLibrary(page);await page.locator("#notice").filter({hasText:"阅读位置未保存"}).waitFor({timeout:2500});
});


test("different 64-bit numbers in the same record remain distinct with or without a native ID",async t=>{
  const page=await openPage(t);
  for(const id of ["precise",undefined]){
    const lines=smallDsh(id,"纳秒时间戳").map(r=>JSON.stringify(r)).join("\n");
    await addFiles(page,textFile("first.jsonl",lines+'\n{"type":"extra","timestamp_ns":1794998907442000010}'),/新增 1/);
    await addFiles(page,textFile("second.jsonl",lines+'\n{"type":"extra","timestamp_ns":1794998907442000011}'),id?/待处理 1/:/新增 1/);
  }
});
test("drag and drop accepts a batch containing a compressed native log",{
  skip:typeof require("node:zlib").zstdCompressSync!=="function" && "Zstandard test fixture needs Node with zstdCompressSync"
},async t=>{
  const page=await openPage(t);
  const bytes=require("node:zlib").zstdCompressSync(fs.readFileSync(fixtureFile("pi.jsonl")));
  await page.evaluate(({b,cc})=>{
    const dt=new DataTransfer();dt.items.add(new File([new Uint8Array(b)],"pi.jsonl.zst"));
    dt.items.add(new File([cc],"cc.jsonl"));
    document.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:dt}));
  },{b:Array.from(bytes),cc:fs.readFileSync(fixtureFile("cc.jsonl"),"utf8")});
  await page.locator('#library[aria-busy="false"]').waitFor();
  assert.equal(await page.locator(".library-row").count(),2);
  await openRow(page,"pi.jsonl.zst");assert.equal(await page.locator("#provider").innerText(),"Pi");
});
test("closing the reader immediately after changing views restores the last view",async t=>{
  let page=await openPage(t);const ctx=page.context(),url=page.url();
  await loadSession(page,fixtureFile("codex.jsonl"));
  for(const view of ["info","trace","info","chat","trace"]){
    await page.locator("#nav-"+view).click();
    await page.close();page=await ctx.newPage();await page.goto(url);
    await openRow(page,"codex.jsonl");
    assert.equal(await page.locator("#nav-"+view).getAttribute("aria-current"),"page");
  }
});
test("standalone import explains a missing Codex parent and accepts a portable complete branch",async t=>{
  const page=await openPage(t);
  const meta={type:"session_meta",payload:{id:"child",forked_from_id:"parent",history_mode:"paginated",history_base:{thread_id:"parent",end_ordinal_exclusive:3,end_byte_offset:200}}};
  await addFiles(page,rowsFile("branch.jsonl",[meta]),/失败 1/);
  assert.match(await page.locator("#library-feedback").innerText(),/补选父日志/);
  assert.equal(await page.locator(".library-row").count(),0);
  const user=text=>({type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text}]}});
  const marker={type:"trajectory_codex_history",payload:{version:1,inheritedRecords:1}};
  await addFiles(page,rowsFile("complete.jsonl",[meta,marker,user("祖先里的提问"),user("选定分支的提问")]),/新增 1/);
  await openRow(page,"选定分支的提问");
  assert.equal(await page.locator("#turn-icons button").count(),2);
});
test("portable Claude and Pi histories keep the leaf identity and upgrade older partial logs",async t=>{
  const page=await openPage(t);
  const results=await page.evaluate(async()=>{
    const r=[];
    for(const provider of ["claude","pi"]){
      const msg=(id,parent,text,sessionId)=>provider==="claude"
        ? {type:"user",uuid:id,parentUuid:parent,sessionId,message:{role:"user",content:text}}
        : {type:"message",id,parentId:parent,message:{role:"user",content:text}};
      const header=provider==="pi"?[{type:"session",id:"child",version:3,parentSession:"/old/parent.jsonl"}]:[];
      const tail=msg("q","a","分支消息","child"),ancestor=msg("a",null,"继承消息","parent");
      const marker={type:"trajectory_harness_history",sessionId:"child",payload:{version:1,provider,inheritedRecords:1}};
      const raw=rows=>rows.map(row=>JSON.stringify(row)).join("\n");
      const wrapped=text=>({blob:new Blob([text]),hash:text.length});
      const partial=raw([...header,tail]),complete=raw([...header,marker,ancestor,tail]);
      const prepared=await prepareConversation({name:"cross-machine.jsonl",entries:[{name:"cross-machine.jsonl",text:complete}]});
      r.push([prepared.identity,await logRelation(wrapped(complete),wrapped(partial)),await logRelation(wrapped(partial),wrapped(complete))]);
    }
    return r;
  });
  assert.deepEqual(results,["claude","pi"].map(p=>[JSON.stringify(["session",p,"child"]),"newer","older"]));
});
test("an offline copied Claude branch includes its pre-compaction messages and omits siblings",async t=>{
  const page=await openPage(t);
  const texts=await page.evaluate(()=>{
    const m=(id,parent,text)=>({type:"user",uuid:id,parentUuid:parent,sessionId:"child",message:{role:"user",content:text}});
    const rows=[m("a",null,"之前"),m("s","a","旁支"),
      {type:"system",subtype:"compact_boundary",uuid:"b",parentUuid:null,logicalParentUuid:"a",sessionId:"child"},
      m("c","b","压缩后")];
    const doc=normalise(readRows(rows.map(v=>JSON.stringify(v)).join("\n")),{name:"child.jsonl"},"c");
    return doc.events.filter(e=>e.kind==="user").map(e=>e.text);
  });
  assert.deepEqual(texts,["之前","压缩后"]);
});
