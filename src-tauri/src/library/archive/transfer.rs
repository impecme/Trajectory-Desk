//! TJD v1 = magic + one checksummed zstd frame. Within the frame each block
//! has a u32 LE byte length. Header, then one directory and N raw log blocks
//! per conversation, then the SHA-256 of every preceding length and block.
//! The digest checks integrity, not authorship. Treat every field as untrusted.
use super::super::{
    json, params, validate_key, write_summary, Connection, Deserialize, HashSet, Map, Result,
    Serialize, Summary, TransactionBehavior, Value,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    io::{BufRead, Read, Write},
};

const MAGIC: &[u8] = b"TJD\x01\r\n\x1a\n";
const MAX_ITEMS: usize = 100_000;
const MAX_METADATA: usize = 128 * 1024 * 1024;
const MAX_LOG: usize = 1_000_000_000; // SQLite's default maximum value size.
const MAX_TOTAL: u64 = 64 * 1024 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    kind: String,
    count: usize,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Chat {
    revision: i64,
    data: Value,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Record {
    summary: Summary,
    deleted_at: Option<i64>,
    chat: Option<Chat>,
    data: BTreeMap<String, Value>,
    logs: Vec<Map<String, Value>>,
}

impl Record {
    fn load(db: &Connection, id: &str) -> Result<Self> {
        let (metadata, deleted_at, revision, chat): (
            String,
            Option<i64>,
            Option<i64>,
            Option<String>,
        ) = db.query_row(
            "SELECT c.metadata,r.deleted_at,a.revision,a.data FROM conversations c
                 LEFT JOIN recycle_bin r ON r.conversation=c.id
                 LEFT JOIN analysis_chats a ON a.conversation=c.id WHERE c.id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let mut record = Self {
            summary: serde_json::from_str(&metadata)?,
            deleted_at,
            chat: match (revision, chat) {
                (Some(revision), Some(text)) => Some(Chat {
                    revision,
                    data: serde_json::from_str(&text)?,
                }),
                _ => None,
            },
            data: BTreeMap::new(),
            logs: Vec::new(),
        };
        let mut stmt =
            db.prepare("SELECT key,data FROM conversation_data WHERE conversation=?1")?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            record.data.insert(
                row.get(0)?,
                serde_json::from_str(&row.get::<_, String>(1)?)?,
            );
        }
        let mut stmt =
            db.prepare("SELECT metadata FROM logs WHERE conversation=?1 ORDER BY ordinal")?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            record
                .logs
                .push(serde_json::from_str(&row.get::<_, String>(0)?)?);
        }
        Ok(record)
    }

    fn validate(&self, task: bool) -> Result<()> {
        let s = &self.summary;
        if s.id.is_empty()
            || s.id.len() > 256
            || !s
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || s.identity.is_empty()
            || s.identity.len() > 32768
            || !(1..=9_007_199_254_740_990).contains(&s.revision)
            || self
                .chat
                .as_ref()
                .is_some_and(|c| !(1..=9_007_199_254_740_990).contains(&c.revision))
            || self.deleted_at.is_some_and(|time| task || time < 0)
            || self.logs.is_empty()
            || self.logs.len() > MAX_ITEMS
        {
            return Err("归档中的会话标识、版本或日志数量无效。".into());
        }
        for name in [
            "title",
            "source",
            "name",
            "harnessTitle",
            "codexTitle",
            "project",
            "customTitle",
            "customProject",
            "opening",
            "taskParent",
            "archiveParentId",
        ] {
            if s.fields
                .get(name)
                .is_some_and(|v| !v.is_string() && !v.is_null())
            {
                return Err("归档的会话信息格式无效。".into());
            }
        }
        // These lists are traversed as soon as the sidebar is rendered.
        // A malformed record must not prevent subsequently opening the library.
        let valid_thread = |thread: &Value| {
            thread.is_object()
                && thread.get("children").is_none_or(|children| {
                    children.is_null()
                        || children
                            .as_array()
                            .is_some_and(|items| items.iter().all(|child| child["id"].is_string()))
                })
        };
        if s.fields
            .get("tokenThread")
            .is_some_and(|v| !v.is_null() && !valid_thread(v))
            || s.fields.get("sharedTokenThreads").is_some_and(|v| {
                !v.is_null()
                    && !v
                        .as_array()
                        .is_some_and(|items| items.iter().all(valid_thread))
            })
            || s.fields.get("issues").is_some_and(|v| {
                !v.is_null()
                    && !v.as_array().is_some_and(|items| {
                        items.iter().all(|issue| {
                            issue.is_object()
                                && (issue["kind"] != "bad" || issue["lines"].is_array())
                        })
                    })
            })
        {
            return Err("归档中的子代理或日志问题列表无效。".into());
        }
        for key in self.data.keys() {
            validate_key(key)?;
        }
        let mut slots = HashSet::new();
        for log in &self.logs {
            let slot = log
                .get("slot")
                .and_then(Value::as_str)
                .ok_or("缺少日志路径。")?;
            if !slots.insert(slot) || log.contains_key("text") {
                return Err("日志目录重复或无效。".into());
            }
        }
        if !slots.contains("") {
            return Err("归档缺少主日志。".into());
        }
        if let Some(manifest) = s.fields.get("manifest") {
            let items = manifest.as_array().ok_or("无效的会话清单。")?;
            if items.len() != self.logs.len()
                || items.iter().zip(&self.logs).any(|(m, l)| {
                    m.get("slot") != l.get("slot")
                        || !m["hash"].is_string()
                        || l.get("hash").is_some_and(|hash| hash != &m["hash"])
                })
            {
                return Err("会话清单与日志目录不一致。".into());
            }
        }
        Ok(())
    }

    fn insert(&self, db: &Connection) -> Result<()> {
        let id = &self.summary.id;
        write_summary(db, &self.summary)?;
        if let Some(time) = self.deleted_at {
            db.execute(
                "INSERT INTO recycle_bin(conversation,deleted_at) VALUES(?1,?2)",
                params![id, time],
            )?;
        }
        if let Some(chat) = &self.chat {
            db.execute(
                "INSERT INTO analysis_chats(conversation,revision,data) VALUES(?1,?2,?3)",
                params![id, chat.revision, serde_json::to_string(&chat.data)?],
            )?;
        }
        for (key, value) in &self.data {
            db.execute(
                "INSERT INTO conversation_data(conversation,key,data) VALUES(?1,?2,?3)",
                params![id, key, serde_json::to_string(value)?],
            )?;
        }
        Ok(())
    }

    fn detach(&mut self) {
        if let Some(threads) = self
            .chat
            .as_mut()
            .and_then(|c| c.data.get_mut("threads"))
            .and_then(Value::as_array_mut)
        {
            for thread in threads.iter_mut().filter_map(Value::as_object_mut) {
                if let Some(pending) = thread.remove("pendingDesktop") {
                    if let Some(question) = pending["q"].as_str() {
                        if thread
                            .get("draft")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .is_empty()
                        {
                            thread.insert("draft".into(), json!(question));
                        }
                    }
                }
                for key in ["desktopToFinish", "draftFiles", "permissions"] {
                    thread.remove(key);
                }
            }
        }
    }

    // Compare content independently of local revision counters and assigned
    // IDs. Cross-chat references are checked against the final ID map below.
    fn comparable(&mut self) -> Vec<String> {
        self.detach();
        self.summary.id.clear();
        self.summary.revision = 0;
        self.summary.fields.remove("copy");
        self.summary.fields.remove("archiveParentId");
        let mut refs = Vec::new();
        if let Some(chat) = &mut self.chat {
            chat.revision = 0;
            visit_refs(&mut chat.data, &mut |id| refs.push(std::mem::take(id)));
        }
        refs
    }
}

