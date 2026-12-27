const {test}=require("node:test");
const assert=require("node:assert/strict");
const {
  activeClock,tokenClock,workspace,readRules,definitions,extractMetrics,detect,summarise,groupsOf,
  statistics,metricKey,usable,seriesFor,changesOf,historyOf,lineDiff,patchSides,nearby,reportOf,aligned,nearest
}=require("../web/lab.js");
global.interval=ms=>ms+" ms";
global.nfmt=String;
const tool=(output,extra={})=>({kind:"tool",title:"exec_command",invoked:true,status:"returned",input:{cmd:"python test.py"},output,...extra});
const assistant=text=>({kind:"assistant",title:"助手",text});
function fixture(events,trace={}) {
  return {id:"s",slot:"main",leaf:null,harness:"Codex",title:"A",trace:{
    source:"codex",runtime:{ms:8000,ranges:[[1000,3000],[5000,11000]]},span:10000,min:1000,max:11000,
    tokenSamples:[{time:1000,total:10},{time:6000,total:65},{time:10000,total:105}],
    tokenThread:{usage:{total:105}},usage:{total:9105},
    events:events.map((e,index)=>({index,anchor:"e"+index,recordAnchor:"r"+index,turn:1,start:1000+index*1000,...e})),...trace}};
}
const anchor=i=>({kind:"tool",anchor:"e"+i});
const confirmed=(i,extra={})=>({slot:"main",leaf:null,id:"m"+i,anchor:anchor(i),type:"test",result:"pass",
  metric:"延迟",unit:"ms",direction:"min",workload:"A",value:3,...extra});
const summary=(f,marks=[])=>summarise(f,{...workspace(),marks});
const demo=()=>fixture([tool(""),tool(""),tool(""),tool(""),tool(""),tool(""),tool(""),tool(""),tool(""),tool(""),tool("")]);

test("activity ranges merge overlaps and omit gaps without interpolating usage",()=>{
  const clock=activeClock([[5000,11000],[1000,2000],[1900,3000],[1000,1500]]);
  assert.deepEqual([null,0,1500,3000,4500,6000,18000].map(clock),[null,0,500,2000,2000,3000,8000]);
  assert.equal(activeClock([])(8000),null);
  const s=summary(fixture([tool("",{end:6100}),tool("",{start:null,end:null}),tool("",{start:500})]));
  assert.equal(s.events[0].active,3100);
  assert.equal(s.events[0].tokens,65);
  assert.equal(s.events[1].active,null);
  assert.equal(s.events[2].tokens,null);
  assert.equal(s.tokenTotal,105);
  assert.equal(s.tools,3);
  assert.equal(tokenClock({source:"codex",usage:{total:40},events:[]})(12000),null);
  const other={source:"dsh",usage:{total:6},events:[{end:50,usage:{total:2}},{end:120,usage:{total:4}}]};
  assert.equal(tokenClock(other)(119),2);
  assert.equal(tokenClock({...other,usage:{total:3}})(120),null);
});

test("only confirmed correct, matching workloads, units, metric names and directions count",()=>{
  const s=summary(demo(),[
    confirmed(0,{result:"fail",value:.12}),confirmed(1,{value:2.4}),confirmed(2,{value:2.2}),confirmed(3,{value:2.3}),
    confirmed(4,{workload:"B",value:1}),confirmed(5,{unit:"µs",value:2}),confirmed(6,{direction:"max",value:30}),
    confirmed(7,{metric:"中位数",value:1.9}),confirmed(8,{result:"unknown",value:.1}),
    confirmed(9,{workload:"",value:.2}),confirmed(10,{slot:"other",value:.05})
  ]);
  const key=metricKey(confirmed(0));
  assert.equal(groupsOf([s]).length,6);
  assert.equal(s.records.length,10);
  const stats=statistics(s,key,2.25);
  assert.deepEqual(stats.valid.map(m=>m.value),[2.4,2.2,2.3]);
  assert.equal(stats.first.event.index,1);
  assert.equal(stats.best.event.index,2);
  assert.equal(stats.target.event.index,2);
  assert.equal(s.records[2].trend,"improve");assert.equal(s.records[3].trend,"regress");
  assert.equal(usable(s.records[9]),false);
  assert.deepEqual(seriesFor(s,key,"active","best").map(p=>[p.x,p.y]),[[1000,2.4],[2000,2.2]]);
  assert.deepEqual(seriesFor(s,key,"tokens","best").map(p=>p.x),[10,10]);
  assert.equal(statistics(s,key,1.5).target,undefined);
  assert.equal(seriesFor(s,key,"index","tools").at(-1).y,11);
});

