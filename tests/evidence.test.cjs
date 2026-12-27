const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const path=require("node:path");
const {pathToFileURL}=require("node:url");
const {chromium}=require("playwright");

const web=filename=>path.join(__dirname,"../web",filename);
const context={window:{},TextEncoder,
  eventReference:({kind,anchor,ordinalAnchor,callId})=>({kind,anchor,ordinalAnchor,callId}),
  resolveEvent:(ref,events)=>events.find(e=>e.ordinalAnchor===ref.ordinalAnchor && e.kind===ref.kind && e.callId===ref.callId)
};
vm.runInNewContext(fs.readFileSync(web("analysis-context.js"),"utf8"),context);
const C=context.window.TjDAnalysisContext;
function tool(n,extra={}) {
  return {index:n-1,id:"r"+n,turn:1,kind:"tool",anchor:(n+10)+":tool:0",ordinalAnchor:n+":tool:0",
    callId:"call-"+n,title:"exec_command",hasInput:true,hasOutput:true,status:"returned",input:{cmd:"run "+n},
    output:"result "+n,lines:[{n:n+10},{n:n+11}],...extra};
}
function session(events,slot="child",id="fixture") {
  return {id,title:"线程 "+slot,slot,leaf:"branch-"+slot,
    trace:{source:"codex",events,groups:[{n:1,status:"completed",events}]}};
}
const sessions=(...items)=>new Map(items.map(s=>[C.sessionKey(s),s]));
const originals=(m,pattern)=>m.clips.filter(c=>pattern.test(c.title)).map(c=>c.text).join("");