fn visit_refs(data: &mut Value, f: &mut impl FnMut(&mut String)) {
    match data {
        Value::Object(map) => {
            if let Some(Value::String(id)) = map.get_mut("sessionId") {
                f(id);
            }
            for value in map.values_mut() {
                visit_refs(value, f);
            }
        }
        Value::Array(arr) => {
            for value in arr {
                visit_refs(value, f);
            }
        }
        _ => {}
    }
}

#[derive(Default)]
struct Blocks {
    digest: Sha256,
    bytes: u64,
}

impl Blocks {
    fn account(&mut self, size: usize, max: usize) -> Result<()> {
        self.bytes += size as u64 + 4;
        if size > max || self.bytes > MAX_TOTAL {
            return Err(
                "归档超出限制。单条日志最多 1 GB，单条会话的元数据最多 128 MiB，全库最多 64 GiB。"
                    .into(),
            );
        }
        self.digest.update((size as u32).to_le_bytes());
        Ok(())
    }
    fn put(&mut self, writer: &mut impl Write, bytes: &[u8], max: usize) -> Result<()> {
        self.account(bytes.len(), max)?;
        self.digest.update(bytes);
        writer.write_all(&(bytes.len() as u32).to_le_bytes())?;
        writer.write_all(bytes)?;
        Ok(())
    }
    fn get(&mut self, reader: &mut impl Read, max: usize) -> Result<Vec<u8>> {
        let mut len = [0u8; 4];
        reader.read_exact(&mut len)?;
        let size = u32::from_le_bytes(len) as usize;
        self.account(size, max)?;
        let mut buf = Vec::new();
        reader.take(size as u64).read_to_end(&mut buf)?;
        if buf.len() != size {
            return Err("归档被截断。".into());
        }
        self.digest.update(&buf);
        Ok(buf)
    }
}

