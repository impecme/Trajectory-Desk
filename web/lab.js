/* Trajectory Desk · Research workspace. Runs offline, without access to the filesystem.
   A session summary deliberately holds no references to trace rows, tool payloads or images. */
(function () {
"use strict";
const KEY = "lab.workspace";
const TYPES = {
  test:"性能测试", compile:"编译通过", correct:"正确性通过", passed:"测试通过", fail:"验证失败",
  strategy:"策略变化", abandon:"放弃方案", improve:"性能提升", regress:"性能回退", best:"最佳记录", note:"其他"
};
const RESULTS = {unknown:"未核实", pass:"正确", fail:"错误"};
const DIRECTIONS = {min:"越低越好",max:"越高越好"};
const SECTIONS = {experiments:"实验里程碑",compare:"会话对比",diff:"代码演进"};
const AXES = {active:"活动时间",tokens:"累计 Token",index:"事件序号"};
const KIND = {user:"用户",assistant:"助手",thought:"思考",agent:"代理",tool:"工具",system:"系统",compact:"压缩"};
const numeric = Number.isFinite;
const list = value => Array.isArray(value) ? value : [];
const field = (v,limit=120) => typeof v==="string" ? v.trim().slice(0,limit) : "";
const clipped = (s,n) => String(s??"").length<=n ? String(s??"") : String(s).slice(0,n-1)+"…";
// V8 can retain a multi-MiB parent string for a small slice. Materialise summary text.
const copyText = s => s.split("").join("");
const brief = (s,n=180) => copyText(clipped(String(s??"").slice(0,n*3).replace(/\s+/g," ").trim(),n));
const canonical = v=>JSON.stringify(v,(_,x)=>x && typeof x==="object"&&!Array.isArray(x)?
  Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const numberOf = s => typeof s==="number" ? (numeric(s)?s:null) :
  typeof s==="string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s.trim()) && numeric(Number(s)) ? Number(s) : null;
const stamp = e => e.end ?? e.start ?? null;
const descriptor = ({id,title,harness,slot,leaf,project}) => ({id,title,harness,slot:slot??"",leaf:leaf??null,project});
const sameBranch = (a,b) => (a.slot??"")===(b.slot??"") && (a.leaf??null)===(b.leaf??null);
const same = (a,b) => a.id===b.id && sameBranch(a,b);
const ref = e => e && (typeof eventReference==="function" ? eventReference(e) :
  {anchor:e.anchor,recordAnchor:e.recordAnchor,ordinalAnchor:e.ordinalAnchor,callId:e.callId,kind:e.kind});
const resolve = (r,pool) => !r?null:typeof resolveEvent==="function" ? resolveEvent(r,pool) :
  pool.find(e=>e.anchor===r.anchor && e.kind===r.kind && (!r.callId||r.callId===e.callId));
const valueText = m => numeric(m?.value) ? m.value+" "+m.unit : "—";
const metricKey = m => numeric(m.value) && m.metric && m.unit && Object.hasOwn(DIRECTIONS,m.direction) ?
  JSON.stringify([m.workload||"",m.metric,m.unit,m.direction]) : "";
const metricTitle = m => [m.workload||"未标工作负载",m.metric,m.unit,m.direction==="min"?"↓":"↑"].join(" · ");
const usable = m => !!(m.confirmed && m.result==="pass" && m.workload && metricKey(m));
function observed(m) {
  const e=m.evidenceEvent,point=m.event;
  if(!m.confirmed||!e||m.result!=="pass")return point;
  if(numeric(e.time)&&numeric(point.time))return e.time>point.time?e:point;
  return e.index>point.index?e:point;
}
const better = (a,b) => a.direction==="min" ? a.value<b.value : a.value>b.value;
const meets = (m,goal) => numeric(goal) && (m.direction==="min"?m.value<=goal:m.value>=goal);
const arrow = m=>m?.direction==="min"?"≤":"≥";
const displayTime = ms=>numeric(ms)?interval(ms):"—";
const harnessName = id=>typeof SOURCES!=="undefined" && Object.hasOwn(SOURCES,id)?SOURCES[id]:id||"";
const activityLabel = r=>r && typeof runtimeValue==="function"?runtimeValue(r):displayTime(r?.ms);
const count = n=>numeric(n)?nfmt(n):"—";
const MAX_SCAN=65536, MAX_CANDIDATES=6000, MAX_CODE=1024*1024;

// Use only explicit key/value records. In particular, a shell's exit status, "Wall time"
// and "N passed" do not prove that a particular measured workload was numerically correct.
const DEFAULT_METRICS = new Map([
  ["latency",["延迟","min"]],["latency_ms",["延迟","min","ms"]],["latency_us",["延迟","min","µs"]],
  ["耗时",["耗时","min"]],["延迟",["延迟","min"]],["time_ms",["耗时","min","ms"]],
  ["time_us",["耗时","min","µs"]],["kernel_ms",["内核耗时","min","ms"]],
  ["device_us",["设备耗时","min","µs"]],["device_busy_ms",["设备忙碌时间","min","ms"]],
  ["kernel_us",["内核耗时","min","µs"]],["mean_us",["平均耗时","min","µs"]],
  ["median_ms",["中位数","min","ms"]],["median_us",["中位数","min","µs"]],
  ["mean_ms",["平均耗时","min","ms"]],["avg_ms",["平均耗时","min","ms"]],["avg_us",["平均耗时","min","µs"]],
  ["p50_ms",["P50","min","ms"]],["p95_ms",["P95","min","ms"]],["p99_ms",["P99","min","ms"]],
  ["p50",["P50","min"]],["p95",["P95","min"]],["p99",["P99","min"]],
  ["throughput",["吞吐量","max"]],["吞吐量",["吞吐量","max"]],["tflops",["算力","max","TFLOP/s"]],
  ["tflop/s",["算力","max","TFLOP/s"]],["speedup",["加速比","max","×"]],["加速比",["加速比","max","×"]]
]);
const UNITS = new Map([["us","µs"],["μs","µs"],["x","×"],["tflops","TFLOP/s"],["tflop/s","TFLOP/s"],
  ["gflops","GFLOP/s"],["gflop/s","GFLOP/s"],["毫秒","ms"],["微秒","µs"]]);
const unitText = s => UNITS.get(s?.toLowerCase())??s;
function validateRule(value) {
  if(!value || typeof value!=="object" || Array.isArray(value) ||
    Object.keys(value).some(k=>!["key","name","unit","direction"].includes(k)))
    throw Error("仅支持 key、name、unit、direction 四个字段。");
  const {key,name,unit,direction}=value;
  if(typeof key!=="string" || !/^[\p{L}_][\p{L}\d_./-]{0,47}$/u.test(key) ||
     DEFAULT_METRICS.has(key.toLowerCase()) || /^(?:__proto__|constructor|prototype)$/i.test(key))
    throw Error("请填入新的字面字段名，最长 48 字符。内置字段不能覆盖。");
  if(!field(name) || name.length>48 || /[\r\n]/.test(name) || typeof unit!=="string" ||
      !/^[\p{L}\dμµ×%°._/-]{1,24}$/u.test(unit) || !Object.hasOwn(DIRECTIONS,direction) || typeof direction!=="string")
    throw Error("需提供名称、单位和方向 min 或 max。");
  return {key:key.toLowerCase(),name:name.trim(),unit:unitText(unit),direction};
}
function readRules(data) {
  if(!Array.isArray(data)||data.length>32)throw Error("规则需为 JSON 数组，最多 32 条。");
  const rules=data.map(validateRule);
  if(new Set(rules.map(r=>r.key)).size!==rules.length)throw Error("规则的 key 不能重复。");
  return rules;
}
function workspace(raw) {
  if(raw==null)return {v:1,marks:[],rules:[],goals:[]};
  if(raw.v!==1 || !Array.isArray(raw.marks) || !Array.isArray(raw.goals))throw Error("研究数据版本不匹配，未覆盖原数据。");
  return {v:1,marks:raw.marks,rules:readRules(raw.rules),goals:raw.goals};
}
function definitions(rules) {
  const defs=new Map(DEFAULT_METRICS);
  for(const r of rules)defs.set(r.key,[r.name,r.direction,r.unit]);
  return defs;
}
function inputOf(e) {
  const s=e.input;
  if(typeof s==="string" && s.length<MAX_CODE*2 && /^[\s]*[\[{]/.test(s)){
    try{return JSON.parse(s);}catch{}
  }
  return s;
}
function commandOf(e,args=inputOf(e)) {
  if(typeof args==="string")return args;
  const cmd=args?.cmd??args?.command??args?.CommandLine??args?.code;
  return typeof cmd==="string"?cmd:Array.isArray(cmd)?cmd.slice(0,64).join(" "):"";
}
function outputOf(v,limit=MAX_SCAN,depth=0) {
  if(depth>4||v==null||limit<1)return "";
  if(typeof v==="string"){
    if(v.length<MAX_CODE && (/^\s*\[\s*\{/.test(v) || /^\s*\{/.test(v)&&/"(?:output|content|stdout|aggregated_output|text)"\s*:/.test(v))){
      try{return outputOf(JSON.parse(v),limit,depth+1);}catch{}
    }
    return v.length>limit ? v.slice(0,Math.ceil(limit/2))+"\n…\n"+v.slice(-Math.floor(limit/2)) : v;
  }
  if(Array.isArray(v)){
    let s="";
    for(const b of v.slice(0,80)){
      s+=outputOf(b,limit-s.length,depth+1)+"\n";
      if(s.length>=limit)break;
    }
    return s;
  }
  if(typeof v!=="object"||v.type==="image"||v.type==="image_url")return "";
  const body=v.text??v.output??v.stdout??v.content??v.result??v.aggregated_output;
  if(body!=null)return outputOf(body,limit,depth+1);
  // Flat structured results are also accepted. Do not stringify arbitrary image trees.
  let s="";
  for(const [k,value] of Object.entries(v).slice(0,50)){
    if(["number","string","boolean"].includes(typeof value) && String(value).length<256)s+=k+"="+JSON.stringify(value)+" ";
  }
  return s;
}
function declaredResult(line) {
  if(/(?:\b(?:correct(?:ness)?|allclose|is_correct|verified|check|validation)\b|正确性|精度(?:校验)?|验证)\s*["']?\s*(?:[=:：]\s*)?["']?(?:false|failed?|fail|wrong|error|0\b|失败|未通过|不通过)|\b(?:mismatch|incorrect|not correct|not passed|assertionerror)\b/i.test(line))return "fail";
  if(/(?:\b(?:correct(?:ness)?|allclose|is_correct|verified|validation)\b|正确性|精度(?:校验)?|验证)\s*["']?\s*(?:[=:：]\s*)?["']?(?:true\b|pass(?:ed)?\b|ok\b|1\b|通过|成功)/i.test(line))return "pass";
  return "unknown";
}
function extractMetrics(line,defs) {
  const out=[];
  const pattern=/(?:^|[^\p{L}\d_./-])["']?([\p{L}_][\p{L}\d_./-]{0,47})["']?\s*[=:：]\s*["']?([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(?![\d.])(?:[ \t]*([\p{L}μµ×%°][\p{L}\dμµ×%°._/-]{0,23})(?![\p{L}\d_./:%=-]))?/giu;
  for(const match of line.matchAll(pattern)){
    const key=match[1].toLowerCase(),def=defs.get(key),value=numberOf(match[2]);
    if(!def||value==null)continue;
    const [metric,direction,fixed]=def;
    let unit=unitText(match[3]);
    if(unit && !/^(?:n?s|ms|µs|秒|cycles?|[TGMK]?(?:flop\/s|fps|b\/s)|(?:tokens?|samples?|items?|requests?|req|ops|it)\/s|×|%)$/i.test(unit) && unit!==fixed){
      if(fixed && /\s/.test(match[0].slice(match[0].indexOf(match[2])+match[2].length)))unit=null;
      else continue;
    }
    if((unit&&fixed&&unit!==fixed)||(!unit&&!fixed))continue;
    out.push({metric,value,unit:unit||fixed,direction,key});
    if(out.length===10)break;
  }
  return out;
}
// Parse only explicit columns. A row never inherits the previous row's
// problem size or correctness, even when output is interleaved.
function tableRecord(line,table,defs) {
  const sep=line.includes("|")?"|":line.includes("\t")?"\t":line.includes(",")?",":"";
  if(!sep || line.length>4096 || /[{}"'=]/.test(line))return {};
  const cells=(sep==="|"?line.replace(/^\||\|$/g,""):line).split(sep).map(c=>c.trim());
  if(cells.length<2||cells.length>48)return {};
  const keys=cells.map(c=>c.toLowerCase());
  if(keys.some(k=>defs.has(k)) && keys.every(k=>/^[\p{L}_][\p{L}\d_./-]{0,47}$/u.test(k)) &&
      new Set(keys).size===keys.length)return {table:{sep,keys},header:true};
  if(table?.sep!==sep||cells.length!==table.keys.length)return {};
  if(cells.every(c=>/^:?-{2,}:?$/.test(c)))return {table,header:true};
  if(cells.some(c=>/[;:]/.test(c)))return {};
  return {table,fields:cells.map((c,i)=>table.keys[i]+"="+JSON.stringify(c)).join(" ")};
}
function measurementContext(line) {
  const keys=new Map();
  const re=/(?:^|[^\w])(?:["']?)(workload(?:_id)?|case(?:_id)?|工作负载|用例|shape|mnk|m|n|k|dtype|layout|batch(?:_size)?|kind|mode)["']?\s*[=:：]\s*(?:"([^"]+)"|'([^']+)'|(\[[^\]]+\]|\([^)]+\)|[^\s,;|}\]]+))/gi;
  for(const m of line.matchAll(re)){
    const k=m[1].toLowerCase().replace(/^(workload(?:_id)?|case(?:_id)?|工作负载|用例)$/,"case");
    if(keys.has(k))return {ambiguous:true,workload:""};
    keys.set(k,m[2]||m[3]||m[4]);
  }
  const dims=["m","n","k"].map(k=>keys.get(k));
  const shape=keys.get("shape")||keys.get("mnk");
  const size=shape && /^[\[(]?\d+(?:\s*[,x×]\s*\d+){1,7}[\])]?$/.test(shape)
    ?shape.replace(/[\s[\]()]/g,"").replace(/[,x]/g,"×")
    :dims.every(v=>v && /^\d+$/.test(v))?dims.join("×"):"";
  const batch=keys.get("batch")||keys.get("batch_size");
  const parts=[keys.get("case"),size,batch && "B"+batch,keys.get("dtype"),keys.get("layout")].filter(Boolean);
  const value=parts.join(" · ");
  // A kernel name, data type, or tuning mode alone is not a workload ID.
  const workload=(keys.has("case")||size) && value.length<=120?value:"";
  const conditions=["kind","mode","dtype","layout"].filter(k=>keys.has(k)).map(k=>k+"="+keys.get(k)).join(" · ");
  return {workload,conditions:brief(conditions,160)};
}
function detect(e,text,defs,cmd="",limit=64,onSkip=null) {
  const hits=[];
  if(limit<=0)return hits;
  const type=e.kind,tool=type==="tool";
  const bad=tool && (["error","cancelled","open"].includes(e.status)||numeric(e.exitCode)&&e.exitCode!==0);
  let n=0,table;
  for(const raw of (text||"").split(/\r?\n/,3001)){
    ++n;
    if(n>3000||raw.length>4096){table=null;onSkip?.();continue;}
    if(!raw.trim()){table=null;continue;}
    const line=raw.replace(/\x1b\[[0-9;]*m/g,"").trim();
    if(tool && /^(?:.{1,240}\.(?:py|cu|cpp|js|ts|rs|h):\d+:|(?:assert|import|def|class)\s+|(?:print|console\.log)\s*\()/i.test(line)){table=null;continue;}
    const parsed=tool && (table||/latency|median|time_|tflop|throughput|speedup|workload|case_id|耗时|延迟/i.test(line))?tableRecord(line,table,defs):{};
    table=parsed.table;
    if(parsed.header)continue;
    const fields=parsed.fields||line;
    const found=tool?extractMetrics(fields,defs):[];
    const declared=tool?declaredResult(fields):"unknown";
    const {workload="",conditions="",ambiguous}=found.length||declared!=="unknown"?measurementContext(fields):{};
    const result=ambiguous?"unknown":declared;
    const add=(type,extra={})=>{
      if(hits.length>=limit)return;
      const fragment=brief(line,220);
      hits.push({type,workload:copyText(workload),conditions,result:bad&&result!=="fail"?"unknown":result,source:tool?"工具输出":"助手原话",fragment,
        origin:[n,type,extra.key||"",extra.value??"",fragment].join("|"),...extra});
    };
    for(const m of found)add("test",m);
    if(tool && !found.length && result!=="unknown" && (!bad||result==="fail"))add(result==="pass"?"correct":"fail");
    if(tool && !bad && result==="unknown" && !found.length && /^(?:PASS(?:ED)?\b|all tests passed\b|测试通过|\d+ passed\b)/i.test(line))
      add("passed",{result:"unknown"});
    if(tool && !bad && /(?:编译|构建)(?:成功|通过)|\b(?:build|compil(?:e|ation))\s*(?:=|:)?\s*(?:success(?:ful)?|succeeded|passed|ok)\b/i.test(line))add("compile",{result:"unknown"});
    if(!tool){
      if(/(?:放弃|不再(?:尝试|使用|继续)|撤回|回退到|撤销|搁置)|\b(?:abandon(?:ing|ed)?|discard(?:ing|ed)?|revert(?:ing|ed)?)\b/i.test(line))add("abandon",{result:"unknown"});
      else if(/(?:改用|改成|换成|转向|切换到|换一个方案|调整策略|换个思路)|\b(?:switch(?:ing|ed)? to|change strategy|try (?:a |an )?(?:new|different))\b/i.test(line))add("strategy",{result:"unknown"});
    }
    if(hits.length>=limit)break;
  }
  if(tool && !bad && (e.exitCode===0 || /(?:^|\n)(?:Exit code:\s*|Process exited with (?:exit )?code\s+)0\b/i.test(text)) && /^\s*(?:nvcc|gcc|g\+\+|clang\+\+|rustc|cargo build|cmake --build|make\b)(?:\s|$)/i.test(cmd)
    && !/[;&|]/.test(cmd) && !hits.some(h=>h.type==="compile") && hits.length<limit){
    hits.push({type:"compile",result:"unknown",origin:"compiler-0",source:"命令退出码 0",fragment:brief(cmd)});
  }
  return hits;
}


// A result belongs to its return time. Prefix sums over merged spans exclude idle periods
// and nested waits. A missing timestamp stays missing, even when totals are available.
function floorAt(rows,value,get) {
  let lo=0,hi=rows.length;
  while(lo<hi){const m=(lo+hi)>>1;if(get(rows[m])<=value)lo=m+1;else hi=m;}
  return lo-1;
}
function activeClock(ranges) {
  const spans=[];
  for(const r of list(ranges).filter(a=>Array.isArray(a)&&numeric(a[0])&&numeric(a[1])&&a[1]>=a[0]).sort((a,b)=>a[0]-b[0])){
    const prev=spans.at(-1);
    if(prev && prev.end>=r[0])prev.end=Math.max(prev.end,r[1]);
    else spans.push({start:r[0],end:r[1],before:prev?prev.before+prev.end-prev.start:0});
  }
  return time=>{
    if(!spans.length||!numeric(time))return null;
    const range=spans[floorAt(spans,time,r=>r.start)];
    return range?range.before+Math.min(time,range.end)-range.start:0;
  };
}
function tokenClock(trace) {
  const totals=trace.source==="codex"?trace.tokenThread?.usage?.total:trace.usage?.total;
  let samples=list(trace.tokenSamples).filter(s=>numeric(s?.time)&&numeric(s.total)&&s.total>=0).map(s=>({time:s.time,total:s.total}));
  if(!samples.length && trace.source!=="codex"){
    let sum=0;
    const events=trace.events.filter(e=>numeric(e.usage?.total)&&e.usage.total>=0);
    if(events.every(e=>numeric(stamp(e)))){
      for(const e of events.sort((a,b)=>stamp(a)-stamp(b)))samples.push({time:stamp(e),total:sum+=e.usage.total});
      if(numeric(totals) && totals!==sum)samples=[];
    }
  }
  samples.sort((a,b)=>a.time-b.time);
  if(samples.some((s,i)=>s.total<(samples[i-1]?.total??0) || numeric(totals)&&s.total>totals))samples=[];
  return time=>numeric(time)?samples[floorAt(samples,time,s=>s.time)]?.total??null:null;
}
function* scanSession(session,data) {
  const {trace}=session, clock=activeClock(trace.runtimeRanges??trace.runtime?.ranges), token=tokenClock(trace);
  const defs=definitions(data.rules), candidates=[],events=[];
  let start=performance.now();
  let tools=0,truncated=0;
  const changes=[];
  for(const e of trace.events){
    const time=stamp(e),index=events.length;
    const row={...ref(e),index,time,active:clock(time),tokens:token(time),turn:e.turn,title:brief(e.title,80),
      status:e.status,invoked:!!e.invoked,summary:brief(e.text,300)};
    events.push(row);
    if(index%64===0 && performance.now()-start>12){yield index;start=performance.now();}
    let text,cmd="";
    if(e.kind==="tool"){
      if(e.invoked)tools++;
      const args=inputOf(e);
      cmd=commandOf(e,args);
      row.command=brief(cmd,300);
      text=outputOf(e.output);
      if(text.length>MAX_SCAN)truncated++;
      row.output=brief(text,190);
      if(isChange(e,cmd))changes.push(index);
    }else if(e.kind==="assistant"){
      text=String(e.text??"").slice(0,MAX_SCAN);
      if(e.text?.length>MAX_SCAN)truncated++;
    }else continue;
    if(candidates.length>=MAX_CANDIDATES)continue;
    let skipped=false;
    const hits=detect(e,text,defs,cmd,Math.min(64,MAX_CANDIDATES-candidates.length),()=>{skipped=true;});
    if(hits.length>=64||skipped)truncated++;
    for(const h of hits)candidates.push({...h,event:row});
  }
  return {events,candidates,tools,changes,truncated};
}
// Keep the UI responsive while processing long sessions. Reuse this compact index for
// subsequent confirmations, goal changes or edits. Rule changes trigger a fresh scan.
async function scanAsync(session,data,cancelled) {
  const scan=scanSession(session,data);
  while(!cancelled()){
    const next=scan.next();
    if(next.done)return next.value;
    await new Promise(resolve=>setTimeout(resolve,0));
  }
  scan.return();
  return null;
}
function summarise(session,data,index=null) {
  if(!index){
    const scan=scanSession(session,data);
    let step;
    do{step=scan.next();}while(!step.done);
    index=step.value;
  }
  const {trace}=session,{events,candidates,tools,changes,truncated}=index;
  const records=[],hidden=[],detached=[],replaced=new Map();
  for(const m of data.marks){
    if(!sameBranch(m,session))continue;
    const original=resolve(m.anchor,trace.events),event=original&&events[original.index];
    if(!event){detached.push(m);continue;}
    if(m.origin)replaced.set(event.index+"|"+m.origin,true);
    const record={...m,event,confirmed:true};
    for(const k of ["code","evidence"]){
      if(!m[k])continue;
      const found=resolve(m[k],trace.events);
      if(found)record[k+"Event"]=events[found.index];
      else if(k==="evidence"){record.result="unknown";record.missingEvidence=true;}
    }
    if(m.hidden)hidden.push(record);
    else records.push(record);
  }
  for(const c of candidates)if(!replaced.has(c.event.index+"|"+c.origin))records.push({...c});
  // Missing or out-of-order timestamps must not change event numbers.
  records.sort((a,b)=>a.event.index-b.event.index);
  const goals=new Map(data.goals.filter(g=>sameBranch(g,session)&&numeric(g.value)).map(g=>[g.key,g.value]));
  const summary={...descriptor(session),events,tools,records,changes,hidden,detached,goals,
    changeSet:new Set(changes),testSet:new Set(records.filter(m=>m.type==="test"||m.result!=="unknown").map(m=>m.event.index)),
    active:trace.runtime?.ms,estimated:!!trace.runtime?.estimated,partial:!!trace.runtime?.partial,
    span:trace.span,tokenTotal:(trace.source==="codex"?trace.tokenThread?.usage:trace.usage)?.total,
    start:trace.min,end:trace.max,truncated,limited:candidates.length>=MAX_CANDIDATES};
  classify(records);
  return summary;
}
function ordered(records) {
  const allTimed=records.every(m=>numeric(observed(m).time));
  return records.slice().sort((a,b)=>(allTimed?observed(a).time-observed(b).time:0)||observed(a).index-observed(b).index);
}
function classify(records) {
  const previous=new Map(),best=new Map(),tentative=new Map(),possibleBest=new Map();
  for(const m of ordered(records)){
    const key=metricKey(m);
    if(!key || !m.workload || m.result==="fail")continue;
    const verified=usable(m), prior=(verified?previous:tentative).get(key);
    if(prior && prior.event.index!==m.event.index && prior.value!==m.value){
      m.trend=better(m,prior)?"improve":"regress";m.previous=prior.event;
    }
    const top=(verified?best:possibleBest).get(key);
    if(!top||better(m,top)){
      if(verified){m.record=true;best.set(key,m);}
      else if(m.result==="pass")m.possibleRecord=true;
    }
    if(m.result==="pass" && (!possibleBest.has(key)||better(m,possibleBest.get(key))))possibleBest.set(key,m);
    tentative.set(key,m);
    if(verified)previous.set(key,m);
  }
}
function groupsOf(sessions) {
  const groups=new Map();
  for(const session of sessions){
    for(const m of session.records){
      const key=metricKey(m);
      if(!key)continue;
      if(!groups.has(key))groups.set(key,{key,m,n:0,valid:0});
      const g=groups.get(key);g.n++;if(usable(m))g.valid++;
    }
  }
  return [...groups.values()].sort((a,b)=>b.valid-a.valid||Number(!!b.m.workload)-Number(!!a.m.workload)||b.n-a.n);
}
function statistics(s,key,goal) {
  const orderedMs=ordered(s.records.filter(m=>m.confirmed));
  const valid=orderedMs.filter(m=>metricKey(m)===key&&usable(m));
  const first=orderedMs.find(m=>m.result==="pass");
  const target=valid.find(m=>meets(m,goal));
  const best=valid.reduce((a,b)=>!a||better(b,a)?b:a,null);
  return {valid,first,target,best,compile:orderedMs.find(m=>m.type==="compile"),strategy:orderedMs.find(m=>m.type==="strategy")};
}
function nearby(s,e) {
  let rationale,test,code;
  for(let i=e.index-1;i>=Math.max(0,e.index-25);i--){
    const r=s.events[i];
    if(r.turn!==e.turn)break;
    if(!rationale && r.kind==="assistant" && r.summary && r.summary!=="发起工具调用")rationale=r;
    if(!code && s.changeSet.has(i))code=r;
    if(code&&rationale)break;
  }
  for(let i=e.index+1;i<Math.min(s.events.length,e.index+41);i++){
    const r=s.events[i];
    if(r.turn!==e.turn)break;
    if(r.kind==="tool" && (/\b(?:pytest|ctest|unittest|bench\w*|tests?|check|verify|validate|profile|nvcc|make|cargo build)\b|(?:bench|test|check|eval)\w*\.(?:py|sh)/i.test(r.title+" "+r.command) ||
      s.testSet.has(i))){test=r;break;}
  }
  return {rationale,test,code};
}
function isChange(e,cmd) {
  return /(?:^|[.:/])(?:apply_patch|write(?:_file|_to_file)?|edit(?:_file)?|multiedit|(?:multi_)?replace_file_content|str_replace(?:_editor)?|create_file|filechange)$/i.test(e.title) ||
    /(?:\*\*\* Begin Patch|\bopen\([^\n)]{1,512},\s*["'][wax][bt]?["']|\.write_(?:text|bytes)\s*\(|\b(?:sed\s+-i|cat\s+[^;\n]*>|tee\s+|Set-Content|Add-Content|Out-File))/i.test(cmd.slice(0,MAX_CODE));
}


// Index paths and ordinals only. Decode the chosen pair lazily from the open conversation.
function changesOf(e) {
  const args=inputOf(e),cmd=commandOf(e,args), files=[];
  const add=(path,kind,content,complete=false)=>{
    if(typeof path!=="string" || !path.trim() || files.length>=200)return;
    const body=String(content??"").replace(/\r\n/g,"\n");
    const truncated=body.length>MAX_CODE;
    files.push({path:path.trim().replace(/\\/g,"/").replace(/^\.\//,""),kind,
      text:body.slice(0,MAX_CODE),complete:complete&&!truncated,truncated});
  };
  const fmtEdit=args=>{
    const before=args.old_string??args.oldString??args.TargetContent??args.old_text??args.old_str;
    const after=args.new_string??args.newString??args.ReplacementContent??args.new_text??args.new_str;
    return [typeof before==="string"?"-"+before.replace(/\n/g,"\n-"):"",
      typeof after==="string"?"+"+after.replace(/\n/g,"\n+"):""].filter(Boolean).join("\n");
  };
  let patch=([args?.patch,args?.input,args?.patchText,cmd].find(v=>typeof v==="string"&&/\*\*\* (Begin Patch|Add File:|Update File:|Delete File:)/.test(v))||"").replace(/\r\n/g,"\n");
  if(patch && !/^\*\*\* (?:Add|Update|Delete) File:/m.test(patch)){
    // Some logs wrap a patch in tools.apply_patch("..."). Decode a JSON string only.
    const wrapped=/\bapply_patch\s*\(\s*("(?:[^"\\]|\\.)*")\s*\)/.exec(patch.slice(0,MAX_CODE));
    if(wrapped){try{patch=JSON.parse(wrapped[1]).replace(/\r\n/g,"\n");}catch{}}
  }
  if(patch){
    const headers=[...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)];
    for(const [i,h] of headers.slice(0,200).entries()){
      const end=patch.indexOf("\n*** End Patch",h.index);
      const block=patch.slice(h.index+h[0].length+1,Math.min(headers[i+1]?.index??Infinity,end<0?Infinity:end)).replace(/\n$/,"");
      const declaredAdd=h[1]==="Add" && end>=0 && block.split("\n").every(line=>line.startsWith("+"));
      const move=/^\*\*\* Move to: (.+)$/m.exec(block)?.[1];
      add(move||h[2],declaredAdd?"新增":h[1]==="Delete"?"删除":move?"移动与补丁":"补丁",
        declaredAdd?block.replace(/^\+/gm,""):block||h[0],declaredAdd);
    }
    if(files.length)return files;
  }
  if(/(?:apply_patch|filechange)$/i.test(e.title) && args && typeof args==="object"){
    for(const [name,v] of Object.entries(args.changes??args).slice(0,200)){
      if(!v || typeof v!=="object")continue;
      const path=v.path??v.file_path??(!Array.isArray(args.changes??args)?name:"");
      const action=String(v.type??v.kind?.type??v.kind??"").toLowerCase();
      const content=v.unified_diff??v.diff??v.patch??v.content;
      if(!path||(!action&&typeof content!=="string"))continue;
      const full=action==="add" && typeof v.content==="string" && v.diff==null && v.unified_diff==null;
      add(path,action==="delete"?"删除":full?"新增":"补丁",content??action,full);
    }
    if(files.length)return files;
  }
  const path=args?.file_path??args?.filePath??args?.path??args?.TargetFile??args?.AbsolutePath??args?.filename;
  if(path && isChange(e,"")){
    const body=args.content??args.CodeContent??args.file_text??args.text??args.data;
    const edits=args.edits??args.ReplacementChunks;
    const full=typeof body==="string" && /(?:write(?:_file|_to_file)?|create_file)$/i.test(e.title) && !args.append;
    const fragment=Array.isArray(edits)?edits.map(fmtEdit).join("\n@@\n"):fmtEdit(args);
    add(path,full?"写入":args.append?"追加":"编辑",full?body:fragment||body||args.patch||args.diff||"",full);
  } else if(cmd){
    // Shell commands are hints, not snapshots. Never execute or expand them.
    const patterns=[
      /\b(?:Path|open)\(\s*["']([^"'\n]+)["']\s*\)\.write_(?:text|bytes)\s*\(/g,
      /\bopen\(\s*["']([^"'\n]+)["']\s*,\s*["'][wax][bt]?["']/g,
      /\b(?:Set-Content|Add-Content|Out-File)\s+(?:-(?:LiteralPath|FilePath|Path)\s+)?("[^"\n]+"|'[^'\n]+'|[^\s;|]+)/gi,
      /\b(?:cat\s+[^;\n]*?>>?|tee(?:\s+-a)?)\s*("[^"\n]+"|'[^'\n]+'|[^\s;<|>]+)/g,
      /\bsed\s+-i\S*\s+(?:'[^'\n]+'|"[^"\n]+")\s+("[^"\n]+"|'[^'\n]+'|[^\s;|]+)/g
    ];
    for(const pattern of patterns){
      for(const m of cmd.slice(0,MAX_CODE).matchAll(pattern)){
        const path=m[1].replace(/^["']|["']$/g,"");
        if(!/[$%*{}]/.test(path) && !files.some(f=>f.path===path))add(path,"命令片段",cmd.slice(Math.max(0,m.index-50),m.index+300));
        if(files.length>=32)break;
      }
    }
  }
  return files;
}
function historyOf(events,indices) {
  const paths=new Map();
  for(const index of indices){
    const e=events[index];
    for(const [part,f] of changesOf(e).entries()){
      if(!paths.has(f.path))paths.set(f.path,[]);
      paths.get(f.path).push({path:f.path,index,part,kind:f.kind,complete:f.complete,
        truncated:f.truncated,status:e.status});
    }
  }
  return paths;
}
function patchSides(text) {
  const rows=text.split("\n");
  if(!rows.some(s=>/^[+-]/.test(s)))return null;
  const parts=[[],[]];
  for(const s of rows){
    if(/^(?:\*\*\*|@@|--- |\+\+\+ |\\ No newline)/.test(s))continue;
    if(!s.startsWith("+"))parts[0].push(s.replace(/^[- ]/,""));
    if(!s.startsWith("-"))parts[1].push(s.replace(/^[+ ]/,""));
  }
  return parts.map(v=>v.join("\n"));
}
// Use unique-line anchors (patience diff), then exact LCS inside small gaps.
// Bound the total dynamic-programming work for generated or repetitive files.
function lineDiff(left,right) {
  const lines=s=>s?s.replace(/\r\n/g,"\n").split("\n"):[];
  const a=lines(left),b=lines(right),rows=[];
  let budget=2200000,coarse=false;
  const push=(type,i,j)=>rows.push({type,a:type==="add"?null:i+1,b:type==="del"?null:j+1,text:type==="add"?b[j]:a[i]});
  function unique(arr,l,r) {
    const map=new Map();
    for(let i=l;i<r;i++)map.set(arr[i],map.has(arr[i])?-1:i);
    return map;
  }
  function anchors(l,r,x,y) {
    const aa=unique(a,l,r),bb=unique(b,x,y),pile=[],links=[];
    for(const [line,i] of aa){
      const j=bb.get(line);
      if(i<0||j==null||j<0)continue;
      const k=floorAt(pile,j,p=>p.j)+1;
      const point={i,j,prev:pile[k-1]};
      pile[k]=point;
    }
    for(let p=pile.at(-1);p;p=p.prev)links.push(p);
    return links.reverse();
  }
  function chunk(l,r,x,y,depth) {
    while(l<r&&x<y&&a[l]===b[x])push("same",l++,x++);
    let tail=0;
    while(l<r&&x<y&&a[r-1]===b[y-1]){r--;y--;tail++;}
    const size=(r-l+1)*(y-x+1),width=y-x+1;
    if(l<r && x<y && size>Math.min(budget,250000) && depth<3){
      const links=anchors(l,r,x,y);
      if(links.length){
        for(const p of links){
          chunk(l,p.i,x,p.j,depth+1);
          push("same",p.i,p.j);l=p.i+1;x=p.j+1;
        }
        chunk(l,r,x,y,depth+1);l=r;x=y;
      }
    }
    if(l<r&&x<y&&size<=budget){
      budget-=size;
      const table=new Uint32Array(size);
      const at=(i,j)=>(i-l)*width+(j-x);
      for(let i=r-1;i>=l;i--)for(let j=y-1;j>=x;j--)table[at(i,j)]=a[i]===b[j]?
        1+table[at(i+1,j+1)]:Math.max(table[at(i+1,j)],table[at(i,j+1)]);
      let i=l,j=x;
      while(i<r&&j<y){
        if(a[i]===b[j])push("same",i++,j++);
        else if(table[at(i+1,j)]>=table[at(i,j+1)])push("del",i++,j);
        else push("add",i,j++);
      }
      l=i;x=j;
    }else if(l<r&&x<y)coarse=true;
    while(l<r)push("del",l++,x);
    while(x<y)push("add",l,x++);
    while(tail-->0)push("same",r++,y++);
  }
  chunk(0,a.length,0,b.length,0);
  return {rows,coarse,added:rows.filter(r=>r.type==="add").length,deleted:rows.filter(r=>r.type==="del").length};
}


function seriesFor(s,key,axis,mode) {
  const get=e=>axis==="index"?e.index+1:e[axis];
  if(mode==="tools"){
    let count=0;
    return ordered(s.events.filter(e=>e.invoked&&e.kind==="tool").map(event=>({event}))).map(({event})=>
      ({event,x:get(event),y:++count,tool:true})).filter(p=>numeric(p.x));
  }
  const rows=ordered(s.records.filter(m=>metricKey(m)===key && (mode!=="best"||m.record)));
  return rows.map(m=>({x:get(observed(m)),y:m.value,event:m.event,m})).filter(p=>numeric(p.x)).sort((a,b)=>a.x-b.x);
}
function stagesOf(s,key,goal) {
  const stats=statistics(s,key,goal);
  return Object.fromEntries(["first","best","compile","strategy","target"].map(k=>[k,stats[k]?observed(stats[k]):null]));
}
function aligned(s,key,goal,stage,axis) {
  const base=stage==="start"?null:stagesOf(s,key,goal)[stage];
  const coordinate=e=>axis==="index"?e.index+1:e[axis];
  if(stage!=="start"&&(!base||!numeric(coordinate(base))))return [];
  const offset=base?coordinate(base):0;
  return s.events.filter(e=>numeric(coordinate(e))).map(event=>({event,x:coordinate(event)-offset})).sort((a,b)=>a.x-b.x||a.event.index-b.event.index);
}
function nearest(rows,x) {
  if(!rows.length)return null;
  const i=floorAt(rows,x,p=>p.x);
  const a=rows[i],b=rows[i+1];
  return !a?b:!b?a:x-a.x<=b.x-x?a:b;
}
function labelOf(m) {
  const parts=[TYPES[m.type]||"记录"];
  if(m.trend && m.trend!==m.type)parts.push((usable(m)?"":"候选")+TYPES[m.trend]);
  if(m.record && m.type!=="best")parts.push("已验证新纪录");
  if(m.possibleRecord && !m.confirmed)parts.push("待核实新纪录");
  return parts.join(" · ");
}
function markdownText(s) {
  return String(s??"").replace(/[\r\n]+/g," ").replace(/[\\\x60*_{}[\]()<>#+.!|~$]/g,"\\$&");
}
function taskCosts(t) {
  return [harnessName(t.harness)+" · "+t.title,count(t.threads),displayTime(t.span),activityLabel(t.runtime),
    count(t.usage?.total)+(t.tokenPartial?"（已知）":""),count(t.tools),count(t.events),t.incomplete?"不完整":"—"];
}
const COST_HEADERS=["任务","线程","记录跨度","并行去重时长","任务 Tokens","工具调用","事件","缺失记录"];
function reportOf(sessions,key,goal,link,notes,includePending=false,diff=null,totals=null) {
  const md=markdownText,rows=["# 轨迹研究报告","",new Date().toISOString(),"",
    "活动时间沿用当前分支的运行区间，记录跨度含空闲。Token 按当前线程单独统计。空值表示无可用记录。",
    "仅人工确认正确、工作负载明确且指标、单位和优劣方向一致的记录参与最佳值与达标统计。首次正确取该分支任意已确认的正确结果。验证证据晚于测量时，达标及最佳时间按证据事件计算。",""];
  const group=groupsOf(sessions).find(g=>g.key===key);
  if(group)rows.push("对比条件　"+md(metricTitle(group.m))+(numeric(goal)?"　目标 "+arrow(group.m)+" "+md(goal)+" "+md(group.m.unit):""),"");
  const url=(s,e)=>e?"[#"+(e.index+1)+"]("+String(link(s,e)).replace(/[()\s<>]/g,c=>encodeURIComponent(c).replace(/\(/g,"%28").replace(/\)/g,"%29"))+")":"—";
  const time=(s,m)=>m?displayTime(observed(m).active)+" "+url(s,observed(m)):"—";
  rows.push("| 会话 | 记录跨度 | 活动时间 | Token | 工具调用 | 首次正确 | 最佳有效值 | 到最佳 | 首次达标 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for(const s of sessions){
    const {first,best,target}=statistics(s,key,goal);
    rows.push("| "+[md(s.title),displayTime(s.span),activityLabel({...s,ms:s.active}),
      count(s.tokenTotal),count(s.tools),time(s,first),md(valueText(best)),time(s,best),time(s,target)].join(" | ")+" |");
  }
  if(totals?.length){
    rows.push("","## 任务总量","","主线程和子代理各计一次，活动区间取并集。同一任务的多条会话合并为一行。","",
      "| "+COST_HEADERS.join(" | ")+" |","|---|---:|---:|---:|---:|---:|---:|---|");
    for(const t of totals)rows.push("| "+taskCosts(t).map(x=>md(String(x))).join(" | ")+" |");
  }
  for(const [i,s] of sessions.entries()){
    const confirmed=s.records.filter(m=>m.confirmed).length;
    rows.push("","## "+md(s.title),"",md([harnessName(s.harness),s.slot,s.leaf].filter(Boolean).join(" · ")),
      "","已确认 "+confirmed+" 条，待确认 "+(s.records.length-confirmed)+" 条。"+(includePending?"下表含自动候选。":"下表只列已确认记录。"),
      "","| 事件 | 活动时间 | Token | 类型 | 结果 | 工作负载及指标 | 来源与摘录 | 关联 |","|---|---:|---:|---|---|---|---|---|");
    for(const m of s.records){
      if(!includePending&&!m.confirmed)continue;
      const extra=[];
      if(m.codeEvent)extra.push("代码 "+url(s,m.codeEvent));
      if(m.evidenceEvent)extra.push("验证 "+url(s,m.evidenceEvent));
      if(m.previous)extra.push("上次 "+url(s,m.previous));
      rows.push("| "+[url(s,m.event),displayTime(m.event.active),count(m.event.tokens),
        md((m.confirmed?"":"待确认 · ")+labelOf(m)),md(RESULTS[m.result]),md(metricKey(m)?metricTitle(m)+" = "+valueText(m):m.workload||"—"),
        md([m.confirmed?"人工确认":"自动提取",m.source,m.note,m.fragment].filter(Boolean).join(" · ")),extra.join("、")].join(" | ")+" |");
    }
    if(s.truncated||s.limited)rows.push("","自动检测仅读取部分长输出，完整证据请查看原事件。");
    const validGroups=new Map();
    for(const m of ordered(s.records.filter(usable))){
      const k=metricKey(m),current=validGroups.get(k);
      if(!current)validGroups.set(k,{n:1,best:m,first:m});
      else{current.n++;if(better(m,current.best))current.best=m;}
    }
    if(validGroups.size){
      rows.push("","### 各工作负载的有效结果","","| 工作负载及指标 | 正确记录数 | 首次有效 | 最佳值 | 到最佳 |",
        "|---|---:|---:|---:|---:|");
      for(const {n,best,first} of validGroups.values()){
        rows.push("| "+[md(metricTitle(best)),n,time(s,first),md(valueText(best))+" "+url(s,best.event),time(s,best)].join(" | ")+" |");
      }
    }
    const items=list(notes[i]).filter(a=>sameBranch(a,s));
    if(items.length)rows.push("","### 标注与收藏","");
    for(const a of items){
      const e=resolve(typeof a.anchor==="string"?{anchor:a.anchor}:a.anchor,s.events)||(!a.anchor?s.events[Number(a.number)-1]:null);
      rows.push("- "+(e?url(s,e):"事件未定位")+" "+md([a.favorite?"★":"",...list(a.tags),a.note].filter(Boolean).join(" · ")));
    }
  }
  if(diff){
    const {s,a,b,added,deleted,hunks,coarse}=diff;
    rows.push("","## 代码演进","",md(a.path)+" "+url(s,s.events[a.index])+" → "+md(b.path)+" "+url(s,s.events[b.index]),
      "",(hunks?"同一补丁的前后片段":a.complete&&b.complete?"日志中记录的两份全文":"选中的记录含不完整文件或补丁")+"。新增 "+added+" 行，移除 "+deleted+" 行。"+(coarse?"大段差异按块显示。":""));
    for(const v of [a,b]){
      const {rationale,test}=nearby(s,s.events[v.index]);
      rows.push("","- "+url(s,s.events[v.index])+" 前文（邻近） "+url(s,rationale)+"　后续测试（邻近） "+url(s,test));
      if(hunks)break;
    }
  }
  return rows.join("\n")+"\n";
}

function node(tag,cls="",...children) {
  const n=document.createElement(tag);
  if(cls)n.className=cls;
  for(const child of children)if(child!=null)n.append(child);
  return n;
}
const box=(cls,...items)=>node("div",cls,...items);
const row=(...items)=>box("lab-row",...items);
const stack=(...items)=>box("lab-stack",...items);
const muted=t=>node("span","lab-muted",t);
const sectionTitle=t=>node("h3","lab-title",t);
const warn=t=>box("lab-warning",t);
const tag=(t,kind="")=>node("span","lab-tag "+kind,t);
const card=(...items)=>node("section","lab-card",...items);
const spread=(...items)=>box("lab-row lab-spread",...items);
const noData=(title,desc,...rest)=>box("lab-empty",node("strong","",title),muted(desc),...rest);
const named=(text,input)=>node("label","lab-field",node("span","",text),input);
const badge=(title,value,note)=>box("lab-badge",muted(title),node("strong","",value),note?muted(note):null);
const invalid=(text)=>{throw Error(text);};
function input(type,value="",placeholder="",maxLength=120) {
  const n=node("input","lab-input");n.type=type;n.value=value??"";n.placeholder=placeholder;
  if(type==="number")n.step="any";
  else n.maxLength=maxLength;
  return n;
}
function choose(options,value,onchange,name="") {
  const n=node("select","lab-input");
  for(const [v,title] of Array.isArray(options)?options:Object.entries(options))n.add(new Option(title,v));
  if(value!=null)n.value=String(value);
  if(onchange)n.onchange=()=>onchange(n.value);
  if(name)n.setAttribute("aria-label",name);
  return n;
}
function axisLabel(axis,x) {
  if(!numeric(x))return "—";
  return (x<0?"−":"")+(axis==="active"?displayTime(Math.abs(x)):count(Math.abs(x)));
}
function shortNum(n) {
  if(!n)return "0";
  return Math.abs(n)>1e6||Math.abs(n)<0.0001?n.toExponential(2):String(+n.toPrecision(5));
}
function axisBounds(min,max,integer=false) {
  const width=max-min || Math.abs(max)*.25 || 1;
  const scale=10**Math.floor(Math.log10(width/4));
  const step=Math.max(integer?1:0,([1,2,2.5,5,10].find(v=>v*scale>=width/4)??10)*scale);
  if(min===max){min-=width/2;max+=width/2;}
  const lo=Math.floor(min/step)*step,hi=Math.ceil(max/step)*step;
  return {lo,hi,ticks:Math.max(1,Math.min(8,Math.round((hi-lo)/step)))};
}
function colour(i) {return "var(--lab-c"+(i%6)+")";}
function svgNode(tag,attrs,text) {
  const n=document.createElementNS("http://www.w3.org/2000/svg",tag);
  for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));
  if(text!=null)n.textContent=text;
  return n;
}


function initTrajectoryLab(host) {
  const root=host.root;
  let active=null,data=null,tab="experiments",epoch=0,cachedTrace=null,activeIndex=null;
  let groups="",axis="active",mode="all",scope="self",agents=[],others=[],loading="",failures=[];
  let selected="",filter="all",query="",offset=0,sorting="recent";
  let costRows=null;
  let history=null,fileA="",fileB="",versionA=-1,versionB=-1,hunks=false,compact=true,diffPage=0,diffReport=null;
  let align="start",syncAxis="active",cursor=0,reportPending=false,chartObserver=null,form=null,busy=false;
  const keyOf=m=>m.id||m.event.index+"|"+m.origin;
  const allSessions=()=>tab==="compare"?[active,...others]:tab==="experiments"&&scope==="task"?[active,...agents]:[active];
  const error=e=>host.error(e?.message||String(e));
  function run(fn){
    try{Promise.resolve(fn()).catch(error);}catch(e){error(e);}
  }
  function button(label,action,cls="",glyph=""){
    const b=node("button","lab-btn "+cls);
    b.type="button";b.title=label;
    if(glyph && typeof icon==="function")b.innerHTML=icon(glyph);
    b.append(label);
    b.onclick=()=>run(()=>action(b));
    return b;
  }
  function jump(s,e,label){
    if(!e)return muted("未定位");
    const b=button(label||"#"+(e.index+1),()=>host.go(s,e),"lab-link");
    b.title="在原轨迹中打开 #"+(e.index+1)+" · "+brief(e.summary||e.title,80);
    return b;
  }
  function clipLink(s,e){
    return button("复制引用",async b=>{await host.copy(host.link(s,e));b.textContent="已复制";},"lab-quiet","copy");
  }
  function switchTab(section){
    host.onSection?.(section);
    if(section!==tab){
      tab=section;offset=0;selected="";failures=[];
      if(tab!=="diff")diffReport=null;
    }
    render();
  }
  function reset() {
    costRows=null;
    active=data=cachedTrace=activeIndex=history=diffReport=null;
    groups=selected=query=fileA=fileB=loading="";
    versionA=versionB=-1;hunks=false;
    others=[];agents=[];failures=[];scope="self";axis="active";mode="all";filter="all";align="start";
    cursor=offset=diffPage=0;
    form?.close();
    chartObserver?.disconnect();
    root.replaceChildren();
  }
  async function install(source,request) {
    const raw=source.id?await host.readData(source.id,KEY):null;
    if(request!==epoch)return false;
    const parsed=workspace(raw),index=await scanAsync(source,parsed,()=>request!==epoch);
    if(!index||request!==epoch)return false;
    data=parsed;activeIndex=index;cachedTrace=source.trace;
    active=summarise(source,data,index);
    return true;
  }
  async function initialise(section,force=false) {
    const source=host.source();
    if(!source?.trace){
      ++epoch;reset();root.append(noData("还没有打开会话","在会话库中打开一条轨迹后即可分析。"));
      return false;
    }
    if(!force&&active&&same(source,active)&&source.trace===cachedTrace){switchTab(section);return true;}
    const request=++epoch;
    reset();tab=Object.hasOwn(SECTIONS,section)?section:"experiments";
    root.append(box("lab-empty","正在整理轨迹证据…"));
    try{
      if(!await install(source,request))return false;
      render();
      return true;
    }catch(e){
      if(epoch===request)root.replaceChildren(noData("无法读取研究数据",e.message,button("重试",()=>initialise(tab,true))));
      return false;
    }
  }
  async function loadSummary(d,request) {
    const session=await host.load(d.id,d.slot??"",d.leaf??null);
    const raw=await host.readData(session.id,KEY);
    const parsed=workspace(raw),index=await scanAsync(session,parsed,()=>request!==epoch);
    return index?summarise(session,parsed,index):null;
  }
  async function addSessions(descriptors,kind) {
    if(loading)return;
    const request=epoch, pool=kind==="agents"?agents:others;
    let i=0;
    failures=[];
    try{
      for(const d of descriptors){
        if(epoch!==request)return;
        loading="正在分析 "+(++i)+" / "+descriptors.length+"　"+brief(d.title,48);render();
        try{
          const s=await loadSummary(d,request);
          if(epoch!==request)return;
          if(!same(s,active)&&!pool.some(item=>same(item,s)))pool.push(s);
        }catch(e){if(epoch===request)failures.push(brief(d.title,40)+" · "+e.message);}
      }
    }finally{
      if(epoch===request){
        loading="";
        if(kind==="agents"){scope="task";if(!groupsOf([active,...agents]).length)mode="tools";}
        render();
      }
    }
  }
  async function save(next) {
    if(busy)throw Error("正在保存上一项。");
    const request=epoch,source=host.source();
    if(!source?.id || !same(active,source)||cachedTrace!==source.trace)throw Error("请先保存并打开这条会话。");
    busy=true;
    try{
      const raw=await host.readData(source.id,KEY),latest=workspace(raw);
      if(canonical(latest)!==canonical(data))throw Error("研究记录已在其他窗口修改，请重新打开研究页后再编辑。");
      if(epoch!==request)return false;
      const index=canonical(next.rules)===canonical(data.rules)?activeIndex:await scanAsync(source,next,()=>request!==epoch);
      if(!index||epoch!==request)return false;
      await host.writeData(source.id,KEY,next,raw);
      if(epoch!==request)return false;
      data=next;activeIndex=index;active=summarise(source,data,index);render();
      return true;
    }finally{busy=false;}
  }
  function modal(title,contents,submit,action="保存") {
    form?.close();
    const dlg=node("dialog","lab-dialog");form=dlg;
    const status=box("lab-message");status.setAttribute("role","alert");
    const close=button("取消",()=>dlg.close());
    const accept=button(action,()=>{},"lab-primary");accept.type="submit";accept.onclick=null;
    const body=node("form","lab-stack",spread(node("h2","",title),button("关闭",()=>dlg.close(),"lab-quiet","x")),
      contents,status,box("lab-row lab-end",close,accept));
    dlg.append(body);root.append(dlg);
    dlg.onclose=()=>{if(form===dlg)form=null;dlg.remove();};
    body.onsubmit=async e=>{
      e.preventDefault();
      const actions=body.querySelectorAll('button[type="submit"]');
      for(const b of actions)b.disabled=true;
      status.textContent="";
      try{if(await submit(e.submitter)!==false)dlg.close();}
      catch(err){status.textContent=err.message;}
      finally{for(const b of actions)b.disabled=false;}
    };
    dlg.showModal();
    return {dlg,status,accept};
  }
  function recordEditor(record=null,event=null) {
    if(!active.id)return error("请先保存会话，再添加里程碑。");
    if(!active.events.length)return error("这条会话没有可标记的事件。");
    const edit=!!record?.id;
    const start=event||record?.event||active.events[0];
    const eventNo=input("number",start.index+1);eventNo.step=1;eventNo.min=1;eventNo.max=active.events.length;eventNo.required=true;
    const preview=box("lab-evidence");
    const update=()=>{
      const e=active.events[Number(eventNo.value)-1];
      preview.textContent=e?e.title+"　"+(e.command||e.summary)+"\n"+(e.output||""):"事件不存在";
    };
    eventNo.oninput=update;update();
    const kind=choose(TYPES,record?.type||"note"),status=choose(RESULTS,record?.result||"unknown");
    kind.onchange=()=>{
      if(kind.value==="correct")status.value="pass";
      if(kind.value==="fail")status.value="fail";
    };
    const workload=input("text",record?.workload,"例如 B1 · S4096 · FP16");
    const metric=input("text",record?.metric,"例如 延迟",48),unit=input("text",record?.unit,"ms",24);
    const direction=choose(DIRECTIONS,record?.direction||"min");
    const value=input("number",record?.value,"数值");
    const note=node("textarea","lab-input");note.rows=3;note.maxLength=4000;note.placeholder="记录改动、依据和测试条件";note.value=record?.note||"";
    const code=input("number",record?.codeEvent?record.codeEvent.index+1:"","代码修改事件号");
    const evidence=input("number",record?.evidenceEvent?record.evidenceEvent.index+1:"","验证事件号");
    for(const n of [code,evidence]){n.step=1;n.min=1;n.max=active.events.length;}
    const near=nearby(active,start);
    const suggestions=near.code&&!code.value?button("关联前一处修改 #"+(near.code.index+1),()=>{code.value=near.code.index+1;},"lab-link"):null;
    const id=record?.id||crypto.randomUUID();
    const controls=stack(
      box("lab-grid3",named("来源事件 #",eventNo),named("里程碑类型",kind),named("正确性",status)),preview,
      record?.fragment?box("lab-quote",tag(record.source),record.fragment):null,
      record?.conditions?muted("同一行记录的条件 · "+record.conditions):null,
      named("工作负载",workload),
      box("lab-grid4",named("性能指标",metric),named("测量值",value),named("单位",unit),named("方向",direction)),
      box("lab-grid2",named("关联代码 #",code),named("验证证据 #",evidence)),suggestions,
      named("说明",note),
      muted("保存即表示你已核对来源。最佳值还要求正确性为“正确”，并填写工作负载、指标、数值、单位和方向。")
    );
    const dialog=modal(edit?"编辑里程碑":record&&!event?"核对自动候选":"添加里程碑",controls,async()=>{
      const target=active.events[Number(eventNo.value)-1];
      if(!target)invalid("来源事件不存在。");
      if(kind.value==="correct"&&status.value!=="pass"||kind.value==="fail"&&status.value!=="fail")invalid("类型和正确性不一致。");
      const v=numberOf(value.value),name=field(metric.value,48),u=field(unit.value,24);
      if((name||u||v!=null)&&(!name||!u||v==null))invalid("性能指标、测量值和单位需要一起填写。");
      const link=n=>n.value?ref(active.events[Number(n.value)-1]):null;
      const m={id,slot:active.slot,leaf:active.leaf,anchor:ref(target),code:link(code),evidence:link(evidence),
        type:kind.value,result:status.value,workload:field(workload.value),metric:name,value:v,unit:u,direction:direction.value,note:field(note.value,4000)};
      if(record?.origin&&start===target)Object.assign(m,{source:record.source,fragment:record.fragment,origin:record.origin,conditions:record.conditions||""});
      selected=id;filter="all";query="";offset=0;
      if(metricKey(m))groups=metricKey(m);
      return save({...data,marks:[...data.marks.filter(old=>old.id!==id),m]});
    },"确认并保存");
    if(edit){
      const remove=button("删除这条记录",async b=>{
        if(!b.dataset.confirm){b.dataset.confirm="yes";b.textContent="再次点击确认删除";return;}
        if(await save({...data,marks:data.marks.filter(old=>old.id!==id)}))dialog.dlg.close();
      },"lab-danger");
      controls.append(remove);
    }
  }
  async function ignore(m) {
    const item={id:crypto.randomUUID(),origin:m.origin,hidden:true,slot:active.slot,leaf:active.leaf,anchor:ref(m.event)};
    await save({...data,marks:[...data.marks,item]});
  }
  function modules() {
    const example={key:"decode_rate",name:"解码吞吐量",unit:"tokens/s",direction:"max"};
    const editor=node("textarea","lab-input lab-code");editor.rows=11;editor.spellcheck=false;editor.maxLength=30000;
    editor.value=JSON.stringify(data.rules,null,2);
    const file=input("file");file.accept=".json,application/json";file.hidden=true;
    const contents=stack(
      box("lab-quote","内置模块　编译与验证 · 性能指标 · 策略变化 · 文件修改"),
      muted("自定义模块读取工具输出中 key=数值 或 key: 数值 的字面字段。单位省略时按规则补齐。仅接受 JSON 数据，不运行脚本。"),
      muted("自动识别每条事件最多读取约 65,536 字符、3,000 行，跳过超过 4,096 字符的单行。每事件最多 64 条候选，每会话最多 6,000 条。"),
      row(button("插入示例",()=>{editor.value=JSON.stringify([...readRules(JSON.parse(editor.value)),example],null,2);}),
        button("导入 JSON",()=>file.click()),file,
        button("导出 JSON",()=>host.save("trajectory-rules.json",JSON.stringify(readRules(JSON.parse(editor.value)),null,2)))),
      named("本会话的指标规则",editor),muted("载入文件将替换编辑区。保存后重新检测，保留已确认的记录。")
    );
    const dlg=modal("分析模块",contents,async()=>save({...data,rules:readRules(JSON.parse(editor.value))}),"保存并重新检测");
    file.onchange=async()=>{
      try{
        const f=file.files[0];if(!f)return;
        if(f.size>32768)invalid("规则文件不能超过 32 KiB。");
        editor.value=JSON.stringify(readRules(JSON.parse(await f.text())),null,2);
        dlg.status.textContent="";
      }catch(e){dlg.status.textContent=e.message;}
    };
  }
  function report() {
    const sessions=allSessions(),pending=input("checkbox");pending.checked=reportPending;
    const key=groups,goal=active.goals.get(key),diff=diffReport;
    const open=typeof host.obsidian==="function"?button("在 Obsidian 中打开报告",()=>{}):null;
    const {accept}=modal("导出研究报告",stack(
      muted("将导出 "+sessions.length+" 条会话的统计、已确认里程碑、标注、收藏和原事件链接。请在分享前检查摘录及本地链接。"),
      node("label","lab-row",pending,"包含待确认的自动候选和摘录"),
      open?muted("选择在 Obsidian 中打开时，将先另存 Markdown。请选择已有仓库中的位置。"):null
    ),async submitter=>{
      const annotations=[];
      for(const s of sessions)annotations.push(await host.annotations(s));
      reportPending=pending.checked;
      const contents=reportOf(sessions,key,goal,(s,e)=>host.link(s,e),annotations,reportPending,diff,
        tab==="compare" && costRows?.key===costKey(sessions)?costRows.rows:null);
      if(open && submitter===open)return host.obsidian("轨迹研究报告.md",contents);
      return host.save("轨迹研究报告.md",contents);
    },"保存 Markdown");
    if(open){open.type="submit";open.onclick=null;accept.before(open);}
  }


  function groupControls(sessions) {
    const gs=groupsOf(sessions);
    if(!gs.some(g=>g.key===groups))groups=gs[0]?.key||"";
    const group=gs.find(g=>g.key===groups),goal=active.goals.get(groups);
    if(!group)return null;
    const pick=choose(gs.map(g=>[g.key,metricTitle(g.m)+"　"+g.n+" 条"]),groups,key=>{groups=key;cursor=0;offset=0;render();},"工作负载与指标");
    const target=input("number",goal,"未设置");
    target.setAttribute("aria-label","目标值");
    const persist=async()=>{
      if(target.validity.badInput)invalid("目标值必须为数字。");
      const goals=data.goals.filter(g=>!sameBranch(g,active)||g.key!==groups);
      if(numeric(numberOf(target.value)))goals.push({key:groups,value:Number(target.value),slot:active.slot,leaf:active.leaf});
      await save({...data,goals});
    };
    target.onkeydown=e=>{if(e.key==="Enter")run(persist);};
    return box("lab-scope",pick,group.m.workload?row(muted("目标 "+arrow(group.m)),target,muted(group.m.unit),button("应用",persist)):
      muted("请在核对候选时填写工作负载，未标注的点仅作展示。"));
  }
  function overview(s,key,goal) {
    const stat=statistics(s,key,goal);
    const confirmed=s.records.filter(m=>m.confirmed).length;
    return box("lab-metrics",badge("已确认 / 待确认",count(confirmed)+" / "+count(s.records.length-confirmed)),
      badge("首次正确",displayTime(stat.first&&observed(stat.first).active),stat.first?"#"+(observed(stat.first).index+1)+" · 全分支":null),
      badge("最佳有效值",valueText(stat.best),stat.best?"#"+(stat.best.event.index+1)+" · "+displayTime(observed(stat.best).active):"限所选指标"),
      badge("首次达标",displayTime(stat.target&&observed(stat.target).active),stat.target?"#"+(observed(stat.target).index+1):numeric(goal)?"尚未记录":"目标未设置"));
  }
  function chart(sessions) {
    const group=groupsOf(sessions).find(g=>g.key===groups);
    const controls=box("lab-row lab-chart-controls",
      choose(AXES,axis,v=>{axis=v;render();},"曲线横轴"),
      choose({all:"测量点与历史最佳",best:"仅历史最佳",tools:"代理贡献 · 累计工具调用"},mode,v=>{mode=v;render();},"曲线内容"));
    const view=stack(spread(sectionTitle(mode==="tools"?"工具调用进度":"性能曲线"),controls));
    if(mode!=="tools"&&!group){
      view.append(noData("暂无可绘制的测量值","从一条事件添加指标，或导入与工具输出匹配的字段规则。",
        row(button("添加里程碑",()=>recordEditor()),button("分析模块",modules))));
      return view;
    }
    const sets=sessions.map((s,i)=>({s,i,points:seriesFor(s,groups,axis,mode)}));
    const points=[];
    for(const set of sets)for(const p of set.points)points.push({...p,s:set.s,i:set.i});
    if(!points.length){
      const missing=sessions.some(s=>seriesFor(s,groups,"index",mode).length);
      const fallback=missing&&axis!=="index"?button("按事件序号查看",()=>{axis="index";render();}):null;
      view.append(noData(missing?"此横轴缺少可定位的数据":mode==="best"?"尚无已核对的正确记录":"未记录工具调用",
        missing?"不会将总量按事件平均分配。":"核对下方候选的工作负载和正确性后，历史最佳会自动更新。",fallback));
      return view;
    }
    points.sort((a,b)=>a.x-b.x||a.i-b.i||a.event.index-b.event.index);
    const legend=box("lab-row lab-legend");
    sets.forEach(({s,i,points})=>{
      const swatch=node("i","lab-swatch");swatch.style.background=colour(i);
      const item=node("span","lab-legend-item",swatch,brief(s.title,32)+" · "+count(points.length));
      item.title=s.title;legend.append(item);
    });
    const graph=box("lab-graph"),info=box("lab-insight"),hover=box("lab-tooltip");hover.hidden=true;
    const slider=input("range");slider.min=0;slider.max=points.length-1;slider.step=1;
    slider.setAttribute("aria-label","选择曲线数据点");
    let index=points.findIndex(p=>p.m&&keyOf(p.m)===selected&&p.s===active);
    if(index<0)index=points.length-1;
    let marker,vertical;
    const show=i=>{
      index=Math.max(0,Math.min(i,points.length-1));
      const p=points[index],m=p.m,e=p.event;
      slider.value=index;
      if(marker&&vertical){
        marker.setAttribute("cx",p.px);marker.setAttribute("cy",p.py);
        vertical.setAttribute("x1",p.px);vertical.setAttribute("x2",p.px);
      }
      const inspect=m&&p.s===active?button(m.confirmed?"编辑":"核对",()=>recordEditor(m),"lab-link"):null;
      info.replaceChildren(spread(row(tag((index+1)+" / "+points.length),node("strong","",m?valueText(m):p.y+" 次调用"),
        muted(brief(p.s.title,30)+" · "+AXES[axis]+" "+axisLabel(axis,p.x)),m?statusLabel(m):null),
        row(jump(p.s,e),inspect,clipLink(p.s,e))),
        node("p","lab-cut",m?(m.note||m.fragment||e.command||e.summary):e.command||e.title));
      if(m){
        const code=m.codeEvent||nearby(p.s,e).code;
        const links=row();
        if(e.command)links.append(jump(p.s,e,"命令 · "+brief(e.command,70)));
        if(m.evidenceEvent)links.append(jump(p.s,m.evidenceEvent,"验证 #"+(m.evidenceEvent.index+1)));
        if(code)links.append(button((m.codeEvent?"关联代码":"邻近修改")+" #"+(code.index+1),
          ()=>p.s===active?openCode(code):host.go(p.s,code),"lab-link"));
        if(links.children.length)info.append(links);
      }
    };
    const previous=button("上一点",()=>show(index-1),"lab-quiet","left");
    const next=button("下一点",()=>show(index+1),"lab-quiet","right");
    slider.oninput=()=>show(+slider.value);
    const goal=mode==="tools"?null:active.goals.get(groups);
    let width=0;
    function draw(){
      if(!graph.isConnected)return;
      const w=graph.clientWidth;
      if(w<120||width===w)return;
      width=w;
      const h=210,left=w<430?62:78,right=w-20,top=18,bottom=h-33;
      const svg=svgNode("svg",{width:"100%",height:h,viewBox:"0 0 "+w+" "+h,"aria-hidden":"true"});
      const line=(x1,y1,x2,y2,extra={})=>svgNode("line",{x1,y1,x2,y2,stroke:"var(--line)",...extra});
      const label=(x,y,t,anchor="end")=>svgNode("text",{x,y,"text-anchor":anchor,fill:"var(--muted)"},t);
      let min=mode==="tools"?0:Infinity,max=-Infinity;
      for(const p of points){min=Math.min(min,p.y);max=Math.max(max,p.y);}
      if(numeric(goal)){min=Math.min(min,goal);max=Math.max(max,goal);}
      const bounds=axisBounds(min,max,mode==="tools");
      min=bounds.lo;max=bounds.hi;
      const endX=Math.max(points.at(-1).x,1);
      const x=x=>left+(right-left)*x/endX,y=y=>bottom-(bottom-top)*(y-min)/(max-min);
      for(let i=0;i<=bounds.ticks;i++){
        const yy=top+(bottom-top)*i/bounds.ticks;
        svg.append(line(left,yy,right,yy),label(left-8,yy+4,shortNum(max-(max-min)*i/bounds.ticks)));
      }
      const ticks=Math.min(6,Math.max(1,Math.floor((right-left)/92)),axis==="active"?6:Math.floor(endX));
      for(let i=0;i<=ticks;i++){
        const v=axis==="active"?endX*i/ticks:Math.round(endX*i/ticks);
        svg.append(label(x(v),bottom+20,axisLabel(axis,v),i===ticks?"end":i?"middle":"start"));
      }
      if(numeric(goal))svg.append(line(left,y(goal),right,y(goal),{stroke:"var(--warn)","stroke-dasharray":"4 4"}));
      for(const p of points){p.px=x(p.x);p.py=y(p.y);}
      const stride=Math.max(1,Math.ceil(points.length/2500));
      for(const set of sets){
        const ps=points.filter(p=>p.i===set.i);
        let path="",idx=0;
        for(const p of ps){
          if(!p.tool&&!p.m.record)continue;
          if(p.tool&&(idx++%stride)&&p!==ps.at(-1))continue;
          path+=path?"H"+p.px+"V"+p.py:"M"+p.px+" "+p.py;
        }
        if(path){
          if(mode!=="tools")path+="H"+right;
          svg.append(svgNode("path",{d:path,fill:"none",stroke:colour(set.i),"stroke-width":2,"stroke-linejoin":"round"}));
        }
        for(let i=0;i<ps.length;i++){
          const p=ps[i],c=colour(p.i);
          if(p.tool&&ps.length>1 || i%stride && !p.m?.record)continue;
          if(p.m?.result==="fail"){
            for(const d of [-3,3])svg.append(line(p.px-3,p.py-d,p.px+3,p.py+d,{stroke:"var(--red)","stroke-width":1.6}));
          }else svg.append(svgNode("circle",{cx:p.px,cy:p.py,r:p.m?.record?4:3,fill:p.tool||usable(p.m)?c:"var(--panel)",stroke:c,"stroke-width":1.6}));
        }
      }
      marker=svgNode("circle",{r:7,fill:"none",stroke:"var(--ink)","stroke-width":1.5});
      vertical=line(0,top,0,bottom,{stroke:"var(--muted)","stroke-dasharray":"2 4"});
      svg.append(vertical,marker);
      graph.replaceChildren(svg,hover);show(index);
      const locate=e=>{
        const rect=svg.getBoundingClientRect(),dx=e.clientX-rect.left,dy=e.clientY-rect.top;
        let d=Infinity,k=0;
        for(let i=0;i<points.length;i++){
          const p=points[i],dist=(p.px-dx)**2+(p.py-dy)**2;
          if(dist<d){d=dist;k=i;}
        }
        return k;
      };
      svg.onpointermove=e=>{
        const p=points[locate(e)];
        hover.textContent="#"+(p.event.index+1)+" · "+(p.tool?p.y+" 次":valueText(p.m))+" · "+axisLabel(axis,p.x);
        hover.hidden=false;hover.style.left=Math.max(0,Math.min(w-hover.offsetWidth,p.px+8))+"px";
        hover.style.top=Math.max(0,p.py-30)+"px";
      };
      svg.onpointerleave=()=>{hover.hidden=true;};svg.onclick=e=>show(locate(e));
    }
    const covered=sets.reduce((n,set)=>n+seriesFor(set.s,groups,"index",mode).length,0);
    const help=mode==="tools"?"按工具返回时刻累计，缺少返回时间时取发起时刻。此图仅反映调用量。":"空心为待核实，实心为已确认正确，叉号为错误，阶梯线为同组历史最佳。关联的正确性证据更晚时，按验证时刻绘制。";
    view.append(legend,graph,box("lab-scrub",previous,slider,next),info,muted(
      help+(numeric(goal)?" 虚线为目标。":"")+
      (sessions.length>1?" 各会话分别从自身起点计数。":"")+
      (axis==="active"&&sessions.some(s=>s.estimated||s.partial)?" 活动时间含估算值或日志覆盖不完整。":"")+
      (axis==="tokens"?" 取该事件完成时最近一次已记录的线程累计用量。":"")+
      (covered>points.length?" 缺少横轴数据的 "+(covered-points.length)+" 条未绘制。":"")+
      (points.length>2500?" 图形抽样显示，滑块可查看全部数据。":"")));
    chartObserver=new ResizeObserver(draw);chartObserver.observe(graph);
    show(index);return view;
  }


  function statusLabel(m) {
    if(!m.confirmed)return tag("待确认 · "+RESULTS[m.result],m.result==="fail"?"lab-bad":"lab-warn");
    return tag("已确认 · "+RESULTS[m.result],m.result==="pass"?"lab-good":m.result==="fail"?"lab-bad":"");
  }
  function openCode(e) {
    ensureHistory();
    for(const [path,items] of history){
      const idx=items.findIndex(v=>v.index===e.index);if(idx<0)continue;
      fileA=fileB=path;versionA=Math.max(0,idx-1);versionB=idx;hunks=idx===0;diffPage=0;
      switchTab("diff");return;
    }
    return host.go(active,e);
  }
  function detailOf(m) {
    const e=m.event,s=active;
    const near=nearby(s,e),code=m.codeEvent||near.code;
    const detail=stack(spread(row(jump(s,e),statusLabel(m)),clipLink(s,e)),sectionTitle(labelOf(m)),
      muted(["第 "+e.turn+" 轮","活动 "+displayTime(e.active),count(e.tokens)+" Token"].join(" · ")));
    if(metricKey(m))detail.append(box("lab-value",node("strong","",valueText(m)),muted(metricTitle(m))));
    if(m.note)detail.append(node("p","lab-wrap",m.note));
    if(m.fragment)detail.append(node("div","lab-quote",tag(m.source),m.fragment));
    if(e.command)detail.append(muted("来源命令或工具输入"),node("pre","lab-excerpt",e.command));
    if(m.missingEvidence)detail.append(warn("关联验证事件已找不到，这条记录不会计入最佳值。"));
    if(m.previous)detail.append(jump(s,m.previous,"同组上次测量 #"+(m.previous.index+1)));
    if(m.evidenceEvent)detail.append(jump(s,m.evidenceEvent,"验证证据 #"+(m.evidenceEvent.index+1)));
    if(code)detail.append(row(button((m.codeEvent?"关联代码":"前一处修改（邻近）")+" #"+(code.index+1),()=>openCode(code),"lab-link","branch"),jump(s,code,"原事件")));
    if(near.rationale)detail.append(box("lab-quote",jump(s,near.rationale,"前文（邻近） #"+(near.rationale.index+1)),near.rationale.summary));
    detail.append(row(button(m.confirmed?"编辑里程碑":"核对并确认",()=>recordEditor(m),"lab-primary"),
      !m.confirmed?button("忽略",()=>ignore(m)):null));
    return detail;
  }
  function milestones() {
    const search=input("search",query,"筛选记录、指标、事件号…");
    search.setAttribute("aria-label","搜索里程碑");
    const countLabel=muted("");
    const actions=row(search,
      choose({all:"全部记录",confirmed:"已确认",pending:"待确认",metric:"当前指标",records:"历史最佳",...TYPES},filter,v=>{filter=v;offset=0;update();},"里程碑筛选"),
      choose({recent:"最新在前",old:"最早在前"},sorting,v=>{sorting=v;offset=0;update();},"排序"));
    const panel=card(spread(row(sectionTitle("里程碑记录"),countLabel),actions));
    const columns=box("lab-columns");panel.append(columns);
    function update(){
      const q=query.toLowerCase();
      const records=active.records.filter(m=>
        (filter==="all" || filter==="confirmed"&&m.confirmed || filter==="pending"&&!m.confirmed ||
          filter==="metric"&&groups&&metricKey(m)===groups || filter==="records"&&m.record || m.type===filter || m.trend===filter) &&
        (!q||["#"+(m.event.index+1),m.fragment,m.note,m.conditions,m.workload,m.metric,m.value,m.unit,labelOf(m)].join(" ").toLowerCase().includes(q)));
      if(sorting==="recent")records.reverse();
      if(offset>=records.length)offset=0;
      countLabel.textContent=count(records.length)+" 条";
      const rows=records.slice(offset,offset+10);
      if(!rows.length){
        columns.replaceChildren(noData(active.records.length?"没有匹配项":"还没有里程碑",
          active.records.length?"可以更换筛选条件。":"仅从明确的测试字段或策略语句提取候选，也可手动标记事件。",button("添加里程碑",()=>recordEditor())));
        return;
      }
      const current=rows.find(m=>keyOf(m)===selected)||rows[0];
      const items=box("lab-items");
      for(const m of rows){
        const b=node("button","lab-item",spread(row(node("span","lab-index","#"+(m.event.index+1)),node("strong","",labelOf(m))),
          numeric(m.value)?node("strong","lab-number",valueText(m)):null),
          node("p","lab-cut",[m.workload,m.note||m.conditions||m.fragment||m.event.summary].filter(Boolean).join(" · ")),
          row(statusLabel(m),muted(displayTime(m.event.active)),muted(m.source||"手动记录")));
        b.type="button";b.setAttribute("aria-pressed",String(m===current));b.onclick=()=>{selected=keyOf(m);update();};
        items.append(b);
      }
      if(records.length>10){
        const prev=button("上一页",()=>{offset-=10;update();},"lab-quiet","left"),next=button("下一页",()=>{offset+=10;update();},"lab-quiet","right");
        prev.disabled=offset===0;next.disabled=offset+10>=records.length;
        items.append(spread(prev,muted((offset+1)+"–"+(offset+rows.length)+" / "+records.length),next));
      }
      columns.replaceChildren(items,box("lab-detail",detailOf(current)));
    }
    search.oninput=()=>{query=search.value.trim();offset=0;update();};update();
    if(active.hidden.length)panel.append(button("恢复 "+active.hidden.length+" 条已忽略候选",()=>save({...data,
      marks:data.marks.filter(m=>!m.hidden||!sameBranch(m,active))}),"lab-link"));
    if(active.detached.length)panel.append(warn(active.detached.length+" 条已保存记录无法定位原事件，已排除。"));
    if(active.truncated||active.limited)panel.append(muted("大段输出或候选数量超限，自动检测只覆盖部分内容。可从原轨迹手动添加遗漏结果。"));
    return panel;
  }
  function experiments(sessions) {
    const controls=groupControls(sessions);
    const task=host.task().filter(d=>d.id!==active.id||d.slot!=null&&String(d.slot)!==String(active.slot));
    const load=button(scope==="task"?"只看当前会话":agents.length?"显示任务代理":"加载任务代理 · "+task.length,async()=>{
      if(scope==="task"){scope="self";render();}
      else if(agents.length){scope="task";render();}
      else await addSessions(task,"agents");
    },"","layers");load.disabled=!!loading;
    const head=spread(row(sectionTitle("实验进展"),tag("当前分支"),task.length?load:null),
      row(button("分析模块"+(data.rules.length?" · "+data.rules.length:""),modules,"","layers"),button("添加里程碑",()=>recordEditor(),"lab-primary")));
    return stack(card(head,controls,overview(active,groups,active.goals.get(groups)),chart(sessions)),
      scope==="task"&&sessions.length>1?card(sectionTitle("各代理的独立贡献"),comparisonTable(sessions),
        muted("每条记录按所属线程归类。子代理的测量值、活动时间和用量分别列出，避免重复汇总。")):null,
      milestones());
  }
  function comparisonTable(sessions) {
    const table=node("table","lab-table"),header=node("tr");
    for(const t of ["会话","记录跨度","活动时间","Token","工具调用","首次正确","最佳有效值","到最佳","首次达标"])header.append(node("th","",t));
    const body=node("tbody");
    for(const s of sessions){
      const {first,best,target}=statistics(s,groups,active.goals.get(groups));
      const linked=(m,v)=>m?jump(s,v?m.event:observed(m),v||displayTime(observed(m).active)+(numeric(observed(m).active)?"":" #"+(observed(m).index+1))):"—";
      const clock=activityLabel({...s,ms:s.active});
      const tr=node("tr","",node("th","",node("strong","",brief(s.title,48)),muted(harnessName(s.harness))));
      tr.title=s.title;
      for(const value of [displayTime(s.span),clock,count(s.tokenTotal),count(s.tools),linked(first),linked(best,valueText(best)),linked(best),linked(target)])tr.append(node("td","",value));
      body.append(tr);
    }
    table.append(node("thead","",header),body);
    return box("lab-table-wrap",table);
  }
  function sessionPicker() {
    const candidates=host.sessions().filter(d=>d.id!==active.id&&!others.some(s=>s.id===d.id));
    const search=input("search","","搜索会话、项目或 Harness");search.setAttribute("aria-label","查找对比会话");
    const select=choose([],null,null,"选择对比会话");
    const add=button("加入对比",()=>addSessions(candidates.filter(d=>String(d.id)===select.value),"others"),"lab-primary");
    const update=()=>{
      const q=search.value.trim().toLowerCase();
      select.replaceChildren();
      for(const d of candidates){
        if(!q||[d.title,d.project,harnessName(d.harness)].join(" ").toLowerCase().includes(q))
          select.add(new Option([harnessName(d.harness),d.title,d.project].filter(Boolean).join(" · "),d.id));
      }
      add.disabled=!select.options.length||!!loading;
      if(!select.options.length)select.add(new Option("没有可选会话",""));
    };
    search.oninput=update;update();
    const chips=row();
    allSessions().forEach((s,i)=>{
      const dot=node("i","lab-swatch");dot.style.background=colour(i);
      const chip=box("lab-chip",dot,brief(s.title,32));
      chip.title=s.title;
      if(i!==0){
        const remove=button("移除",()=>{others=others.filter(item=>item!==s);render();},"lab-link");
        remove.setAttribute("aria-label","移除 "+s.title);remove.disabled=!!loading;chip.append(remove);
      }else chip.append(muted("当前"));
      chips.append(chip);
    });
    return stack(box("lab-picker",search,select,add),chips);
  }
  async function expandReading(s,e,button,panel) {
    if(panel.hasChildNodes()){panel.replaceChildren();button.textContent="展开内容";return;}
    button.disabled=true;
    const request=epoch;
    try{
      const trace=s===active?cachedTrace:(await host.load(s.id,s.slot,s.leaf)).trace;
      if(request!==epoch||!panel.isConnected)return;
      const full=resolve(ref(e),trace.events);
      if(!full)throw Error("原事件已无法定位，请重新加载会话。");
      const limit=MAX_SCAN;
      const text=clipped(full.text,limit),cmd=clipped(commandOf(full),limit),output=outputOf(full.output,limit);
      const parts=full.kind==="tool"?[cmd||text,output]:[text];
      if(!parts.some(Boolean))panel.append(muted("此事件没有可展开的文本。"));
      for(const part of parts)if(part)panel.append(node("pre","lab-excerpt lab-expanded",part));
      if(parts.some(p=>p.length>=limit))panel.append(muted("长文本只显示部分内容，可点击事件号查看原记录。"));
      button.textContent="收起内容";
    }finally{button.disabled=false;}
  }
  function timelines(sessions) {
    const stages={start:"会话起点",compile:"首次编译",first:"首次正确",strategy:"首次策略变化",target:"首次达标",best:"最佳有效值"};
    const frame=card(spread(sectionTitle("同步时间线"),row(
      choose(stages,align,v=>{align=v;cursor=0;render();},"对齐阶段"),
      choose(AXES,syncAxis,v=>{syncAxis=v;cursor=0;render();},"对齐坐标"))));
    const sets=sessions.map((s,i)=>({s,i,rows:aligned(s,groups,active.goals.get(groups),align,syncAxis)}));
    let lo=0,hi=0;
    for(const {rows} of sets)if(rows.length){lo=Math.min(lo,rows[0].x);hi=Math.max(hi,rows.at(-1).x);}
    if(!sets.some(set=>set.rows.length)){
      frame.append(noData("没有可以对齐的记录","可切换到会话起点，或选择其他坐标。"));return frame;
    }
    const slider=input("range");slider.min=lo;slider.max=hi;slider.step=1;slider.setAttribute("aria-label","同步阅读位置");
    const origin=muted(""),columns=box("lab-readers"),tracks=stack(),markers=[];
    const pos=x=>(100*(x-lo)/(hi-lo||1))+"%";
    const stageEvents=sessions.map(s=>stagesOf(s,groups,active.goals.get(groups)));
    const overrides=new Map();
    for(const {s,i,rows} of sets){
      const track=box("lab-track"),name=muted(brief(s.title,16));
      if(rows.length){
        const bar=box("lab-segment");
        bar.style.left=pos(rows[0].x);bar.style.width=pos(rows.at(-1).x-rows[0].x+lo);bar.style.background=colour(i);
        track.append(bar);
        for(const [key,e] of Object.entries(stageEvents[i])){
          if(!e)continue;
          const point=rows.find(p=>p.event===e);if(!point)continue;
          const dot=button("",()=>move(point.x,point,i),"lab-dot");
          dot.title=stages[key]+" #"+(e.index+1);dot.setAttribute("aria-label",s.title+" "+dot.title);
          dot.style.left=pos(point.x);dot.style.background=colour(i);track.append(dot);
        }
        const marker=box("lab-cursor");markers.push(marker);track.append(marker);
        track.onclick=e=>{
          if(e.target.closest("button"))return;
          const r=track.getBoundingClientRect();
          move(lo+(hi-lo)*(e.clientX-r.left)/r.width);
        };
      }else track.append(muted("此坐标或阶段缺失"));
      tracks.append(box("lab-track-row",name,track));
    }
    function move(x,point=null,id=-1) {
      cursor=Math.max(lo,Math.min(hi,x));slider.value=cursor;overrides.clear();if(point)overrides.set(id,point);
      for(const marker of markers)marker.style.left=pos(cursor);
      origin.textContent=stages[align]+" · "+AXES[syncAxis]+" "+axisLabel(syncAxis,cursor);
      const scroll=columns.scrollLeft;
      columns.replaceChildren();
      for(const {s,i,rows} of sets){
        const column=stack(sectionTitle(brief(s.title,64)));
        column.style.borderTopColor=colour(i);
        if(!rows.length)column.append(muted("该会话缺少对应阶段或坐标。"));
        else{
          const stagePoint=cursor===0?(align==="start"?rows[0]:rows.find(p=>p.event===stageEvents[i][align])):null;
          const closest=overrides.get(i)||stagePoint||nearest(rows,cursor);
          const idx=rows.indexOf(closest),e=closest.event;
          const prev=button("前一条",()=>move(rows[idx-1].x,rows[idx-1],i),"lab-link"),next=button("后一条",()=>move(rows[idx+1].x,rows[idx+1],i),"lab-link");
          prev.disabled=idx===0;next.disabled=idx===rows.length-1;
          const outside=cursor<rows[0].x||cursor>rows.at(-1).x;
          column.append(spread(row(jump(s,e),tag(KIND[e.kind]||e.kind)),row(prev,next)),
            muted((outside?"已超范围，显示边界 · ":"最近 · ")+axisLabel(syncAxis,closest.x)+" · "+e.title),
            node("pre","lab-excerpt",e.command||e.summary||"无文字摘录"));
          if(e.output)column.append(node("pre","lab-excerpt",e.output));
          const expanded=box("lab-stack lab-expanded-body");
          column.append(row(button("展开内容",b=>expandReading(s,e,b,expanded),"lab-link"),clipLink(s,e)),expanded);
          for(const m of s.records.filter(m=>m.event===e).slice(0,3))column.append(row(statusLabel(m),muted(m.note||labelOf(m))));
        }
        columns.append(column);
      }
      columns.scrollLeft=scroll;
    }
    slider.oninput=()=>move(+slider.value);
    frame.append(tracks,slider,origin,columns,muted("圆点标记已确认的阶段。拖动滑块或点击时间线，各列显示最接近该位置的事件摘录。"));
    move(cursor);return frame;
  }
  function costKey(sessions){
    return JSON.stringify(sessions.map(s=>[s.id,s.slot,s.leaf]));
  }
  function taskComparison(sessions){
    const key=costKey(sessions),boxRows=stack();
    const load=button("比较整个任务",async()=>{
      const request=epoch;
      load.disabled=true;load.textContent="正在汇总各线程…";
      try{
        const rows=await host.compareTasks(sessions);
        if(request!==epoch||!boxRows.isConnected||key!==costKey(allSessions()))return;
        costRows={key,rows};show(rows);
      }finally{load.disabled=false;load.textContent="比较整个任务";}
    },"","layers");
    const show=rows=>{
      const table=node("table","lab-table"),tr=node("tr"),body=node("tbody");
      for(const label of COST_HEADERS)tr.append(node("th","",label));
      for(const t of rows){
        const line=node("tr");
        taskCosts(t).forEach((v,i)=>line.append(node(i?"td":"th","",i?v:brief(v,55))));
        line.title=[t.title,...t.errors].join("\n");body.append(line);
      }
      table.append(node("thead","",tr),body);
      boxRows.replaceChildren(box("lab-table-wrap",table),muted("计入同一任务的全部已导入线程。运行时长合并重叠区间，重复选择同一任务只列一次。导出报告会包含此表。"));
    };
    if(costRows?.key===key)show(costRows.rows);
    return stack(row(load,muted("汇总主会话和子代理的时间与用量")),boxRows);
  }
  function compare(sessions) {
    const head=card(sectionTitle("选择已保存会话"),sessionPicker());
    if(sessions.length<2)return stack(head,card(noData("添加一条会话开始对比","可同时查看多条会话的指标、阶段时间和原始事件摘录。")));
    const controls=groupControls(sessions);
    return stack(head, card(controls,comparisonTable(sessions),
      muted("上表按单个线程计算。首次正确取本分支任意已确认的正确结果，最佳与达标限所选指标。"),
      taskComparison(sessions)),
      timelines(sessions),card(chart(sessions)));
  }


  function ensureHistory() {
    if(!history)history=historyOf(cachedTrace.events,active.changes);
    if(!history.size)return;
    if(!history.has(fileA))fileA=[...history].sort((a,b)=>b[1].length-a[1].length)[0][0];
    if(!history.has(fileB))fileB=fileA;
    if(!history.get(fileA)[versionA])versionA=Math.max(0,history.get(fileA).length-2);
    if(!history.get(fileB)[versionB])versionB=history.get(fileB).length-1;
  }
  function versionName(v) {
    return "#"+(v.index+1)+" · "+v.kind+(v.complete?" · 全文":" · 片段")+
      (v.status==="error"?" · 调用失败":v.status==="open"?" · 无返回":"");
  }
  function diffPicker(first) {
    const f=first?fileA:fileB,v=first?versionA:versionB;
    const files=choose([...history].map(([p,versions])=>[p,p+" · "+versions.length+" 次"]),f,value=>{
      if(first){fileA=fileB=value;versionA=versionB=-1;}
      else {fileB=value;versionB=-1;}
      diffPage=0;render();
    },first?"文件 A":"文件 B");
    files.title=f;
    const versions=choose(history.get(f).map((item,i)=>[i,versionName(item)]),v,value=>{
      if(first)versionA=+value;else versionB=+value;
      diffPage=0;render();
    },first?"版本 A":"版本 B");
    return stack(named(first?"A · 基准记录":"B · 对比记录",files),versions);
  }
  function related(v) {
    const e=active.events[v.index],{rationale,test}=nearby(active,e);
    const linked=active.records.filter(m=>m.codeEvent===e);
    const box=stack(spread(row(jump(active,e),tag(v.kind),muted(e.title)),clipLink(active,e)),muted(v.path));
    if(["error","cancelled","open"].includes(v.status))box.append(warn("此工具调用失败、被取消或未返回。以下内容仅是尝试。"));
    for(const m of linked.slice(0,8))box.append(row(jump(active,m.event,"关联里程碑 #"+(m.event.index+1)),muted(m.note||labelOf(m))));
    if(rationale)box.append(node("div","lab-quote",jump(active,rationale,"前文 #"+(rationale.index+1)),rationale.summary));
    if(test)box.append(node("div","lab-quote",jump(active,test,"后续测试 #"+(test.index+1)),test.command||test.title,
      test.output?node("p","",test.output):null));
    if(!test&&!rationale)box.append(muted("本轮附近没有识别到说明或测试。"));
    return box;
  }
  function versionRail() {
    const items=history.get(fileB);
    if(items.length<2)return null;
    const start=Math.max(0,Math.min(items.length-12,versionB-5));
    const rail=box("lab-versions");
    for(let i=start;i<Math.min(start+12,items.length);i++){
      const v=items[i],e=active.events[v.index];
      const item=button("",()=>{versionB=i;diffPage=0;render();},"lab-version");
      item.title=versionName(v)+" · 选为 B";
      const here=i===versionB,base=fileA===fileB&&versionA===i;
      item.setAttribute("aria-pressed",String(here));
      item.append(spread(node("strong","","#"+(v.index+1)),muted(base&&here?"A / B":base?"A":here?"B":"")),
        muted(v.kind+" · "+displayTime(e.active)));
      rail.append(item);
    }
    return stack(spread(muted("B 的文件历史 · 点击切换对比记录"),muted((start+1)+"–"+Math.min(start+12,items.length)+" / "+items.length)),rail);
  }
  function diffView() {
    ensureHistory();
    if(!history.size)return card(noData("未识别到带路径的文件修改","支持 apply_patch、write_file、Edit 和部分明确写入路径的命令。不会读取本机源码。"));
    const a=history.get(fileA)[versionA],b=history.get(fileB)[versionB];
    const body=v=>changesOf(cachedTrace.events[v.index])[v.part].text;
    const sameRecord=a===b,patch=sameRecord && !a.complete && ["补丁","编辑","移动与补丁"].includes(a.kind)?patchSides(body(a)):null;
    hunks=!!patch;
    const header=card(spread(row(sectionTitle("文件记录"),tag(history.size+" 个文件")),row(
      button("相同文件",()=>{fileB=fileA;versionB=history.get(fileA).length-1;diffPage=0;render();}),
      button("交换 A / B",()=>{[fileA,fileB]=[fileB,fileA];[versionA,versionB]=[versionB,versionA];diffPage=0;render();}))),
      box("lab-grid2",diffPicker(true),diffPicker(false)),versionRail(),
      muted("按日志中的路径归类。选择同一条补丁可查看其修改前后的片段。记录反映工具输入，实际落盘结果请查看原事件。"));
    const detail=card(sectionTitle("修改说明与后续测试"),
      muted("关联里程碑由手工指定。前文和后续测试仅按同一轮的相邻事件定位，不能证明因果。"),
      box(sameRecord?"lab-stack":"lab-grid2",related(a),sameRecord?null:related(b)));
    if(sameRecord&&!patch)return stack(header,card(spread(sectionTitle("记录内容"),jump(active,active.events[a.index])),
      a.truncated?warn("仅显示记录开头的 1 MiB 字符。"):null,
      node("pre","lab-source",body(a)||"未记录文件正文。")),detail);
    const raw=patch||[body(a),body(b)];
    const bounded=raw.map(s=>s.split("\n",30001));
    const trimmed=bounded.some(lines=>lines.length>30000);
    const result=lineDiff(...bounded.map(lines=>lines.slice(0,30000).join("\n")));
    const {added,deleted,rows,coarse}=result;
    const partial=a.truncated||b.truncated||trimmed;
    diffReport={s:active,a,b,added,deleted,coarse:coarse||partial,hunks};
    const show=compact&&added+deleted>0?rows.filter((r,i)=>r.type!=="same"||
      rows.slice(Math.max(0,i-3),i+4).some(item=>item.type!=="same")):rows;
    const pages=Math.max(1,Math.ceil(show.length/300));diffPage=Math.min(diffPage,pages-1);
    const page=show.slice(diffPage*300,(diffPage+1)*300);
    const tools=row(button(compact?"显示全文":"只看改动",()=>{compact=!compact;diffPage=0;render();}));
    if(pages>1){
      const prev=button("上一页",()=>{diffPage--;render();}),next=button("下一页",()=>{diffPage++;render();});
      prev.disabled=diffPage===0;next.disabled=diffPage===pages-1;
      tools.append(prev,muted((diffPage+1)+" / "+pages),next);
    }
    const diff=box("lab-diff");let lastA=0,lastB=0;
    for(const r of page){
      if(compact&&(r.a&&lastA&&r.a>lastA+1||r.b&&lastB&&r.b>lastB+1))diff.append(box("lab-gap","⋯"));
      diff.append(box("lab-diff-row lab-"+r.type,node("span","",String(r.a??"")),node("span","",String(r.b??"")),
        node("span","",r.type==="add"?"+":r.type==="del"?"−":" "),node("code","",r.text)));
      if(r.a)lastA=r.a;if(r.b)lastB=r.b;
    }
    const panel=card(spread(row(sectionTitle("逐行差异"),tag("+"+added,"lab-good"),tag("−"+deleted,"lab-bad")),tools),
      hunks?warn("只展示此补丁中可见的前后片段，行号按片段计算。"):
        !a.complete||!b.complete?warn("至少一侧只记录了补丁或命令。这里比较两份记录的文本，无法还原整份文件。"):null,
      partial?warn("记录过大，各侧最多比较前 1,048,576 个字符、30,000 行。"):null,
      coarse?warn("大段重复内容按整块展示，行数可能多于最短编辑序列。"):null,
      !added&&!deleted?muted("这两份记录的文本相同。"):null,diff);
    return stack(header,panel,detail);
  }
  function render() {
    if(!active)return;
    chartObserver?.disconnect();chartObserver=null;
    diffReport=null;
    const nav=box("lab-tabs");
    for(const [k,v] of Object.entries(SECTIONS)){
      const b=button(v,()=>switchTab(k),"",({experiments:"activity",compare:"layout",diff:"branch"})[k]);
      b.setAttribute("aria-pressed",String(k===tab));b.dataset.labSection=k;nav.append(b);
    }
    const top=spread(nav,button("导出报告",report,"","download"));
    const content=stack(top);
    if(loading)content.append(box("lab-quote",loading));
    if(failures.length)content.append(warn("部分会话未能加载。"+failures.join(" / ")));
    const sessions=allSessions();
    content.append(tab==="experiments"?experiments(sessions):tab==="compare"?compare(sessions):diffView());
    for(const child of [...root.children])if(child!==form)child.remove();
    root.prepend(content);
  }
  return {
    show(section="experiments"){return initialise(section);},
    hide(){
      // Keep compact research summaries when visiting a source event, but do
      // not pin another conversation's trace in memory on a tab switch.
      if(!active || host.source()?.trace!==cachedTrace){++epoch;reset();return;}
      chartObserver?.disconnect();chartObserver=null;
      if(loading){++epoch;loading="";}
      root.replaceChildren();
    },
    refresh(){
      if(root.hidden||root.closest("[hidden]")){++epoch;reset();return;}
      return initialise(tab,true);
    },
    async mark(session,event){
      if(!await initialise("experiments"))return;
      if(!same(session,active))return error("会话已切换，请重新选择来源事件。");
      const target=resolve(ref(event),cachedTrace.events);
      if(!target)return error("找不到来源事件。");
      const row=active.events[target.index];
      const hits=active.records.filter(m=>!m.confirmed&&m.event===row);
      recordEditor(hits.length===1?hits[0]:null,row);
    }
  };
}
if(typeof window!=="undefined")window.initTrajectoryLab=initTrajectoryLab;
if(typeof module!=="undefined"&&module.exports)module.exports={
  activeClock,tokenClock,workspace,readRules,definitions,extractMetrics,detect,summarise,
  groupsOf,statistics,metricKey,usable,seriesFor,changesOf,historyOf,lineDiff,patchSides,nearby,reportOf,aligned,nearest
};
})();

