use crate::{antigravity, cc_pi, codex, codex_history, dsh_sessions};
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HarnessThread {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) project: String,
    pub(crate) updated_at: i64,
    pub(crate) archived: bool,
}

#[derive(Serialize)]
pub(crate) struct HarnessChat {
    pub(crate) name: String,
    pub(crate) title: String,
    pub(crate) entries: Vec<HarnessLog>,
}

#[derive(Serialize)]
pub(crate) struct HarnessLog {
    pub(crate) name: String,
    pub(crate) label: String,
    pub(crate) child: Option<String>,
    pub(crate) text: String,
}

#[derive(Deserialize)]
pub(crate) struct ProvidedLog {
    pub(crate) name: String,
    pub(crate) text: String,
}

#[tauri::command]
pub(crate) async fn list_harness_threads(provider: String) -> Result<Vec<HarnessThread>, String> {
    tauri::async_runtime::spawn_blocking(move || match provider.as_str() {
        "codex" => codex::list(),
        "dsh" => dsh_sessions::list(),
        "antigravity" => antigravity::list(),
        "claude" | "pi" => cc_pi::list(&provider),
        _ => Err("未知 Harness。".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn read_harness_thread(
    provider: String,
    id: String,
) -> Result<HarnessChat, String> {
    tauri::async_runtime::spawn_blocking(move || match provider.as_str() {
        "codex" => codex::read(&id),
        "dsh" => dsh_sessions::read(&id),
        "antigravity" => antigravity::read(&id),
        "claude" | "pi" => cc_pi::read(&provider, &id),
        _ => Err("未知 Harness。".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn complete_harness_import(
    provider: String,
    text: String,
    provided: Vec<ProvidedLog>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match provider.as_str() {
        "codex" => codex_history::complete_with_files(&codex::home()?, text, &provided),
        "dsh" => dsh_sessions::complete(text, &provided),
        "claude" | "pi" => cc_pi::complete(&provider, text, &provided),
        _ => Err("未知 Harness。".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}