test("later linked validation controls time to target, missing evidence is excluded",()=>{
  const s=summary(demo(),[confirmed(1,{value:1,evidence:anchor(8)}),confirmed(3,{value:2}),confirmed(4,{value:.5,evidence:anchor(13)})]);
  const key=metricKey(confirmed(1)),stats=statistics(s,key,1.5);
  assert.equal(stats.first.event.index,3);
  assert.equal(stats.best.value,1);
  assert.deepEqual(seriesFor(s,key,"active","best").map(p=>[p.x,p.y]),[[2000,2],[6000,1]]);
  const rows=aligned(s,key,1.5,"target","active");
  assert.equal(nearest(rows,0).event.index,8);
  assert.equal(rows[0].x,-6000);
  assert.equal(aligned(s,key,.4,"target","active").length,0);
  assert.equal(s.records.find(m=>m.value===.5).missingEvidence,true);
});

test("auto findings remain unconfirmed and cite output rather than command or wall time",()=>{
  const f=fixture([
    assistant("改用更小的分块"),tool("Wall time: 2.8 seconds\nExit code: 0",{input:{cmd:"echo latency=1ms"}}),
    tool("build succeeded"),tool("workload=A latency_ms=1.7 correct=true"),
    tool(JSON.stringify({output:"workload=A latency=1.3 ms correctness=PASS\nworkload=B latency=0.3 ms correctness=FAILED"})),
    assistant("放弃这个方向"),tool("correctness: failed",{status:"error"}),
    tool("",{exitCode:0,input:{cmd:"nvcc src.cu"}}),tool("latency: 0.1 ms correctness=true",{status:"error"})
  ]);
  const s=summary(f),key=metricKey(confirmed(0));
  assert.deepEqual(s.records.map(m=>m.type),["strategy","compile","test","test","test","abandon","fail","compile","test"]);
  assert.equal(s.records[3].trend,"improve");
  assert.equal(s.records[3].fragment,"workload=A latency=1.3 ms correctness=PASS");
  assert.equal(s.records[4].result,"fail");
  assert.equal(s.records.at(-1).result,"unknown");
  assert.equal(statistics(s,key,2).best,null);
  const mark=confirmed(3,{value:1.7,origin:s.records[2].origin});
  const approved=summary(f,[mark]);
  assert.equal(approved.records.length,s.records.length);
  assert.equal(statistics(approved,key,2).best.value,1.7);
  assert.equal(summary(f,[{...mark,hidden:true}]).hidden.length,1);
  assert.equal(summary(f,[{...mark,anchor:anchor(15)}]).detached.length,1);
});