pub(super) fn write(
    db: &mut Connection,
    mut file: impl Write,
    selected: Option<Vec<String>>,
) -> Result<Value> {
    let tx = db.transaction()?;
    let task = selected.is_some();
    let ids = match selected {
        Some(ids) => {
            if ids.is_empty() || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
                return Err("任务为空或包含重复的会话。".into());
            }
            ids
        }
        None => {
            let mut stmt = tx.prepare("SELECT id FROM conversations ORDER BY id")?;
            let rows = stmt.query_map([], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<String>>>()?
        }
    };
    let header = Header {
        kind: if task { "task" } else { "library" }.into(),
        count: ids.len(),
    };
    if header.count > MAX_ITEMS {
        return Err("归档中的会话数超过 100000 条。".into());
    }
    file.write_all(MAGIC)?;
    let mut out = zstd::stream::Encoder::new(file, 3)?;
    out.include_checksum(true)?;
    let mut blocks = Blocks::default();
    blocks.put(&mut out, &serde_json::to_vec(&header)?, 1024)?;
    let (mut logs, mut trash) = (0usize, 0usize);
    for id in ids {
        let record = Record::load(&tx, &id)?;
        record.validate(task)?;
        if record.summary.id != id {
            return Err("会话目录与标识不一致。".into());
        }
        trash += usize::from(record.deleted_at.is_some());
        logs += record.logs.len();
        blocks.put(&mut out, &serde_json::to_vec(&record)?, MAX_METADATA)?;
        let mut stmt =
            tx.prepare("SELECT body FROM logs WHERE conversation=?1 ORDER BY ordinal")?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            let body = row.get_ref(0)?.as_blob()?;
            std::str::from_utf8(body)?;
            blocks.put(&mut out, body, MAX_LOG)?;
        }
    }
    out.write_all(&blocks.digest.finalize())?;
    out.finish()?;
    tx.commit()?;
    Ok(json!({"kind":header.kind, "count":header.count, "logs":logs, "trash":trash}))
}

struct Match {
    id: String,
    refs: Vec<(String, String)>,
    parent: Option<String>,
    copy: bool,
}

struct Pending {
    original: String,
    staged: String,
    matches: Vec<Match>,
    conflict: bool,
    trashed: bool,
    chat: bool,
    thread: Thread,
}

#[derive(Default)]
struct Thread {
    native: Option<String>,
    parent: Option<String>,
    children: Vec<String>,
    preferred: Option<String>,
    copy: bool,
}

impl Thread {
    fn from_archive(summary: &mut Summary) -> Self {
        let fields = &mut summary.fields;
        let preferred = fields
            .remove("archiveParentId")
            .and_then(|v| v.as_str().map(str::to_owned));
        if fields.get("source").and_then(Value::as_str) != Some("codex") {
            return Self::default();
        }
        let thread = fields.get("tokenThread").unwrap_or(&Value::Null);
        let native = thread["id"].as_str().map(str::to_owned).or_else(|| {
            let identity: Value = serde_json::from_str(&summary.identity).ok()?;
            if identity[0] != "session" || identity[1] != "codex" {
                return None;
            }
            identity[2].as_str().map(str::to_owned)
        });
        Self {
            native,
            preferred,
            parent: thread["parent"]
                .as_str()
                .or_else(|| fields.get("taskParent")?.as_str())
                .map(str::to_owned),
            children: thread["children"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|child| child["id"].as_str().map(str::to_owned))
                .collect(),
            copy: fields.get("copy").and_then(Value::as_bool).unwrap_or(false),
        }
    }
}

