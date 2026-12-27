#[cfg(test)]
#[path = "library_tests.rs"]
mod tests;

pub mod archive;
#[path = "workspace.rs"]
pub mod workspace;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Debug, Deserialize, Serialize, PartialEq)]
pub struct Revision {
    id: String,
    revision: i64,
}

#[derive(Deserialize, Serialize, PartialEq)]
pub struct Summary {
    id: String,
    identity: String,
    revision: i64,
    #[serde(flatten)]
    fields: Map<String, Value>,
}

#[derive(Deserialize, Serialize)]
pub struct Log {
    text: String,
    #[serde(flatten)]
    metadata: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Operation {
    List,
    Family {
        identity: String,
    },
    Body {
        id: String,
        #[serde(default, rename = "rootOnly")]
        root_only: bool,
    },
    Open {
        id: String,
    },
    Commit {
        identity: String,
        expected: Vec<Revision>,
        summary: Option<Summary>,
        logs: Option<Vec<Log>>,
    },
    Bookmark {
        id: String,
        bookmark: Value,
    },
    Rename {
        id: String,
        title: String,
    },
    Pin {
        id: String,
        pinned: bool,
    },
    Project {
        id: String,
        project: String,
    },
    BulkProject {
        ids: Vec<String>,
        project: String,
    },
    BulkPin {
        ids: Vec<String>,
        pinned: bool,
    },
    Trash,
    Recycle {
        ids: Vec<String>,
    },
    Restore {
        ids: Vec<String>,
        expected: Option<Vec<Revision>>,
    },
    Purge {
        ids: Vec<String>,
        expected: Option<Vec<Revision>>,
    },
    ReadData {
        id: String,
        key: String,
    },
    WriteData {
        id: String,
        key: String,
        data: Value,
        #[serde(default, deserialize_with = "provided_value")]
        expected: Option<Value>,
    },
    ReadAnalysisChat {
        id: String,
    },
    SaveAnalysisChat {
        id: String,
        revision: i64,
        data: Value,
    },
    Delete {
        id: String,
    },
}

// A supplied null means that the key must still be absent or null.
fn provided_value<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> std::result::Result<Option<Value>, D::Error> {
    Value::deserialize(de).map(Some)
}

pub struct Library {
    directory: PathBuf,
    connection: Mutex<Option<Connection>>,
}

impl Library {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            connection: Mutex::new(None),
        }
    }

    fn connect(&self) -> Result<Connection> {
        fs::create_dir_all(&self.directory)?;
        let mut db = Connection::open(self.directory.join("library.sqlite3"))?;
        db.busy_timeout(Duration::from_secs(8))?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        match version {
            0 => tx.execute_batch(
                "CREATE TABLE conversations (
                    id TEXT PRIMARY KEY NOT NULL, identity TEXT NOT NULL,
                    revision INTEGER NOT NULL, metadata TEXT NOT NULL);
                 CREATE INDEX by_identity ON conversations(identity, id);
                 CREATE TABLE logs (
                    conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                    ordinal INTEGER NOT NULL, metadata TEXT NOT NULL, body BLOB NOT NULL,
                    PRIMARY KEY(conversation, ordinal));
                 PRAGMA user_version=1;",
            )?,
            1..=3 => (),
            _ => return Err("这个会话库由更新版本创建，请使用新版 Trajectory Desk。".into()),
        }
        if version < 2 {
            tx.execute_batch(
                "CREATE TABLE analysis_chats (
                    conversation TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL, data TEXT NOT NULL);
                 PRAGMA user_version=2;",
            )?;
        }
        if version < 3 {
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS recycle_bin (
                    conversation TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                    deleted_at INTEGER NOT NULL);
                 CREATE TABLE IF NOT EXISTS conversation_data (
                    conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                    key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(conversation,key));
                 CREATE VIEW IF NOT EXISTS active_conversations AS
                    SELECT c.* FROM conversations c
                    WHERE NOT EXISTS (SELECT 1 FROM recycle_bin r WHERE r.conversation=c.id);
                 PRAGMA user_version=3;",
            )?;
        }
        tx.commit()?;
        Ok(db)
    }

    fn with_connection<T>(&self, action: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut guard = self.connection.lock().map_err(|_| "数据库连接中断。")?;
        if guard.is_none() {
            *guard = Some(self.connect()?);
        }
        action(guard.as_mut().ok_or("无法打开会话库。")?)
    }

    pub fn open_reader(&self, id: &str, known_manifest: Option<Value>) -> Result<Vec<u8>> {
        self.reader_payload(id, known_manifest, false)
    }

    pub fn reader_payload(&self, id: &str, known_manifest: Option<Value>, lazy: bool) -> Result<Vec<u8>> {
        self.with_connection(|db| {
            // Take the bookmark, metadata and bytes from the same SQLite snapshot.
            let tx = db.transaction()?;
            let Some(row) = summary(&tx, id)? else {
                return Ok(Vec::new());
            };
            let unchanged =
                known_manifest.is_some() && row.fields.get("manifest") == known_manifest.as_ref();
            let mut bytes = Vec::new();
            let mut logs = Vec::new();
            if !unchanged {
                let slot = row.fields.get("bookmark").and_then(|v| v["slot"].as_str()).unwrap_or("");
                let mut query = tx.prepare(
                    "SELECT metadata, CASE WHEN ?2=0 OR COALESCE(json_extract(metadata,'$.slot'),'')=?3
                        THEN body END, length(body) FROM logs WHERE conversation=?1 ORDER BY ordinal",
                )?;
                let mut rows = query.query(params![id, lazy, slot])?;
                while let Some(log) = rows.next()? {
                    let meta: String = log.get(0)?;
                    let body = log.get_ref(1)?.as_blob_or_null()?;
                    let value = serde_json::from_str::<Value>(&meta)?;
                    if let Some(body) = body {
                        logs.push(json!([value,body.len()]));
                        bytes.extend_from_slice(body);
                    } else {
                        logs.push(json!([value,null,log.get::<_,i64>(2)?]));
                    }
                }
            }
            tx.commit()?;
            // Raw UTF-8 logs, then their JSON directory, then its little-endian byte length.
            let offset = bytes.len();
            serde_json::to_writer(
                &mut bytes,
                &json!({"summary":row,"logs":logs,"unchanged":unchanged}),
            )?;
            let size = u32::try_from(bytes.len() - offset)?;
            bytes.extend_from_slice(&size.to_le_bytes());
            Ok(bytes)
        })
    }

    pub fn execute(&self, operation: Operation) -> Result<Value> {
        self.with_connection(|db| match operation {
            Operation::List => summaries(db, None),
            Operation::Family { identity } => summaries(db, Some(&identity)),
            Operation::Body { id, root_only } => body(db, &id, root_only),
            Operation::Open { id } => {
                let tx = db.transaction()?;
                let item = match summary(&tx, &id)? {
                    Some(row) => json!({"summary":row,"record":body(&tx, &id, false)?}),
                    None => Value::Null,
                };
                tx.commit()?;
                Ok(item)
            }
            Operation::Commit {
                identity,
                expected,
                summary,
                logs,
            } => commit_import(db, &identity, &expected, summary, logs),
            Operation::Bookmark { id, bookmark } => edit_field(db, &id, "bookmark", bookmark),
            Operation::Rename { id, title } => {
                let name = title.trim();
                if name.is_empty() || name.chars().count() > 240 {
                    return Err("标题应为 1 至 240 个字符。".into());
                }
                edit_field(db, &id, "customTitle", json!(name))
            }
            Operation::Pin { id, pinned } => edit_field(db, &id, "pinned", json!(pinned)),
            Operation::Project { id, project } => edit_field(db, &id, "customProject", project_name(&project)?),
            Operation::BulkPin { ids, pinned } => batch(db, &ids, Change::Field("pinned", json!(pinned))),
            Operation::BulkProject { ids, project } => batch(db, &ids, Change::Field("customProject", project_name(&project)?)),
            Operation::Trash => trash(db),
            Operation::Recycle { ids } => batch(db, &ids, Change::Recycle),
            Operation::Restore { ids, expected } => batch(db, &ids, Change::Restore(expected)),
            Operation::Purge { ids, expected } => batch(db, &ids, Change::Purge(expected)),
            Operation::ReadData { id, key } => read_data(db, &id, &key),
            Operation::WriteData { id, key, data, expected } => {
                validate_key(&key)?;
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if summary(&tx, &id)?.is_none() || (expected.is_some() && expected.as_ref() != Some(&read_data(&tx, &id, &key)?)) {
                    return Ok(Value::Bool(false));
                }
                tx.execute(
                    "INSERT INTO conversation_data(conversation,key,data) VALUES(?1,?2,?3)
                     ON CONFLICT(conversation,key) DO UPDATE SET data=excluded.data",
                    params![id, key, serde_json::to_string(&data)?],
                )?;
                tx.commit()?;
                Ok(Value::Bool(true))
            }
            Operation::ReadAnalysisChat { id } => {
                let chat: Option<(i64, String)> = db
                    .query_row(
                        "SELECT a.revision, a.data FROM analysis_chats a
                         JOIN active_conversations c ON c.id=a.conversation WHERE a.conversation=?1",
                        [id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                match chat {
                    Some((revision, text)) => {
                        let data: Value = serde_json::from_str(&text)?;
                        Ok(json!({"revision":revision, "data":data}))
                    }
                    None => Ok(Value::Null),
                }
            }
            Operation::SaveAnalysisChat { id, revision, data } => {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let exists: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM active_conversations WHERE id=?1)",
                    [&id],
                    |r| r.get(0),
                )?;
                if !exists {
                    return Ok(Value::Null);
                }
                let text = serde_json::to_string(&data)?;
                let saved = if revision == 0 {
                    tx.execute(
                        "INSERT INTO analysis_chats(conversation,revision,data)
                         VALUES(?1,1,?2) ON CONFLICT DO NOTHING",
                        params![id, text],
                    )?
                } else {
                    tx.execute(
                        "UPDATE analysis_chats SET data=?2,revision=revision+1
                         WHERE conversation=?1 AND revision=?3",
                        params![id, text, revision],
                    )?
                };
                if saved != 1 {
                    return Err("另一个窗口已更新这条分析对话。请保留当前草稿并重新打开软件，以加载最新记录。".into());
                }
                tx.commit()?;
                Ok(json!(revision + 1))
            }
            Operation::Delete { id } => {
                db.execute("DELETE FROM conversations WHERE id=?1 AND id IN
                            (SELECT id FROM active_conversations WHERE id=?1)", [id])?;
                Ok(Value::Null)
            }
        })
    }
}

