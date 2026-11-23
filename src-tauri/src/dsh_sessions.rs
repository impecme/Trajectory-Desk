use crate::harness::{HarnessChat, HarnessLog, HarnessThread, ProvidedLog};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env, fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

type Result<T> = std::result::Result<T, String>;

fn home() -> Option<PathBuf> {
    env::var_os("DSH_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join(".dsh")))
}

fn directories(path: &Path) -> Result<Vec<PathBuf>> {
    let listed = match fs::read_dir(path) {
        Ok(it) => it,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    let mut dirs = Vec::new();
    for entry in listed {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            dirs.push(entry.path());
        }
    }
    dirs.sort();
    Ok(dirs)
}

fn generation(name: &str) -> Option<(u64, bool)> {
    let bare = name
        .strip_suffix(".zstd")
        .or_else(|| name.strip_suffix(".zst"))
        .unwrap_or(name);
    let stem = bare.strip_suffix(".jsonl")?;
    let version = if stem == "session" {
        0
    } else {
        stem.strip_prefix("session.v")?.parse().ok()?
    };
    Some((version, bare == name))
}

fn files(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map_err(|e| e.to_string())?.is_file() {
            if let Some(rank) = generation(&entry.file_name().to_string_lossy()) {
                paths.push((rank, entry.path()));
            }
        }
    }
    paths.sort_by(|a, b| b.cmp(a));
    Ok(paths.into_iter().map(|(_, p)| p).collect())
}

fn open_log(path: &Path) -> Result<Box<dyn BufRead>> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    if path.extension().is_some_and(|x| x == "zstd" || x == "zst") {
        Ok(Box::new(BufReader::new(
            zstd::stream::read::Decoder::new(file).map_err(|e| e.to_string())?,
        )))
    } else {
        Ok(Box::new(BufReader::new(file)))
    }
}

fn read_text(path: &Path) -> Result<String> {
    let mut text = String::new();
    open_log(path)?
        .read_to_string(&mut text)
        .map_err(|e| format!("读取 DSH 日志失败 · {e}"))?;
    Ok(text)
}

fn header(line: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(line.trim_start_matches('\u{feff}').trim()).ok()?;
    (v["type"] == "session"
        && v["id"].as_str().is_some()
        && (v.get("createdAt").is_some()
            || v.get("isSeeded").is_some()
            || v.get("delegationDepth").is_some()))
    .then_some(v)
}

struct Session {
    path: PathBuf,
    generations: Vec<PathBuf>,
    meta: Value,
    folder_parent: Option<String>,
}

impl Session {
    fn id(&self) -> &str {
        self.meta["id"].as_str().unwrap()
    }
    fn parent_agent(&self) -> Option<&str> {
        if self.meta["origin"] == "subagent" {
            self.meta["parentSession"]
                .as_str()
                .or(self.folder_parent.as_deref())
        } else {
            self.folder_parent.as_deref()
        }
    }

    fn title(&self, home: &Path) -> String {
        // DSH's session projection already holds the latest title. Resolve by the
        // physical directory on disk; session IDs inside imported files are untrusted.
        if let Some(folder) = self.path.parent().and_then(Path::file_name) {
            let mut cache = folder.to_os_string();
            cache.push(".json");
            let file = home.join("storages/session_projcache/sessions").join(cache);
            if let Some(rec) = fs::File::open(file)
                .ok()
                .and_then(|f| serde_json::from_reader::<_, Value>(BufReader::new(f)).ok())
            {
                if let Some(title) = rec
                    .pointer("/record/rows/title/val")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    return title.to_owned();
                }
            }
        }
        let mut title = None;
        let mut prompt = None;
        if let Ok(reader) = open_log(&self.path) {
            for line in reader.lines().map_while(|r| r.ok()) {
                if !line.contains("session/title")
                    && (prompt.is_some() || !line.contains("user/message"))
                {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if v["type"] == "session/title" {
                    if let Some(t) = v
                        .pointer("/data/title")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                    {
                        title = Some(t.to_owned());
                    }
                } else if v["type"] == "user/message" && prompt.is_none() {
                    let m = v.pointer("/data/message").unwrap_or(&v["data"]);
                    if m.pointer("/source/kind")
                        .and_then(Value::as_str)
                        .is_some_and(|k| !matches!(k, "user" | "human"))
                    {
                        continue;
                    }
                    let content = &m["content"];
                    let text = content
                        .as_str()
                        .or_else(|| content.as_array()?.iter().find_map(|b| b["text"].as_str()));
                    prompt = text
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| s.trim().chars().take(110).collect());
                }
            }
        }
        title.or(prompt).unwrap_or_else(|| self.id().to_owned())
    }
}

