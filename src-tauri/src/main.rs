#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod library;
mod codex;
mod codex_projects;
mod codex_history;
mod harness;
mod cc_pi;
mod antigravity;
mod antigravity_desktop;
mod dsh_sessions;
mod startup_window;
#[cfg(windows)]
mod window_icon;
mod analysis;
mod analysis_files;
mod analysis_models;
mod evidence;
mod local_analysis;

use library::{Library, Operation};
use serde_json::Value;
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
async fn library_operation(
    state: State<'_, Arc<Library>>,
    operation: Operation,
) -> Result<Value, String> {
    let library = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        library.execute(operation).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_reader(state: State<'_, Arc<Library>>, id: String, known_manifest: Option<Value>, lazy: Option<bool>) -> Result<tauri::ipc::Response, String> {
    let library = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || (if lazy==Some(true){library.reader_payload(&id,known_manifest,true)}else{library.open_reader(&id, known_manifest)})
        .map(tauri::ipc::Response::new).map_err(|e| e.to_string()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn share_template() -> &'static str {
    include_str!("../../web/viewer.html")
}

#[tauri::command]
async fn pick_analysis_files(window: WebviewWindow, create: bool) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = window.dialog().file().set_parent(&window);
        let selection = if create {
            dialog.set_title("选择分析输出文件").blocking_save_file().into_iter().collect()
        } else {
            dialog.set_title("选择本轮可读写的文件").blocking_pick_files().unwrap_or_default()
        };
        selection.into_iter().map(|file| {
            file.into_path().map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string())
        }).collect()
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_export(
    window: WebviewWindow,
    name: String,
    contents: String,
    obsidian: Option<bool>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let filename = Path::new(&name)
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("无效的文件名。")?;
        let (label, extension) = if filename.ends_with(".html") {
            ("HTML 轨迹", "html")
        } else if filename.ends_with(".md") {
            ("Markdown 研究笔记", "md")
        } else if filename.ends_with(".json") {
            ("JSON", "json")
        } else if filename.ends_with(".csv") {
            ("CSV 数据", "csv")
        } else {
            ("会话日志", "jsonl")
        };
        let Some(file) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(filename)
            .add_filter(label, &[extension])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("无效的保存位置。")?)
            .map_err(|e| e.to_string())?;
        tmp.write_all(contents.as_bytes())
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        tmp.persist(&path).map_err(|e| e.to_string())?;
        if obsidian==Some(true) && extension=="md" && path.extension().is_some_and(|s| s.eq_ignore_ascii_case("md")) {
            open_note(&path)?;
        }
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn open_note(path: &Path) -> Result<(),String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    let mut uri=reqwest::Url::parse("obsidian://open").map_err(|e| e.to_string())?;
    uri.query_pairs_mut().append_pair("path",&path.to_string_lossy());
    let body: Vec<u16>=uri.as_str().encode_utf16().chain([0]).collect();
    // The caller only selects a Markdown destination. Never pass arbitrary
    // URLs, shell arguments or protocol names from a trace to Windows.
    let result=unsafe { ShellExecuteW(std::ptr::null_mut(),std::ptr::null(),body.as_ptr(),
        std::ptr::null(),std::ptr::null(),1) };
    if (result as isize)<=32 {return Err("Markdown 已保存，未能打开 Obsidian。请检查安装和协议关联。".into());}
    Ok(())
}

#[cfg(not(windows))]
fn open_note(_: &Path) -> Result<(),String> {
    Err("Markdown 已保存，当前平台请在 Obsidian 中手动打开。".into())
}

fn main() {
    if antigravity_desktop::sidecar::run_if_requested() { return; }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let directory = match std::env::var_os("HARNESS_TRAJECTORY_TEST_PROFILE") {
                Some(path) if Path::new(&path).is_absolute() => PathBuf::from(path),
                _ => app.path().app_local_data_dir()?,
            };
            app.manage(codex_projects::CodexProjects(directory.clone()));
            app.manage(Arc::new(antigravity_desktop::DesktopBridge::new(directory.clone())));
            app.manage(Arc::new(Library::new(directory)));
            if let Some(window) = app.get_webview_window("main") {
                let config = app.config().app.windows.iter().find(|w| w.label == window.label())
                    .ok_or("缺少主窗口配置")?;
                let min = tauri::LogicalSize::new(
                    config.min_width.unwrap_or_default(),
                    config.min_height.unwrap_or_default(),
                );
                if startup_window::place(&window, min).is_err() {
                    let _ = window.center();
                }
                #[cfg(windows)]
                window_icon::set_taskbar_icon(&window);
                window.show()?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            library_operation,
            open_reader,
            library::workspace::read_log_slot,
            library::workspace::project_hints,
            library::workspace::local_source,
            library::workspace::read_source_file,
            library::workspace::startup_event,
            library::archive::library_export,
            library::archive::library_import,
            library::archive::check_release,
            harness::list_harness_threads,
            harness::read_harness_thread,
            harness::complete_harness_import,
            analysis::list_analysis_harnesses,
            analysis_models::list_analysis_models,
            analysis::analyze_trajectory,
            antigravity_desktop::begin_antigravity_desktop,
            antigravity_desktop::poll_antigravity_desktop,
            antigravity_desktop::finish_antigravity_desktop,
            antigravity_desktop::sidecar::get_antigravity_desktop_connection,
            antigravity_desktop::sidecar::get_antigravity_desktop_chat_model,
            antigravity_desktop::sidecar::configure_antigravity_desktop_connection,
            codex_projects::codex_analysis_turn,
            share_template,
            pick_analysis_files,
            save_export
        ])
        .run(tauri::generate_context!())
        .expect("Trajectory Desk 无法启动");
}