fn summaries(db: &Connection, identity: Option<&str>) -> Result<Value> {
    let (sql, args) = match identity {
        Some(key) => (
            "SELECT metadata FROM active_conversations WHERE identity=?1 ORDER BY id",
            vec![key],
        ),
        None => (
            "SELECT metadata FROM active_conversations ORDER BY id",
            vec![],
        ),
    };
    let mut query = db.prepare(sql)?;
    let mut rows = query.query(rusqlite::params_from_iter(args))?;
    let mut values = Vec::new();
    while let Some(row) = rows.next()? {
        let text: String = row.get(0)?;
        values.push(serde_json::from_str::<Value>(&text)?);
    }
    Ok(Value::Array(values))
}

fn summary(db: &Connection, id: &str) -> Result<Option<Summary>> {
    let text: Option<String> = db
        .query_row(
            "SELECT metadata FROM active_conversations WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(text.map(|s| serde_json::from_str(&s)).transpose()?)
}

fn body(db: &Connection, id: &str, root_only: bool) -> Result<Value> {
    let sql = if root_only {
        "SELECT metadata, CAST(body AS TEXT) FROM logs
         WHERE conversation=?1 AND json_extract(metadata,'$.slot')=''
           AND EXISTS(SELECT 1 FROM active_conversations WHERE id=?1)"
    } else {
        "SELECT metadata, CAST(body AS TEXT) FROM logs WHERE conversation=?1
           AND EXISTS(SELECT 1 FROM active_conversations WHERE id=?1) ORDER BY ordinal"
    };
    let mut query = db.prepare(sql)?;
    let mut rows = query.query([id])?;
    let mut logs = Vec::new();
    while let Some(row) = rows.next()? {
        let metadata: String = row.get(0)?;
        let mut fields: Map<String, Value> = serde_json::from_str(&metadata)?;
        fields.insert("text".into(), Value::String(row.get(1)?));
        logs.push(Value::Object(fields));
    }
    if logs.is_empty() {
        return Ok(Value::Null);
    }
    Ok(json!({"id":id,"logs":logs}))
}

fn write_summary(db: &Connection, row: &Summary) -> Result<()> {
    let updated = db.execute(
        "INSERT INTO conversations(id,identity,revision,metadata) VALUES(?1,?2,?3,?4)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,metadata=excluded.metadata
        WHERE conversations.identity=excluded.identity AND conversations.revision+1=excluded.revision
          AND NOT EXISTS(SELECT 1 FROM recycle_bin WHERE conversation=excluded.id)",
        params![
            row.id,
            row.identity,
            row.revision,
            serde_json::to_string(row)?
        ],
    )?;
    if updated != 1 {
        return Err("会话标识发生冲突。".into());
    }
    Ok(())
}

fn edit_field(db: &mut Connection, id: &str, field: &str, value: Value) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(mut row) = summary(&tx, id)? else {
        return Ok(Value::Bool(false));
    };
    set_field(&tx, &mut row, field, &value)?;
    tx.commit()?;
    Ok(Value::Bool(true))
}

