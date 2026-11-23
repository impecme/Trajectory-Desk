#[cfg(test)]
#[path = "library_tests.rs"]
mod tests;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{fs, path::PathBuf, sync::Mutex, time::Duration};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Debug, Deserialize, Serialize, PartialEq)]
pub struct Revision {
    id: String,
    revision: i64,
}

#[derive(Deserialize, Serialize)]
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
            1 | 2 => (),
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
        self.with_connection(|db| {
            // Take the bookmark, metadata and bytes from the same SQLite snapshot.
            let tx = db.transaction()?;
            let Some(row) = summary(&tx, id)? else { return Ok(Vec::new()) };
            let unchanged = known_manifest.is_some() && row.fields.get("manifest") == known_manifest.as_ref();
            let mut bytes = Vec::new();
            let mut logs = Vec::new();
            if !unchanged {
                let mut query = tx.prepare("SELECT metadata, body FROM logs WHERE conversation=?1 ORDER BY ordinal")?;
                let mut rows = query.query([id])?;
                while let Some(log) = rows.next()? {
                    let meta: String = log.get(0)?;
                    let body = log.get_ref(1)?.as_blob()?;
                    logs.push((serde_json::from_str::<Value>(&meta)?, body.len()));
                    bytes.extend_from_slice(body);
                }
            }
            tx.commit()?;
            // Raw UTF-8 logs, then their JSON directory, then its little-endian byte length.
            let offset = bytes.len();
            serde_json::to_writer(&mut bytes, &json!({"summary":row,"logs":logs,"unchanged":unchanged}))?;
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
            Operation::ReadAnalysisChat { id } => {
                let chat: Option<(i64, String)> = db
                    .query_row(
                        "SELECT revision, data FROM analysis_chats WHERE conversation=?1",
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
                    "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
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
                db.execute("DELETE FROM conversations WHERE id=?1", [id])?;
                Ok(Value::Null)
            }
        })
    }
}

fn summaries(db: &Connection, identity: Option<&str>) -> Result<Value> {
    let (sql, args) = match identity {
        Some(key) => (
            "SELECT metadata FROM conversations WHERE identity=?1 ORDER BY id",
            vec![key],
        ),
        None => ("SELECT metadata FROM conversations ORDER BY id", vec![]),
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
            "SELECT metadata FROM conversations WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(text.map(|s| serde_json::from_str(&s)).transpose()?)
}

fn body(db: &Connection, id: &str, root_only: bool) -> Result<Value> {
    let sql = if root_only {
        "SELECT metadata, CAST(body AS TEXT) FROM logs
         WHERE conversation=?1 AND json_extract(metadata,'$.slot')=''"
    } else {
        "SELECT metadata, CAST(body AS TEXT) FROM logs WHERE conversation=?1 ORDER BY ordinal"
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
        WHERE conversations.identity=excluded.identity",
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
    if row.fields.get(field) != Some(&value) {
        row.fields.insert(field.to_string(), value);
        row.revision += 1;
        write_summary(&tx, &row)?;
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
        let mut query =
            tx.prepare("SELECT id,revision FROM conversations WHERE identity=?1 ORDER BY id")?;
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
    if let Some(row) = next {
        let revision = expected
            .iter()
            .find(|v| v.id == row.id)
            .map_or(0, |v| v.revision);
        if row.identity != identity || row.revision != revision + 1 {
            return Err("会话修订版本不匹配。".into());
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
