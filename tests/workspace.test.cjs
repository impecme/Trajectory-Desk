const {test}=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path"),fs=require("node:fs"),vm=require("node:vm");
const file=name=>fs.readFileSync(path.join(__dirname,"..","web",name),"utf8");
const window={};
const source=file("viewer.html");
const parser=source.slice(source.indexOf("const SOURCES ="),source.indexOf("</script>",source.indexOf("const SOURCES =")));
const ctx=vm.createContext({window,TextEncoder,TextDecoder,URLSearchParams,URL});
vm.runInContext(parser+"\n"+file("workspace-io.js")+"\n"+file("workspace.js"),ctx);
const own=v=>JSON.parse(JSON.stringify(v));
const row=(id,ms,ranges,total,tokens)=>({d:{native:id},meta:{turns:1,events:2,tools:1,min:0,max:2000,
  runtime:{ms,ranges,estimated:false,partial:false},usage:total==null?null:{total},tokens}});

test("task metrics union wall intervals, count each thread once and disclose missing branches",()=>{
  const entries=[row("root",1200,[[0,1000],[1800,2000]],7,[{id:"root",usage:{total:7}},{id:"a",usage:{total:11}}]),
    row("a",1300,[[400,1700]],11)];
  const result=own(ctx.taskStatistics(entries));
  assert.deepEqual(result.runtime.ranges,[[0,1700],[1800,2000]]);
  assert.equal(result.runtime.ms,1900);
  assert.equal(result.events,4);assert.equal(result.turns,2);assert.equal(result.tools,2);
  assert.equal(result.usage.total,18);assert.equal(result.incomplete,false);assert.equal(result.tokenPartial,false);
  const embedded=ctx.taskStatistics(entries.slice(0,1));
  assert.equal(embedded.usage.total,18);
  assert.equal(embedded.incomplete,true);assert.equal(embedded.runtime.partial,true);
  const unknown=ctx.taskStatistics([row("a",null,[],null)]);
  assert.equal(unknown.usage,null);assert.equal(unknown.runtime.ms,null);assert.equal(unknown.tokenPartial,true);
});

test("Codex performance curves use the selected native counters, excluding parents and repeated readings",()=>{
  const entries=[
    {type:"session_meta",payload:{id:"main"}},
    {type:"trajectory_codex_history",payload:{version:1,inheritedRecords:1}},
    {type:"token_usage_record",time:20,payload:{thread_token_usage:{total_tokens:950}}},
    {type:"token_usage_record",time:30,payload:{response_id:"one",thread_token_usage:{total_tokens:8}}},
    {type:"event_msg",time:35,payload:{type:"token_count",info:{total_token_usage:{total_tokens:10}}}},
    {type:"token_usage_record",time:40,payload:{response_id:"one",thread_token_usage:{total_tokens:8}}},
    {type:"token_usage_record",time:45,payload:{thread_id:"other",thread_token_usage:{total_tokens:600}}},
    {type:"token_usage_record",time:50,payload:{response_id:"two",thread_token_usage:{total_tokens:15}}}
  ];
  const doc=ctx.normalise(ctx.readRows(entries.map(x=>JSON.stringify(x)).join("\n")),{name:"log.jsonl"});
  assert.equal(doc.usage.total,15);
  assert.deepEqual(own(doc.tokenSamples),[{time:30,total:8},{time:50,total:15}]);
  assert.ok(Array.isArray(doc.runtimeRanges));
  assert.deepEqual(Object.keys(doc.runtime).sort(),["estimated","ms","partial"]);
});

test("sharing removes secrets, paths and opaque payloads recursively, preserving public usage and JSONL structure",()=>{
  const redactor=ctx.makeTrajectoryRedactor({literals:["研究代号","a.*b"]});
  const value={type:"session_meta",payload:{id:"test",cwd:"D:\\User Space\\private\\file.rs",password:"user-secret",
    nested:JSON.stringify({cmd:"python /home/jack/data.py --api-key user-key",secret:"nested-secret"}),
    text:"研究代号\na.*b\nAuthorization: Bearer user-token\ncredentials https://tom:hunter@example.net/",
    file:"\\\\server\\restricted\\token.txt",apiKey:"private-key",keys:["--token","sentinel"],total_tokens:123,passwd:873427,
    image_url:"data:image/png;base64,QzQxMDE=",encrypted_content:"private-cipher"}};
  const serialized=JSON.stringify(redactor.clean(value));
  for(const word of ["研究代号","a.*b","user-secret","user-key","nested-secret","user-token","password-text",
    "hunter","restricted","User Space","private-key","jack","sentinel","QzQxMDE","private-cipher"])assert.ok(!serialized.includes(word),word);
  assert.equal(JSON.parse(serialized).payload.total_tokens,123);
  assert.ok(!serialized.includes("873427"));
  assert.equal(ctx.readRows(serialized).source,"codex");
  assert.ok(redactor.summary().count>=8);
  assert.equal(value.payload.password,"user-secret");
  const contentOnly=ctx.makeTrajectoryRedactor({secret:false,paths:false,literals:["one"]});
  assert.deepEqual(own(contentOnly.clean({key:"one",password:"two",cwd:"/tmp/project"})),{key:"〔已隐藏〕",password:"two",cwd:"/tmp/project"});
});
