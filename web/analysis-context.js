"use strict";

window.TjDAnalysisContext = (() => {
  const byteLimit = 256 * 1024;
  const encoder = new TextEncoder();
  const byteLength = text => encoder.encode(text).byteLength;
  const harnessLabels = {dsh:"DSH", claude:"Claude Code", codex:"Codex", pi:"Pi", antigravity:"Antigravity"};
  const eventLabels = {user:"用户消息", assistant:"助手回复", tool:"工具", thought:"思考", system:"上下文", compact:"压缩", agent:"子代理"};
  const turnLabel = n => n > 0 ? "第 " + n + " 轮" : "会话上下文";

  function sessionKey(value) {
    return JSON.stringify([value.sessionId ?? value.id, value.slot ?? "", value.leaf ?? null]);
  }

  function key(ref) {
    const a = ref.anchor;
    const anchor = a && (a.ordinalAnchor || (a.callId && [a.kind, a.callId]) || a.recordAnchor || a.anchor);
    const location = ref.kind === "event" ? (anchor ?? ref.eventId) : ref.kind === "turn" ? (anchor ?? ref.turn) : null;
    return JSON.stringify([sessionKey(ref), ref.kind, location]);
  }

  function safeText(value) {
    return String(value ?? "")
      .replace(/data:[^,\s<>"]*;base64,[A-Za-z0-9+/=_-]+/gi, "〔内嵌数据已省略〕")
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+./_~=-]+/gi, "〔凭据已遮盖〕")
      .replace(/\b((?:authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, "$1〔已遮盖〕")
      .replace(/\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{15,}|github_pat_[A-Za-z0-9_]+)\b/g, "〔凭据已遮盖〕")
      .replace(/[A-Za-z0-9+/_=-]{120,}/g, "〔长编码串已省略〕");
  }

  function excerpt(text, max = 180) {
    if (text.length <= max) return text;
    const sample = Array.from(text.slice(0, max * 2 + 1));
    return sample.length > max ? sample.slice(0, max).join("") + "…" : sample.join("");
  }

  function makeRef(session, kind, data) {
    const title = safeText(session.title || session.trace.title || "当前会话");
    const ref = {sessionId:session.id, slot:session.slot ?? "", leaf:session.leaf ?? null, kind, title};
    if (kind === "session") return {...ref, label:title};
    if (kind === "turn") {
      const turn = typeof data === "number" ? data : data.n;
      const group = session.trace.groups.find(g => g.n === turn);
      if (!group) throw Error("所选轮次已不存在。");
      return {...ref, turn, anchor:eventReference(group.events[0]), label:turnLabel(turn)};
    }
    if (kind === "event" && data && Number.isInteger(data.index)) {
      const number = data.index + 1;
      const tag = data.kind === "tool" ? safeText(data.title) : eventLabels[data.kind] || data.kind;
      return {...ref, turn:data.turn, eventId:data.id, anchor:eventReference(data), label:"事件 #" + number + " · " + tag};
    }
    throw Error("无法识别所选轨迹引用。");
  }

  function toolSample(value) {
    const cap = 600;
    let text = "", cut = false;
    function add(part) {
      const room = cap - text.length;
      if (part.length > room) {
        text += part.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
        cut = true;
      } else text += part;
    }
    function visit(item, depth) {
      if (cut) return;
      if (item === null || typeof item !== "object") { add(safeText(item)); return; }
      if (depth > 12) { add("〔嵌套内容已省略〕"); return; }
      if (/^(?:image|image_url|input_image|audio|input_audio|document|file|attachment)$/i.test(item.type)) {
        add("〔附件已省略〕"); return;
      }
      if (item.type === "text" && typeof item.text === "string") { add(safeText(item.text)); return; }
      const array = Array.isArray(item);
      add(array ? "[" : "{");
      let first = true;
      for (const k in item) {
        if (cut) break;
        if (!Object.hasOwn(item, k)) continue;
        if (!first) add(", ");
        first = false;
        if (!array) add(safeText(k) + ": ");
        if (/^(?:(?:proxy-)?authorization|(?:x-)?api[_-]?key|.*[_-](?:token|secret|password)|accessToken|refreshToken|clientSecret|token|password|cookie|set-cookie|private[_-]?key)$/i.test(k)) add("〔已遮盖〕");
        else if (/^(?:b64_json|base64|image(?:s|_url)?|imageData|audio|attachments?|encrypted_content)$/i.test(k)) add("〔附件已省略〕");
        else visit(item[k], depth + 1);
      }
      if (!cut) add(array ? "]" : "}");
    }
    if (typeof value === "string" && /^\s*[{\[]/.test(value)) {
      const safe = safeText(value);
      if (safe.length <= 64 * 1024) { try { value = JSON.parse(safe); } catch { value = safe; } }
      else value = safe;
    }
    visit(value, 0);
    return text + (cut ? "…" : "");
  }

  function turnSummary(group) {
    const tools = new Map();
    let firstUser, lastAssistant, firstTime, lastTime, users = 0, replies = 0;
    for (const event of group.events) {
      for (const t of [event.start, event.end]) {
        if (!Number.isFinite(t)) continue;
        if (firstTime === undefined || t < firstTime) firstTime = t;
        if (lastTime === undefined || t > lastTime) lastTime = t;
      }
      if (event.kind === "user") { users++; firstUser ??= event; }
      if (event.kind === "assistant") { replies++; lastAssistant = event; }
      if (event.kind !== "tool") continue;
      const stats = tools.get(event.title) ?? {工具:safeText(event.title), 记录数:0, 失败数:0};
      stats.记录数++;
      if (event.status === "error") stats.失败数++;
      if (Number.isFinite(event.executionMs)) stats.已知执行毫秒 = (stats.已知执行毫秒 ?? 0) + event.executionMs;
      tools.set(event.title, stats);
    }
    return {
      轮次:group.n, 轮次状态:group.status, 事件数:group.events.length,
      首条事件:group.events.length ? group.events[0].index + 1 : undefined,
      末条事件:group.events.length ? group.events.at(-1).index + 1 : undefined,
      首个已知记录时间戳毫秒:firstTime, 末个已知记录时间戳毫秒:lastTime, 用户消息数:users, 助手消息数:replies,
      首条用户消息摘录:firstUser ? excerpt(safeText(firstUser.text)) : undefined,
      末条助手消息摘录:lastAssistant ? excerpt(safeText(lastAssistant.text)) : undefined,
      工具统计:[...tools.values()]
    };
  }

  function eventDetail(event, {summary, toolExcerpts, explicit}) {
    const fields = {事件:event.index + 1, 轮次:event.turn, 类别:event.kind, 时间戳毫秒:event.start ?? undefined};
    if (event.kind === "tool") {
      const pair = !summary && toolExcerpts && event.hasInput && event.hasOutput;
      return {...fields, 工具:safeText(event.title), 状态:event.status, 退出码:event.exitCode, 执行毫秒:event.executionMs ?? undefined,
        输入摘录:pair ? toolSample(event.input) : undefined, 输出摘录:pair ? toolSample(event.output) : undefined};
    }
    if (event.kind === "user" || event.kind === "assistant" || (explicit && event.kind !== "thought")) {
      const text = safeText([event.text,...(event.echoes || []).map(echo => echo.label + " · " + echo.text)].join("\n"));
      return summary ? {...fields, 正文摘录:excerpt(text, 1200)} : {...fields, 正文:text};
    }
    if (explicit) return {...fields, 说明:"思考记录仅含定位信息，已省略正文。"};
    return null;
  }

  function locate(ref, session) {
    if (!session?.trace || sessionKey(session) !== sessionKey(ref)) {
      throw Error("找不到引用的会话「" + ref.title + "」，请移除或重新选择。");
    }
    if (ref.kind === "session") return {group:null, event:null};
    const trace = session.trace;
    const event = ref.anchor ? resolveEvent(ref.anchor, trace.events) : null;
    const group = trace.groups.find(g => g.n === (ref.anchor ? event?.turn : ref.turn));
    if (ref.kind === "turn" && group) return {group, event:null};
    if (ref.kind === "event" && event && group) return {group, event};
    throw Error("「" + ref.title + "」中的引用「" + ref.label + "」已失效，请重新选择。");
  }

  function selections(refs, sessions) {
    const all = new Map();
    for (const ref of refs) {
      const source = sessionKey(ref);
      let s = all.get(source);
      if (!s) {
        const session = sessions.get(source) ?? sessions.get(ref.sessionId);
        s = {session, whole:false, turns:new Set(), events:new Set(), eventTurns:new Set()};
        all.set(source, s);
      }
      const {group, event} = locate(ref, s.session);
      if (ref.kind === "session") s.whole = true;
      else if (ref.kind === "turn") s.turns.add(group.n);
      else {
        s.eventTurns.add(event.turn);
        s.events.add(event);
      }
    }
    return all.values();
  }

  function render(plans, view, toolExcerpts) {
    const summary = view === "summary";
    const lines = [];
    let bytes = 0;
    function append(item) {
      const line = JSON.stringify(item);
      bytes += byteLength(line) + (lines.length ? 1 : 0);
      if (bytes <= byteLimit) lines.push(line);
      return bytes <= byteLimit;
    }
    for (const s of plans) {
      const {session} = s, trace = session.trace;
      const meta = {
        会话:safeText(session.title || trace.title || "当前会话"), Harness:harnessLabels[trace.source] ?? trace.source,
        会话ID:safeText(session.id), 子会话:session.slot ? safeText(session.slot) : undefined,
        分支:session.leaf ? safeText(session.leaf) : undefined,
        范围:s.whole ? "整个会话分支" : "指定轮次与事件",
        指定轮次:s.turns.size ? [...s.turns] : undefined, 指定事件:s.events.size ? [...s.events].map(e => e.index + 1) : undefined,
        内容:summary ? "逐轮摘要，显式选中的事件附定位和摘录" : "消息与工具明细",
        工具摘录:!summary && toolExcerpts ? "配对记录的输入和输出各最多 600 字符" : undefined
      };
      if (s.whole) {
        if (trace.runtime?.ms != null) meta.会话运行时间 = {毫秒:trace.runtime.ms, 估算:trace.runtime.estimated, 部分:trace.runtime.partial};
        if (trace.span != null) meta.会话记录跨度毫秒 = trace.span;
        if (trace.usage?.total != null) meta.会话Token总数 = trace.usage.total;
      }
      if (!append(meta)) break;
      for (const g of trace.groups) {
        const groupSelected = s.whole || s.turns.has(g.n);
        if (!groupSelected && !s.eventTurns.has(g.n)) continue;
        if (!append(groupSelected && summary ? turnSummary(g) : {轮次:g.n, 轮次状态:g.status})) break;
        if (summary && !s.eventTurns.has(g.n)) continue;
        for (const e of g.events) {
          const explicit = s.events.has(e);
          if (!(groupSelected && !summary) && !explicit) continue;
          const detail = eventDetail(e, {explicit, summary, toolExcerpts});
          if (detail && !append(detail)) break;
        }
        if (bytes > byteLimit) break;
      }
      if (bytes > byteLimit) break;
    }
    const oversize = bytes > byteLimit;
    return {body:oversize ? "" : lines.join("\n"), oversize, bytes, view};
  }

  function prepare({refs, sessions, view = "auto", toolExcerpts = false, reserveBytes = 4096}) {
    const plans = [...selections(refs, sessions)];
    if (view === "summary") return render(plans, "summary", toolExcerpts);
    const details = render(plans, "detail", toolExcerpts);
    if (view !== "auto" || details.bytes + reserveBytes <= byteLimit) return details;
    return render(plans, "summary", toolExcerpts);
  }

  // The model sees the catalogue first. Text stays local until it asks for a clip ID.
  class EvidenceTooLarge extends Error {}

  function evidence(options) {
    try {return buildEvidence(options);}
    catch(error) {
      if(!(error instanceof EvidenceTooLarge) || (options.view ?? "auto")!=="auto")throw error;
      const summary=buildEvidence({...options,view:"summary"});
      summary.body="长会话已使用逐轮摘要。\n"+summary.body;
      return summary;
    }
  }

  function buildEvidence({refs, sessions, view = "auto", toolExcerpts = false}) {
    const clips=[], catalogue=[];
    let total=0, sourceNumber=0;
    const clipLimit=12*1024;
    function pieces(text) {
      if(byteLength(text)<=clipLimit)return [text];
      const parts=[];
      for(let start=0;start<text.length;){
        let end=Math.min(text.length,start+3900);
        if(end<text.length && /[\uD800-\uDBFF]/.test(text[end-1]))--end;
        parts.push(text.slice(start,end));start=end;
      }
      return parts;
    }
    for(const s of selections(refs,sessions)){
      const {session}=s, trace=session.trace, prefix="R"+(++sourceNumber);
      const name=excerpt(safeText(session.title || trace.title || "当前会话"),110);
      const index=[], directory=[];
      let serial=0;
      function add(title,text,suffix) {
        const id=prefix+"."+suffix;
        total+=byteLength(text);
        if(total>16*1024*1024 || clips.length>=4096)throw new EvidenceTooLarge("所选证据超过本机读取预算，请切换逐轮摘要或选取较少轮次。");
        clips.push({id,title,text});
        return id;
      }
      for(const group of trace.groups){
        const whole=s.whole || s.turns.has(group.n);
        if(!whole && !s.eventTurns.has(group.n))continue;
        const summary=whole ? turnSummary(group) : null;
        if(summary?.首条用户消息摘录)directory.push(turnLabel(group.n)+" · "+excerpt(summary.首条用户消息摘录,90));
        let block="",from=null,to=null;
        const flush=()=>{
          if(!block)return;
          const title=turnLabel(group.n)+(from==null?" · 摘要":" · 事件 #"+from+(to!==from?"–#"+to:""));
          const id=add(title,block,++serial);
          index.push(id+" "+title);directory.push(id+" "+title);block="";from=to=null;
        };
        const append=(line,eventNo)=>{
          for(const part of pieces(JSON.stringify(line))){
            if(block && byteLength(block)+1+byteLength(part)>clipLimit)flush();
            if(eventNo!=null){from??=eventNo;to=eventNo;}
            block+=(block?"\n":"")+part;
          }
        };
        if(summary)append(summary,null);
        for(const event of group.events){
          const explicit=s.events.has(event);
          if(!explicit && (!whole || view==="summary"))continue;
          const detail=eventDetail(event,{explicit,summary:view==="summary",toolExcerpts});
          if(detail)append(detail,event.index+1);
        }
        flush();
      }
      const descriptor=[name,harnessLabels[trace.source] || trace.source,session.slot,session.leaf ? "分支 "+session.leaf : ""].filter(Boolean).join(" · ");
      const stats=s.whole ? {轮次:trace.groups.filter(g=>g.n>0).length,事件数:trace.events.length,
        记录跨度毫秒:trace.span,运行时间毫秒:trace.runtime?.ms,运行时间估算:trace.runtime?.estimated,
        运行时间部分:trace.runtime?.partial,总Tokens:trace.usage?.total} : null;
      const pages=[];
      let page="",size=0;
      for(const line of [descriptor,stats && JSON.stringify(stats),...directory].filter(Boolean)){
        for(const part of pieces(line)){
          const bytes=byteLength(part);
          if(page && size+1+bytes>clipLimit){pages.push(page);page="";size=0;}
          size+=bytes+(page?1:0);page+=(page?"\n":"")+part;
        }
      }
      if(page)pages.push(page);
      const ids=pages.map((text,i)=>add("资料目录 · "+name,text,"index"+(i+1)));
      catalogue.push([prefix+" "+descriptor+" · "+(s.whole?"当前会话分支":"所选轮次或事件"),
        "目录 "+ids.join(", "),...(index.length<=12?index:[index.length+" 个证据片段，请先读取目录定位。"])].join("\n"));
    }
    return {body:catalogue.join("\n\n"),clips,bytes:total,view:"tools",oversize:false};
  }

  return Object.freeze({makeRef, key, sessionKey, prepare, evidence, locate, byteLimit, byteLength});
})();
