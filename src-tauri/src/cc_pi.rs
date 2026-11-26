use crate::harness::{HarnessChat, HarnessLog, HarnessThread, ProvidedLog};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Copy, PartialEq)]
enum Provider {
    Claude,
    Pi,
}

impl Provider {
    fn parse(name: &str) -> Result<Self> {
        match name {
            "claude" => Ok(Self::Claude),
            "pi" => Ok(Self::Pi),
            _ => Err("未知的 Harness。".into()),
        }
    }
    fn key(self) -> &'static str {
        if self == Self::Claude {
            "claude"
        } else {
            "pi"
        }
    }
    fn label(self) -> &'static str {
        if self == Self::Claude {
            "Claude Code"
        } else {
            "Pi"
        }
    }
    fn links(self) -> (&'static str, &'static str) {
        if self == Self::Claude {
            ("uuid", "parentUuid")
        } else {
            ("id", "parentId")
        }
    }
    fn root(self) -> Option<PathBuf> {
        let home = env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .map(PathBuf::from);
        let (key, default, sub) = match self {
            Self::Claude => ("CLAUDE_CONFIG_DIR", ".claude", "projects"),
            Self::Pi => ("PI_CODING_AGENT_DIR", ".pi/agent", "sessions"),
        };
        let agent = env::var_os(key)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|p| p.join(default)));
        if self == Self::Pi {
            let override_dir = env::var_os("PI_CODING_AGENT_SESSION_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(|| {
                    let f = fs::File::open(agent.as_ref()?.join("settings.json")).ok()?;
                    let config = serde_json::from_reader::<_, Value>(f).ok()?;
                    string(&config, "sessionDir").map(PathBuf::from)
                });
            if let Some(dir) = override_dir {
                if let Some(rel) = dir
                    .to_str()
                    .and_then(|s| s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")))
                {
                    return home.map(|p| p.join(rel));
                }
                return Some(dir);
            }
        }
        agent.map(|p| p.join(sub))
    }
}

fn string<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)?.as_str().filter(|s| !s.is_empty())
}
fn parent_field(provider: Provider, row: &Value) -> &'static str {
    if provider == Provider::Claude
        && row["type"] == "system"
        && row["subtype"] == "compact_boundary"
        && row["parentUuid"].is_null()
        && string(row, "logicalParentUuid").is_some()
    {
        "logicalParentUuid"
    } else {
        provider.links().1
    }
}
fn filename(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}
fn missing(provider: Provider, id: &str, source: Option<&str>) -> String {
    format!(
        "MISSING_HISTORY|{} 缺少父记录 {}{}，请选择含有这条记录的原始父日志。",
        provider.label(),
        id,
        source
            .map(|s| format!("（{}）", filename(s)))
            .unwrap_or_default()
    )
}

fn session_paths(root: &Path) -> Result<Vec<PathBuf>> {
    if !root.is_dir() {
        return Ok(vec![]);
    }
    let mut paths = Vec::new();
    // Each working directory has one directory of primary transcripts. Nested subagents are private runs of that chat.
    for dir in fs::read_dir(root).map_err(|e| e.to_string())? {
        let dir = dir.map_err(|e| e.to_string())?;
        if dir.file_type().map_err(|e| e.to_string())?.is_dir() {
            for f in fs::read_dir(dir.path()).map_err(|e| e.to_string())? {
                let f = f.map_err(|e| e.to_string())?;
                if f.file_type().map_err(|e| e.to_string())?.is_file() {
                    paths.push(f.path());
                }
            }
        } else if dir.file_type().map_err(|e| e.to_string())?.is_file() {
            paths.push(dir.path());
        }
    }
    paths.retain(|p| {
        p.extension().is_some_and(|v| v == "jsonl")
            && !p
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("agent-"))
    });
    paths.sort();
    Ok(paths)
}