fn sessions(home: &Path) -> Result<Vec<Session>> {
    let mut paths = Vec::new();
    for project in directories(&home.join("sessions"))? {
        for dir in directories(&project)? {
            paths.push((dir, None::<String>));
        }
    }
    let mut result = Vec::new();
    while let Some((dir, folder_parent)) = paths.pop() {
        let generations = files(&dir)?;
        let Some(path) = generations.first() else {
            continue;
        };
        let mut line = String::new();
        open_log(path)?
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        let Some(meta) = header(&line) else { continue };
        for child in directories(&dir.join("subagents"))? {
            paths.push((child, meta["id"].as_str().map(String::from)));
        }
        result.push(Session {
            path: path.to_owned(),
            generations,
            meta,
            folder_parent,
        });
    }
    Ok(result)
}

pub(crate) fn list() -> Result<Vec<HarnessThread>> {
    let Some(home) = home() else {
        return Ok(vec![]);
    };
    let mut threads = Vec::new();
    for session in sessions(&home)? {
        if session.parent_agent().is_some() || session.meta["origin"] == "subagent" {
            continue;
        }
        let updated = fs::metadata(&session.path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
        threads.push(HarnessThread {
            id: session.id().into(),
            title: session.title(&home),
            project: session.meta["cwd"].as_str().unwrap_or("无项目").into(),
            updated_at: updated
                .map(|t| t.as_millis() as i64)
                .unwrap_or_else(|| session.meta["createdAt"].as_i64().unwrap_or_default()),
            archived: false,
        });
    }
    threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
    Ok(threads)
}

pub(crate) fn read(id: &str) -> Result<HarnessChat> {
    let home = home().ok_or("找不到本机 DSH 数据目录。")?;
    read_at(&home, id)
}

fn read_at(home: &Path, id: &str) -> Result<HarnessChat> {
    let catalog = sessions(home)?;
    let mut roots = catalog
        .iter()
        .filter(|s| s.id() == id && s.parent_agent().is_none());
    let root = roots.next().ok_or("找不到所选的 DSH 对话。")?;
    if roots.next().is_some() {
        return Err("DSH 目录包含多个相同 ID 的主会话。".into());
    }
    let mut children: HashMap<&str, Vec<&Session>> = HashMap::new();
    for s in &catalog {
        if let Some(parent) = s.parent_agent() {
            children.entry(parent).or_default().push(s);
        }
    }
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut stack = vec![(root, String::new(), None::<String>)];
    while let Some((s, dir, child)) = stack.pop() {
        if !seen.insert(s.id()) {
            return Err("DSH 子会话目录存在循环或重复 ID。".into());
        }
        let filename = s.path.file_name().unwrap().to_string_lossy();
        let filename = filename
            .strip_suffix(".zstd")
            .or_else(|| filename.strip_suffix(".zst"))
            .unwrap_or(&filename);
        // The local picker and dropped files share the same completion step, so a
        // missing ancestor can be supplied from another machine in either flow.
        let text = read_text(&s.path)?;
        entries.push(HarnessLog {
            name: format!("{dir}{filename}"),
            text,
            label: child.clone().unwrap_or_else(|| "主会话".into()),
            child,
        });
        if let Some(list) = children.get(s.id()) {
            for kid in list.iter().rev() {
                let safe = kid
                    .path
                    .parent()
                    .and_then(Path::file_name)
                    .and_then(|n| n.to_str())
                    .ok_or("DSH 子会话目录名称无效。")?;
                stack.push((
                    kid,
                    format!("{dir}subagents/{safe}/"),
                    Some(kid.id().to_owned()),
                ));
            }
        }
    }
    Ok(HarnessChat {
        name: format!("{id}.jsonl"),
        title: root.title(home),
        entries,
    })
}

#[derive(Clone)]
struct Event<'a> {
    first: u64,
    end: u64,
    inherited: bool,
    line: &'a str,
}

