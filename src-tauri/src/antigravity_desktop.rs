mod projects;
pub(crate) mod sidecar;
mod trace;

use crate::evidence::{self, Clip};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::State;
use trace::Search;

pub(crate) struct DesktopBridge {
    pub(crate) profile: PathBuf,
    searches: Mutex<HashMap<String, Search>>,
}

impl DesktopBridge {
    pub(crate) fn new(profile: PathBuf) -> Self {
        Self {
            profile,
            searches: Mutex::default(),
        }
    }
}

fn valid_uuid(value: &str) -> bool {
    crate::antigravity::valid_id(value) && value.bytes().all(|b| !b.is_ascii_uppercase())
}

fn markers(request: &str) -> (String, String) {
    (
        format!("[TjD-请求:{request}]"),
        format!("[TjD-完成:{request}]"),
    )
}

pub(crate) fn desktop_executable() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use winreg::{
            enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
            RegKey,
        };
        let mut paths = Vec::new();
        for (var, relative) in [
            ("LOCALAPPDATA", "Programs/antigravity/Antigravity.exe"),
            ("ProgramFiles", "Antigravity/Antigravity.exe"),
        ] {
            if let Some(dir) = std::env::var_os(var) {
                paths.push(PathBuf::from(dir).join(relative));
            }
        }
        for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            if let Some(line) = RegKey::predef(hive)
                .open_subkey(r"Software\Classes\antigravity\shell\open\command")
                .ok()
                .and_then(|k| k.get_value::<String, _>("").ok())
            {
                let line = line.trim();
                let exe = if let Some(quoted) = line.strip_prefix('"') {
                    quoted.split_once('"').map(|(exe, _)| exe)
                } else {
                    line.split_ascii_whitespace().next()
                };
                if let Some(path) = exe {
                    paths.push(PathBuf::from(path));
                }
            }
        }
        paths.into_iter().find(|p| {
            p.is_absolute()
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.eq_ignore_ascii_case("Antigravity.exe"))
                && p.is_file()
        })
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[derive(Deserialize, Serialize)]
struct EvidenceFile {
    id: String,
    hash: String,
}
#[derive(Deserialize, Serialize)]
struct Manifest {
    started: u64,
    draft_hash: String,
    prompt_file: Option<String>,
    files: Vec<EvidenceFile>,
}

fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn safe_clip_id(s: &str) -> bool {
    let Some((reference, clip)) = s.split_once('.') else {
        return false;
    };
    fn digits(v: &str) -> bool {
        !v.is_empty() && v.len() <= 10 && v.bytes().all(|b| b.is_ascii_digit())
    }
    reference.strip_prefix('R').is_some_and(digits)
        && digits(clip.strip_prefix("index").unwrap_or(clip))
}

fn plain(path: &Path, directory: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !meta.file_type().is_symlink()
        && (if directory {
            meta.is_dir()
        } else {
            meta.is_file()
        })
}

fn project_requests(profile: &Path, project: &str) -> Result<PathBuf, String> {
    let projects = profile.join("Antigravity Projects");
    if !valid_uuid(project) || !plain(&projects, true) || !plain(&projects.join(project), true) {
        return Err("桌面项目的证据工作目录已变更。".into());
    }
    Ok(projects.join(project).join("TjD Requests"))
}

fn request_path(base: &Path, request: &str) -> Result<PathBuf, String> {
    if !valid_uuid(request) {
        return Err("桌面分析请求 ID 无效。".into());
    }
    match fs::symlink_metadata(base) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Ok(_) if plain(base, true) => (),
        _ => return Err("桌面分析目录位置已变化。".into()),
    }
    Ok(base.join(request))
}