fn validate_key(key: &str) -> Result<()> {
    if key.trim().is_empty() || key.len() > 256 || key.chars().any(char::is_control) {
        return Err("会话数据键无效。".into());
    }
    Ok(())
}

fn read_data(db: &Connection, id: &str, key: &str) -> Result<Value> {
    validate_key(key)?;
    let text: Option<String> = db
        .query_row(
            "SELECT d.data FROM conversation_data d
         JOIN active_conversations c ON c.id=d.conversation WHERE d.conversation=?1 AND d.key=?2",
            params![id, key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(match text {
        Some(json) => serde_json::from_str(&json)?,
        None => Value::Null,
    })
}

fn project_name(project: &str) -> Result<Value> {
    let project = project.trim();
    if project.chars().count() > 280 || project.chars().any(char::is_control) {
        return Err("项目名不能包含控制字符或超过 280 个字符。".into());
    }
    Ok(if project.is_empty() {
        Value::Null
    } else {
        json!(project)
    })
}

fn bump(row: &mut Summary) -> Result<()> {
    row.revision = row.revision.checked_add(1).ok_or("会话修订版本无效。")?;
    Ok(())
}

fn set_field(db: &Connection, row: &mut Summary, field: &str, value: &Value) -> Result<()> {
    let changed = if field == "customProject" && value.is_null() {
        row.fields.remove(field).is_some()
    } else if row.fields.get(field) != Some(value) {
        row.fields.insert(field.into(), value.clone());
        true
    } else {
        false
    };
    if changed {
        bump(row)?;
        write_summary(db, row)?;
    }
    Ok(())
}

fn trash(db: &Connection) -> Result<Value> {
    let mut stmt = db.prepare(
        "SELECT c.metadata,r.deleted_at FROM recycle_bin r JOIN conversations c ON c.id=r.conversation
         ORDER BY r.deleted_at DESC, c.id",
    )?;
    let mut rows = stmt.query([])?;
    let mut values = Vec::new();
    while let Some(row) = rows.next()? {
        let mut entry: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
        entry["deletedAt"] = json!(row.get::<_, i64>(1)?);
        values.push(entry);
    }
    Ok(Value::Array(values))
}

enum Change {
    Field(&'static str, Value),
    Recycle,
    Restore(Option<Vec<Revision>>),
    Purge(Option<Vec<Revision>>),
}

fn batch(db: &mut Connection, ids: &[String], change: Change) -> Result<Value> {
    if ids.is_empty() || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err("请选择会话，每条只能选择一次。".into());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let deleted_at = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
    let stale = "所选会话已发生变化，本次操作已取消。请重新选择。";
    if let Change::Restore(Some(expected)) | Change::Purge(Some(expected)) = &change {
        if expected.len() != ids.len() { return Err(stale.into()); }
        let mut check = tx.prepare("SELECT revision FROM conversations WHERE id=?1")?;
        for (id, prior) in ids.iter().zip(expected) {
            if id != &prior.id || check.query_row([id],|r| r.get::<_,i64>(0)).optional()? != Some(prior.revision) {
                return Err(stale.into());
            }
        }
    }
    for id in ids {
        if matches!(change, Change::Purge(_)) {
            if tx.execute(
                "DELETE FROM conversations WHERE id=?1 AND EXISTS
                           (SELECT 1 FROM recycle_bin WHERE conversation=?1)",
                [id],
            )? != 1
            {
                return Err(stale.into());
            }
            continue;
        }
        if matches!(change, Change::Restore(_))
            && tx.execute("DELETE FROM recycle_bin WHERE conversation=?1", [id])? != 1
        {
            return Err(stale.into());
        }
        let mut row = summary(&tx, id)?.ok_or(stale)?;
        if let Change::Field(field, value) = &change {
            set_field(&tx, &mut row, field, value)?;
            continue;
        }
        bump(&mut row)?;
        write_summary(&tx, &row)?;
        if matches!(change, Change::Recycle) {
            tx.execute(
                "INSERT INTO recycle_bin(conversation,deleted_at) VALUES(?1,?2)",
                params![id, deleted_at],
            )?;
            tx.execute(
                "UPDATE analysis_chats SET revision=revision+1 WHERE conversation=?1",
                [id],
            )?;
        }
    }
    tx.commit()?;
    Ok(Value::Bool(true))
}

fn commit_import(
    db: &mut Connection,
    identity: &str,
    expected: &[Revision],
    next: Option<Summary>,
    logs: Option<Vec<Log>>,
) -> Result<Value> {
    // Comparison of the potentially large log contents happens outside the lock.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let actual = {
        let mut query = tx.prepare(
            "SELECT id,revision FROM active_conversations WHERE identity=?1 ORDER BY id",
        )?;
        let rows = query.query_map([identity], |r| {
            Ok(Revision {
                id: r.get(0)?,
                revision: r.get(1)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if actual != expected {
        return Ok(Value::Bool(false));
    }
    if let Some(mut row) = next {
        let revision = expected
            .iter()
            .find(|v| v.id == row.id)
            .map_or(0, |v| v.revision);
        if row.identity != identity || revision.checked_add(1) != Some(row.revision) {
            return Err("会话修订版本不匹配。".into());
        }
        // Preserve local organization even for clients that omit these fields
        // when refreshing a source.
        if revision != 0 {
            if let Some(previous) = summary(&tx, &row.id)? {
                for key in ["customProject","customTitle","pinned","archiveParentId"] {
                    if let Some(value) = previous.fields.get(key) {
                        row.fields.insert(key.into(), value.clone());
                    } else {
                        row.fields.remove(key);
                    }
                }
            }
        }
        write_summary(&tx, &row)?;
        if let Some(logs) = logs {
            if logs.is_empty() {
                return Err("缺少会话主日志。".into());
            }
            tx.execute("DELETE FROM logs WHERE conversation=?1", [&row.id])?;
            let mut insert = tx.prepare(
                "INSERT INTO logs(conversation,ordinal,metadata,body) VALUES(?1,?2,?3,?4)",
            )?;
            for (i, log) in logs.into_iter().enumerate() {
                insert.execute(params![
                    row.id,
                    i as i64,
                    serde_json::to_string(&log.metadata)?,
                    log.text.as_bytes()
                ])?;
            }
        } else if revision == 0 {
            return Err("新增会话需要包含原始日志。".into());
        }
    }
    tx.commit()?;
    Ok(Value::Bool(true))
}