fn event(line: &str) -> Result<Event<'_>> {
    let row: Value = serde_json::from_str(line).map_err(|_| "DSH 分支的事件记录不完整。")?;
    let (first, count) = match row["type"].as_str() {
        Some("text-chunks" | "reasoning-chunks" | "tool-call-chunks") => {
            let count = row["data"]["texts"]
                .as_array()
                .or_else(|| row["data"]["args"].as_array())
                .filter(|v| !v.is_empty())
                .ok_or("DSH 分支的合并事件无效。")?
                .len() as u64;
            (row["seq0"].as_u64(), count)
        }
        _ => (row["seq"].as_u64(), 1),
    };
    let first = first.ok_or("DSH 分支缺少事件序号。")?;
    Ok(Event {
        first,
        end: first.checked_add(count).ok_or("DSH 事件序号溢出。")?,
        inherited: row["type"] == "session/end-seed" && row["data"]["inherited"] == true,
        line,
    })
}

// Released v0/v1 logs can pack a run of several logical chunks into one row.
// A fork can end in the middle of that run.
fn event_slice(e: &Event, begin: u64, end: u64) -> Result<String> {
    if begin == e.first && end == e.end {
        return Ok(e.line.into());
    }
    let mut row: Value = serde_json::from_str(e.line).map_err(|e| e.to_string())?;
    let a = (begin - e.first) as usize;
    let b = (end - e.first) as usize;
    let key = if row["type"] == "tool-call-chunks" {
        "args"
    } else {
        "texts"
    };
    let payload = row["data"][key]
        .as_array()
        .ok_or("DSH 合并事件缺少内容。")?;
    let delta = row["data"]["dt"]
        .as_array()
        .filter(|d| d.len() + 1 == payload.len())
        .ok_or("DSH 合并事件的时间间隔无效。")?;
    let time = delta[..a].iter().try_fold(
        row["time0"].as_u64().ok_or("DSH 合并事件缺少时间。")?,
        |sum, d| {
            sum.checked_add(d.as_u64().ok_or("DSH 时间间隔无效。")?)
                .ok_or("DSH 事件时间溢出。")
        },
    )?;
    let content = payload[a..b].to_owned();
    let intervals = delta[a..b - 1].to_owned();
    row["data"][key] = Value::Array(content);
    row["data"]["dt"] = Value::Array(intervals);
    row["seq0"] = Value::from(begin);
    row["time0"] = Value::from(time);
    Ok(row.to_string())
}

fn split(text: &str) -> Option<(&str, &str, Value)> {
    let mut pos = 0;
    for line in text.split_inclusive('\n') {
        pos += line.len();
        if !line.trim_start_matches('\u{feff}').trim().is_empty() {
            return Some((&text[..pos], &text[pos..], header(line)?));
        }
    }
    None
}

fn body(text: &str) -> Result<Vec<Event<'_>>> {
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .map(event)
        .collect()
}

fn missing(detail: impl std::fmt::Display) -> String {
    format!("MISSING_HISTORY|{detail}")
}

fn complete_at(
    text: String,
    provided: &[ProvidedLog],
    home: Option<&Path>,
    visiting: &mut HashSet<String>,
) -> Result<String> {
    let Some((head, tail, meta)) = split(&text) else {
        return Ok(text);
    };
    let Some(parent) = meta["parentSession"].as_str() else {
        return Ok(text);
    };
    if meta["origin"] == "subagent" || !(meta["isSeeded"] == true || meta["seedLength"].is_u64()) {
        return Ok(text);
    }
    let version = meta["version"].as_u64();
    let events = body(tail)?;
    let cut = meta["seedLength"]
        .as_u64()
        .or_else(|| events.iter().rev().find(|e| e.inherited).map(|e| e.first))
        .ok_or("缺少 DSH 分叉边界。请重新导入这条分支的完整原始日志。")?;
    let mut next = 0;
    let mut gaps = Vec::new();
    for e in &events {
        if e.first < next {
            return Err("DSH 分支中的事件序号发生重叠。".into());
        }
        if e.first > next {
            if e.first > cut {
                return Err("DSH 分叉后的记录有缺口。请重新导入这条分支的完整原始日志。".into());
            }
            gaps.push((next, e.first));
        }
        next = e.end;
    }
    if next < cut {
        return Err("DSH 文件在分叉位置之前被截断。请重新导入这条分支的完整原始日志。".into());
    }
    if gaps.is_empty() {
        return Ok(text);
    }
    let id = meta["id"].as_str().unwrap();
    if !visiting.insert(id.to_owned()) || visiting.contains(parent) {
        return Err("DSH 对话之间的父引用存在循环。".into());
    }
    let parent_prefix = parent_prefix(
        parent,
        version,
        &gaps,
        (&events, cut),
        provided,
        home,
        visiting,
    );
    visiting.remove(id);
    let prefix = parent_prefix?;
    let mut out = head.to_owned();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    for e in &events {
        if let Some(lines) = prefix.get(&e.first) {
            out.push_str(lines);
        }
        out.push_str(e.line);
        out.push('\n');
    }
    Ok(out)
}