test("a late #5333 hit and adjacent lines survive every delivery/view without leaking other tool events",()=>{
  const cmd="prefix line\n".repeat(129)+"earlier\ncompare = torch.allclose(x,y)\nfollowing\npassword='do not print'\n";
  const event=tool(5333,{input:JSON.stringify({cmd,yield_time_ms:1000,accessToken:"credential-123"})});
  const other=tool(5328,{input:{cmd:"unselected command"},output:"unselected return"});
  const s=session([other,event]);
  for (const options of [{query:"ALLCLOSE"},{selection:"torch.allclose(x,y)",query:"earlier"}]) {
    const ref=C.makeRef(s,"event",event,options);
    assert.equal(ref.focus.line,131);
    assert.equal(ref.focus.field,"input");
    for (const toolExcerpts of [true,false]) for (const view of ["auto","summary","detail"]) {
      const args={refs:[ref],sessions:sessions(s),view,toolExcerpts};
      const m=C.evidence(args),inline=C.prepare(args);
      for (const output of [m,inline]) {
        assert.equal(output.matches.length,1);
        assert.match(output.matches[0].上下文,/earlier\ncompare = torch.allclose\(x,y\)\nfollowing/);
        assert.doesNotMatch(JSON.stringify(output),/unselected|credential-123|do not print/);
      }
      assert.doesNotMatch(m.body,/earlier|allclose|result 5333/);
      assert.match(m.clips[0].text,/allclose/);
      assert.match(inline.body,/allclose/);
      assert.match(originals(m,/事件 #5333 · 输入/),/following/);
      assert.match(originals(m,/事件 #5333 · 输出/),/result 5333/);
      assert.equal(m.clips[0].text.includes("输入摘录"),view!=="summary" && toolExcerpts);
    }
    const broad=C.evidence({refs:[C.makeRef(s,"session"),ref,ref],sessions:sessions(s)});
    assert.equal(broad.matches.length,1);
    assert.equal(broad.proof.sources[0].details,2);
    assert.doesNotMatch(JSON.stringify(broad),/unselected/);
    assert.match(originals(broad,/事件 #5333 · 输入/),/allclose/);
  }
});

test("unpaired, versioned, thought and secret-only selections respect redaction and omission",()=>{
  const e=tool(8,{hasInput:false,output:"first",versions:[{output:"first"},{output:"second\nMARK HERE\ndone"}]});
  const privateEvent=tool(9,{input:{password:"sensitive choice",cmd:"--token super-secret\nexport OPENAI_API_KEY=private_variable",
    args:["--password","private-array-value"],private_key:"hidden private key",
    data:{type:"image",src:"embedded attachment"}},output:"Cookie: session=hiddenCookie; rest=keepPrivate"});
  const thought=tool(10,{kind:"thought",text:"private reasoning"});
  const s=session([e,privateEvent,thought]);
  const refs=[C.makeRef(s,"event",e,{selection:"MARK HERE"}),C.makeRef(s,"event",privateEvent,{query:"sensitive choice"}),
    C.makeRef(s,"event",thought,{selection:"private reasoning"})];
  assert.equal(refs[0].focus.line,2);
  assert.equal(refs[0].focus.version,1);
  assert.equal(refs[1].focus,undefined);
  const m=C.evidence({refs,sessions:sessions(s),toolExcerpts:true});
  assert.equal(m.proof.sources[0].unmatched,2);
  assert.equal(m.proof.sources[0].missing,1);
  assert.match(m.matches[0].上下文,/second\nMARK HERE\ndone/);
  assert.doesNotMatch(JSON.stringify({m,refs}),/sensitive choice|private reasoning|super-secret|hiddenCookie|keepPrivate|embedded attachment|hidden private key|private_variable|private-array-value/);
  assert.match(originals(m,/事件 #8 · 输出/),/first/);
  assert.match(originals(m,/事件 #8 · 压缩后输出 1/),/MARK HERE/);
});

test("line-aware original clips preserve UTF-8, long lines and exact order without spending the model read budget",()=>{
  const output="one\n"+"汉字😀 ".repeat(9000)+"last on line two\n"+"a🙂 b🙂\n".repeat(25000);
  const e=tool(23,{output}),s=session([e]);
  const m=C.evidence({refs:[C.makeRef(s,"event",e,{query:"last on line two"})],sessions:sessions(s)});
  assert.equal(originals(m,/事件 #23 · 输出/),output);
  assert.ok(m.bytes>192*1024 && m.bytes<16*1024*1024);
  assert.ok(m.clips.every(c=>C.byteLength(c.text)<=12*1024 && /^R\d+\.(?:index)?\d+$/.test(c.id) && c.text.isWellFormed()));
  assert.ok(m.clips.some(c=>c.title.includes("第 2 行") && c.title.includes("分段")));
  assert.ok(m.matches[0].上下文.includes("last on line two"));
  const hit=m.clips.find(c=>c.title.includes("输出") && c.text.includes("last on line two"));
  assert.ok(m.body.includes(hit.id));
  const report=C.receipt(m.proof,"见 "+hit.id,{reads:[hit.id],limitedReads:["R1.1"]});
  assert.equal(report.targets[hit.id].focus.line,2);
  assert.equal(report.unrequested,m.clips.length-2);
  assert.equal(report.readBytes,C.byteLength(hit.text));
});

test("selection hints distinguish repeated text in other fields, compressed outputs and a long message",()=>{
  const e=tool(55,{input:{cmd:"needle"},versions:[{output:"needle"},{output:"needle\nold\nmiddle\nneedle\nnew"}]});
  const msg=tool(56,{kind:"assistant",text:"opening words\n".repeat(20000)+"one\nlast answer\ntwo"});
  const s=session([e,msg]);
  const ref=C.makeRef(s,"event",e,{selection:"needle",field:"output",version:1,line:4});
  assert.equal(ref.focus.version,1);
  assert.equal(ref.focus.line,4);
  const args={refs:[ref,C.makeRef(s,"event",msg,{query:"last answer"})],sessions:sessions(s)};
  const m=C.evidence(args);
  assert.equal(m.matches[0].上下文,"old\nmiddle\nneedle\nnew");
  assert.match(m.clips.find(c=>c.title.includes("事件 #56 · 命中上下文")).text,/last answer/);
  const inline=C.prepare(args);
  assert.equal(inline.view,"summary");
  assert.match(inline.body,/last answer/);
  assert.match(C.coverage(inline.proof)[0],/仅提供正文摘录/);
});

test("optional originals cannot push a long selected session back into summary or displace explicit hits",()=>{
  const events=Array.from({length:2400},(_,i)=>tool(i+1));
  const last=events.at(-1),s=session(events);
  const m=C.evidence({refs:[C.makeRef(s,"session"),C.makeRef(s,"event",last,{query:"result 2400"})],sessions:sessions(s),toolExcerpts:true});
  const counts=m.proof.sources[0];
  assert.equal(m.proof.view,"detail");
  assert.equal(counts.details,events.length);
  assert.ok(m.clips.length<=4096 && m.bytes<=16*1024*1024);
  assert.ok(counts.originals<counts.fields);
  assert.match(originals(m,/事件 #2400 · 输出/),/result 2400/);
  assert.ok(m.matches[0].上下文.includes("result 2400"));
});

test("a small output leaves space for a long input, and partial selections retain distant hit segments",()=>{
  for (const sizeMiB of [10,17]) {
    const cmd=" repeated line  ".repeat(sizeMiB*65536)+"late allclose()";
    const e=tool(5333,{input:{cmd}}),s=session([e]);
    const m=C.evidence({refs:[C.makeRef(s,"event",e,{query:"allclose"})],sessions:sessions(s)});
    const raw=originals(m,/事件 #5333 · 输入/);
    assert.ok(m.bytes<=16*1024*1024 && m.clips.length<=4096);
    assert.match(raw,/late allclose\(\)$/);
    assert.equal(originals(m,/事件 #5333 · 输出/),"result 5333");
    if (sizeMiB===10) assert.equal(raw,cmd);
    else {
      assert.ok(raw.length<cmd.length);
      assert.match(m.body,/部分可读（#5333 输入/);
      assert.match(C.coverage(m.proof)[0],/部分可读：#5333 输入/);
    }
  }
});

test("cross-agent citations are scoped to supplied event anchors and ambiguous or stale references stay inert",()=>{
  const a=session([tool(1),tool(2)],"a"),b=session([tool(1)],"b");
  const m=C.evidence({refs:[C.makeRef(a,"session"),C.makeRef(b,"event",b.trace.events[0])],sessions:sessions(a,b)});
  const response="R1 #1 · R2.1 · R2 #1 · #1 · #2 · #3 · R9.1 · R2.1 #2 · R2.0 · abc#2 · #2bad";
  const report=C.receipt(m.proof,response,{reads:["R1.1"],limitedReads:["R2.1"]});
  assert.equal(report.targets["#1"],undefined);
  assert.equal(report.targets["R1#1"].slot,"a");
  assert.equal(report.targets["R2#1"].slot,"b");
  assert.equal(report.targets["R2.1"].leaf,"branch-b");
  assert.equal(report.targets["#2"].anchor.callId,"call-2");
  for (const bad of ["#3","R9.1","R2.1#2","R2.0"]) assert.equal(report.targets[bad],undefined);
  assert.equal([...C.citations("abc#2 #2bad foo/R2.1 url/#2")].length,0);
  const broad=session([tool(1),tool(2),tool(3)],"summary");
  const summary=C.prepare({refs:[C.makeRef(a,"event",a.trace.events[1]),C.makeRef(broad,"session")],sessions:sessions(a,broad),view:"summary"});
  assert.equal(C.receipt(summary.proof,"#2").targets["#2"],undefined);
  const saved=JSON.parse(JSON.stringify(report.targets["#2"]));
  a.trace.events[1].index=23;
  assert.equal(C.locate(saved,a).event.index,23);
  assert.throws(()=>C.locate(saved,b),/找不到/);
  a.trace.events.pop();
  assert.throws(()=>C.locate(saved,a),/已失效/);
});

test("offline side chat preserves drafts, links, coverage and desktop requests across cache invalidation",async t=>{
  const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || (process.platform==="win32"?"msedge":"chromium")});
  t.after(()=>browser.close());
  const page=await browser.newPage({offline:true,viewport:{width:1380,height:860}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(pathToFileURL(web("viewer.html")).href);
  await page.evaluate(html=>{
    document.body.insertAdjacentHTML("beforeend",html);
    document.body.classList.add("desktop-app");
  },fs.readFileSync(web("analysis-chat.html"),"utf8"));
  await page.addStyleTag({path:web("analysis-chat.css")});
  for (const filename of ["analysis-context.js","analysis-desktop.js","analysis.js"]) {
    await page.addScriptTag({path:web(filename)});
  }
  await page.evaluate(()=>{
    const fixture=slot=>{
      const callId="test-"+slot;
      const rows=[{type:"session_meta",payload:{id:"fixture-"+slot}},
        {type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:"sample"}]}},
        {type:"response_item",payload:{type:"function_call",call_id:callId,name:"exec_command",
          arguments:JSON.stringify({cmd:"prefix\n".repeat(200)+"left\ncheck allclose "+slot+"\nright\npassword=redacted"})}},
        {type:"response_item",payload:{type:"function_call_output",call_id:callId,output:"return "+slot}}];
      const trace=normalise(readRows(rows.map(row=>JSON.stringify(row)).join("\n")),{name:"fixture.jsonl"});
      const event=trace.events.find(e=>e.kind==="tool");
      return {id:"fixture",harness:"codex",title:"Agent "+slot,slot,trace,event,turn:event.turn};
    };
    const root=fixture("root"),child=fixture("child");
    const cfg={provider:"api",model:"fixture",available:true,view:"auto",delivery:"auto",desktopLinked:true};
    const calls=[],jumps=[];
    const answer="见 **R1 #2**、R2.1 和 #2。R99.1 无效。";
    let saved,loads=0,sourceLoads=0;
    const host={
      settings:()=>cfg,source:()=>root,loadSession:async (_id,slot)=>{sourceLoads++;return slot==="child"?child:root;},
      async loadChat(){loads++;return structuredClone(saved);},
      async saveChat(_id,data){saved=structuredClone(data);},
      async openReference(ref){
        const {event}=window.TjDAnalysisContext.locate(ref,ref.slot==="child"?child:root);
        jumps.push({id:event.callId,line:ref.focus?.line});
      },
      async invoke(command,args) {
        if(command==="get_antigravity_desktop_chat_model")return {bound:false};
        if(command==="begin_antigravity_desktop"){calls.push(args);return {mode:"waiting"};}
        if(command==="poll_antigravity_desktop")return {status:"done",answer};
        if(command==="finish_antigravity_desktop")return;
        if(command!=="analyze_trajectory" && command!=="codex_analysis_turn")throw Error(command);
        calls.push(args.request);
        return {answer,reads:["R1.1","R2.1"],limitedReads:["R1.2"]};
      }
    };
    const ctl=window.initTrajectoryAnalysis(host),C=window.TjDAnalysisContext;
    const refs=[root,child].map(s=>C.makeRef(s,"event",s.event,{query:"allclose"}));
    window.testSide={ctl,cfg,calls,jumps,refs,root,child,loads:()=>loads,sourceLoads:()=>sourceLoads,saved:()=>saved};
    ctl.open();
  });
  const chat=page.locator("#analysis-chat");
  const draft=chat.locator("#analysis-question");
  await draft.fill("保留草稿");
  await page.evaluate(async()=>{
    const {ctl,root,child,refs}=window.testSide,C=window.TjDAnalysisContext;
    await ctl.attachReference(root,C.makeRef(root,"event",root.event));
    await ctl.attachReferences(root,refs,[root,child]);
    await ctl.attachReferences(root,refs);
  });
  assert.equal(await draft.inputValue(),"保留草稿");
  assert.equal(await chat.locator("#analysis-refs .tjd-ref-chip").count(),2);
  assert.equal(await page.evaluate(()=>window.testSide.sourceLoads()),0);
  await chat.locator("#analysis-preview-toggle").click();
  await chat.locator("#analysis-match-text").filter({hasText:"check allclose child"}).waitFor();
  assert.doesNotMatch(await chat.locator("#analysis-preview").textContent(),/allclose|redacted/);
  assert.match(await chat.locator("#analysis-coverage").textContent(),/1 处命中上下文/);
  await chat.locator("#analysis-preview-close").click();
  const providers=["api","codex","claude","pi","dsh","antigravity","antigravity-desktop"];
  for (const [i,provider] of providers.entries()) {
    await page.evaluate(provider=>{
      const {ctl,cfg}=window.testSide;
      cfg.provider=provider;ctl.settingsChanged();
    },provider);
    if (i) await draft.fill("check "+provider);
    await chat.locator("#analysis-submit").click();
    if (provider==="antigravity-desktop") {
      await page.waitForFunction(()=>window.testSide.calls.length===7);
      await page.evaluate(async()=>{
        const {ctl}=window.testSide;
        await ctl.flush();ctl.invalidate(["fixture"]);ctl.open();
      });
    }
    await chat.locator(".tjd-message.assistant .tjd-answer-text").nth(i).filter({hasText:"R2.1"}).waitFor();
  }
  assert.equal(await chat.getByText("已读取 2 个证据片段",{exact:true}).count(),6);
  assert.equal(await chat.getByText(/桌面端未回传读取记录/).count(),1);
  const transport=await page.evaluate(async()=>{
    const {ctl,calls,saved,loads}=window.testSide;
    await ctl.flush();
    const stored=JSON.stringify(saved());
    ctl.invalidate(["fixture"]);ctl.open();
    return {loads:loads(),stored,calls};
  });
  assert.doesNotMatch(transport.stored,/prefix\\n|redacted|return child/);
  assert.equal(transport.calls.length,7);
  for (const request of transport.calls) {
    assert.match(JSON.stringify(request.clips),/check allclose child/);
    assert.doesNotMatch(JSON.stringify(request),/redacted/);
    assert.equal(request.evidence,undefined);
    assert.equal(request.proof,undefined);
  }
  await chat.locator(".tjd-answer-text").nth(6).waitFor();
  const first=chat.locator(".tjd-answer-text").first();
  assert.deepEqual(await first.locator("button.tjd-citation").allTextContents(),["R1 #2","R2.1"]);
  await first.getByText("R2.1",{exact:true}).click();
  await chat.locator(".tjd-proof").first().locator("summary").click();
  await chat.locator(".tjd-proof").first().locator("button").filter({hasText:"R1.1"}).click();
  await chat.locator(".tjd-answer-text").last().getByText("R2.1",{exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.testSide.jumps),[
    {id:"test-child",line:202},{id:"test-root",line:202},{id:"test-child",line:202}
  ]);
  assert.equal(await page.evaluate(()=>window.testSide.loads()),3);
  assert.deepEqual(errors,[]);
});