test("explicit shapes, unique benchmark columns and dtype are local to each measurement",()=>{
  const values=detect(tool(""),[
    '{"m":1,"N":24576,"K":4096,"dtype":"bf16","layout":"NT","median_us":101.4,"correct":true}',
    '{"kind":"variant-a","dtype":"float16","median_us":21.5,"error_counts":{"nan":0}}',
    'case=A case=B latency=3ms correct=true',
    'shape=[1, 24576, 4096] dtype=fp16 device_us=104.3',
    'M,N,K,dtype,median_us,correct',
    '1,24576,4096,fp16,91.6,false',
    '1,24576,4096,fp16,98.6,true',
    'broken row',
    '1,24576,4096,fp16,0.2,true',
    '| workload | latency_ms | allclose |',
    '| ---- | ---- | ---- |',
    '| op-a | 1.5 | true |',
    'file.py:88: row = {"latency_ms": "50"}',
    'assert allclose=true',
  ].join("\n"),definitions([]));
  assert.deepEqual(values.map(r=>[r.workload,r.value,r.result]),[
    ["1×24576×4096 · bf16 · NT",101.4,"pass"],["",21.5,"unknown"],["",3,"unknown"],
    ["1×24576×4096 · fp16",104.3,"unknown"],["1×24576×4096 · fp16",91.6,"fail"],
    ["1×24576×4096 · fp16",98.6,"pass"],["op-a",1.5,"pass"]
  ]);
  assert.equal(values[1].conditions,"kind=variant-a · dtype=float16");
  assert.equal(values[5].fragment,"1,24576,4096,fp16,98.6,true");
  assert.ok(values.every(r=>!usable(r)));
});

test("declarative rules match literal fields only and reject code or conflicting units",()=>{
  const rate={key:"decode_rate",name:"解码",unit:"tokens/s",direction:"max"};
  const defs=definitions(readRules([rate]));
  assert.equal(extractMetrics("decode_rate=2.5e+2 tokens/s",defs)[0].value,250);
  assert.equal(extractMetrics("decode_rate=3 ms",defs).length,0);
  assert.equal(extractMetrics("other_decode_rate=3",defs).length,0);
  assert.equal(extractMetrics("latency=1",defs).length,0);
  assert.equal(extractMetrics("latency=2.9 us",defs)[0].unit,"µs");
  for(const r of [{...rate,code:"throw Error()"}, {...rate,key:"(.*)"},{...rate,key:"latency"},
    {...rate,direction:"up"}, {...rate,key:"__proto__"}, {...rate,unit:"<script>"}])assert.throws(()=>readRules([r]));
  assert.throws(()=>readRules([rate,rate]));
  assert.throws(()=>workspace({v:2}));
  assert.equal(detect(tool(""),"correctness=false latency_ms=1",defs)[0].result,"fail");
});

test("file history distinguishes full text, edit fragments, command hints and failures",()=>{
  const patch="*** Begin Patch\n*** Update File: ./a.py\n@@\n-old\n+new\n*** Add File: b.py\n+alpha\n+beta\n*** End Patch";
  const f=fixture([assistant("为了对齐输入，改用 float。"),tool("",{title:"Write",input:{file_path:"a.py",content:"old"}}),
    tool("",{title:"functions.apply_patch",input:patch}),
    tool("",{title:"Edit",input:{file_path:"a.py",old_string:"new",new_string:"beta"},status:"error"}),
    tool("correct=true"),tool("",{input:{cmd:"cat > c.py <<'PY'\n1\nPY"}}),
    tool("",{title:"write_file",input:JSON.stringify({path:"d.py",content:"print(1)"})})]);
  const s=summary(f),history=historyOf(f.trace.events,s.changes);
  assert.deepEqual([...history.keys()],["a.py","b.py","c.py","d.py"]);
  assert.deepEqual(history.get("a.py").map(v=>v.complete),[true,false,false]);
  assert.equal(history.get("a.py")[2].status,"error");
  assert.equal(history.get("c.py")[0].complete,false);
  const parts=changesOf(f.trace.events[2]);
  assert.equal(parts[1].text,"alpha\nbeta");
  assert.deepEqual(patchSides(parts[0].text),["old","new"]);
  assert.equal(nearby(s,s.events[2]).rationale.index,0);
  assert.equal(nearby(s,s.events[2]).test.index,4);
  assert.equal("output" in history.get("a.py")[0],false);
  assert.equal("trace" in s,false);
});