// DSH v2→v3 derives upgraded system-message IDs from the session ID and source
// coordinates. The same inherited message therefore has different IDs after migration.
fn comparable(row: &Event, start: u64, end: u64) -> Result<Value> {
    let mut v: Value =
        serde_json::from_str(&event_slice(row, start, end)?).map_err(|e| e.to_string())?;
    if v["type"] == "system/message" {
        if let Some(id) = v.pointer_mut("/data/message/id") {
            if id
                .as_str()
                .and_then(|s| s.strip_prefix("v2-to-v3-system-"))
                .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                *id = Value::Null;
            }
        }
    }
    if end - start == 1 && v.get("seq0").is_some() {
        let d = &v["data"];
        let mut chunk = serde_json::json!({"index":d["index"]});
        match v["type"].as_str() {
            Some("text-chunks" | "reasoning-chunks") => {
                chunk["type"] = if v["type"] == "text-chunks" {
                    "text-delta".into()
                } else {
                    "reasoning-delta".into()
                };
                chunk["text"] = d["texts"][0].clone();
            }
            Some("tool-call-chunks") => {
                chunk["type"] = "tool-call-delta".into();
                chunk["id"] = d["id"].clone();
                if let Some(name) = d.get("name") {
                    chunk["name"] = name.clone();
                }
                chunk["argumentsDelta"] = d["args"][0].clone();
            }
            _ => return Ok(v),
        }
        v = serde_json::json!({"type":"assistant/chunk","seq":start,"time":v["time0"],"data":{"turn":d["turn"],"step":d["step"],"chunk":chunk}});
    }
    Ok(v)
}