// Match the viewer's declared parent or unique spawn claim. Never trust a
// local ID supplied by an archive unless the native parent also matches.
fn parent_indices(rows: &[Pending]) -> Vec<Option<usize>> {
    let mut owners = HashMap::<&str, HashSet<&str>>::new();
    let mut threads = HashMap::<&str, Vec<usize>>::new();
    for (index, row) in rows.iter().enumerate() {
        if let Some(native) = row.thread.native.as_deref() {
            threads.entry(native).or_default().push(index);
            for child in &row.thread.children {
                owners.entry(child).or_default().insert(native);
            }
        }
    }
    rows.iter()
        .map(|row| {
            let native = row.thread.native.as_deref()?;
            let parent = row.thread.parent.as_deref().or_else(|| {
                let set = owners.get(native)?;
                if set.len() != 1 {
                    return None;
                }
                set.iter().next().copied()
            })?;
            if native == parent {
                return None;
            }
            threads.get(parent)?.iter().copied().min_by_key(|&idx| {
                let candidate = &rows[idx];
                (
                    candidate.trashed != row.trashed,
                    !candidate.thread.children.iter().any(|id| id == native),
                    row.thread.preferred.as_ref() != Some(&candidate.original),
                    candidate.thread.copy,
                )
            })
        })
        .collect()
}

fn matches(
    db: &Connection,
    staged: &str,
    mut record: Record,
    candidates: &[String],
) -> Result<Vec<Match>> {
    let mut matches = Vec::new();
    let refs = record.comparable();
    // Preferred candidate first when popped from the back.
    for candidate in candidates.iter().rev() {
        let mut prior = Record::load(db, candidate)?;
        let parent = prior
            .summary
            .fields
            .get("archiveParentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let copy = prior
            .summary
            .fields
            .get("copy")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let prior_refs = prior.comparable();
        if record != prior || refs.len() != prior_refs.len() {
            continue;
        }
        // Matching labels or manifests alone never justify discarding data.
        let equal: bool = db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM logs a LEFT JOIN logs b
              ON b.conversation=?2 AND a.ordinal=b.ordinal WHERE a.conversation=?1
              AND (b.ordinal IS NULL OR a.body != b.body))",
            params![staged, candidate],
            |r| r.get(0),
        )?;
        if equal {
            matches.push(Match {
                id: candidate.clone(),
                parent,
                copy,
                refs: refs.iter().cloned().zip(prior_refs).collect(),
            });
        }
    }
    Ok(matches)
}