fn manifest(dir: &Path) -> Result<Manifest, String> {
    let file = dir.join("request.json");
    if !plain(dir, true)
        || !plain(&file, false)
        || fs::metadata(&file).is_ok_and(|m| m.len() > 2 * 1024 * 1024)
    {
        return Err("未找到这次桌面分析的本地记录。".into());
    }
    let m: Manifest = serde_json::from_reader(fs::File::open(file).map_err(|e| e.to_string())?)
        .map_err(|_| "无法读取桌面分析记录。")?;
    if m.files.len() > 4096
        || m.files
            .iter()
            .any(|f| !safe_clip_id(&f.id) || f.hash.len() != 64)
    {
        return Err("桌面分析的证据清单无效。".into());
    }
    Ok(m)
}

fn prepare(base: &Path, request: &str, prompt: &str, clips: &[Clip]) -> Result<String, String> {
    if prompt.trim().is_empty() || prompt.len() > 256 * 1024 {
        return Err("桌面分析问题为空或超过 256 KiB。".into());
    }
    evidence::validate(clips)?;
    if clips.iter().any(|c| !safe_clip_id(&c.id)) {
        return Err("桌面分析证据片段 ID 无效。".into());
    }
    let dir = request_path(base, request)?;
    let (start, end) = markers(request);
    let path = dir.join("evidence");
    let files: Vec<_> = clips
        .iter()
        .map(|c| EvidenceFile {
            id: c.id.clone(),
            hash: fingerprint(c.text.as_bytes()),
        })
        .collect();
    let mut draft = format!("{start}\n{prompt}");
    if !clips.is_empty() {
        draft.push_str(&format!("\n\n按需读取所选轨迹：授权的 UTF-8 片段都在目录「{}」，每个片段的文件名是目录 ID 加 .txt。确有需要时用桌面文件阅读工具查看相应文件，再引用会话、轮次或事件作答。",path.display()));
    }
    draft.push_str(&format!(
        "\n\n请直接在本次对话给出最终分析，随后把下面的回传标记单独放在最终答复的最后一行：\n{end}"
    ));
    let hash = fingerprint(draft.as_bytes());
    // The public agentapi takes a single Windows argv value. For a large prompt
    // put its full contents in a request-owned file, keeping the correlation tag
    // and completion instruction in the actual desktop USER_INPUT.
    let long_prompt = if draft.encode_utf16().count() > 14_000 {
        let short=format!("{start}\n请读取此次授权的问题文件「{}」，按其中的原始问题和证据目录作答，并把以下标记单独放在最终答复的最后一行：\n{end}",path.join("request.txt").display());
        Some(std::mem::replace(&mut draft, short))
    } else {
        None
    };
    if fs::symlink_metadata(&dir).is_ok() {
        let existing = manifest(&dir)?;
        if existing.draft_hash != hash
            || existing.files.len() != files.len()
            || !existing
                .files
                .iter()
                .zip(&files)
                .all(|(a, b)| a.id == b.id && a.hash == b.hash)
        {
            return Err("此请求 ID 已用于另一份问题或证据，请重新发送。".into());
        }
        return Ok(draft);
    }
    match fs::create_dir(base) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && plain(base, true) => (),
        Err(e) => return Err(format!("无法建立分析证据目录：{e}")),
    }
    let staging = tempfile::Builder::new()
        .prefix("preparing-")
        .tempdir_in(dir.parent().expect("request has parent"))
        .map_err(|e| e.to_string())?;
    let evidence_dir = staging.path().join("evidence");
    fs::create_dir(&evidence_dir).map_err(|e| e.to_string())?;
    for clip in clips {
        fs::write(evidence_dir.join(format!("{}.txt", clip.id)), &clip.text)
            .map_err(|e| format!("无法准备桌面证据：{e}"))?;
    }
    if let Some(ref full) = long_prompt {
        fs::write(evidence_dir.join("request.txt"), full).map_err(|e| e.to_string())?;
    }
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let m = Manifest {
        started,
        prompt_file: long_prompt.map(|_| hash.clone()),
        draft_hash: hash,
        files,
    };
    let f = fs::File::create(staging.path().join("request.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer(f, &m).map_err(|e| e.to_string())?;
    fs::rename(staging.path(), &dir).map_err(|e| format!("无法保存桌面分析请求：{e}"))?;
    Ok(draft)
}

fn clean(base: &Path, request: &str) -> Result<(), String> {
    let dir = request_path(base, request)?;
    if !dir.exists() || !dir.join("request.json").exists() {
        return Ok(());
    }
    let m = manifest(&dir)?;
    let evidence = dir.join("evidence");
    if plain(&evidence, true) {
        if let Some(hash) = m.prompt_file {
            let p = evidence.join("request.txt");
            if plain(&p, false)
                && fs::metadata(&p).is_ok_and(|m| m.len() <= 512 * 1024)
                && fingerprint(&fs::read(&p).map_err(|e| e.to_string())?) == hash
            {
                fs::remove_file(p).map_err(|e| e.to_string())?;
            }
        }
        for file in m.files {
            let p = evidence.join(format!("{}.txt", file.id));
            if plain(&p, false) && fs::metadata(&p).is_ok_and(|m| m.len() <= 32 * 1024) {
                let content = fs::read(&p).map_err(|e| e.to_string())?;
                if fingerprint(&content) == file.hash {
                    fs::remove_file(&p).map_err(|e| e.to_string())?;
                }
            }
        }
        remove_if_empty(&evidence)?;
    }
    fs::remove_file(dir.join("request.json")).map_err(|e| e.to_string())?;
    remove_if_empty(&dir)
}

fn remove_if_empty(dir: &Path) -> Result<(), String> {
    match fs::remove_dir(dir) {
        Ok(()) => Ok(()),
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::DirectoryNotEmpty | std::io::ErrorKind::NotFound
            ) =>
        {
            Ok(())
        }
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Begun {
    mode: String,
    session_id: Option<String>,
    project_id: Option<String>,
    project_name: Option<String>,
    requested_model: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Poll {
    status: &'static str,
    session_id: Option<String>,
    project_id: Option<String>,
    project_name: Option<String>,
    requested_model: Option<String>,
    answer: Option<String>,
    message: Option<String>,
}
impl Poll {
    fn new(status: &'static str, session: Option<&str>, answer: Option<String>) -> Self {
        Self {
            status,
            session_id: session.map(str::to_owned),
            project_id: None,
            project_name: None,
            requested_model: None,
            answer,
            message: None,
        }
    }
}

#[tauri::command]
pub(crate) async fn begin_antigravity_desktop(
    state: State<'_, Arc<DesktopBridge>>,
    request_id: String,
    prompt: String,
    clips: Option<Vec<Clip>>,
    source_id: String,
    source_harness: String,
    source_title: String,
    chat_id: String,
    chat_title: String,
    model: Option<String>,
    desktop_linked: Option<bool>,
    permission: Option<crate::analysis::AnalysisPermission>,
) -> Result<Begun, String> {
    if desktop_linked != Some(true) {
        return Err("请在连接设置中明确启用 Antigravity 可见桌面联动。".into());
    }
    let turbo = match permission.unwrap_or_default() {
        crate::analysis::AnalysisPermission::Full => true,
        crate::analysis::AnalysisPermission::Workspace => false,
        crate::analysis::AnalysisPermission::Read => {
            return Err("Antigravity 桌面端没有只读档位。".into())
        }
    };
    let chat = sidecar::SourceChat {
        source_id,
        source_harness,
        source_title,
        chat_id,
        chat_title,
    };
    let bridge = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = bridge.searches.lock().map_err(|_| "桌面分析状态不可用。")?;
        let delivered = sidecar::send(
            &bridge.profile,
            &request_id,
            &chat,
            &prompt,
            clips.as_deref().unwrap_or(&[]),
            model.as_deref(),
            turbo,
        )?;
        Ok(Begun {
            mode: delivered.mode,
            session_id: delivered.session_id,
            project_id: delivered.project_id,
            project_name: delivered.project_name,
            requested_model: delivered.requested_model,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn poll_antigravity_desktop(
    state: State<'_, Arc<DesktopBridge>>,
    request_id: String,
    session_id: Option<String>,
) -> Result<Poll, String> {
    if session_id.as_deref().is_some_and(|s| !valid_uuid(s)) {
        return Err("Antigravity 会话 ID 无效。".into());
    }
    let bridge = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let base = sidecar::evidence_base(&bridge.profile, &request_id)?;
        let dir = request_path(&base, &request_id)?;
        for path in [&dir, &dir.join("request.json")] {
            match fs::symlink_metadata(path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(Poll::new("missing", None, None));
                }
                Err(e) => return Err(format!("无法读取这次桌面分析的本地记录：{e}")),
                Ok(_) => (),
            }
        }
        let m = manifest(&dir)?;
        let delivery = sidecar::status(&bridge.profile, &request_id);
        if let Ok(ref d) = delivery {
            if d.mode == "queued" {
                return Ok(Poll {
                    project_id: d.project_id.clone(),
                    project_name: d.project_name.clone(),
                    requested_model: d.requested_model.clone(),
                    ..Poll::new("queued", None, None)
                });
            }
        }
        let known = delivery
            .as_ref()
            .ok()
            .and_then(|v| v.session_id.as_deref())
            .or(session_id.as_deref())
            .filter(|s| valid_uuid(s));
        let mut searches = bridge.searches.lock().map_err(|_| "桌面分析状态不可用。")?;
        let mut result = searches.entry(request_id.clone()).or_default().poll(
            &crate::antigravity::home()?.join("antigravity/brain"),
            &request_id,
            m.started,
            known,
        )?;
        if let Ok(ref d) = delivery {
            result.project_id = d.project_id.clone();
            result.project_name = d.project_name.clone();
            result.requested_model = d.requested_model.clone();
            // A live agentapi call can still acknowledge a different canonical conversation ID.
            if d.project_id.is_some()
                && d.mode == "working"
                && d.session_id.is_none()
                && matches!(result.status, "candidate" | "done")
            {
                result.status = "working";
                result.answer = None;
                result.session_id = None;
                return Ok(result);
            }
        }
        if matches!(result.status, "candidate" | "done") {
            if let Some(id) = result.session_id.as_deref() {
                if let Some((project, name, model)) =
                    sidecar::observe(&bridge.profile, &request_id, id)?
                {
                    result.project_id = Some(project);
                    result.project_name = Some(name);
                    result.requested_model = model;
                }
            }
        }
        if result.status == "waiting" {
            if let Err(message) = delivery {
                return Ok(Poll {
                    status: "error",
                    message: Some(message),
                    ..result
                });
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn finish_antigravity_desktop(
    state: State<'_, Arc<DesktopBridge>>,
    request_id: String,
) -> Result<(), String> {
    let bridge = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        if !valid_uuid(&request_id) {
            return Err("桌面分析请求 ID 无效。".into());
        }
        let mut searches = bridge.searches.lock().map_err(|_| "桌面分析状态不可用。")?;
        sidecar::forget(&bridge.profile, &request_id)?;
        searches.remove(&request_id);
        clean(
            &sidecar::evidence_base(&bridge.profile, &request_id)?,
            &request_id,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::io::Write;
    const REQUEST: &str = "a0000000-0000-4000-a000-000000000001";
    const SESSION: &str = "b0000000-0000-4000-a000-000000000002";
    const OTHER: &str = "c0000000-0000-4000-a000-000000000003";

    fn user(index: i64, question: &str) -> Value {
        json!({"step_index":index,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":format!("t{index}"),"content":format!("<USER_REQUEST>\n{question}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>")})
    }
    fn reply(text: &str) -> Value {
        json!({"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":text})
    }
    fn add(file: &Path, rows: &[Value]) {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .unwrap();
        for row in rows {
            writeln!(f, "{row}").unwrap();
        }
    }
    fn logs(root: &Path, id: &str) -> PathBuf {
        let dir = root.join(id).join(".system_generated/logs");
        fs::create_dir_all(&dir).unwrap();
        dir.join("transcript_full.jsonl")
    }
    #[test]
    fn marked_desktop_turn_returns_only_its_tool_free_completed_public_reply_across_restart() {
        let t = tempfile::tempdir().unwrap();
        let file = logs(t.path(), SESSION);
        let unrelated = logs(t.path(), OTHER);
        let (start, end) = markers(REQUEST);
        let mut search = Search::default();
        add(
            &unrelated,
            &[
                user(0, &format!("quoted other prompt\n{start}")),
                reply(&format!("unrelated\n{end}")),
            ],
        );
        add(
            &file,
            &[
                user(0, "previous"),
                reply("previous answer"),
                user(2, &format!("{start}\nwhy")),
            ],
        );
        let poll = search.poll(t.path(), REQUEST, 0, None).unwrap();
        assert_eq!(poll.status, "working");
        assert_eq!(poll.session_id.as_deref(), Some(SESSION));
        assert!(poll.answer.is_none());
        let mut tool = reply("tool preamble");
        tool["tool_calls"] = json!([{"name":"read_file"}]);
        let mut running = reply("unfinished");
        running["status"] = json!("RUNNING");
        add(&file, &[tool, running]);
        assert_eq!(
            search.poll(t.path(), REQUEST, 0, None).unwrap().status,
            "working"
        );
        let mut truncated = reply("cut off");
        truncated["truncated_fields"] = json!(["content"]);
        add(&file, &[truncated]);
        let partial = search.poll(t.path(), REQUEST, 0, None).unwrap();
        assert_eq!(partial.status, "incomplete");
        assert!(partial.answer.is_none());
        add(&file, &[reply("candidate")]);
        assert_eq!(
            search.poll(t.path(), REQUEST, 0, None).unwrap().status,
            "candidate"
        );
        add(
            &file,
            &[
                reply(&format!("final answer\n{end}")),
                user(8, "another round"),
                reply("another answer"),
            ],
        );
        let restored = Search::default().poll(t.path(), REQUEST, 0, None).unwrap();
        assert_eq!(restored.status, "done");
        assert_eq!(restored.answer.as_deref(), Some("final answer"));
    }
    #[test]
    fn missing_trailer_needs_manual_confirmation_or_unambiguous_next_user_turn() {
        let t = tempfile::tempdir().unwrap();
        let file = logs(t.path(), SESSION);
        let (start, _) = markers(REQUEST);
        add(
            &file,
            &[
                user(1, &start),
                reply("without trailer"),
                user(3, "new question"),
                reply("different answer"),
            ],
        );
        let poll = Search::default().poll(t.path(), REQUEST, 0, None).unwrap();
        assert_eq!(poll.status, "done");
        assert_eq!(poll.answer.as_deref(), Some("without trailer"));
        add(&logs(t.path(), OTHER), &[user(1, &start), reply("fork")]);
        assert_eq!(
            Search::default()
                .poll(t.path(), REQUEST, 0, None)
                .unwrap()
                .status,
            "ambiguous"
        );
    }
    #[test]
    fn agentapi_session_supersedes_a_transcript_found_before_its_acknowledgement() {
        let t = tempfile::tempdir().unwrap();
        let (start, end) = markers(REQUEST);
        let mut search = Search::default();
        add(&logs(t.path(), OTHER), &[user(1, &start)]);
        let provisional = search.poll(t.path(), REQUEST, 0, None).unwrap();
        assert_eq!(provisional.session_id.as_deref(), Some(OTHER));
        add(
            &logs(t.path(), SESSION),
            &[
                user(1, &start),
                reply(&format!("official conversation\n{end}")),
            ],
        );
        let completed = search.poll(t.path(), REQUEST, 0, Some(SESSION)).unwrap();
        assert_eq!(completed.session_id.as_deref(), Some(SESSION));
        assert_eq!(completed.answer.as_deref(), Some("official conversation"));
    }
    #[test]
    fn partial_appends_and_replaced_exports_do_not_yield_an_old_answer() {
        let t = tempfile::tempdir().unwrap();
        let file = logs(t.path(), SESSION);
        let (start, end) = markers(REQUEST);
        let mut search = Search::default();
        add(&file, &[user(1, &start)]);
        let text = reply(&format!("fully written\n{end}")).to_string();
        let cut = text.len() / 2;
        let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
        f.write_all(&text.as_bytes()[..cut]).unwrap();
        f.flush().unwrap();
        assert_eq!(
            search.poll(t.path(), REQUEST, 0, None).unwrap().status,
            "working"
        );
        f.write_all(&text.as_bytes()[cut..]).unwrap();
        f.flush().unwrap();
        drop(f);
        assert_eq!(
            search
                .poll(t.path(), REQUEST, 0, None)
                .unwrap()
                .answer
                .as_deref(),
            Some("fully written")
        );
        fs::write(&file, user(1, "other question").to_string()).unwrap();
        assert_eq!(
            search.poll(t.path(), REQUEST, 0, None).unwrap().status,
            "waiting"
        );
    }
    #[test]
    fn evidence_scope_and_cleanup_survive_restart_without_deleting_user_files() {
        let t = tempfile::tempdir().unwrap();
        let clips: Vec<_> = ["R1.1", "R1.index1", "R2.3"]
            .into_iter()
            .map(|id| Clip {
                id: id.into(),
                title: "clip".into(),
                text: format!("private content of {id}"),
            })
            .collect();
        let draft = prepare(t.path(), REQUEST, "why?", &clips).unwrap();
        assert!(draft.starts_with(&markers(REQUEST).0));
        assert!(!draft.contains("private content"));
        assert_eq!(prepare(t.path(), REQUEST, "why?", &clips).unwrap(), draft);
        assert!(prepare(t.path(), REQUEST, "another question", &clips).is_err());
        let dir = request_path(t.path(), REQUEST).unwrap().join("evidence");
        assert_eq!(
            fs::read_to_string(dir.join("R1.1.txt")).unwrap(),
            clips[0].text
        );
        fs::write(dir.join("R1.1.txt"), "my edits").unwrap();
        fs::write(dir.join("notes.txt"), "my own").unwrap();
        clean(t.path(), REQUEST).unwrap();
        clean(t.path(), REQUEST).unwrap();
        assert!(dir.join("notes.txt").exists());
        assert!(dir.join("R1.1.txt").exists());
        assert!(!dir.join("R1.index1.txt").exists());
        assert!(prepare(t.path(), "../escape", "query", &[]).is_err());
        assert!(prepare(
            t.path(),
            OTHER,
            "query",
            &[Clip {
                id: "CON".into(),
                title: "x".into(),
                text: "data".into()
            }]
        )
        .is_err());
    }
    #[test]
    fn large_questions_use_a_request_owned_file_instead_of_truncated_windows_arguments() {
        let t = tempfile::tempdir().unwrap();
        let prompt = "quoted\\\" string ".repeat(3000);
        let draft = prepare(t.path(), REQUEST, &prompt, &[]).unwrap();
        let dir = request_path(t.path(), REQUEST).unwrap();
        assert!(draft.contains("request.txt") && draft.encode_utf16().count() < 2000);
        assert!(fs::read_to_string(dir.join("evidence/request.txt"))
            .unwrap()
            .contains(&prompt));
        clean(t.path(), REQUEST).unwrap();
        assert!(!dir.exists());
    }
}