fn matching_overlap(retained: &[Event], parent: &[Event], cut: u64) -> Result<bool> {
    let mut cursor = 0;
    for child in retained.iter().take_while(|e| e.first < cut) {
        while cursor < parent.len() && parent[cursor].end <= child.first {
            cursor += 1;
        }
        for original in parent[cursor..]
            .iter()
            .take_while(|e| e.first < child.end.min(cut))
        {
            let start = child.first.max(original.first);
            let end = child.end.min(original.end).min(cut);
            if start >= end || child.line == original.line {
                continue;
            }
            if comparable(child, start, end)? != comparable(original, start, end)? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn parent_prefix(
    parent: &str,
    version: Option<u64>,
    gaps: &[(u64, u64)],
    witness: (&[Event<'_>], u64),
    provided: &[ProvidedLog],
    home: Option<&Path>,
    visiting: &mut HashSet<String>,
) -> Result<BTreeMap<u64, String>> {
    let matches = |v: &Value| v["id"].as_str() == Some(parent) && v["version"].as_u64() == version;
    let mut candidates: Vec<_> = provided
        .iter()
        .filter(|p| split(&p.text).is_some_and(|(_, _, h)| matches(&h)))
        .map(|p| p.text.clone())
        .collect();
    if candidates.is_empty() {
        if let Some(home) = home {
            for s in sessions(home)?.iter().filter(|s| s.id() == parent) {
                for path in &s.generations {
                    let mut h = String::new();
                    open_log(path)?
                        .read_line(&mut h)
                        .map_err(|e| e.to_string())?;
                    if header(&h).is_some_and(|h| matches(&h)) {
                        candidates.push(read_text(path)?);
                    }
                }
            }
        }
    }
    if candidates.is_empty() {
        return Err(missing(format!(
            "缺少 DSH 父对话 {parent} 的同版本日志。请补选父日志或包含它的导出包。"
        )));
    }
    let mut found = None;
    let mut incomplete = None;
    for candidate in candidates {
        let candidate = complete_at(candidate, provided, home, visiting)?;
        let (_, tail, _) = split(&candidate).ok_or("DSH 父日志缺少会话头。")?;
        let events = body(tail)?;
        if !matching_overlap(witness.0, &events, witness.1)? {
            incomplete = Some(missing(format!(
                "所选 DSH 父日志 {parent} 与分支保留的历史不一致。请补选正确的同版本父日志。"
            )));
            continue;
        }
        let mut ranges = BTreeMap::new();
        for (begin, end) in gaps {
            let mut first = *begin;
            let mut prefix = String::new();
            for e in events.iter().filter(|e| e.end > *begin && e.first < *end) {
                let start = e.first.max(*begin);
                if start != first {
                    break;
                }
                first = e.end.min(*end);
                prefix.push_str(&event_slice(e, start, first)?);
                prefix.push('\n');
            }
            if first != *end {
                incomplete = Some(missing(format!(
                    "DSH 父日志 {parent} 无法覆盖所需的事件范围 {begin} 至 {end}。"
                )));
                break;
            }
            ranges.insert(*end, prefix);
        }
        if ranges.len() == gaps.len() {
            if found.as_ref().is_some_and(|prior| prior != &ranges) {
                return Err("提供的 DSH 父日志在分叉前存在不同内容，请选择正确的父日志。".into());
            }
            found = Some(ranges);
        }
    }
    found.ok_or_else(|| incomplete.unwrap_or_else(|| missing("DSH 父日志没有所需的历史。")))
}

pub(crate) fn complete(text: String, provided: &[ProvidedLog]) -> Result<String> {
    complete_at(text, provided, home().as_deref(), &mut HashSet::new())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn header_row(id: &str, parent: Option<&str>) -> Value {
        let mut h = json!({"type":"session","version":4,"id":id,"cwd":"project","createdAt":1000,"isSeeded":parent.is_some()});
        if let Some(p) = parent {
            h["parentSession"] = json!(p);
        }
        h
    }
    fn event_row(seq: u64, title: &str) -> Value {
        json!({"type":"session/title","seq":seq,"time":1001,"data":{"title":title}})
    }
    fn marker(seq: u64) -> Value {
        json!({"type":"session/end-seed","seq":seq,"data":{"inherited":true}})
    }
    fn log(header: Value, events: &[Value]) -> String {
        std::iter::once(header)
            .chain(events.iter().cloned())
            .map(|v| v.to_string() + "\n")
            .collect()
    }
    fn support(text: String) -> ProvidedLog {
        ProvidedLog {
            name: "session.v4.jsonl".into(),
            text,
        }
    }
    fn hydrate(text: String, files: &[ProvidedLog]) -> Result<String> {
        complete_at(text, files, None, &mut HashSet::new())
    }
    #[test]
    fn completes_only_the_missing_inherited_ranges_with_portable_parent_and_grandparent() {
        let a = log(
            header_row("a", None),
            &[event_row(0, "old"), event_row(1, "other branch")],
        );
        let b = log(
            header_row("b", Some("a")),
            &[
                marker(1),
                event_row(2, "parent's own message"),
                event_row(3, "later"),
            ],
        );
        let c = log(
            header_row("c", Some("b")),
            &[
                event_row(2, "parent's own message"),
                marker(3),
                event_row(4, "fork answer"),
            ],
        );
        assert!(hydrate(c.clone(), &[])
            .unwrap_err()
            .starts_with("MISSING_HISTORY|"));
        let restored = hydrate(c, &[support(b), support(a)]).unwrap();
        assert!(
            restored.contains("old")
                && restored.contains("parent's own message")
                && restored.contains("fork answer")
        );
        assert!(!restored.contains("other branch") && !restored.contains("later"));
        assert_eq!(hydrate(restored.clone(), &[]).unwrap(), restored);
    }
    #[test]
    fn missing_fork_boundaries_and_postfork_gaps_are_reported() {
        let h = header_row("fork", Some("parent"));
        assert!(hydrate(log(h.clone(), &[event_row(2, "after")]), &[])
            .unwrap_err()
            .contains("请重新导入这条分支"));
        assert!(hydrate(log(h, &[marker(0), event_row(2, "after")]), &[])
            .unwrap_err()
            .contains("请重新导入这条分支"));
        let old = json!({"type":"session","version":0,"id":"child","createdAt":0,"parentSession":"parent","seedLength":2});
        assert!(hydrate(log(old, &[event_row(0, "old")]), &[])
            .unwrap_err()
            .contains("请重新导入这条分支"));
    }
    #[test]
    fn overlapping_witness_disqualifies_a_divergent_parent_even_if_missing_range_matches() {
        let child = log(
            header_row("child", Some("parent")),
            &[event_row(1, "kept"), marker(2), event_row(3, "own")],
        );
        let wrong = log(
            header_row("parent", None),
            &[event_row(0, "older"), event_row(1, "different")],
        );
        assert!(hydrate(child.clone(), &[support(wrong.clone())])
            .unwrap_err()
            .contains("与分支保留的历史不一致"));
        let correct = log(
            header_row("parent", None),
            &[event_row(0, "older"), event_row(1, "kept")],
        );
        assert!(hydrate(child, &[support(wrong), support(correct)])
            .unwrap()
            .contains("older"));
    }
    #[test]
    fn legacy_cut_can_land_inside_a_packed_chunk_run() {
        let root = json!({"type":"session","version":0,"id":"parent","createdAt":0});
        let child = json!({"type":"session","version":0,"id":"child","createdAt":0,"parentSession":"parent","seedLength":2});
        let run = json!({"type":"text-chunks","seq0":0,"time0":100,"data":{"dt":[2,3],"texts":["a","b","after the fork"]}});
        let restored = hydrate(
            log(child, &[event_row(2, "new")]),
            &[support(log(root, &[run]))],
        )
        .unwrap();
        let lines: Vec<Value> = restored
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(lines[1]["data"]["dt"], json!([2]));
        assert_eq!(lines[1]["data"]["texts"], json!(["a", "b"]));
        assert_eq!(lines[2]["seq"], 2);
    }
    #[test]
    fn external_fork_fixture_roundtrips_and_recovers_seed_messages() {
        let Some(fixture) = env::var_os("DSH_TEST_FORK_FILE") else {
            return;
        };
        let full = read_text(Path::new(&fixture)).unwrap();
        let (head, tail, h) = split(&full).unwrap();
        let events = body(tail).unwrap();
        let cut = events.iter().rev().find(|e| e.inherited).unwrap().first;
        assert!(cut > 0);
        assert!(hydrate(full.clone(), &[]).unwrap() == full);
        let home = home().unwrap();
        let from_picker = read_at(&home, h["id"].as_str().unwrap()).unwrap();
        assert!(from_picker.entries[0].text == full);
        let parent_path = env::var_os("DSH_TEST_PARENT_FILE").unwrap();
        let parent = support(read_text(Path::new(&parent_path)).unwrap());
        let retained = events
            .iter()
            .skip(1)
            .map(|e| e.line.to_owned() + "\n")
            .collect::<String>();
        assert!(
            hydrate(head.to_owned() + &retained, std::slice::from_ref(&parent)).unwrap() == full
        );
        let tail = events
            .iter()
            .filter(|e| e.first >= cut)
            .map(|e| e.line.to_owned() + "\n")
            .collect::<String>();
        let restored = hydrate(head.to_owned() + &tail, &[parent]).unwrap();
        let (_, restored_tail, _) = split(&restored).unwrap();
        let rows = body(restored_tail).unwrap();
        assert_eq!(rows.len(), events.len());
        assert!(rows.iter().zip(&events).all(|(a, b)| a.first == b.first));
        let messages = |rows: &[Event]| {
            rows.iter()
                .map(|e| serde_json::from_str::<Value>(e.line).unwrap())
                .filter(|r| r["type"] == "user/message" || r["type"] == "assistant/message")
                .collect::<Vec<_>>()
        };
        assert!(messages(&rows) == messages(&events));
        println!(
            "DSH real fork: {} inherited events, {} total events, {} user/assistant messages",
            cut,
            rows.len(),
            messages(&rows).len()
        );
    }
    #[test]
    fn catalog_reads_current_compressed_root_and_attaches_only_its_subagents() {
        let tmp = tempdir().unwrap();
        let project = tmp.path().join("sessions/example");
        let root = project.join("a");
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("session.jsonl"),
            log(header_row("a", None), &[event_row(0, "old format")]),
        )
        .unwrap();
        let raw = log(header_row("a", None), &[event_row(0, "selected root")]);
        fs::write(
            root.join("session.v4.jsonl.zstd"),
            zstd::stream::encode_all(raw.as_bytes(), 1).unwrap(),
        )
        .unwrap();
        let sub = project.join("worker");
        fs::create_dir_all(&sub).unwrap();
        let mut h = header_row("worker", Some("a"));
        h["origin"] = json!("subagent");
        h["isSeeded"] = json!(false);
        fs::write(sub.join("session.v4.jsonl"), log(h, &[])).unwrap();
        let branch = project.join("branch");
        fs::create_dir_all(&branch).unwrap();
        fs::write(
            branch.join("session.v4.jsonl"),
            log(header_row("branch", Some("a")), &[marker(0)]),
        )
        .unwrap();
        let selected = read_at(tmp.path(), "a").unwrap();
        assert_eq!(selected.title, "selected root");
        assert_eq!(selected.entries.len(), 2);
        assert_eq!(selected.entries[0].text, raw);
        assert_eq!(
            selected.entries[1].name,
            "subagents/worker/session.v4.jsonl"
        );
    }
}
