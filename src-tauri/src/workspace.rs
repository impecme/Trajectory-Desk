//! Selective reads for the desktop trajectory workspace.
use super::{summary, Library, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{fs, io::Read, path::Path, sync::Arc, time::UNIX_EPOCH};
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

fn project_in_header(bytes: &[u8]) -> Option<String> {
    for line in bytes.split(|b| *b == b'\n').take(64) {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        for name in [
            "/payload/cwd",
            "/cwd",
            "/workspace",
            "/workingDirectory",
            "/data/cwd",
            "/project",
        ] {
            if let Some(text) = v.pointer(name).and_then(Value::as_str) {
                if !text.trim().is_empty() && text.len() <= 4096 {
                    return Some(text.trim().to_owned());
                }
            }
        }
    }
    None
}

impl Library {
    fn read_slot(&self, id: &str, slot: &str, hash: &str) -> Result<Vec<u8>> {
        self.with_connection(|db| {
            let bytes = db
                .query_row(
                    "SELECT l.body FROM logs l JOIN active_conversations c ON c.id=l.conversation
                 WHERE c.id=?1 AND COALESCE(json_extract(l.metadata,'$.slot'),'')=?2
                 AND json_extract(l.metadata,'$.hash')=?3",
                    params![id, slot, hash],
                    |r| r.get::<_, Vec<u8>>(0),
                )
                .optional()?;
            bytes.ok_or_else(|| "轨迹已更新或移除，请刷新后重试。".into())
        })
    }

    fn project_hints(&self, ids: &[String]) -> Result<Value> {
        self.with_connection(|db| {
            let mut stmt = db.prepare(
                "SELECT substr(l.body,1,32768) FROM logs l JOIN active_conversations c ON c.id=l.conversation
                 WHERE c.id=?1 AND l.ordinal=0")?;
            let mut result = serde_json::Map::new();
            for id in ids {
                let hint = stmt.query_row([id], |r| Ok(project_in_header(r.get_ref(0)?.as_blob()?))).optional()?;
                if let Some(Some(text)) = hint { result.insert(id.clone(), json!(text)); }
            }
            Ok(Value::Object(result))
        })
    }

    // Only a file chosen in our own native picker can become a source. In
    // particular, imported metadata and links never supply a local path.
    fn source_path(
        &self,
        id: &str,
        action: &str,
        path: Option<&Path>,
        saved: Option<&str>,
    ) -> Result<Option<(String, String)>> {
        self.with_connection(|db| {
            let tx = db.transaction()?;
            if summary(&tx, id)?.is_none() {
                return Err("会话已移除。".into());
            }
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS local_sources (
                conversation TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
                path TEXT NOT NULL, stamp TEXT NOT NULL);
                CREATE TEMP TABLE IF NOT EXISTS candidate_sources (
                conversation TEXT PRIMARY KEY, path TEXT NOT NULL, stamp TEXT NOT NULL)",
            )?;
            match action {
                "choose" => {
                    let path = path.ok_or("未选择文件。")?.to_str().ok_or("路径无效。")?;
                    tx.execute(
                        "INSERT OR REPLACE INTO candidate_sources VALUES(?1,?2,?3)",
                        params![id, path, stamp(Path::new(path))?],
                    )?;
                }
                "cancel" => {
                    tx.execute("DELETE FROM candidate_sources WHERE conversation=?1", [id])?;
                    tx.commit()?;
                    return Ok(None);
                }
                "forget" => {
                    tx.execute("DELETE FROM candidate_sources WHERE conversation=?1", [id])?;
                    tx.execute("DELETE FROM local_sources WHERE conversation=?1", [id])?;
                }
                "accept" => {
                    // Commit the association only after the normal import path verified
                    // the conversation identity, branch prefix and parser diagnostics.
                    let saved = saved.ok_or("缺少文件标识。")?;
                    if tx.execute(
                        "INSERT OR REPLACE INTO local_sources SELECT * FROM candidate_sources
                         WHERE conversation=?1 AND stamp=?2",
                        params![id, saved],
                    )? != 1
                    {
                        return Err("待关联文件已变化，请重新选择。".into());
                    }
                    tx.execute("DELETE FROM candidate_sources WHERE conversation=?1", [id])?;
                }
                "acknowledge" => {
                    let stamp = saved.ok_or("缺少文件标识。")?;
                    if stamp.len() > 120 {
                        return Err("文件标识无效。".into());
                    }
                    tx.execute(
                        "UPDATE local_sources SET stamp=?2 WHERE conversation=?1",
                        params![id, stamp],
                    )?;
                }
                "status" | "read" | "candidate" => (),
                _ => return Err("不支持的源文件操作。".into()),
            }
            let record = tx
                .query_row(
                    if matches!(action, "choose" | "candidate") {
                        "SELECT path, stamp FROM candidate_sources WHERE conversation=?1"
                    } else {
                        "SELECT path, stamp FROM local_sources WHERE conversation=?1"
                    },
                    [id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?;
            tx.commit()?;
            Ok(record)
        })
    }
}

fn stamp(path: &Path) -> Result<String> {
    let info = fs::metadata(path)?;
    if !info.is_file() {
        return Err("源文件不可用。".into());
    }
    Ok(format!(
        "{}-{}",
        info.len(),
        info.modified()?.duration_since(UNIX_EPOCH)?.as_nanos()
    ))
}

#[tauri::command]
pub async fn read_log_slot(
    state: State<'_, Arc<Library>>,
    id: String,
    slot: String,
    hash: String,
) -> std::result::Result<tauri::ipc::Response, String> {
    let db = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        db.read_slot(&id, &slot, &hash)
            .map(tauri::ipc::Response::new)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_hints(
    state: State<'_, Arc<Library>>,
    ids: Vec<String>,
) -> std::result::Result<Value, String> {
    let db = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || db.project_hints(&ids).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_source(
    window: WebviewWindow,
    state: State<'_, Arc<Library>>,
    id: String,
    action: String,
    saved: Option<String>,
) -> std::result::Result<Value, String> {
    let db = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let selection = if action == "choose" {
            let Some(file) = window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title("关联这条会话的原始日志")
                .add_filter(
                    "原始轨迹",
                    &[
                        "jsonl", "ndjson", "json", "txt", "zip", "zst", "zstd", "html", "htm",
                    ],
                )
                .blocking_pick_file()
            else {
                return Ok(Value::Null);
            };
            let path = file.into_path().map_err(|e| e.to_string())?;
            stamp(&path).map_err(|e| e.to_string())?;
            Some(path)
        } else {
            None
        };
        let row = db
            .source_path(&id, &action, selection.as_deref(), saved.as_deref())
            .map_err(|e| e.to_string())?;
        let Some((path, stored)) = row else {
            return Ok(Value::Null);
        };
        let status = stamp(Path::new(&path)).map_err(|e| e.to_string())?;
        Ok(json!({"path":path,"stamp":status,"changed":status!=stored}))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_source_file(
    state: State<'_, Arc<Library>>,
    id: String,
    expected: String,
    candidate: Option<bool>,
) -> std::result::Result<tauri::ipc::Response, String> {
    let db = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let action = if candidate == Some(true) {
            "candidate"
        } else {
            "read"
        };
        let (path, _) = db
            .source_path(&id, action, None, None)
            .map_err(|e| e.to_string())?
            .ok_or("未关联文件。")?;
        let path = Path::new(&path);
        let verify = || {
            if stamp(path).map_err(|e| e.to_string())? != expected {
                Err("读取期间文件发生变化，请稍后再试。".to_string())
            } else {
                Ok(())
            }
        };
        verify()?;
        let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        verify()?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn startup_event() -> Option<String> {
    std::env::args_os()
        .nth(1)
        .and_then(|s| s.into_string().ok())
        .filter(|s| {
            s.len() <= 8192 && s.starts_with("tjd://event?") && !s.chars().any(char::is_control)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lazy_logs_require_current_identity_and_hash() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let db = Library::new(folder.path().into());
        db.with_connection(|c|{
            let summary=json!({"id":"abc","identity":"identity","revision":1,"manifest":[{"slot":"","hash":"h1"},{"slot":"s","hash":"h2"}]});
            c.execute("INSERT INTO conversations VALUES('abc','identity',1,?1)",[summary.to_string()])?;
            c.execute("INSERT INTO logs VALUES('abc',0,?1,?2)", params![r#"{"slot":"","hash":"h1"}"#,br#"{"payload":{"cwd":"/tmp/a"}}"#.as_slice()])?;
            c.execute("INSERT INTO logs VALUES('abc',1,?1,?2)",params![r#"{"slot":"s","hash":"h2"}"#,b"child-only".as_slice()])?;
            Ok(())
        })?;
        assert_eq!(db.project_hints(&["abc".into()])?["abc"], "/tmp/a");
        assert!(
            !String::from_utf8_lossy(&db.reader_payload("abc", None, true)?).contains("child-only")
        );
        assert_eq!(db.read_slot("abc", "s", "h2")?, b"child-only");
        assert!(db.read_slot("abc", "s", "h1").is_err());
        assert!(db.source_path("abc", "choose", None, None).is_err());
        assert!(db.source_path("abc", "status", None, None)?.is_none());
        let good = folder.path().join("good.jsonl");
        let wrong = folder.path().join("wrong.jsonl");
        fs::write(&good, "correct")?;
        fs::write(&wrong, "different")?;
        db.source_path("abc", "choose", Some(&good), None)?;
        assert!(db.source_path("abc", "status", None, None)?.is_none());
        let saved = db.source_path("abc", "accept", None, Some(&stamp(&good)?))?;
        db.source_path("abc", "choose", Some(&wrong), None)?;
        assert!(db
            .source_path("abc", "accept", None, Some(&stamp(&good)?))
            .is_err());
        db.source_path("abc", "cancel", None, None)?;
        assert_eq!(db.source_path("abc", "status", None, None)?, saved);
        assert!(db.source_path("abc", "candidate", None, None)?.is_none());
        db.with_connection(|c| {
            c.execute("INSERT INTO recycle_bin VALUES('abc',1)", [])?;
            Ok(())
        })?;
        assert!(db.read_slot("abc", "s", "h2").is_err());
        assert!(db.project_hints(&["abc".into()])?.get("abc").is_none());
        Ok(())
    }
}