fn claude_prompt(v: &Value, text: &str) -> Option<String> {
    let human = v["promptSource"] == "typed" || v["origin"]["kind"] == "human";
    if !human {
        if v["promptSource"] == "system"
            || matches!(
                v["origin"]["kind"].as_str(),
                Some("task-notification" | "auto-continuation")
            )
            || matches!(
                v["turnOrigin"].as_str(),
                Some("task_notification" | "auto_continuation")
            )
            || v["interruptedMessageId"].is_string()
            || matches!(
                text,
                "[Request interrupted by user]" | "[Request interrupted by user for tool use]"
            )
            || [
                "local-command-stdout",
                "local-command-stderr",
                "task-notification",
            ]
            .iter()
            .any(|tag| {
                text.starts_with(&format!("<{tag}>")) && text.ends_with(&format!("</{tag}>"))
            })
        {
            return None;
        }
        if let Some((name, tail)) = text
            .strip_prefix("<command-name>")
            .and_then(|s| s.split_once("</command-name>"))
        {
            let tail = tail.trim();
            let tail = tail
                .strip_prefix("<command-message>")
                .and_then(|s| s.split_once("</command-message>"))
                .map_or(tail, |(_, rest)| rest.trim());
            let args = tail
                .strip_prefix("<command-args>")
                .and_then(|s| s.strip_suffix("</command-args>"));
            if name.starts_with('/') && (tail.is_empty() || args.is_some()) {
                return (name != "/model").then(|| format!("{name} {}", args.unwrap_or("")));
            }
        }
    }
    Some(text.to_owned())
}

