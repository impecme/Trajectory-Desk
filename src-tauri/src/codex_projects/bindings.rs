use super::Request;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::{
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) struct Binding {
    pub(super) path: PathBuf,
    _lock: File,
}

fn error(e: impl std::fmt::Display) -> String {
    format!("无法保存 Codex 项目关联：{e}")
}

impl Binding {
    pub(super) fn acquire(profile: &Path, r: &Request) -> Result<Self, String> {
        fs::create_dir_all(profile).map_err(error)?;
        let mut db = Connection::open(profile.join("codex-analysis.sqlite3")).map_err(error)?;
        db.busy_timeout(Duration::from_secs(10)).map_err(error)?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS projects(source TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
            CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY, source TEXT NOT NULL REFERENCES projects(source), chat TEXT NOT NULL, UNIQUE(source,chat));").map_err(error)?;
        let root = profile.join("Codex Projects");
        fs::create_dir_all(&root).map_err(error)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(error)?;
        let existing: Option<String> = tx
            .query_row(
                "SELECT name FROM projects WHERE source=?1",
                [&r.source_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(error)?;
        let name = match existing {
            Some(v) => v,
            None => {
                let base =
                    crate::analysis::project_directory_name(&r.source_harness, &r.source_title);
                let mut i = 1;
                let name = loop {
                    let name = if i == 1 {
                        base.clone()
                    } else {
                        format!("{base} ({i})")
                    };
                    let reserved: bool = tx
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM projects WHERE name=?1)",
                            [&name],
                            |row| row.get(0),
                        )
                        .map_err(error)?;
                    if !reserved {
                        match fs::create_dir(root.join(&name)) {
                            Ok(()) => break name,
                            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
                            Err(e) => return Err(error(e)),
                        }
                    }
                    i += 1;
                };
                tx.execute("INSERT INTO projects(source,token,name) VALUES(?1,lower(hex(randomblob(16))),?2)",
                    params![r.source_id,name]).map_err(error)?;
                name
            }
        };
        tx.execute(
            "INSERT INTO chats(source,chat) VALUES(?1,?2) ON CONFLICT DO NOTHING",
            params![r.source_id, r.chat_id],
        )
        .map_err(error)?;
        let row: i64 = tx
            .query_row(
                "SELECT id FROM chats WHERE source=?1 AND chat=?2",
                params![r.source_id, r.chat_id],
                |r| r.get(0),
            )
            .map_err(error)?;
        tx.commit().map_err(error)?;
        let path = root.join(&name);
        fs::create_dir_all(&path).map_err(error)?;
        let locks = profile.join("codex-chat-locks");
        fs::create_dir_all(&locks).map_err(error)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(locks.join(row.to_string()))
            .map_err(error)?;
        lock.try_lock()
            .map_err(|_| "这条 Codex 侧聊有请求正在运行，请稍后重试。".to_owned())?;
        Ok(Self { path, _lock: lock })
    }
}