test("line diff reconstructs both arbitrary inputs and bounds large repetitive gaps",()=>{
  let seed=8765;
  const next=()=>seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  const file=()=>Array.from({length:next()%50},()=>String(next()%14)).join("\n");
  for(let i=0;i<150;i++){
    const a=file(),b=file(),{rows}=lineDiff(a,b);
    assert.equal(rows.filter(r=>r.type!=="add").map(r=>r.text).join("\n"),a);
    assert.equal(rows.filter(r=>r.type!=="del").map(r=>r.text).join("\n"),b);
  }
  const big=lineDiff("a\n".repeat(4000),"b\n".repeat(4000));
  assert.equal(big.coarse,true);assert.equal(big.added,4000);assert.equal(big.deleted,4000);
  const a=Array.from({length:10000},(_,i)=>"line "+i),b=a.slice();b[0]="new";b[9999]="changed";
  const exact=lineDiff(a.join("\n"),b.join("\n"));assert.equal(exact.added,2);assert.equal(exact.deleted,2);
});

test("report separates proposals, includes annotations, and preserves source links",()=>{
  const s=summary(fixture([tool("workload=A latency_ms=1.5 correct=true"),tool("")]),[confirmed(1,{note:"a | b",code:anchor(0)})]);
  const args=[[s],metricKey(confirmed(1)),3,(s,e)=>"tjd://"+s.id+"/"+e.index,[[{slot:"main",number:1,anchor:anchor(0),favorite:true,note:"evidence",tags:["A"]}]]];
  const md=reportOf(...args);
  assert.match(md,/tjd:\/\/s\/1/);assert.match(md,/★ · A · evidence/);assert.match(md,/a \\\| b/);
  assert.ok(!md.includes("latency"));assert.ok(reportOf(...args,true).includes("latency"));
});


test("structured workloads stay separate, ambiguous lines never inherit another workload's correctness",()=>{
  const sample=[{workload:"A B",latency_ms:2.2,correct:true},{workload:"C",latency_ms:1.5,correct:false}];
  const f=fixture([tool(JSON.stringify(sample)),tool("case=A latency=1 ms correct=true case=C latency=2 ms"),
    tool("PASS"),tool("Exit code: 0",{input:{cmd:"nvcc main.cu"}})]);
  const records=summary(f).records;
  assert.deepEqual(records.slice(0,2).map(m=>[m.workload,m.result,m.value]),[["A B","pass",2.2],["C","fail",1.5]]);
  assert.deepEqual(records.slice(2,4).map(m=>[m.workload,m.result]),[["","unknown"],["","unknown"]]);
  assert.equal(records[4].type,"passed");assert.equal(records[4].result,"unknown");
  assert.equal(records[5].type,"compile");
});

test("wrapper literals are read without running code and shell writes are labelled as partial",()=>{
  const patch="*** Begin Patch\n*** Update File: ./a.py\n@@\n-x\n+y\n*** End Patch";
  const e=tool("",{title:"exec",input:"await tools.apply_patch("+JSON.stringify(patch)+");"});
  const files=changesOf(e);
  assert.equal(files.length,1);assert.equal(files[0].path,"a.py");
  assert.equal(files[0].complete,false);
  const direct=changesOf(tool("",{title:"apply_patch",input:{changes:[{path:"main.py",kind:{type:"update"},diff:"-1\n+2"}]}}));
  assert.equal(direct[0].text,"-1\n+2");
  const shell=tool("",{input:{cmd:"python -c \"open('b.py', 'w').write('print(3)')\""}});
  assert.equal(changesOf(shell)[0].complete,false);
  assert.equal(changesOf(shell)[0].path,"b.py");
});

test("same metric with max direction uses descending quality and keeps the earliest equal best",()=>{
  const values=[32,48,40,48,57];
  const s=summary(demo(),values.map((value,i)=>confirmed(i,{value,result:i===4?"fail":"pass",metric:"吞吐",unit:"tokens/s",direction:"max"})));
  const key=metricKey(s.records[0]);
  const {best,target}=statistics(s,key,42);
  assert.equal(best.event.index,1);assert.equal(target.event.index,1);
  assert.deepEqual(seriesFor(s,key,"active","best").map(p=>p.y),[32,48]);
  assert.equal(s.records[2].trend,"regress");
});