fn merge(db: &Connection, mut rows: Vec<Pending>, kind: &str) -> Result<Value> {
    let parents = parent_indices(&rows);
    let mut mapping = HashMap::<String, String>::new();
    let mut claimed = HashSet::new();
    for row in &mut rows {
        while row
            .matches
            .last()
            .is_some_and(|m| !claimed.insert(m.id.clone()))
        {
            row.matches.pop();
        }
        let target = row.matches.last().map(|m| &m.id).unwrap_or(&row.staged);
        mapping.insert(row.original.clone(), target.clone());
    }
    // A duplicate must also refer to the same imported chat and parent
    // versions. Every failed candidate is removed, even for cyclic references.
    loop {
        let mut changed = false;
        for (index, parent) in parents.iter().enumerate() {
            let Some(m) = rows[index].matches.last() else {
                continue;
            };
            let different_parent = parent.is_some_and(|i| {
                let p = &rows[i];
                let copied = p.matches.last().map_or(p.conflict, |m| m.copy);
                (copied || m.parent.is_some()) && m.parent.as_ref() != mapping.get(&p.original)
            });
            if different_parent
                || m.refs
                    .iter()
                    .any(|(old, new)| mapping.get(old).unwrap_or(old) != new)
            {
                claimed.remove(&m.id);
                let row = &mut rows[index];
                row.matches.pop();
                while row
                    .matches
                    .last()
                    .is_some_and(|m| !claimed.insert(m.id.clone()))
                {
                    row.matches.pop();
                }
                let target = row.matches.last().map(|m| &m.id).unwrap_or(&row.staged);
                mapping.insert(row.original.clone(), target.clone());
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    let count = rows.len();
    let (mut ids, mut conflicts, mut trash) = (Vec::new(), 0usize, 0usize);
    for (index, row) in rows.iter().enumerate() {
        if !row.matches.is_empty() {
            db.execute("DELETE FROM conversations WHERE id=?1", [&row.staged])?;
            continue;
        }
        if let Some(parent) = parents[index].map(|i| &rows[i]) {
            if parent.matches.last().map_or(parent.conflict, |m| m.copy)
                || row.thread.preferred.is_some()
            {
                db.execute("UPDATE conversations SET metadata=json_set(metadata,'$.archiveParentId',?2) WHERE id=?1",
                    params![row.staged, mapping[&parent.original]])?;
            }
        }
        if row.chat {
            let text: String = db.query_row(
                "SELECT data FROM analysis_chats WHERE conversation=?1",
                [&row.staged],
                |r| r.get(0),
            )?;
            let mut chat: Value = serde_json::from_str(&text)?;
            visit_refs(&mut chat, &mut |id| {
                if let Some(next) = mapping.get(id) {
                    id.clone_from(next);
                }
            });
            db.execute(
                "UPDATE analysis_chats SET data=?2 WHERE conversation=?1",
                params![row.staged, serde_json::to_string(&chat)?],
            )?;
        }
        conflicts += usize::from(row.conflict);
        trash += usize::from(row.trashed);
        ids.push(&row.staged);
    }
    Ok(
        json!({"kind":kind,"count":count,"added":ids.len(),"skipped":count-ids.len(),
        "conflicts":conflicts,"trash":trash,"ids":ids}),
    )
}

pub(super) fn read(db: &mut Connection, mut file: impl Read) -> Result<Value> {
    let mut magic = [0u8; MAGIC.len()];
    file.read_exact(&mut magic)?;
    if magic != MAGIC {
        return Err("请选择受支持的 Trajectory Desk .tjd 归档。".into());
    }
    let mut reader = zstd::stream::Decoder::new(file)?.single_frame();
    reader.window_log_max(27)?;
    let mut blocks = Blocks::default();
    let header: Header = serde_json::from_slice(&blocks.get(&mut reader, 1024)?)?;
    let task = header.kind == "task";
    if header.count > MAX_ITEMS
        || (task && header.count == 0)
        || (!task && header.kind != "library")
    {
        return Err("归档类型或会话数量无效。".into());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut occupied = HashSet::new();
    let mut families = HashMap::<String, Vec<String>>::new();
    {
        let mut stmt = tx.prepare("SELECT id,identity FROM conversations ORDER BY id")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            occupied.insert(id.clone());
            families.entry(row.get(1)?).or_default().push(id);
        }
    }
    // Stage each log once under a fresh or unused ID. Any parse error, disk
    // error or failed integrity check rolls back the whole transaction.
    let mut pending = Vec::new();
    let mut seen = HashSet::new();
    for _ in 0..header.count {
        let mut record: Record = serde_json::from_slice(&blocks.get(&mut reader, MAX_METADATA)?)?;
        record.validate(task)?;
        record.detach();
        let thread = Thread::from_archive(&mut record.summary);
        let chat = record.chat.is_some();
        let original = record.summary.id.clone();
        if !seen.insert(original.clone()) {
            return Err("归档中存在重复的会话标识。".into());
        }
        let candidates = families.entry(record.summary.identity.clone()).or_default();
        if let Some(index) = candidates.iter().position(|id| id == &original) {
            candidates.swap(0, index);
        }
        let conflict = occupied.contains(&original) || !candidates.is_empty();
        if conflict {
            record.summary.fields.insert("copy".into(), json!(true));
        }
        while !occupied.insert(record.summary.id.clone()) {
            record.summary.id = uuid::Uuid::new_v4().to_string();
        }
        record.insert(&tx)?;
        let staged = record.summary.id.clone();
        let trashed = record.deleted_at.is_some();
        for (i, log) in record.logs.iter().enumerate() {
            let raw = blocks.get(&mut reader, MAX_LOG)?;
            std::str::from_utf8(&raw)?;
            tx.execute(
                "INSERT INTO logs(conversation,ordinal,metadata,body) VALUES(?1,?2,?3,?4)",
                params![staged, i as i64, serde_json::to_string(log)?, raw],
            )?;
        }
        let matches = matches(&tx, &staged, record, candidates)?;
        pending.push(Pending {
            original,
            staged,
            matches,
            conflict,
            trashed,
            thread,
            chat,
        });
    }
    let mut digest = [0u8; 32];
    reader.read_exact(&mut digest)?;
    if digest[..] != blocks.digest.finalize()[..]
        || reader.read(&mut [0u8])? != 0
        || !reader.finish().fill_buf()?.is_empty()
    {
        return Err("归档校验失败，文件已损坏或包含多余数据。".into());
    }
    let result = merge(&tx, pending, &header.kind)?;
    if result["added"] == 0 {
        // Avoid growing the library file with empty pages after reimporting
        // a large backup that was entirely identical.
        tx.rollback()?;
    } else {
        tx.commit()?;
    }
    Ok(result)
}
