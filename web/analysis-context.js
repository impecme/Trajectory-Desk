"use strict";

window.TjDAnalysisContext = (() => {
  const byteLimit = 256 * 1024;
  const encoder = new TextEncoder();
  const byteLength = text => encoder.encode(text).byteLength;
  const harnessLabels = {dsh:"DSH", claude:"Claude Code", codex:"Codex", pi:"Pi", antigravity:"Antigravity"};
  const eventLabels = {user:"用户消息", assistant:"助手回复", tool:"工具", thought:"思考", system:"上下文", compact:"压缩", agent:"子代理"};
  const turnLabel = n => n > 0 ? "第 " + n + " 轮" : "会话上下文";
  const clipLimit = 12 * 1024, localLimit = 16 * 1024 * 1024, maxClips = 4096;
  const fieldName = f => f.field === "input" ? "输入" : f.field === "text" ? "正文" : f.version ? "压缩后输出 " + f.version : "输出";
  const lineLabel = f => "第 " + f.line + (f.endLine > f.line ? "–" + f.endLine : "") + " 行";
  const isTool = event => event.kind === "tool" || event.directShell;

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
      .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/g, "〔私钥已遮盖〕")
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+./_~=-]+/gi, "〔凭据已遮盖〕")
      .replace(/\b((?:(?:proxy-)?authorization|(?:\w+[_-])?(?:api[_-]?key|token|password|secret)|accessToken|refreshToken|clientSecret|private[_-]?key|(?:set-)?cookie)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"',;}\]]+)/gi, "$1〔已遮盖〕")
      .replace(/(--(?:api[_-]?key|password|token|secret|access[_-]?token)[ \t]+)(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi, "$1〔已遮盖〕")
      .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]*/gi, "$1〔已遮盖〕")
      .replace(/\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{15,}|github_pat_[A-Za-z0-9_]+)\b/g, "〔凭据已遮盖〕")
      .replace(/[A-Za-z0-9+/_=-]{120,}/g, "〔长编码串已省略〕");
  }

  function excerpt(text, max = 180) {
    if (text.length <= max) return text;
    const sample = Array.from(text.slice(0, max * 2 + 1));
    return sample.length > max ? sample.slice(0, max).join("") + "…" : sample.join("");
  }

  function makeRef(session, kind, data, options = {}) {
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
      const result = {...ref, turn:data.turn, eventId:data.id, anchor:eventReference(data), label:"事件 #" + number + " · " + tag};
      if (options.selection || options.query) {
        const focus = findFocus(data,options);
        if (focus) result.focus = focus;
        else if (options.selection || !/^(?:事件\s*)?[#＃]\s*\d+$/.test(options.query.trim())) result.focusMissing = true;
      }
      return result;
    }
    throw Error("无法识别所选轨迹引用。");
  }

  // Sanitize before matching and slicing. A selected substring of a password
  // must never reintroduce the value into a ref, a preview or a model request.
  const secretKey = /^(?:(?:proxy-)?authorization|(?:x-)?api[_-]?key|.*[_-](?:token|secret|password|api[_-]?key)|accessToken|refreshToken|clientSecret|token|secret|password|cookie|set-cookie|private[_-]?key)$/i;
  const omittedKey = /^(?:b64_json|base64|image(?:s|_url)?|imageData|audio|attachments?|encrypted_content|reasoning|thinking)$/i;
  const omittedType = /^(?:image|image_url|input_image|audio|input_audio|document|file|attachment|encrypted_content|reasoning|thinking)$/i;
  const normalize = value => String(value ?? "").replace(/\r\n?/g,"\n");
  function fieldText(value, field) {
    function format(item,depth) {
      if (depth > 20) return "〔嵌套内容已省略〕";
      if (typeof item === "string") {
        if (/^\s*[\[{]/.test(item)) {
          try { return format(JSON.parse(item),depth+1); } catch { /* CLI output may start with '[' */ }
        }
        return safeText(item);
      }
      if (item == null || typeof item !== "object") return String(item ?? "null");
      if (omittedType.test(item.type)) return "〔附件或受保护内容已省略〕";
      if (Array.isArray(item)) {
        const lines = item.map((v,i) => i>0 && typeof item[i-1]==="string" && /^--/.test(item[i-1]) && secretKey.test(item[i-1].slice(2))
          ? "〔已遮盖〕" : format(v,depth+1));
        return lines.length ? lines.join("\n") : "[]";
      }
      const keys = Object.keys(item);
      if (!keys.length) return "{}";
      if (keys.length === 1 && field === "input" && /^(?:cmd|command|CommandLine)$/.test(keys[0])) return format(item[keys[0]],depth+1);
      if (/^(?:input_text|output_text|text)$/.test(item.type) && keys.every(k=>k==="type" || k==="text")) return format(item.text,depth+1);
      return keys.map(k => {
        const text = secretKey.test(k) ? "〔已遮盖〕" : omittedKey.test(k) ? "〔附件或受保护内容已省略〕" : format(item[k],depth+1);
        return safeText(k) + ": " + text;
      }).join("\n");
    }
    return normalize(format(value,0));
  }
  function toolFields(event) {
    const fields = [];
    if (event.hasInput) fields.push({field:"input",value:event.input});
    if (event.hasOutput) {
      if (event.versions?.length) {
        event.versions.forEach((v,version) => fields.push({field:"output",version,value:v.output}));
      } else fields.push({field:"output",version:0,value:event.output});
    }
    return fields;
  }
  function messageText(event) {
    return normalize(safeText([event.text,...(event.echoes || []).map(e => e.label + " · " + e.text)].join("\n")));
  }
  function lineAt(text,offset) {
    let line=1;
    for (let p=text.indexOf("\n");p>=0 && p<offset;p=text.indexOf("\n",p+1)) line++;
    return line;
  }
  function offsetOnLine(text,needle,line) {
    if (!Number.isSafeInteger(line) || line<1) return -1;
    let start=0;
    for (let n=1;n<line;n++) {
      start=text.indexOf("\n",start)+1;
      if (!start) return -1;
    }
    const pos=text.indexOf(needle,start);
    return pos>=0 && !text.slice(start,pos).includes("\n") ? pos : -1;
  }
  function findFocus(event, options = {}) {
    if (event.kind === "thought") return;
    const all = isTool(event) ? toolFields(event) : [{field:"text",text:messageText(event)}];
    const fields=all.filter(f=>(!options.field || options.field===f.field) &&
      (f.field!=="output" || !Number.isInteger(options.version) || options.version===f.version));
    const terms=new Set();
    for (const value of [options.selection,options.query]) {
      const term=normalize(value).trim();
      if (!term) continue;
      terms.add(term);
      // Detail panes show some commands as quoted JSON.
      if (term.includes("\\n") || term.includes('\\"')) {
        try { terms.add(JSON.parse('"'+term+'"')); } catch { /* Plain text. */ }
      }
    }
    for (let term of terms) {
      if (term.length > 1600) {
        const query = normalize(options.query).trim();
        term = query && term.toLocaleLowerCase().includes(query.toLocaleLowerCase()) ? query : term;
      }
      term = term.slice(0,1600).replace(/[\uD800-\uDBFF]$/,"");
      for (const f of fields) {
        f.text ??= fieldText(f.value,f.field);
        let pos = offsetOnLine(f.text,term,options.line);
        if (pos < 0 && options.line) pos=offsetOnLine(f.text.toLocaleLowerCase(),term.toLocaleLowerCase(),options.line);
        if (pos < 0) pos = f.text.indexOf(term);
        if (pos < 0) pos = f.text.toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
        if (pos < 0) continue;
        const needle = f.text.slice(pos,pos+term.length);
        if (needle.toLocaleLowerCase() !== term.toLocaleLowerCase() || /〔[^〕]*(?:遮盖|省略)〕/.test(needle)) continue;
        const line=lineAt(f.text,pos);
        return {field:f.field,version:f.version,needle,line,endLine:line+lineAt(needle,needle.length)-1};
      }
    }
  }
  const sameField = (a,b) => a?.field === b.field && (a.version ?? 0) === (b.version ?? 0);
  function matchWindow(text,focus) {
    if (!focus?.needle) return;
    const pos = offsetOnLine(text,focus.needle,focus.line);
    if (pos<0) return;
    const stop=pos+focus.needle.length;
    let left=pos,right=stop;
    for (let i=0;i<3;i++) {
      if (left>0) left=text.lastIndexOf("\n",left-1)+1;
      if (right<text.length) {
        const next=text.indexOf("\n",right);
        right=next<0 ? text.length : next+1;
      }
      if (i<2 && left>0) left--;
    }
    left=Math.max(left,pos-720);
    right=Math.min(right,stop+720);
    if (/[\uDC00-\uDFFF]/.test(text[left])) left--;
    if (/[\uD800-\uDBFF]/.test(text[right-1])) right++;
    if (right>stop && text[right-1]==="\n") right--;
    return {字段:fieldName(focus),命中行:lineLabel(focus),上下文起始行:lineAt(text,left),
      上下文:(left && text[left-1]!=="\n"?"…":"")+text.slice(left,right)+(right<text.length && text[right]!=="\n"?"…":"")};
  }

  function turnSummary(group) {
    const tools = new Map();
    let firstUser, task, lastAssistant, firstTime, lastTime, users = 0, replies = 0;
    for (const event of group.events) {
      for (const t of [event.start, event.end]) {
        if (!Number.isFinite(t)) continue;
        if (firstTime === undefined || t < firstTime) firstTime = t;
        if (lastTime === undefined || t > lastTime) lastTime = t;
      }
      if (event.kind === "user") { users++; firstUser ??= event; }
      if (event.promptTitle) task ??= event;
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
      任务摘录:task ? excerpt(safeText(task.codexGoal ? task.text : task.promptTitle)) : undefined,
      末条助手消息摘录:lastAssistant ? excerpt(safeText(lastAssistant.text)) : undefined,
      工具统计:[...tools.values()]
    };
  }

  function sourceInfo(s,index) {
    return {prefix:"R"+(index+1),ref:makeRef(s.session,"session"),events:{},clips:{},
      count:0,details:0,summaryTurns:0,fields:0,excerpts:0,excerptCuts:0,originals:0,partial:0,missing:0,
      matches:0,unmatched:0,sourceCuts:0,partialLabels:[],cutLabels:[],ranges:[],messageCuts:0};
  }
  // Keep stable anchors in the request snapshot, independently of viewer
  // renumbering and of any subsequent edits to the draft or the source list.
  function remember(info,event,focus) {
    const number=event.index+1;
    info.events[number] ??= [event.turn,eventReference(event)];
    if (focus) info.events[number][2]=focus;
  }
  function includeGroup(info,group,summary) {
    info.count+=group.events.length;
    if (group.events.length) info.ranges.push([group.events[0].index+1,group.events.at(-1).index+1]);
    if (summary && group.events.length) {
      info.summaryTurns++;
      remember(info,group.events[0]);
      remember(info,group.events.at(-1));
    }
  }
  function eventDetail(event, {summary, toolExcerpts, ref, info, matches}) {
    const fields = {事件:event.index + 1, 轮次:event.turn, 类别:event.kind, 时间戳毫秒:event.start ?? undefined};
    const focus=ref?.focus;
    if (event.kind==="thought") {
      if (!ref) return null;
      fields.说明="思考记录仅含定位信息，已省略正文。";
    } else if (isTool(event)) {
      const parts=toolFields(event);
      info.fields+=parts.length;
      Object.assign(fields,{工具:safeText(event.title),状态:event.status,退出码:event.exitCode,执行毫秒:event.executionMs ?? undefined});
      if (!event.hasInput || !event.hasOutput) {
        info.missing++;
        fields.缺失=!event.hasInput && !event.hasOutput ? "无输入和输出" : !event.hasInput ? "无输入" : "无输出";
      }
      for (const part of parts) {
        const showSample=!summary && toolExcerpts && !part.version;
        const matched=sameField(focus,part);
        if (!showSample && !matched) continue;
        const text=fieldText(part.value,part.field);
        if (showSample) {
          const sample=excerpt(text,600);
          fields[fieldName(part)+"摘录"]=sample;
          info.excerpts++;
          if (sample!==text) {
            info.excerptCuts++;
            if (info.cutLabels.length<8) info.cutLabels.push("#"+fields.事件+" "+fieldName(part));
          }
        }
        if (matched) fields.命中=matchWindow(text,focus);
      }
    } else if (event.kind==="user" || event.kind==="assistant" || event.codexGoal || event.origin==="agent_message" || ref) {
      const text=messageText(event);
      if (event.taskSource) fields.任务来源=safeText(event.taskSource);
      if (summary) {
        fields.正文摘录=excerpt(text,1200);
        if (fields.正文摘录!==text) info.messageCuts++;
      }
      else fields.正文=text;
      if (focus?.field==="text") fields.命中=matchWindow(text,focus);
    } else return null;
    if (ref?.focusMissing || (focus && !fields.命中)) {
      fields.定位提示="未能在可分享的正文中复核选区或搜索词，可能已脱敏或来源已变化。";
      info.unmatched++;
    }
    if (fields.命中) {
      info.matches++;
      matches.push({source:info.prefix,number:fields.事件,...fields.命中});
    }
    if (event.lines?.some(r=>r.v?.truncated_fields?.length)) {
      fields.原始字段有截断=true;
      info.sourceCuts++;
    }
    if (ref || fields.命中) {
      const rows=event.lines?.map(r=>r.n).filter(Number.isSafeInteger);
      if (rows?.length) fields.JSONL行=rows.slice(0,20);
    }
    remember(info,event,fields.命中 ? focus : undefined);
    info.details++;
    // Put the hit before a long message so it cannot get split between
    // unrelated continuation clips, even if the message fills many pages.
    return fields.命中 ? {事件:fields.事件,轮次:fields.轮次,命中:fields.命中,...fields} : fields;
  }

  function locate(ref, session, groups) {
    if (!session?.trace || sessionKey(session) !== sessionKey(ref)) {
      throw Error("找不到引用的会话「" + ref.title + "」，请移除或重新选择。");
    }
    if (ref.kind === "session") return {group:null, event:null};
    const trace = session.trace;
    const fast=ref.eventId && trace.ids?.get(ref.eventId);
    const same=fast && ref.anchor && ["kind","callId","ordinalAnchor","recordAnchor","anchor"].every(k=>ref.anchor[k]===fast[k]);
    const event=same ? fast : ref.anchor ? resolveEvent(ref.anchor,trace.events) : null;
    const n=ref.anchor ? event?.turn : ref.turn;
    const group=groups ? groups.get(n) : trace.groups.find(g=>g.n===n);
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
        s = {session, groups:new Map(session?.trace?.groups.map(g=>[g.n,g])),whole:false,turns:new Set(),events:new Map(),eventTurns:new Set()};
        all.set(source, s);
      }
      const {group, event} = locate(ref,s.session,s.groups);
      if (ref.kind === "session") s.whole = true;
      else if (ref.kind === "turn") s.turns.add(group.n);
      else {
        s.eventTurns.add(event.turn);
        if (ref.focus || !s.events.has(event)) s.events.set(event,ref);
      }
    }
    return all.values();
  }

  function render(plans, view, toolExcerpts) {
    const summary = view === "summary";
    const matches=[], sources=[];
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
      const info=sourceInfo(s,sources.length);
      sources.push(info);
      const meta = {
        来源:info.prefix, 会话:safeText(session.title || trace.title || "当前会话"), Harness:harnessLabels[trace.source] ?? trace.source,
        会话ID:safeText(session.id), 子会话:session.slot ? safeText(session.slot) : undefined,
        分支:session.leaf ? safeText(session.leaf) : undefined,
        范围:s.whole ? "整个会话分支" : "指定轮次与事件",
        指定轮次:s.turns.size ? [...s.turns] : undefined, 指定事件:s.events.size ? [...s.events.keys()].map(e => e.index + 1) : undefined,
        内容:summary ? "逐轮摘要，显式选中的事件附定位和摘录" : "消息与工具明细",
        工具摘录:!summary && toolExcerpts ? "输入和输出各最多 600 字符，选区及搜索命中另附上下文" : undefined
      };
      if (s.whole) {
        if (trace.runtime?.ms != null) meta.会话运行时间 = {毫秒:trace.runtime.ms, 估算:trace.runtime.estimated, 部分:trace.runtime.partial};
        if (trace.span != null) meta.会话记录跨度毫秒 = trace.span;
        if (trace.usage?.total != null) meta[trace.tokenPartial?"已知Tokens":"会话Token总数"] = trace.usage.total;
        if (trace.tokenNodes?.length>1) meta.各线程Tokens=trace.tokenNodes.map(n=>({线程:n.id,Tokens:n.usage?.total,缺失原因:n.reason || undefined}));
      }
      if (!append(meta)) break;
      for (const g of trace.groups) {
        const groupSelected = s.whole || s.turns.has(g.n);
        if (!groupSelected && !s.eventTurns.has(g.n)) continue;
        if (groupSelected) includeGroup(info,g,summary);
        if (!append(groupSelected && summary ? turnSummary(g) : {轮次:g.n, 轮次状态:g.status})) break;
        if (summary && !s.eventTurns.has(g.n)) continue;
        for (const e of g.events) {
          const ref=s.events.get(e);
          if (!(groupSelected && !summary) && !ref) continue;
          if (!groupSelected) info.count++;
          const detail = eventDetail(e, {ref,summary,toolExcerpts,info,matches});
          if (detail && !append(detail)) break;
        }
        if (bytes > byteLimit) break;
      }
      if (bytes > byteLimit) break;
    }
    const oversize = bytes > byteLimit;
    return {body:oversize ? "" : lines.join("\n"),oversize,bytes,view,matches,proof:{sources,delivery:"inline",view}};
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

  // Preserve newlines and UTF-16 pairs. Only a line larger than a clip
  // needs several parts. Concatenating the available parts restores the text.
  function* pieces(text) {
    let start=0,line=1,part=0;
    do {
      let end=Math.min(text.length,start+clipLimit);
      if (byteLength(text.slice(start,end))>clipLimit) {
        let low=start+Math.floor(clipLimit/3),high=end;
        while (high-low>1) {
          const middle=(high+low)>>1;
          if (byteLength(text.slice(start,middle))>clipLimit) high=middle;
          else low=middle;
        }
        end=low;
      }
      if (end<text.length) {
        const boundary=start+text.slice(start,end).lastIndexOf("\n");
        if (boundary>=start) end=boundary+1;
        if (/[\uD800-\uDBFF]/.test(text[end-1])) end--;
      }
      const body=text.slice(start,end),newlines=lineAt(body,body.length)-1;
      const endLine=line+newlines-(body.endsWith("\n") ? 1 : 0);
      yield {text:body,line,endLine,part:++part};
      line+=newlines;
      start=end;
    } while (start<text.length);
  }

  function buildEvidence({refs, sessions, view = "auto", toolExcerpts = false}) {
    const clips=[],matches=[],catalogue=[],sources=[],plans=[];
    const priority=[],additional=[];
    let total=0,directoryBytes=0;
    function add(info,id,title,text,target) {
      const bytes=byteLength(text);
      total+=bytes;
      if (total>localLimit || clips.length>=maxClips) throw new EvidenceTooLarge("所选证据超过本机读取预算，请切换逐轮摘要或选取较少轮次。");
      clips.push({id,title,text});
      info.clips[id]={bytes,...target};
    }
    function describe(plan,line) {
      directoryBytes+=byteLength(line)+1;
      plan.directory.push(line);
    }
    function addPart(plan,title,text,target,important=false) {
      const id=plan.info.prefix+"."+(++plan.serial);
      add(plan.info,id,title,text,target);
      const entry=id+" "+title;
      plan.index.push(entry);
      if (important) plan.highlights.push(entry);
      describe(plan,entry);
    }
    // Allocate the selected messages, turn summaries and hits first. Extra
    // tool text is optional and must never force an entire chat into summary.
    for (const s of selections(refs,sessions)) {
      const {session}=s,trace=session.trace;
      const info=sourceInfo(s,sources.length),name=excerpt(info.ref.title,110);
      sources.push(info);
      const descriptor=[name,harnessLabels[trace.source] || trace.source,session.slot,session.leaf ? "分支 "+session.leaf : ""]
        .filter(Boolean).map(v=>excerpt(safeText(v),120)).join(" · ");
      const plan={info,serial:0,directory:[],index:[],highlights:[],name,descriptor,whole:s.whole};
      plans.push(plan);
      describe(plan,descriptor);
      if (s.whole) describe(plan,JSON.stringify({轮次:trace.groups.filter(g=>g.n>0).length,事件数:trace.events.length,
        记录跨度毫秒:trace.span,运行时间毫秒:trace.runtime?.ms,运行时间估算:trace.runtime?.estimated,
        运行时间部分:trace.runtime?.partial,[trace.tokenPartial?"已知Tokens":"总Tokens"]:trace.usage?.total,
        含子代理:trace.tokenNodes?.length>1 || undefined}));
      for (const group of trace.groups) {
        const whole=s.whole || s.turns.has(group.n);
        if (!whole && !s.eventTurns.has(group.n)) continue;
        if (whole) includeGroup(info,group,view==="summary");
        const summary=whole ? turnSummary(group) : null;
        const topic=summary?.任务摘录 || summary?.首条用户消息摘录;
        if (topic) describe(plan,turnLabel(group.n)+" · "+excerpt(topic,90));
        let block="",bytes=0,numbers=[],important=false,hit;
        const flush=()=>{
          if (!block) return;
          const from=numbers[0],to=numbers.at(-1);
          const title=turnLabel(group.n)+(from==null?" · 摘要":" · 事件 #"+from+(to!==from?"–#"+to:""))+
            (hit?" · 命中上下文 · "+hit.字段+" "+hit.命中行:"");
          const target=numbers.length ? {numbers} : {turn:group.n,anchor:eventReference(group.events[0])};
          addPart(plan,title,block,target,important);
          block="";bytes=0;numbers=[];important=false;hit=null;
        };
        const append=(line,eventNo,explicit)=>{
          if (line.命中) flush();
          for (const {text} of pieces(JSON.stringify(line))) {
            const size=byteLength(text);
            if (block && bytes+1+size>clipLimit) flush();
            if (eventNo!=null) numbers.push(eventNo);
            if (explicit) important=true;
            if (line.命中 && text.includes('"命中":')) hit=line.命中;
            bytes+=size+(block?1:0);
            block+=(block?"\n":"")+text;
          }
          if (line.命中) flush();
        };
        if (summary) append(summary,null,false);
        for (const event of group.events) {
          const ref=s.events.get(event);
          if (!ref && (!whole || view==="summary")) continue;
          if (!whole) info.count++;
          const detail=eventDetail(event,{ref,summary:view==="summary",toolExcerpts,info,matches});
          if (detail) append(detail,event.index+1,Boolean(ref));
          if (isTool(event) && (ref || toolExcerpts)) {
            for (const field of toolFields(event)) (ref ? priority : additional).push({plan,event,field,ref});
          }
        }
        flush();
      }
    }

    // Leave room for directory pages (including their line breaks). A single
    // large return must not crowd out a different explicitly selected input.
    function room() {
      const pages=plans.length+Math.ceil(directoryBytes/(clipLimit-2048));
      return Math.min(localLimit-total-directoryBytes,(maxClips-clips.length-pages)*clipLimit);
    }
    function addOriginal({plan,event,field,ref},limit) {
      if (room()<=256 || limit<=256) return;
      const {info}=plan,number=event.index+1;
      const text=fieldText(field.value,field.field);
      const hit=ref?.focus;
      const hitOffset=sameField(hit,field) && hit.needle ? offsetOnLine(text,hit.needle,hit.line) : -1;
      let count=0,complete=true,offset=0;
      for (const section of pieces(text)) {
        const {line,endLine,part}=section;
        const focus={field:field.field,version:field.version,line,endLine};
        const end=offset+section.text.length;
        const match=hitOffset>=offset && hitOffset<end;
        offset=end;
        const title="事件 #"+number+" · "+fieldName(field)+" · "+lineLabel(section)+(part>1?" · 分段 "+part:"")+
          (match?" · 命中":"")+(!complete?" · 前文有省略":"");
        const cost=byteLength(section.text)+byteLength(title)+64;
        const reserve=hitOffset>=end ? clipLimit+256 : 0;
        if (cost+reserve>Math.min(room(),limit)) {
          complete=false;
          if (reserve) continue;
          break;
        }
        limit-=cost;
        addPart(plan,title,section.text,{numbers:[number],focus:match?hit:focus},Boolean(ref && (match || part===1)));
        count++;
      }
      if (complete) info.originals++;
      else if (count) {
        info.partial++;
        if (info.partialLabels.length<12) info.partialLabels.push("#"+number+" "+fieldName(field));
      }
    }
    priority.sort((a,b)=>Number(sameField(b.ref.focus,b.field))-Number(sameField(a.ref.focus,a.field)));
    priority.forEach((entry,i)=>{
      const reserve=(priority.length-i-1)*(clipLimit+256);
      addOriginal(entry,Math.max(clipLimit+256,room()-reserve));
    });
    for (const entry of additional) {
      if (room()<=256) break;
      addOriginal(entry,room());
    }
    for (const plan of plans) {
      const {info,name,descriptor,whole,index,highlights,directory}=plan;
      const ids=[];
      for (const {text,part} of pieces(directory.join("\n"))) {
        const id=info.prefix+".index"+part;
        ids.push(id);
        add(info,id,"资料目录 · "+name,text,{directory:true});
      }
      const originals=info.originals+info.partial;
      const note=info.fields ? "脱敏工具原文 "+info.originals+"/"+info.fields+" 项完整可读"+
        (info.partial?"，"+info.partial+" 项部分可读（"+info.partialLabels.join("、")+(info.partial>12?"等":"")+"）":"")+
        (originals<info.fields?"，其余受引用设置或本机容量限制。可单独引用事件。":"") : "";
      const entries=index.length<=12 ? index : [...highlights.slice(0,12),index.length+" 个证据片段，请按目录中的事件号、字段、行号选择片段。"];
      catalogue.push([info.prefix+" "+descriptor+" · "+(whole?"当前会话分支":"所选轮次或事件"),
        "目录 "+ids.join(", "),note,...entries].filter(Boolean).join("\n"));
    }
    return {body:catalogue.join("\n\n"),clips,bytes:total,view:"tools",oversize:false,matches,
      proof:{sources,delivery:"tools",view:view==="summary"?"summary":"detail",clips:clips.length,bytes:total}};
  }

  function coverage(proof) {
    return proof.sources.map(s=>{
      const scope=[s.prefix,excerpt(s.ref.title,42),s.ref.slot,s.ref.leaf && "分支 "+s.ref.leaf].filter(Boolean).join(" · ");
      const counts=["所选 "+s.count+" 个事件，含 "+s.details+" 条明细"];
      if (s.summaryTurns) counts.push(s.summaryTurns+" 轮摘要");
      if (s.matches) counts.push(s.matches+" 处命中上下文");
      if (s.unmatched) counts.push(s.unmatched+" 处选区或搜索词无法复核");
      if (s.messageCuts) counts.push(s.messageCuts+" 条消息仅提供正文摘录");
      if (s.excerpts) counts.push(s.excerpts+" 项工具摘录，其中 "+s.excerptCuts+" 项截短"+
        (s.cutLabels?.length?"（"+s.cutLabels.join("、")+(s.excerptCuts>8?"等":"")+"）":""));
      if (s.fields && proof.delivery==="tools") {
        counts.push("工具原文共 "+s.fields+" 项，完整 "+s.originals+"，部分 "+s.partial+"，未提供 "+(s.fields-s.originals-s.partial));
        if (s.partialLabels?.length) counts.push("部分可读："+s.partialLabels.join("、")+(s.partial>12?"等":""));
      }
      if (s.missing) counts.push(s.missing+" 条工具记录缺少输入或输出");
      if (s.sourceCuts) counts.push(s.sourceCuts+" 条记录在来源中已截短");
      return scope+"\n"+counts.join(" · ");
    });
  }

  // Never turn arbitrary model text into a URL or fall back to a current
  // event number. Resolve only IDs and anchors from this exact question.
  function* citations(text) {
    const pattern=/(?<![A-Za-z0-9_./#＃])(?:(R[1-9]\d*)(?:\.(index[1-9]\d*|[1-9]\d*))?(?:[ \t]*[·:：]?[ \t]*(?:事件[ \t]*)?[#＃][ \t]*([1-9]\d*))?|[#＃][ \t]*([1-9]\d*))(?![A-Za-z0-9_#＃]|\.\w)/g;
    for (const match of text.matchAll(pattern)) {
      const [,source,part,qualified,bare]=match;
      if (!part && !qualified && !bare) continue;
      const number=qualified || bare;
      const id=part && source+"."+part;
      yield {index:match.index,text:match[0],source,id,number,key:(id || source || "")+(number?"#"+number:"")};
    }
  }
  function destination(proof,{source,id,number}) {
    const candidates=proof.sources.filter(s=>source ? s.prefix===source : Object.hasOwn(s.events,number) ||
      s.ranges?.some(([a,b])=>number>=a && number<=b));
    if (candidates.length!==1) return;
    const s=candidates[0],clip=id && s.clips[id];
    if (id && (!clip || (number && !clip.numbers?.includes(Number(number))))) return;
    const n=number || clip?.numbers?.[0];
    if (n) {
      const event=s.events[n];
      if (!event) return;
      const [turn,anchor,hit]=event,focus=clip?.focus || hit;
      return {...s.ref,kind:"event",turn,anchor,focus,label:"事件 #"+n+(focus?" · "+fieldName(focus)+" "+lineLabel(focus):"")};
    }
    if (clip?.directory) return s.ref;
    if (clip?.anchor) return {...s.ref,kind:"turn",turn:clip.turn,anchor:clip.anchor,label:turnLabel(clip.turn)};
  }
  // Persist only actual answer/read destinations. Full text stays out of
  // chat history. Desktop requests temporarily keep the compact anchor map
  // until the answer arrives (including after a restart).
  function receipt(proof,answer,result) {
    if (!proof?.sources?.length) return;
    const targets={};
    function link(cite) {
      if (Object.hasOwn(targets,cite.key)) return;
      const ref=destination(proof,cite);
      if (ref) targets[cite.key]=ref;
    }
    for (const cite of citations(answer)) link(cite);
    const report={delivery:proof.delivery,coverage:coverage(proof),targets};
    if (proof.delivery==="tools") {
      report.clips=proof.clips;
      if (!result) report.delivery="desktop";
      else {
        const reads=new Set(result.reads || []),limited=new Set(result.limitedReads || []);
        report.readBytes=0;report.directories=0;
        for (const s of proof.sources) for (const [id,clip] of Object.entries(s.clips)) {
          if (reads.has(id)) {
            report.readBytes+=clip.bytes;
            if (clip.directory) report.directories++;
          }
          if (reads.has(id) || limited.has(id)) link({key:id,source:s.prefix,id});
        }
        report.unrequested=Math.max(0,proof.clips-reads.size-limited.size);
      }
    }
    return report;
  }

  return Object.freeze({makeRef,key,sessionKey,prepare,evidence,locate,byteLimit,byteLength,coverage,citations,receipt,
    fieldText,safeText,findFocus,messageText,matchWindow});
})();