fn text_prompt(provider: Provider, v: &Value) -> Option<String> {
    let content = &v["message"]["content"];
    let text = content.as_str().or_else(|| {
        content
            .as_array()?
            .iter()
            .find(|b| b["type"] == "text")
            .and_then(|b| b["text"].as_str())
    })?;
    let text = if provider == Provider::Claude {
        claude_prompt(v, text.trim())?
    } else {
        text.to_owned()
    };
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.is_empty() {
        return None;
    }
    Some(words.chars().take(110).collect())
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct IndexRow {
    #[serde(rename = "type")]
    kind: String,
    id: Option<String>,
    session_id: Option<String>,
    cwd: Option<String>,
    custom_title: Option<String>,
    name: Option<String>,
    summary: Option<String>,
    is_meta: bool,
    is_sidechain: bool,
}

struct CatalogEntry {
    summary: HarnessThread,
    path: PathBuf,
}

fn describe(provider: Provider, path: &Path) -> Option<CatalogEntry> {
    let mut reader = BufReader::new(fs::File::open(path).ok()?);
    let mut buf = String::new();
    let (mut id, mut project, mut title, mut summary, mut prompt) = (None, None, None, None, None);
    let mut has_message = false;
    while {
        buf.clear();
        reader.read_line(&mut buf).ok()? != 0
    } {
        let line = buf.trim().trim_start_matches('\u{feff}');
        let Ok(row) = serde_json::from_str::<IndexRow>(line) else {
            continue;
        };
        if row.is_sidechain {
            continue;
        }
        if provider == Provider::Pi && row.kind == "session" {
            id = row.id;
        }
        if provider == Provider::Claude {
            if let Some(s) = row.session_id {
                id = Some(s);
            }
            if row.kind == "custom-title" {
                title = row.custom_title;
            }
            if row.kind == "summary" {
                summary = row.summary;
            }
        } else if row.kind == "session_info" {
            title = row.name;
        }
        if project.is_none() {
            project = row.cwd;
        }
        if matches!(row.kind.as_str(), "user" | "assistant" | "message") {
            has_message = true;
            if prompt.is_none() && !row.is_meta && (row.kind == "user" || row.kind == "message") {
                if let Ok(v) = serde_json::from_str::<Value>(line) {
                    if v["message"]["role"] == "user" {
                        prompt = text_prompt(provider, &v);
                    }
                }
            }
        }
    }
    let id = id?;
    if !has_message {
        return None;
    }
    if provider == Provider::Claude {
        let sidecar = path.with_extension("").join("custom-title.json");
        if let Some(v) = fs::File::open(sidecar)
            .ok()
            .and_then(|f| serde_json::from_reader::<_, Value>(f).ok())
        {
            if let Some(s) = string(&v, "customTitle") {
                title = Some(s.to_owned());
            }
        }
    }
    let project = project.unwrap_or_else(|| {
        path.parent()
            .and_then(|p| p.file_name())
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    });
    let title = title
        .filter(|s| !s.trim().is_empty())
        .or(summary)
        .or(prompt)
        .unwrap_or_else(|| id.clone());
    let updated_at = fs::metadata(path)
        .ok()
        .and_then(|v| v.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |v| v.as_millis() as i64);
    Some(CatalogEntry {
        summary: HarnessThread {
            id,
            title,
            project,
            updated_at,
            archived: false,
        },
        path: path.to_owned(),
    })
}

fn catalog(provider: Provider, root: &Path) -> Result<Vec<CatalogEntry>> {
    let mut rows = session_paths(root)?
        .into_iter()
        .filter_map(|p| describe(provider, &p))
        .collect::<Vec<_>>();
    let mut counts = HashMap::new();
    for row in &rows {
        *counts.entry(row.summary.id.clone()).or_insert(0) += 1;
    }
    for row in &mut rows {
        if counts[&row.summary.id] > 1 {
            row.summary.id = format!(
                "file:{}",
                row.path.strip_prefix(root).unwrap_or(&row.path).display()
            );
        }
    }
    rows.sort_by(|a, b| {
        b.summary
            .updated_at
            .cmp(&a.summary.updated_at)
            .then_with(|| a.summary.id.cmp(&b.summary.id))
    });
    Ok(rows)
}

pub(crate) fn list(provider: &str) -> Result<Vec<HarnessThread>> {
    let p = Provider::parse(provider)?;
    if let Some(root) = p.root() {
        Ok(catalog(p, &root)?.into_iter().map(|e| e.summary).collect())
    } else {
        Ok(vec![])
    }
}

pub(crate) fn read(provider: &str, id: &str) -> Result<HarnessChat> {
    let p = Provider::parse(provider)?;
    let root = p.root().ok_or("找不到本机用户目录。")?;
    let row = catalog(p, &root)?
        .into_iter()
        .find(|v| v.summary.id == id)
        .ok_or("找不到所选会话。请重新读取列表。")?;
    let name = row
        .path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let text = fs::read_to_string(&row.path).map_err(|e| e.to_string())?;
    // The picker and dropped files then use the same completion path. In particular
    // a missing ancestor keeps the chosen leaf available in the import receipt.
    Transcript::parse(p, &name, &text)?.gaps()?;
    Ok(HarnessChat {
        name: name.clone(),
        title: row.summary.title,
        entries: vec![HarnessLog {
            name,
            text,
            label: "主会话".into(),
            child: None,
        }],
    })
}

#[derive(Clone)]
struct Node {
    id: String,
    parent: Option<String>,
    // Claude's copied rows can have both a new UUID and pointers to their old session and UUID.
    origin: Option<(String, String)>,
    raw: String,
}
struct Transcript {
    id: String,
    name: String,
    parent_session: Option<String>,
    nodes: HashMap<String, Node>,
    order: Vec<String>,
    header_end: usize,
}

impl Transcript {
    fn parse(provider: Provider, name: &str, text: &str) -> Result<Self> {
        let mut doc = Self {
            id: String::new(),
            name: filename(name).to_owned(),
            parent_session: None,
            nodes: HashMap::new(),
            order: vec![],
            header_end: 0,
        };
        let (id_key, parent_key) = provider.links();
        let mut offset = 0;
        for line in text.split_inclusive('\n') {
            offset += line.len();
            let clean = line.trim().trim_start_matches('\u{feff}');
            if clean.is_empty() {
                continue;
            }
            let v: Value = serde_json::from_str(clean)
                .map_err(|_| format!("{} 日志含有不完整的 JSON 记录。", provider.label()))?;
            if provider == Provider::Pi && v["type"] == "session" && doc.header_end == 0 {
                doc.id = string(&v, "id").unwrap_or("").into();
                doc.parent_session = string(&v, "parentSession")
                    .or_else(|| string(&v, "branchedFrom"))
                    .map(str::to_owned);
                doc.header_end = offset;
                continue;
            }
            if provider == Provider::Claude && v["isSidechain"] != true {
                if let Some(id) = string(&v, "sessionId") {
                    doc.id = id.to_owned();
                }
            }
            let Some(id) = string(&v, id_key) else {
                continue;
            };
            if !v
                .get(parent_key)
                .is_some_and(|val| val.is_null() || val.is_string())
            {
                continue;
            }
            let parent = string(&v, parent_field(provider, &v)).map(str::to_owned);
            let from = &v["forkedFrom"];
            let origin = string(from, "sessionId")
                .zip(string(from, "messageUuid"))
                .map(|(s, m)| (s.to_owned(), m.to_owned()));
            if let Some(old) = doc.nodes.get(id) {
                if old.parent != parent {
                    return Err(format!(
                        "{} 中同一条记录指向不同的父记录。",
                        provider.label()
                    ));
                }
            } else {
                doc.order.push(id.to_owned());
            }
            doc.nodes.insert(
                id.to_owned(),
                Node {
                    id: id.into(),
                    parent,
                    origin,
                    raw: clean.into(),
                },
            );
        }
        if doc.id.is_empty() {
            return Err(format!("找不到 {} 会话 ID。", provider.label()));
        }
        Ok(doc)
    }
    fn matches(&self, hint: &str) -> bool {
        let name = filename(hint);
        self.id == hint
            || name == self.name
            || name.strip_suffix(".jsonl").is_some_and(|stem| {
                stem == self.id
                    || stem
                        .strip_suffix(&self.id)
                        .is_some_and(|p| p.ends_with('_'))
            })
    }
    fn gaps(&self) -> Result<Vec<String>> {
        let mut done = HashSet::new();
        let mut gaps = Vec::new();
        for id in &self.order {
            let mut path = HashSet::new();
            let mut cursor = id;
            while !done.contains(cursor.as_str()) {
                if !path.insert(cursor.as_str()) {
                    return Err("会话记录的父子关系存在循环。".into());
                }
                let Some(node) = self.nodes.get(cursor) else {
                    break;
                };
                let Some(next) = node.parent.as_ref() else {
                    break;
                };
                if !self.nodes.contains_key(next) {
                    gaps.push(node.id.clone());
                    break;
                }
                cursor = next;
            }
            done.extend(path);
        }
        Ok(gaps)
    }
}

// The leaf's path metadata is never opened. Search only user-selected files and the provider's known session store.
struct Pool<'a> {
    provider: Provider,
    docs: Vec<Transcript>,
    root: Option<&'a Path>,
    local_loaded: bool,
}
impl Pool<'_> {
    fn matches(&self, hint: Option<&str>, id: &str) -> Result<Option<usize>> {
        let mut found: Option<usize> = None;
        for (i, doc) in self.docs.iter().enumerate().skip(1) {
            if !doc.nodes.contains_key(id) || hint.is_some_and(|h| !doc.matches(h)) {
                continue;
            }
            if let Some(first) = found {
                if self.docs[first].id != doc.id
                    || self.docs[first].nodes[id].raw != doc.nodes[id].raw
                {
                    return Err(format!(
                        "MISSING_HISTORY|多个候选父日志含有记录 {id}。请只选择此分支的父日志。"
                    ));
                }
            } else {
                found = Some(i);
            }
        }
        Ok(found)
    }
    fn locate(&mut self, hint: Option<&str>, id: &str) -> Result<Option<usize>> {
        if let Some(found) = self.matches(hint, id)? {
            return Ok(Some(found));
        }
        if !self.local_loaded {
            self.local_loaded = true;
            if let Some(root) = self.root {
                for path in session_paths(root)? {
                    if let Ok(text) = fs::read_to_string(&path) {
                        if let Ok(doc) =
                            Transcript::parse(self.provider, &path.to_string_lossy(), &text)
                        {
                            self.docs.push(doc);
                        }
                    }
                }
            }
        }
        self.matches(hint, id)
    }
    fn parent(&mut self, owner: usize, child: &Node, desired: &str) -> Result<(usize, String)> {
        if self.docs[owner].nodes.contains_key(desired) {
            return Ok((owner, desired.into()));
        }
        let mut origin = child.origin.clone();
        let mut seen = HashSet::new();
        while let Some((session, original)) = origin {
            if !seen.insert((session.clone(), original.clone())) {
                return Err("祖先日志的来源引用存在循环。".into());
            }
            let Some(i) = self.locate(Some(&session), &original)? else {
                break;
            };
            let orig = self.docs[i].nodes[&original].clone();
            let Some(parent) = orig.parent.as_deref() else {
                break;
            };
            if self.docs[i].nodes.contains_key(parent) {
                return Ok((i, parent.into()));
            }
            if let Some(upstream) =
                self.locate(orig.origin.as_ref().map(|r| r.0.as_str()), parent)?
            {
                return Ok((upstream, parent.into()));
            }
            origin = orig.origin;
        }
        let hint = child
            .origin
            .as_ref()
            .map(|o| o.0.clone())
            .or_else(|| self.docs[owner].parent_session.clone());
        if let Some(i) = self.locate(hint.as_deref(), desired)? {
            Ok((i, desired.into()))
        } else {
            Err(missing(self.provider, desired, hint.as_deref()))
        }
    }
}

