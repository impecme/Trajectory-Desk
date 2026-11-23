use super::{desktop_executable, DesktopBridge};
use crate::antigravity::valid_id as uuid;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use tauri::State;

const ID: &str = "trajectory-desk";
const SWITCH: &str = "--tjd-antigravity-sidecar";
const NOT_CONFIGURED: &str = "请先在设置中启用 Antigravity 桌面连接。";

#[derive(Serialize)]
pub(crate) struct ConnectionStatus {
    enabled: bool,
    online: bool,
}

pub(crate) struct SourceChat {
    pub(crate) source_id: String,
    pub(crate) source_harness: String,
    pub(crate) source_title: String,
    pub(crate) chat_id: String,
    pub(crate) chat_title: String,
}

pub(crate) struct Delivery {
    pub(crate) mode: String,
    pub(crate) session_id: Option<String>,
    pub(crate) project_id: Option<String>,
    pub(crate) project_name: Option<String>,
    pub(crate) requested_model: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatModel {
    bound: bool,
    requested_model: Option<String>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn database(profile: &Path) -> Result<Connection, String> {
    fs::create_dir_all(profile).map_err(err)?;
    let db = Connection::open(profile.join("antigravity-bridge.sqlite3")).map_err(err)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(err)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS binding(
        id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL, token TEXT NOT NULL, enabled INTEGER NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS requests(
        id TEXT PRIMARY KEY, token TEXT NOT NULL, previous TEXT, prompt TEXT, model TEXT,
        state TEXT NOT NULL, result TEXT, error TEXT);
        CREATE INDEX IF NOT EXISTS queued_by_binding ON requests(token) WHERE state='queued';
        CREATE TABLE IF NOT EXISTS desktop_preference(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS project_routes(project TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE NOT NULL,
            enabled INTEGER NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS desktop_chats(project TEXT NOT NULL, chat TEXT NOT NULL, session TEXT NOT NULL,
            PRIMARY KEY(project,chat), UNIQUE(session));
        CREATE TABLE IF NOT EXISTS desktop_requests(id TEXT PRIMARY KEY, token TEXT NOT NULL, source TEXT NOT NULL, project TEXT NOT NULL, chat TEXT NOT NULL,
            title TEXT NOT NULL, prompt TEXT, model TEXT, state TEXT NOT NULL, result TEXT, error TEXT, settled INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS request_permissions(request TEXT PRIMARY KEY, turbo INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS workspace_evidence(request TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS desktop_queued ON desktop_requests(token) WHERE state='queued';
        CREATE INDEX IF NOT EXISTS desktop_source_chat ON desktop_requests(source,chat);
        CREATE INDEX IF NOT EXISTS desktop_chat_receipts ON desktop_requests(project,chat,result);
        CREATE UNIQUE INDEX IF NOT EXISTS desktop_pending_chat ON desktop_requests(project,chat) WHERE settled=0;").map_err(err)?;
    Ok(db)
}

fn object_at(path: &Path) -> Result<(Option<Vec<u8>>, Value), String> {
    match fs::read(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok((None, json!({}))),
        Err(e) => Err(err(e)),
        Ok(bytes) => {
            let object: Value =
                serde_json::from_slice(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
                    .map_err(|_| format!("配置文件不是有效的 JSON：{}", path.display()))?;
            if !object.is_object() {
                return Err(format!("配置文件不是 JSON 对象：{}", path.display()));
            }
            Ok((Some(bytes), object))
        }
    }
}
pub(super) fn update_json(
    path: &Path,
    change: impl Fn(&mut Value, bool) -> Result<(), String>,
) -> Result<(), String> {
    let parent = path.parent().ok_or("配置目录无效。")?;
    fs::create_dir_all(parent).map_err(err)?;
    for _ in 0..4 {
        let (before, mut obj) = object_at(path)?;
        let original = obj.clone();
        change(&mut obj, before.is_some())?;
        if original == obj {
            return Ok(());
        }
        let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(err)?;
        serde_json::to_writer_pretty(&mut tmp, &obj).map_err(err)?;
        tmp.write_all(b"\n").map_err(err)?;
        tmp.as_file().sync_all().map_err(err)?;
        if object_at(path)?.0 != before {
            continue;
        }
        tmp.persist(path).map_err(err)?;
        return Ok(());
    }
    Err("Antigravity 配置正在变化，请稍后重试。".into())
}
fn manifest_path(root: &Path, id: &str) -> PathBuf {
    root.join("config/sidecars").join(id).join("sidecar.json")
}
fn mine(manifest: &Value, profile: &Path) -> bool {
    let helper = manifest["command"].as_str().map(Path::new);
    helper.and_then(Path::parent) == Some(profile.join("antigravity-sidecars").as_path())
        && helper
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
            .is_some_and(|s| {
                s.strip_prefix("tjd-antigravity-")
                    .and_then(|s| s.strip_suffix(".exe"))
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            })
        && manifest["args"].as_array().is_some_and(|a| a.len() == 3)
        && manifest["args"][2]
            .as_str()
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        && manifest["args"][0] == SWITCH
        && manifest["args"][1]
            .as_str()
            .is_some_and(|s| Path::new(s) == profile)
}
fn settings(root: &Path) -> Result<Value, String> {
    let cfg = object_at(&root.join("config/config.json"))?.1;
    if cfg.get("sidecars").is_some_and(|v| !v.is_object()) {
        return Err("sidecars 配置格式无效。".into());
    }
    Ok(cfg)
}
fn route_id(project: &str) -> String {
    format!("{ID}-{project}")
}
fn same_binding(
    profile: &Path,
    root: &Path,
    id: &str,
    token: &str,
    project: &str,
) -> Result<bool, String> {
    let cfg = settings(root)?;
    let manifest = object_at(&manifest_path(root, id))?.1;
    Ok(mine(&manifest, profile)
        && manifest["args"][2] == token
        && cfg["sidecars"][id]["enabled"] == true
        && cfg["sidecars"][id]["projectId"] == project)
}

fn permission(db: &Connection, profile: &Path, root: &Path) -> Result<bool, String> {
    if let Some(enabled) = db
        .query_row(
            "SELECT enabled FROM desktop_preference WHERE id=1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?
    {
        return Ok(enabled);
    }
    let legacy: Option<(String, String)> = db
        .query_row(
            "SELECT token,project FROM binding WHERE id=1 AND enabled=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(err)?;
    match legacy {
        Some((t, p)) => same_binding(profile, root, ID, &t, &p),
        None => Ok(false),
    }
}
fn connection(profile: &Path, root: &Path) -> Result<ConnectionStatus, String> {
    if !profile.join("antigravity-bridge.sqlite3").is_file() {
        return Ok(ConnectionStatus {
            enabled: false,
            online: false,
        });
    }
    let db = database(profile)?;
    let enabled = permission(&db, profile, root)?;
    let online= enabled && db.query_row("SELECT EXISTS(SELECT 1 FROM project_routes WHERE enabled=1 AND heartbeat>=unixepoch()-30)",[],|r|r.get(0)).map_err(err)?;
    Ok(ConnectionStatus { enabled, online })
}
fn config_lock(root: &Path) -> Result<fs::File, String> {
    let p = root.join("config");
    fs::create_dir_all(&p).map_err(err)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(p.join(".trajectory-desk-sidecar.lock"))
        .map_err(err)?;
    file.lock().map_err(err)?;
    Ok(file)
}

fn native_agentapi() -> Result<PathBuf, String> {
    let app = desktop_executable().ok_or("未检测到 Antigravity 桌面端。")?;
    let runner = app
        .parent()
        .ok_or("Antigravity 安装路径无效。")?
        .join("resources/bin/language_server.exe");
    if !runner.is_file() {
        return Err("此桌面版本没有可用的 agentapi，请更新 Antigravity。".into());
    }
    Ok(runner)
}
fn command(program: &Path) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    c.arg("agentapi");
    c
}
fn probe() -> Result<(), String> {
    let mut c = command(&native_agentapi()?);
    c.arg("--help");
    let help = crate::local_analysis::run(c, "", Duration::from_secs(8))?;
    if !help.contains("new-conversation") || !help.contains("send-message") {
        return Err("当前 Antigravity 桌面版本不支持 sidecar 会话命令，请更新桌面端。".into());
    }
    Ok(())
}

// Windows locks a running executable. The host can keep this copy running while
// the user closes and upgrades the main Trajectory Desk installation.
fn install_helper(profile: &Path, app: &Path) -> Result<PathBuf, String> {
    let binary = fs::read(app).map_err(err)?;
    let digest = Sha256::digest(&binary);
    let dir = profile.join("antigravity-sidecars");
    fs::create_dir_all(&dir).map_err(err)?;
    let path = dir.join(format!("tjd-antigravity-{digest:x}.exe"));
    if path.exists() {
        if Sha256::digest(fs::read(&path).map_err(err)?) == digest {
            return Ok(path);
        }
        return Err("桌面桥接程序的文件校验失败。".into());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(err)?;
    tmp.write_all(&binary).map_err(err)?;
    tmp.as_file().sync_all().map_err(err)?;
    tmp.persist_noclobber(&path).map_err(err)?;
    Ok(path)
}

fn disable_owned(profile: &Path, root: &Path, db: &Connection) -> Result<(), String> {
    let _lock = config_lock(root)?;
    let mut query = db
        .prepare("SELECT project FROM project_routes WHERE enabled=1")
        .map_err(err)?;
    let projects = query
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut owned = Vec::new();
    for id in std::iter::once(ID.to_owned()).chain(projects.iter().map(|p| route_id(p))) {
        let manifest = object_at(&manifest_path(root, &id))?.1;
        if mine(&manifest, profile) {
            owned.push(id);
        }
    }
    if !owned.is_empty() {
        update_json(&root.join("config/config.json"), |cfg, _| {
            for id in &owned {
                if let Some(entry) = cfg
                    .get_mut("sidecars")
                    .and_then(|s| s.get_mut(id))
                    .and_then(Value::as_object_mut)
                {
                    entry.insert("enabled".into(), json!(false));
                }
            }
            Ok(())
        })?;
    }
    db.execute_batch("UPDATE binding SET enabled=0,heartbeat=0;
        UPDATE requests SET state='cancelled',prompt=NULL WHERE state='queued';
        UPDATE project_routes SET enabled=0,heartbeat=0;
        UPDATE desktop_requests SET state='cancelled',prompt=NULL,settled=1,error='桌面连接已停用。' WHERE state='queued';").map_err(err)?;
    Ok(())
}
fn configure(profile: &Path, root: &Path, enabled: bool) -> Result<ConnectionStatus, String> {
    let mut db = database(profile)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    if enabled {
        settings(root)?;
    } else {
        disable_owned(profile, root, &tx)?;
    }
    tx.execute("INSERT INTO desktop_preference(id,enabled) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled",[enabled]).map_err(err)?;
    tx.commit().map_err(err)?;
    connection(profile, root)
}

fn ensure_route(
    db: &Connection,
    profile: &Path,
    root: &Path,
    app: &Path,
    project: &str,
    name: &str,
) -> Result<String, String> {
    let id = route_id(project);
    let prior: Option<(String, bool)> = db
        .query_row(
            "SELECT token,enabled FROM project_routes WHERE project=?1",
            [project],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(err)?;
    if let Some((token, true)) = prior.as_ref() {
        if !same_binding(profile, root, &id, token, project)? {
            return Err("该轨迹的桌面连接已被外部修改，请在 TjD 设置中停用再启用连接。".into());
        }
        db.execute(
            "UPDATE project_routes SET name=?2 WHERE project=?1 AND name<>?2",
            params![project, name],
        )
        .map_err(err)?;
        return Ok(token.clone());
    }
    let _lock = config_lock(root)?;
    let manifest_path = manifest_path(root, &id);
    let (existing, manifest) = object_at(&manifest_path)?;
    let cfg = settings(root)?;
    if (existing.is_some() || !cfg["sidecars"][&id].is_null()) && !mine(&manifest, profile) {
        return Err("同名桌面连接由其他配置管理。".into());
    }
    let token: String = db
        .query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))
        .map_err(err)?;
    let helper = install_helper(profile, app)?;
    let target = json!({"command":helper,"args":[SWITCH,profile,&token],"restart_policy":"on-failure","display_name":name,"description":"接收此轨迹的 Trajectory Desk 侧聊提问。"});
    update_json(&manifest_path, |v, exists| {
        if exists && !mine(v, profile) {
            return Err("同名桌面连接由其他配置管理。".into());
        }
        v.as_object_mut()
            .unwrap()
            .extend(target.as_object().unwrap().clone());
        Ok(())
    })?;
    update_json(&root.join("config/config.json"), |v, _| {
        let map = v
            .as_object_mut()
            .unwrap()
            .entry("sidecars")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("sidecars 配置格式无效。")?;
        let entry = map
            .entry(&id)
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("同名 sidecar 配置格式无效。")?;
        entry.insert("enabled".into(), json!(true));
        entry.insert("projectId".into(), json!(project));
        Ok(())
    })?;
    db.execute(
        "INSERT INTO project_routes(project,name,token,enabled) VALUES(?1,?2,?3,1)
        ON CONFLICT(project) DO UPDATE SET token=excluded.token,enabled=1,heartbeat=0",
        params![project, name, &token],
    )
    .map_err(err)?;
    Ok(token)
}

#[tauri::command]
pub(crate) async fn get_antigravity_desktop_connection(
    state: State<'_, Arc<DesktopBridge>>,
) -> Result<ConnectionStatus, String> {
    let profile = state.profile.clone();
    tauri::async_runtime::spawn_blocking(move || connection(&profile, &crate::antigravity::home()?))
        .await
        .map_err(err)?
}
#[tauri::command]
pub(crate) async fn configure_antigravity_desktop_connection(
    state: State<'_, Arc<DesktopBridge>>,
    enabled: bool,
) -> Result<ConnectionStatus, String> {
    let profile = state.profile.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if enabled {
            probe()?
        }
        configure(&profile, &crate::antigravity::home()?, enabled)
    })
    .await
    .map_err(err)?
}

// The first request acknowledged for this native session created it. The 0.6.1
// helper also wrote these receipts, so no migration or helper restart is needed.
fn chat_model(db: &Connection, project: &str, chat: &str) -> Result<ChatModel, String> {
    let choice = db
        .query_row(
            "SELECT (SELECT r.model FROM desktop_requests r
            WHERE r.project=c.project AND r.chat=c.chat AND r.result=c.session
            ORDER BY r.rowid LIMIT 1)
         FROM desktop_chats c WHERE c.project=?1 AND c.chat=?2",
            params![project, chat],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(err)?;
    Ok(ChatModel {
        bound: choice.is_some(),
        requested_model: choice.flatten(),
    })
}

fn saved_chat_model(profile: &Path, source: &str, chat: &str) -> Result<ChatModel, String> {
    let path = profile.join("antigravity-bridge.sqlite3");
    if !path.is_file() {
        return Ok(ChatModel::default());
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(err)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(err)?;
    // A library last opened in 0.6.0 may contain only the manual-project queue.
    let has_requests:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='desktop_requests')",[],|r|r.get(0)).map_err(err)?;
    if !has_requests {
        return Ok(ChatModel::default());
    }
    let project: Option<String> = db
        .query_row(
            "SELECT project FROM desktop_requests WHERE source=?1 AND chat=?2 LIMIT 1",
            params![source, chat],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?;
    match project {
        Some(project) => chat_model(&db, &project, chat),
        None => Ok(ChatModel::default()),
    }
}

#[tauri::command]
pub(crate) async fn get_antigravity_desktop_chat_model(
    state: State<'_, Arc<DesktopBridge>>,
    source_id: String,
    chat_id: String,
) -> Result<ChatModel, String> {
    let profile = state.profile.clone();
    tauri::async_runtime::spawn_blocking(move || saved_chat_model(&profile, &source_id, &chat_id))
        .await
        .map_err(err)?
}

struct DispatchState {
    mode: String,
    session: Option<String>,
    error: Option<String>,
    project: Option<String>,
    name: Option<String>,
    chat: Option<String>,
    model: Option<String>,
}
fn delivery(db: &Connection, id: &str) -> Result<Option<Delivery>, String> {
    // The original table remains available to helpers from 0.6.0 until their requests finish.
    let row=db.query_row("SELECT CASE WHEN q.state='working' AND p.heartbeat<unixepoch()-30 THEN 'unconfirmed' ELSE q.state END,q.result,q.error,q.project,p.name,q.chat,q.model FROM desktop_requests q JOIN project_routes p ON p.project=q.project WHERE q.id=?1
       UNION ALL SELECT state,result,error,NULL,NULL,NULL,CASE WHEN previous IS NULL THEN model END FROM requests WHERE id=?1 LIMIT 1",[id],|r|Ok(DispatchState{mode:r.get(0)?,session:r.get(1)?,error:r.get(2)?,project:r.get(3)?,name:r.get(4)?,chat:r.get(5)?,model:r.get(6)?})).optional().map_err(err)?;
    match row {
        None => Ok(None),
        Some(row)
            if matches!(
                row.mode.as_str(),
                "queued" | "working" | "unconfirmed" | "sent"
            ) =>
        {
            let binding = match (&row.project, &row.chat) {
                (Some(project), Some(chat)) => chat_model(db, project, chat)?,
                _ => ChatModel::default(),
            };
            Ok(Some(Delivery {
                mode: row.mode,
                session_id: row.session,
                project_id: row.project,
                project_name: row.name,
                requested_model: if binding.bound {
                    binding.requested_model
                } else {
                    row.model
                },
            }))
        }
        Some(row) => Err(row.error.unwrap_or_else(|| "此请求已经结束或撤回。".into())),
    }
}
pub(crate) fn send(
    profile: &Path,
    request_id: &str,
    chat: &SourceChat,
    prompt: &str,
    clips: &[super::Clip],
    model: Option<&str>,
    turbo: bool,
) -> Result<Delivery, String> {
    enqueue(
        profile,
        &crate::antigravity::home()?,
        &env::current_exe().map_err(err)?,
        request_id,
        chat,
        prompt,
        clips,
        model,
        turbo,
    )
}

fn enqueue(
    profile: &Path,
    root: &Path,
    app: &Path,
    request_id: &str,
    chat: &SourceChat,
    prompt: &str,
    clips: &[super::Clip],
    model: Option<&str>,
    turbo: bool,
) -> Result<Delivery, String> {
    let model = model.map(str::trim).filter(|s| !s.is_empty());
    if !uuid(request_id)
        || [&chat.chat_id, &chat.source_id]
            .iter()
            .any(|id| id.trim().is_empty() || id.len() > 1024 || id.chars().any(char::is_control))
        || prompt.trim().is_empty()
        || prompt.contains('\0')
        || prompt.len() > 256 * 1024
        || model.is_some_and(|s| s.len() > 240 || s.chars().any(char::is_control))
    {
        return Err("桌面请求无效或过长。".into());
    }
    let mut db = database(profile)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    if let Some(sent) = delivery(&tx, request_id)? {
        let matches:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM desktop_requests WHERE id=?1 AND source=?2 AND chat=?3)",params![request_id,&chat.source_id,&chat.chat_id],|r|r.get(0)).map_err(err)?;
        let saved: Option<bool> = tx
            .query_row(
                "SELECT turbo FROM request_permissions WHERE request=?1",
                [request_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(err)?;
        if saved.is_some_and(|previous| previous != turbo) {
            return Err("此请求已经按原权限提交。".into());
        }
        if !matches {
            return Err("此请求 ID 已在另一个侧聊使用。".into());
        }
        if model.is_some() && model != sent.requested_model.as_deref() {
            return Err("此请求已按原模型选择提交，请使用原请求收取回复。".into());
        }
        let base = stored_evidence_base(&tx, profile, request_id)?;
        super::manifest(&super::request_path(&base, request_id)?)?;
        super::prepare(&base, request_id, prompt, clips)?;
        return Ok(sent);
    }
    if !permission(&tx, profile, root)? {
        return Err(NOT_CONFIGURED.into());
    }
    let different_mode: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM desktop_requests r LEFT JOIN request_permissions p ON p.request=r.id WHERE r.source=?1 AND (r.settled=0 OR r.state='working') AND (p.turbo IS NULL OR p.turbo!=?2))",params![&chat.source_id,turbo],|r|r.get(0)).map_err(err)?;
    if different_mode {
        return Err("此轨迹的 Antigravity 项目还有使用其他权限的请求。请先在原侧聊收取回复，再切换项目权限。".into());
    }
    let (project, name) = super::projects::ensure_with_permission(
        profile,
        root,
        &chat.source_id,
        &chat.source_harness,
        &chat.source_title,
        turbo,
    )?;
    let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM desktop_requests WHERE project=?1 AND chat=?2 AND settled=0)",params![&project,&chat.chat_id],|r|r.get(0)).map_err(err)?;
    if pending {
        return Err("这条侧聊还有等待收取的桌面请求。".into());
    }
    let binding = chat_model(&tx, &project, &chat.chat_id)?;
    if binding.bound && model.is_some() && binding.requested_model.as_deref() != model {
        return Err("此侧聊已有 Antigravity 原生对话。追问会沿用桌面会话的模型，如需指定其他模型，请新建侧聊。".into());
    }
    if !binding.bound && model.is_some() {
        let dispatch_in_progress:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM desktop_requests WHERE project=?1 AND chat=?2 AND state='working' AND result IS NULL)",params![&project,&chat.chat_id],|r|r.get(0)).map_err(err)?;
        if dispatch_in_progress {
            return Err("桌面端还在创建此侧聊的对话。请稍后再试，或新建侧聊选择模型。".into());
        }
    }
    let token = ensure_route(&tx, profile, root, app, &project, &name)?;
    let title: String = chat
        .chat_title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect();
    let new_conversation_model = if binding.bound { None } else { model };
    let base = super::project_requests(profile, &project)?;
    let dir = super::request_path(&base, request_id)?;
    let fresh = fs::symlink_metadata(&dir).is_err_and(|e| e.kind() == io::ErrorKind::NotFound);
    let draft = super::prepare(&base, request_id, prompt, clips)?;
    let commit = (|| {
        tx.execute("INSERT INTO desktop_requests(id,token,source,project,chat,title,prompt,model,state) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'queued')",
            params![request_id,token,&chat.source_id,&project,&chat.chat_id,title,draft,new_conversation_model]).map_err(err)?;
        tx.execute(
            "INSERT INTO request_permissions(request,turbo) VALUES(?1,?2)",
            params![request_id, turbo],
        )
        .map_err(err)?;
        tx.execute(
            "INSERT INTO workspace_evidence(request) VALUES(?1)",
            [request_id],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    })();
    if let Err(error) = commit {
        if fresh {
            super::clean(&base, request_id)?;
        }
        return Err(error);
    }
    Ok(Delivery {
        mode: "queued".into(),
        session_id: None,
        project_id: Some(project),
        project_name: Some(name),
        requested_model: if binding.bound {
            binding.requested_model
        } else {
            model.map(str::to_owned)
        },
    })
}
// Older queued prompts contain absolute paths under antigravity-analysis. Keep those
// paths until the original desktop turn has been collected and its evidence cleaned.
fn stored_evidence_base(db: &Connection, profile: &Path, id: &str) -> Result<PathBuf, String> {
    let project: Option<String> = db.query_row(
        "SELECT project FROM desktop_requests JOIN workspace_evidence ON request=id WHERE id=?1",
        [id], |row| row.get(0),
    ).optional().map_err(err)?;
    match project {
        Some(id) => super::project_requests(profile, &id),
        None => Ok(profile.join("antigravity-analysis")),
    }
}

pub(super) fn evidence_base(profile: &Path, id: &str) -> Result<PathBuf, String> {
    if !profile.join("antigravity-bridge.sqlite3").exists() {
        return Ok(profile.join("antigravity-analysis"));
    }
    stored_evidence_base(&database(profile)?, profile, id)
}

pub(crate) fn status(profile: &Path, id: &str) -> Result<Delivery, String> {
    delivery(&database(profile)?, id)?.ok_or_else(|| "此请求未加入 Antigravity 桌面队列。".into())
}
fn remember(db: &Connection, id: &str, session: &str) -> Result<(), String> {
    let owner: Option<(String, String)> = db
        .query_row(
            "SELECT project,chat FROM desktop_requests WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(err)?;
    if let Some((project, chat)) = owner {
        db.execute("INSERT INTO desktop_chats(project,chat,session) VALUES(?1,?2,?3) ON CONFLICT(project,chat) DO NOTHING",params![&project,&chat,session]).map_err(err)?;
        let agrees: bool = db
            .query_row(
                "SELECT session=?3 FROM desktop_chats WHERE project=?1 AND chat=?2",
                params![&project, &chat, session],
                |r| r.get(0),
            )
            .map_err(err)?;
        if !agrees {
            return Err("此回复与当前侧聊已绑定的桌面对话不一致。".into());
        }
        db.execute(
            "UPDATE desktop_requests SET result=?2 WHERE id=?1",
            params![id, session],
        )
        .map_err(err)?;
    }
    Ok(())
}
pub(crate) fn observe(
    profile: &Path,
    request: &str,
    session: &str,
) -> Result<Option<(String, String, Option<String>)>, String> {
    let mut db = database(profile)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    remember(&tx, request, session)?;
    let route:Option<(String,String,String)>=tx.query_row("SELECT p.project,p.name,q.chat FROM desktop_requests q JOIN project_routes p ON p.project=q.project WHERE q.id=?1",
        [request],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(err)?;
    let project = match route {
        Some((id, name, chat)) => {
            let model = chat_model(&tx, &id, &chat)?.requested_model;
            Some((id, name, model))
        }
        None => None,
    };
    tx.commit().map_err(err)?;
    Ok(project)
}
pub(crate) fn forget(profile: &Path, id: &str) -> Result<(), String> {
    let mut db = database(profile)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    tx.execute("UPDATE desktop_requests SET settled=1,prompt=NULL,state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END WHERE id=?1",[id]).map_err(err)?;
    tx.execute(
        "UPDATE requests SET state='cancelled',prompt=NULL WHERE id=?1 AND state<>'working'",
        [id],
    )
    .map_err(err)?;
    tx.commit().map_err(err)
}

fn response_id(out: &str) -> Option<String> {
    if let Ok(obj) = serde_json::from_str::<Value>(out.trim()) {
        for id in [
            &obj,
            &obj["conversationId"],
            &obj["conversation_id"],
            &obj["id"],
        ] {
            if let Some(id) = id.as_str().filter(|s| uuid(s)) {
                return Some(id.to_owned());
            }
        }
    }
    for line in out.lines() {
        let s = line.trim();
        if uuid(s) {
            return Some(s.into());
        }
        for prefix in [
            "conversation id:",
            "created conversation:",
            "conversation_id:",
            "conversation:",
        ] {
            if s.to_ascii_lowercase().starts_with(prefix) && uuid(s[prefix.len()..].trim()) {
                return Some(s[prefix.len()..].trim().into());
            }
        }
    }
    None
}
fn injected_runner() -> Result<PathBuf, String> {
    let runner = native_agentapi()?;
    let wrapper = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .map(|p| p.join("agentapi.bat"))
        .find(|p| p.is_file())
        .ok_or("Antigravity 未向辅助进程提供 agentapi。")?;
    let shim = fs::read_to_string(wrapper).map_err(err)?;
    let tail = shim
        .lines()
        .filter(|l| !l.trim().is_empty())
        .next_back()
        .unwrap_or("")
        .trim();
    let path = tail
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix("\" agentapi %*"))
        .ok_or("无法识别此版本的 agentapi 启动器。")?;
    if fs::canonicalize(path).map_err(err)? != fs::canonicalize(&runner).map_err(err)? {
        return Err("agentapi 与桌面端安装路径不匹配。".into());
    }
    Ok(runner)
}
fn dispatch_command(
    runner: &Path,
    previous: Option<&str>,
    prompt: &str,
    model: Option<&str>,
    title: &str,
) -> Command {
    let mut c = command(runner);
    if let Some(previous) = previous {
        c.args(["send-message", previous, prompt]);
    } else {
        c.arg("new-conversation");
        if !title.is_empty() {
            c.arg(format!("--title={title}"));
        }
        if let Some(model) = model.filter(|m| !m.is_empty()) {
            c.arg(format!("--model={model}"));
        }
        c.args(["--", prompt]);
    }
    c
}

struct Job {
    id: String,
    title: String,
    previous: Option<String>,
    prompt: String,
    model: Option<String>,
}
fn claim(db: &mut Connection, token: &str) -> Result<Option<Job>, String> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let job = tx.query_row(
        "SELECT r.id,c.session,r.prompt,r.model,r.title FROM desktop_requests r JOIN project_routes b ON r.token=b.token LEFT JOIN desktop_chats c ON c.project=r.project AND c.chat=r.chat
         WHERE b.enabled=1 AND r.token=?1 AND r.state='queued' ORDER BY r.rowid LIMIT 1",
        [token], |r| Ok(Job {id:r.get(0)?,previous:r.get(1)?,prompt:r.get(2)?,model:r.get(3)?,title:r.get(4)?})
    ).optional().map_err(err)?;
    if let Some(j) = &job {
        tx.execute(
            "UPDATE desktop_requests SET state='working',prompt=NULL WHERE id=?1",
            [&j.id],
        )
        .map_err(err)?;
    }
    tx.commit().map_err(err)?;
    Ok(job)
}
fn worker(profile: &Path, token: &str) -> Result<(), String> {
    if !profile.is_absolute()
        || token.len() != 32
        || !token.bytes().all(|b| b.is_ascii_hexdigit())
        || env::var_os("ANTIGRAVITY_EXECUTABLE_DATA_DIR")
            .filter(|p| !p.is_empty())
            .is_none()
    {
        return Err("缺少 Antigravity sidecar 环境。".into());
    }
    let runner = injected_runner()?;
    serve(profile, &crate::antigravity::home()?, token, |job| {
        let cmd = dispatch_command(
            &runner,
            job.previous.as_deref(),
            &job.prompt,
            job.model.as_deref(),
            &job.title,
        );
        crate::local_analysis::run(cmd, "", Duration::from_secs(22))
    })
}

fn serve(
    profile: &Path,
    root: &Path,
    token: &str,
    dispatch: impl Fn(&Job) -> Result<String, String>,
) -> Result<(), String> {
    let mut db = database(profile)?;
    // The host can notice the new manifest before the installer commits its binding.
    db.execute_batch("BEGIN IMMEDIATE;COMMIT;").map_err(err)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(profile.join(format!("antigravity-sidecar-{token}.lock")))
        .map_err(err)?;
    let project = loop {
        let configured: Option<String> = db
            .query_row(
                "SELECT project FROM project_routes WHERE enabled=1 AND token=?1",
                [token],
                |r| r.get(0),
            )
            .optional()
            .map_err(err)?;
        let Some(project) = configured else {
            return Ok(());
        };
        match lock.try_lock() {
            Ok(()) => break project,
            Err(fs::TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(600)),
            Err(fs::TryLockError::Error(e)) => return Err(err(e)),
        }
    };
    db.execute("UPDATE desktop_requests SET state='unknown',error='上次桌面投递被中断，结果待本机记录确认。',prompt=NULL WHERE state='working' AND token=?1",[token]).map_err(err)?;
    let id = route_id(&project);
    let mut last_ping: Option<Instant> = None;
    loop {
        if last_ping.is_none_or(|at| at.elapsed() >= Duration::from_secs(5)) {
            if !same_binding(profile, root, &id, token, &project)? {
                db.execute(
                    "UPDATE project_routes SET heartbeat=0 WHERE token=?1",
                    [token],
                )
                .map_err(err)?;
                db.execute("UPDATE desktop_requests SET state='cancelled',settled=1,prompt=NULL,error='桌面连接的项目或启用状态已更改。' WHERE token=?1 AND state='queued'",[token]).map_err(err)?;
                return Ok(());
            }
            let active = db
                .execute(
                    "UPDATE project_routes SET heartbeat=unixepoch() WHERE enabled=1 AND token=?1",
                    [token],
                )
                .map_err(err)?;
            if active == 0 {
                return Ok(());
            }
            last_ping = Some(Instant::now());
        }
        if let Some(job) = claim(&mut db, token)? {
            let outcome = if same_binding(profile, root, &id, token, &project)? {
                dispatch(&job)
            } else {
                Err("桌面连接的项目或启用状态已更改。".into())
            };
            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(err)?;
            match outcome {
                Ok(out) => {
                    let result = job.previous.or_else(|| response_id(&out));
                    if let Some(ref session) = result {
                        remember(&tx, &job.id, session)?;
                    }
                    tx.execute("UPDATE desktop_requests SET state='sent',result=COALESCE(?2,result) WHERE id=?1", params![job.id,result]).map_err(err)?;
                }
                Err(e) => {
                    tx.execute(
                        "UPDATE desktop_requests SET state='failed',error=?2 WHERE id=?1",
                        params![job.id, e],
                    )
                    .map_err(err)?;
                }
            }
            tx.commit().map_err(err)?;
        } else {
            thread::sleep(Duration::from_millis(600));
        }
    }
}

pub(crate) fn run_if_requested() -> bool {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(SWITCH)) {
        return false;
    }
    let profile = args.next().map(PathBuf::from);
    let token = args.next().and_then(|s| s.into_string().ok());
    if let (Some(profile), Some(token), None) = (profile, token, args.next()) {
        match worker(&profile, &token) {
            Ok(()) => return true,
            Err(e) => eprintln!("Trajectory Desk 桌面连接失败：{e}"),
        }
    }
    std::process::exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    const PROJECT: &str = "11111111-1111-1111-1111-111111111111";
    const NEW: &str = "22222222-2222-2222-2222-222222222222";
    const FOLLOW: &str = "33333333-3333-3333-3333-333333333333";
    const SESSION: &str = "44444444-4444-4444-4444-444444444444";

    struct Fixture {
        _temp: tempfile::TempDir,
        root: PathBuf,
        profile: PathBuf,
        exe: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("gemini");
            let profile = temp.path().join("TjD");
            let exe = temp.path().join("trajectory-desk.exe");
            fs::create_dir_all(root.join("config/projects")).unwrap();
            fs::write(
                root.join(format!("config/projects/{PROJECT}.json")),
                json!({"id":PROJECT,"name":"模拟项目"}).to_string(),
            )
            .unwrap();
            fs::write(root.join("config/config.json"),json!({"anotherSetting":[1,true], "sidecars":{"other":{"enabled":true,"arbitrary":7}}}).to_string()).unwrap();
            fs::write(&exe, b"fixture binary A").unwrap();
            Self {
                _temp: temp,
                root,
                profile,
                exe,
            }
        }
        fn configure(&self, enabled: bool) -> Result<ConnectionStatus, String> {
            configure(&self.profile, &self.root, enabled)
        }
        fn send(&self, id: &str, source: &str, chat: &str) -> Result<Delivery, String> {
            self.send_model(id, source, chat, None)
        }
        fn send_model(
            &self,
            id: &str,
            source: &str,
            chat: &str,
            model: Option<&str>,
        ) -> Result<Delivery, String> {
            let chat = SourceChat {
                source_id: source.into(),
                source_harness: "pi".into(),
                source_title: "测试轨迹".into(),
                chat_id: chat.into(),
                chat_title: "测试问题".into(),
            };
            enqueue(
                &self.profile,
                &self.root,
                &self.exe,
                id,
                &chat,
                "evidence",
                &[],
                model,
                true,
            )
        }
        fn manifest(&self, project: &str) -> Value {
            object_at(&manifest_path(&self.root, &route_id(project)))
                .unwrap()
                .1
        }
    }
    #[test]
    fn settings_only_opt_in_and_legacy_registration_are_independent_of_new_routes() {
        let f = Fixture::new();
        assert!(!connection(&f.profile, &f.root).unwrap().enabled && !f.profile.exists());
        assert!(f.send(NEW, "source", "chat").is_err());
        let old_cfg = fs::read(f.root.join("config/config.json")).unwrap();
        assert!(f.configure(true).unwrap().enabled);
        assert_eq!(
            fs::read(f.root.join("config/config.json")).unwrap(),
            old_cfg
        );
        let a = f.send(NEW, "source", "chat").unwrap().project_id.unwrap();
        let m = f.manifest(&a);
        assert!(mine(&m, &f.profile) && !mine(&m, &f.profile.join("other")));
        assert!(m.get("agent_permissions").is_none());
        let helper = Path::new(m["command"].as_str().unwrap());
        assert_ne!(helper, f.exe);
        assert_eq!(fs::read(helper).unwrap(), b"fixture binary A");
        let new_cfg = settings(&f.root).unwrap();
        assert_eq!(
            new_cfg["sidecars"]["other"],
            json!({"enabled":true,"arbitrary":7})
        );
        assert_eq!(new_cfg["sidecars"][&route_id(&a)]["projectId"], a);
        assert!(new_cfg["sidecars"].get(ID).is_none());
        assert!(!f.configure(false).unwrap().enabled);
        assert!(status(&f.profile, NEW).is_err());
        assert_eq!(
            settings(&f.root).unwrap()["sidecars"][&route_id(&a)]["enabled"],
            false
        );
    }
    #[test]
    fn project_workspace_contains_index_chunks_and_complete_long_prompt_across_restart() {
        use super::super::{clean, Clip};
        let f = Fixture::new();
        f.configure(true).unwrap();
        let chat = SourceChat {
            source_id: "source".into(),
            source_harness: "dsh".into(),
            source_title: "原始轨迹".into(),
            chat_id: "chat".into(),
            chat_title: "引用索引".into(),
        };
        let clips = [
            Clip {
                id: "R1.index1".into(),
                title: "目录".into(),
                text: "见 R1.1".into(),
            },
            Clip {
                id: "R1.1".into(),
                title: "第 1 轮".into(),
                text: "运行完成".into(),
            },
        ];
        let long = "问题".repeat(7400);
        let submit = |prompt: &str| {
            enqueue(
                &f.profile, &f.root, &f.exe, NEW, &chat, prompt, &clips, None, true,
            )
        };
        let project = submit(&long).unwrap().project_id.unwrap();
        assert_eq!(
            submit(&long).unwrap().project_id.as_deref(),
            Some(project.as_str())
        );
        assert!(submit("更换问题").is_err());
        let base = evidence_base(&f.profile, NEW).unwrap();
        assert_eq!(
            base,
            f.profile
                .join("Antigravity Projects")
                .join(&project)
                .join("TjD Requests")
        );
        let evidence = base.join(NEW).join("evidence");
        let db = database(&f.profile).unwrap();
        let queued: String = db
            .query_row(
                "SELECT prompt FROM desktop_requests WHERE id=?1",
                [NEW],
                |r| r.get(0),
            )
            .unwrap();
        assert!(queued.contains(evidence.join("request.txt").to_str().unwrap()));
        assert!(fs::read_to_string(evidence.join("request.txt"))
            .unwrap()
            .contains(&long));
        for clip in &clips {
            assert_eq!(
                fs::read_to_string(evidence.join(format!("{}.txt", clip.id))).unwrap(),
                clip.text
            );
        }
        assert!(!f.profile.join("antigravity-analysis").exists());
        fs::write(evidence.join("notes.txt"), "草稿").unwrap();
        fs::write(evidence.join("R1.1.txt"), "我修改了该文件").unwrap();
        forget(&f.profile, NEW).unwrap();
        clean(&evidence_base(&f.profile, NEW).unwrap(), NEW).unwrap();
        assert!(!evidence.join("R1.index1.txt").exists() && !evidence.join("request.txt").exists());
        assert_eq!(
            fs::read_to_string(evidence.join("notes.txt")).unwrap(),
            "草稿"
        );
        assert_eq!(
            fs::read_to_string(evidence.join("R1.1.txt")).unwrap(),
            "我修改了该文件"
        );
    }

    #[test]
    fn pre_upgrade_queue_keeps_original_evidence_location_and_idempotency() {
        use super::super::{clean, prepare, Clip};
        let f = Fixture::new();
        f.configure(true).unwrap();
        let project = f.send(NEW, "source", "chat").unwrap().project_id.unwrap();
        let db = database(&f.profile).unwrap();
        let new_base = evidence_base(&f.profile, NEW).unwrap();
        clean(&new_base, NEW).unwrap();
        db.execute("DROP TABLE workspace_evidence", []).unwrap();
        let legacy = f.profile.join("antigravity-analysis");
        let clip = Clip {
            id: "R1.index1".into(),
            title: "索引".into(),
            text: "旧索引".into(),
        };
        let clips = [clip];
        let draft = prepare(&legacy, NEW, "旧问题", &clips).unwrap();
        db.execute(
            "UPDATE desktop_requests SET prompt=?1 WHERE id=?2",
            params![draft, NEW],
        )
        .unwrap();
        let chat = SourceChat {
            source_id: "source".into(),
            source_harness: "dsh".into(),
            source_title: "原始轨迹".into(),
            chat_id: "chat".into(),
            chat_title: "同一侧聊".into(),
        };
        assert_eq!(evidence_base(&f.profile, NEW).unwrap(), legacy);
        let sent = enqueue(
            &f.profile,
            &f.root,
            &f.exe,
            NEW,
            &chat,
            "旧问题",
            &clips,
            None,
            true,
        )
        .unwrap();
        assert_eq!(sent.project_id.as_deref(), Some(project.as_str()));
        forget(&f.profile, NEW).unwrap();
        clean(&evidence_base(&f.profile, NEW).unwrap(), NEW).unwrap();
        assert!(!legacy.join(NEW).exists());
        assert_eq!(
            f.send(FOLLOW, "source", "chat").unwrap().project_id,
            Some(project)
        );
        assert_eq!(evidence_base(&f.profile, FOLLOW).unwrap(), new_base);
    }

    #[test]
    fn each_source_has_its_own_worker_and_only_the_same_chat_resumes() {
        let f = Fixture::new();
        f.configure(true).unwrap();
        let a = f.send(NEW, "a", "1").unwrap().project_id.unwrap();
        let b = f.send(FOLLOW, "b", "1").unwrap().project_id.unwrap();
        assert_ne!(a, b);
        f.send(NEW, "a", "1").unwrap();
        assert!(f.send(SESSION, "a", "1").is_err());
        assert!(f.send(NEW, "b", "1").is_err());
        let (ma, mb) = (f.manifest(&a), f.manifest(&b));
        let (ta, tb) = (
            ma["args"][2].as_str().unwrap(),
            mb["args"][2].as_str().unwrap(),
        );
        let mut db = database(&f.profile).unwrap();
        let first = claim(&mut db, ta).unwrap().unwrap();
        assert!(first.previous.is_none());
        assert_eq!((first.id.as_str(), first.title.as_str()), (NEW, "测试问题"));
        assert_eq!(claim(&mut db, tb).unwrap().unwrap().id, FOLLOW);
        assert!(claim(&mut db, ta).unwrap().is_none());
        observe(&f.profile, NEW, SESSION).unwrap();
        forget(&f.profile, NEW).unwrap();
        let c = "55555555-5555-4555-8555-555555555555";
        f.send(c, "a", "2").unwrap();
        f.send(SESSION, "a", "1").unwrap();
        assert!(claim(&mut db, ta).unwrap().unwrap().previous.is_none());
        assert_eq!(
            claim(&mut db, ta).unwrap().unwrap().previous.as_deref(),
            Some(SESSION)
        );
    }
    #[test]
    fn foreign_manifests_and_host_changes_never_redirect_traffic() {
        let f = Fixture::new();
        let cfg = f.root.join("config/config.json");
        let saved = fs::read(&cfg).unwrap();
        fs::write(&cfg, b"{").unwrap();
        assert!(f.configure(true).is_err());
        assert_eq!(fs::read(&cfg).unwrap(), b"{");
        fs::write(&cfg, saved).unwrap();
        let (a, _) =
            super::super::projects::ensure(&f.profile, &f.root, "a", "pi", "test").unwrap();
        let path = manifest_path(&f.root, &route_id(&a));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{\"command\":\"foreign\"}").unwrap();
        f.configure(true).unwrap();
        assert!(f.send(NEW, "a", "chat").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{\"command\":\"foreign\"}");
        fs::remove_file(&path).unwrap();
        f.send(NEW, "a", "chat").unwrap();
        let token = f.manifest(&a)["args"][2].as_str().unwrap().to_owned();
        update_json(&cfg, |v, _| {
            v["sidecars"][&route_id(&a)]["projectId"] = json!(PROJECT);
            Ok(())
        })
        .unwrap();
        assert!(f.send(FOLLOW, "a", "another").is_err());
        serve(&f.profile, &f.root, &token, |_| {
            panic!("dispatched under external project")
        })
        .unwrap();
        assert!(status(&f.profile, NEW).is_err());
    }
    #[test]
    fn version_060_pending_requests_use_only_their_original_helper() {
        let f = Fixture::new();
        let db = database(&f.profile).unwrap();
        let old = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let path = manifest_path(&f.root, ID);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let helper = install_helper(&f.profile, &f.exe).unwrap();
        fs::write(
            &path,
            json!({"command":helper,"args":[SWITCH,f.profile,old]}).to_string(),
        )
        .unwrap();
        update_json(&f.root.join("config/config.json"), |v, _| {
            v["sidecars"][ID] = json!({"projectId":PROJECT,"enabled":true});
            Ok(())
        })
        .unwrap();
        db.execute(
            "INSERT INTO binding(id,project,token,enabled) VALUES(1,?1,?2,1)",
            params![PROJECT, old],
        )
        .unwrap();
        db.execute(
            "INSERT INTO requests(id,token,result,state) VALUES(?1,?2,?3,'sent')",
            params![FOLLOW, old, SESSION],
        )
        .unwrap();
        assert!(connection(&f.profile, &f.root).unwrap().enabled);
        let old_delivery = status(&f.profile, FOLLOW).unwrap();
        assert_eq!(old_delivery.session_id.as_deref(), Some(SESSION));
        assert!(old_delivery.project_id.is_none());
        let a = f
            .send(NEW, "source", "same chat")
            .unwrap()
            .project_id
            .unwrap();
        let mut db = database(&f.profile).unwrap();
        let token = f.manifest(&a)["args"][2].as_str().unwrap().to_owned();
        assert!(claim(&mut db, &token).unwrap().unwrap().previous.is_none());
        assert_eq!(
            settings(&f.root).unwrap()["sidecars"][ID]["projectId"],
            PROJECT
        );
        forget(&f.profile, FOLLOW).unwrap();
        assert!(status(&f.profile, FOLLOW).is_err());
        f.configure(false).unwrap();
        assert_eq!(settings(&f.root).unwrap()["sidecars"][ID]["enabled"], false);
    }
    #[test]
    fn an_interrupted_dispatch_is_not_replayed_and_recovery_is_scoped_to_its_project() {
        let f = Fixture::new();
        f.configure(true).unwrap();
        let a = f.send(NEW, "a", "1").unwrap().project_id.unwrap();
        let b = f.send(FOLLOW, "b", "1").unwrap().project_id.unwrap();
        let ta = f.manifest(&a)["args"][2].as_str().unwrap().to_owned();
        let tb = f.manifest(&b)["args"][2].as_str().unwrap().to_owned();
        let mut db = database(&f.profile).unwrap();
        claim(&mut db, &ta).unwrap().unwrap();
        claim(&mut db, &tb).unwrap().unwrap();
        let cfg = f.root.join("config/config.json");
        update_json(&cfg, |v, _| {
            v["sidecars"][&route_id(&a)]["enabled"] = json!(false);
            Ok(())
        })
        .unwrap();
        serve(&f.profile, &f.root, &ta, |_| {
            panic!("replayed the previous dispatch")
        })
        .unwrap();
        let state = |id| {
            db.query_row(
                "SELECT state FROM desktop_requests WHERE id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
        };
        assert_eq!(state(NEW), "unknown");
        assert_eq!(state(FOLLOW), "working");
        let recovered = observe(&f.profile, NEW, SESSION).unwrap().unwrap();
        assert_eq!(recovered.0, a);
        let native = f.root.join(format!("config/projects/{b}.json"));
        update_json(&native, |v, _| {
            v["name"] = json!("新项目标题");
            Ok(())
        })
        .unwrap();
        let second = f.send(SESSION, "b", "2").unwrap();
        assert_eq!(second.project_name.as_deref(), Some("新项目标题"));
        assert_eq!(
            status(&f.profile, SESSION).unwrap().project_name,
            second.project_name
        );
    }

    #[test]
    fn a_061_helper_receipt_preserves_the_creation_request_model_across_restarts() {
        let f = Fixture::new();
        f.configure(true).unwrap();
        let project = f
            .send_model(NEW, "source", "chat", Some("pro"))
            .unwrap()
            .project_id
            .unwrap();
        assert!(f.send_model(NEW, "source", "chat", Some("flash")).is_err());
        assert!(
            !saved_chat_model(&f.profile, "source", "chat")
                .unwrap()
                .bound
        );
        assert_eq!(
            status(&f.profile, NEW).unwrap().requested_model.as_deref(),
            Some("pro")
        );
        let db = database(&f.profile).unwrap();
        // An already running 0.6.1 helper persists the original native receipt with this schema.
        db.execute(
            "INSERT INTO desktop_chats(project,chat,session) VALUES(?1,'chat',?2)",
            params![&project, SESSION],
        )
        .unwrap();
        db.execute(
            "UPDATE desktop_requests SET result=?2,state='sent',settled=1 WHERE id=?1",
            params![NEW, SESSION],
        )
        .unwrap();
        drop(db);
        let saved = saved_chat_model(&f.profile, "source", "chat").unwrap();
        assert!(saved.bound);
        assert_eq!(saved.requested_model.as_deref(), Some("pro"));
        assert!(
            !saved_chat_model(&f.profile, "other source", "chat")
                .unwrap()
                .bound
        );
        assert!(f
            .send_model(FOLLOW, "source", "chat", Some("flash"))
            .is_err());
        let follow = f.send(FOLLOW, "source", "chat").unwrap();
        assert_eq!(follow.requested_model.as_deref(), Some("pro"));
        let token = f.manifest(&project)["args"][2].as_str().unwrap().to_owned();
        let mut db = database(&f.profile).unwrap();
        let next = claim(&mut db, &token).unwrap().unwrap();
        assert_eq!(next.previous.as_deref(), Some(SESSION));
        assert!(next.model.is_none());
        // Old callers could send a model on a continuation. Never report it as the creation choice.
        db.execute("UPDATE desktop_requests SET model=NULL WHERE id=?1", [NEW])
            .unwrap();
        db.execute(
            "UPDATE desktop_requests SET model='not-used',result=?2 WHERE id=?1",
            params![FOLLOW, SESSION],
        )
        .unwrap();
        let saved = saved_chat_model(&f.profile, "source", "chat").unwrap();
        assert!(saved.bound && saved.requested_model.is_none());
        assert!(status(&f.profile, FOLLOW)
            .unwrap()
            .requested_model
            .is_none());
    }

    #[test]
    fn looking_up_a_chat_before_creation_does_not_create_files_or_migrate_the_library() {
        let f = Fixture::new();
        assert!(
            !saved_chat_model(&f.profile, "source", "chat")
                .unwrap()
                .bound
        );
        let path = f.profile.join("antigravity-bridge.sqlite3");
        assert!(!path.exists());
        fs::create_dir_all(&f.profile).unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE requests(id TEXT PRIMARY KEY,model TEXT)")
            .unwrap();
        assert!(
            !saved_chat_model(&f.profile, "source", "chat")
                .unwrap()
                .bound
        );
        let tables: i64 = db
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE type='table'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables, 1);
    }

    #[test]
    fn only_new_conversations_include_the_title_and_arguments_remain_literal() {
        let prompt = "--help & echo %TEMP%";
        let args = |s| {
            dispatch_command(Path::new("host"), s, prompt, Some("model"), "title")
                .get_args()
                .map(|s| s.to_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            args(None),
            [
                "agentapi",
                "new-conversation",
                "--title=title",
                "--model=model",
                "--",
                prompt
            ]
        );
        assert_eq!(
            args(Some(SESSION)),
            ["agentapi", "send-message", SESSION, prompt]
        );
        assert_eq!(
            response_id(&format!("Created Conversation: {SESSION}")).as_deref(),
            Some(SESSION)
        );
        assert_eq!(response_id(&format!("unrelated error for {SESSION}")), None);
    }
}