fn resolve(
    provider: Provider,
    text: String,
    provided: &[ProvidedLog],
    root: Option<&Path>,
) -> Result<String> {
    let leaf = Transcript::parse(provider, "", &text)?;
    let gaps = leaf.gaps()?;
    if gaps.is_empty() {
        return Ok(text);
    }
    let origins: HashMap<_, _> = leaf
        .nodes
        .values()
        .filter_map(|n| Some((n.origin.clone()?, n.id.clone())))
        .collect();
    let mut docs = vec![leaf];
    for log in provided {
        if let Ok(doc) = Transcript::parse(provider, &log.name, &log.text) {
            docs.push(doc);
        }
    }
    let mut pool = Pool {
        provider,
        docs,
        root,
        local_loaded: false,
    };
    let mut recovered = Vec::new();
    let mut inserted: HashMap<String, (usize, String)> = HashMap::new();
    let id_key = provider.links().0;
    for id in gaps {
        let mut owner = 0;
        let mut child = pool.docs[0].nodes[&id].clone();
        let mut chain = vec![];
        let mut walking = HashSet::new();
        while let Some(wanted) = child.parent.clone() {
            if pool.docs[0].nodes.contains_key(&wanted) {
                break;
            }
            let (i, original) = pool.parent(owner, &child, &wanted)?;
            if !walking.insert((i, original.clone())) {
                return Err("祖先日志之间存在循环。".into());
            }
            if let Some((old_i, old_id)) = inserted.get(&wanted) {
                if *old_i != i || *old_id != original {
                    return Err("父日志中相同的记录 ID 对应不同的来源。".into());
                }
                break;
            }
            let node = pool.docs[i]
                .nodes
                .get(&original)
                .ok_or_else(|| missing(provider, &original, Some(&pool.docs[i].name)))?
                .clone();
            let parent = node.parent.as_ref().map(|s| {
                origins
                    .get(&(pool.docs[i].id.clone(), s.clone()))
                    .cloned()
                    .unwrap_or_else(|| s.clone())
            });
            let raw = if wanted != node.id || parent != node.parent {
                let mut v: Value = serde_json::from_str(&node.raw).map_err(|e| e.to_string())?;
                v[id_key] = json!(wanted);
                let parent_key = parent_field(provider, &v);
                v[parent_key] = json!(parent);
                v.to_string()
            } else {
                node.raw.clone()
            };
            inserted.insert(wanted, (i, original));
            chain.push(raw);
            if parent
                .as_ref()
                .is_some_and(|p| pool.docs[0].nodes.contains_key(p))
            {
                break;
            }
            owner = i;
            child = node;
        }
        recovered.extend(chain.into_iter().rev());
    }
    let leaf = &pool.docs[0];
    let marker = json!({"type":"trajectory_harness_history","sessionId":leaf.id,"payload":{"version":1,"provider":provider.key(),"inheritedRecords":recovered.len()}});
    let (header, tail) = text.split_at(leaf.header_end);
    let mut result =
        String::with_capacity(text.len() + recovered.iter().map(String::len).sum::<usize>() + 256);
    result.push_str(header);
    if !header.is_empty() && !header.ends_with('\n') {
        result.push('\n');
    }
    result.push_str(&marker.to_string());
    result.push('\n');
    for row in recovered {
        result.push_str(&row);
        result.push('\n');
    }
    result.push_str(tail);
    let joined = Transcript::parse(provider, "", &result)?;
    if !joined.gaps()?.is_empty() {
        return Err("MISSING_HISTORY|仍有未能连接的父记录，请补充祖先日志。".into());
    }
    Ok(result)
}
pub(crate) fn complete(provider: &str, text: String, provided: &[ProvidedLog]) -> Result<String> {
    let p = Provider::parse(provider)?;
    resolve(p, text, provided, p.root().as_deref())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn lines(rows: Vec<Value>) -> String {
        rows.into_iter().map(|v| v.to_string() + "\n").collect()
    }
    fn pi_header(id: &str, parent: Option<&str>) -> Value {
        let mut h = json!({"type":"session","id":id,"version":3,"cwd":"/test"});
        if let Some(p) = parent {
            h["parentSession"] = json!(p);
        }
        h
    }
    fn pi(id: &str, parent: Option<&str>, text: &str) -> Value {
        json!({"type":"message","id":id,"parentId":parent,"message":{"role":"user","content":text}})
    }
    fn cc(session: &str, id: &str, parent: Option<&str>, text: &str) -> Value {
        json!({"type":"user","uuid":id,"parentUuid":parent,"sessionId":session,"cwd":"/project","message":{"role":"user","content":text}})
    }
    fn supplied(name: &str, text: String) -> ProvidedLog {
        ProvidedLog {
            name: name.into(),
            text,
        }
    }
    #[test]
    fn catalog_uses_the_prompt_after_local_commands_and_preserves_typed_examples() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sample.jsonl");
        let write = |rows| {
            fs::write(&file, lines(rows)).unwrap();
            describe(Provider::Claude, &file).unwrap().summary.title
        };
        let model = cc("s", "a", None, "<command-name>/model</command-name>");
        let stdout = cc(
            "s",
            "b",
            Some("a"),
            "<local-command-stdout>model X</local-command-stdout>",
        );
        let goal = cc("s", "c", Some("b"), "<command-name>/goal</command-name><command-message>goal</command-message><command-args>first\nsecond</command-args>");
        assert_eq!(
            write(vec![model, stdout.clone(), goal]),
            "/goal first second"
        );
        let mut typed = stdout;
        typed["promptSource"] = json!("typed");
        assert_eq!(
            write(vec![typed]),
            "<local-command-stdout>model X</local-command-stdout>"
        );
    }
    #[test]
    fn pi_recovers_only_selected_path_across_renamed_moved_ancestor_files() {
        let root = lines(vec![
            pi_header("root", None),
            pi("a", None, "begin"),
            pi("b", Some("a"), "shared"),
            pi("x", Some("a"), "sibling"),
            pi("c", Some("b"), "root continued"),
        ]);
        let mid = lines(vec![
            pi_header("middle", Some("/home/old/2026-01-01_root.jsonl")),
            pi("d", Some("b"), "middle turn"),
            pi("e", Some("d"), "middle continued"),
        ]);
        let leaf = lines(vec![
            pi_header("leaf", Some("/home/old/2026-01-02_middle.jsonl")),
            pi("f", Some("d"), "child turn"),
        ]);
        let files = [
            supplied("renamed-1.jsonl", root),
            supplied("renamed-2.jsonl", mid),
        ];
        let result = resolve(Provider::Pi, leaf.clone(), &files, None).unwrap();
        let doc = Transcript::parse(Provider::Pi, "", &result).unwrap();
        assert_eq!(doc.id, "leaf");
        assert_eq!(doc.order, ["a", "b", "d", "f"]);
        assert!(doc.gaps().unwrap().is_empty());
        assert_eq!(
            resolve(Provider::Pi, result.clone(), &[], None).unwrap(),
            result
        );
        assert!(resolve(Provider::Pi, leaf, &[], None)
            .unwrap_err()
            .contains("MISSING_HISTORY|"));
    }
    #[test]
    fn pi_copied_fork_and_fork_before_the_first_prompt_are_self_contained() {
        for rows in [
            vec![
                pi_header("leaf", Some("/missing.jsonl")),
                pi("a", None, "copied"),
                pi("b", Some("a"), "new"),
            ],
            vec![
                pi_header("fresh", Some("/missing.jsonl")),
                pi("a", None, "start here"),
            ],
        ] {
            let text = lines(rows);
            assert_eq!(
                resolve(Provider::Pi, text.clone(), &[], None).unwrap(),
                text
            );
        }
    }
    #[test]
    fn claude_recovers_remapped_parent_from_official_forked_from_provenance() {
        let parent = lines(vec![
            cc("original", "a", None, "first"),
            cc("original", "b", Some("a"), "second"),
            cc("original", "c", Some("b"), "copied end"),
            cc("original", "z", Some("c"), "parent continued"),
        ]);
        let mut copied = cc("child", "c-copy", Some("b-copy"), "copied end");
        copied["forkedFrom"] = json!({"sessionId":"original","messageUuid":"c"});
        let leaf = lines(vec![
            copied,
            cc("child", "d", Some("c-copy"), "new question"),
        ]);
        let text = resolve(
            Provider::Claude,
            leaf.clone(),
            &[supplied("other.jsonl", parent)],
            None,
        )
        .unwrap();
        assert!(text.ends_with(&leaf));
        let doc = Transcript::parse(Provider::Claude, "", &text).unwrap();
        assert_eq!(doc.id, "child");
        assert_eq!(doc.order, ["a", "b-copy", "c-copy", "d"]);
        assert!(doc.gaps().unwrap().is_empty());
        assert_eq!(
            resolve(Provider::Claude, text.clone(), &[], None).unwrap(),
            text
        );
    }
    #[test]
    fn local_catalog_uses_real_titles_and_skips_nested_subagent_runs() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("-project");
        fs::create_dir_all(project.join("a/subagents")).unwrap();
        fs::write(
            project.join("a.jsonl"),
            lines(vec![
                cc("a", "q", None, "question"),
                json!({"type":"custom-title","sessionId":"a","customTitle":"earlier name"}),
            ]),
        )
        .unwrap();
        fs::write(
            project.join("a/custom-title.json"),
            r#"{"customTitle":"desktop name"}"#,
        )
        .unwrap();
        fs::write(
            project.join("a/subagents/agent-z.jsonl"),
            lines(vec![cc("z", "x", None, "internal")]),
        )
        .unwrap();
        let catalog = catalog(Provider::Claude, dir.path()).unwrap();
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog[0].summary.title, "desktop name");
        assert_eq!(catalog[0].summary.project, "/project");
        let leaf = lines(vec![cc("b", "new", Some("q"), "continued")]);
        assert_eq!(
            Transcript::parse(
                Provider::Claude,
                "",
                &resolve(Provider::Claude, leaf, &[], Some(dir.path())).unwrap()
            )
            .unwrap()
            .order,
            ["q", "new"]
        );
    }
    #[test]
    fn claude_compaction_explicit_backpointer_recovers_pre_compaction_chat() {
        let parent = lines(vec![
            cc("base", "q", None, "before"),
            cc("base", "x", Some("q"), "continued on parent"),
        ]);
        let boundary = json!({"type":"system","subtype":"compact_boundary","uuid":"boundary",
            "sessionId":"child","parentUuid":null,"logicalParentUuid":"q"});
        let leaf = lines(vec![
            boundary,
            cc("child", "next", Some("boundary"), "after"),
        ]);
        let snapshot = resolve(
            Provider::Claude,
            leaf.clone(),
            &[supplied("parent.jsonl", parent)],
            None,
        )
        .unwrap();
        let doc = Transcript::parse(Provider::Claude, "", &snapshot).unwrap();
        assert_eq!(doc.order, ["q", "boundary", "next"]);
        assert!(snapshot.ends_with(&leaf));
        assert_eq!(
            resolve(Provider::Claude, snapshot.clone(), &[], None).unwrap(),
            snapshot
        );
    }
    #[test]
    fn incompatible_parent_files_and_cycles_fail_without_producing_a_partial_session() {
        let leaf = lines(vec![
            pi_header("x", None),
            pi("new", Some("wanted"), "question"),
        ]);
        let roots = [
            supplied(
                "a.jsonl",
                lines(vec![pi_header("a", None), pi("wanted", None, "one")]),
            ),
            supplied(
                "b.jsonl",
                lines(vec![pi_header("b", None), pi("wanted", None, "two")]),
            ),
        ];
        assert!(resolve(Provider::Pi, leaf, &roots, None)
            .unwrap_err()
            .starts_with("MISSING_HISTORY|"));
        let looped = lines(vec![
            pi_header("x", None),
            pi("a", Some("b"), ""),
            pi("b", Some("a"), ""),
        ]);
        assert!(resolve(Provider::Pi, looped, &[], None)
            .unwrap_err()
            .contains("循环"));
    }
}
