//! Portable archives only carry data. No database, filesystem path, SQL or
//! callback from a file is opened or executed on restore.
mod transfer;

use super::{json, Library, Result, Value};
use std::{fs::File, path::Path, sync::Arc, time::Duration};
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

fn check_extension(path: &Path) -> Result<()> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("tjd"))
    {
        return Err("请使用扩展名为 .tjd 的文件。".into());
    }
    Ok(())
}

pub(super) fn export_file(
    library: &Library,
    path: &Path,
    ids: Option<Vec<String>>,
) -> Result<Value> {
    check_extension(path)?;
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("无效的保存位置。")?)?;
    let mut result = library.with_connection(|db| transfer::write(db, &mut file, ids))?;
    file.as_file().sync_all()?;
    result["bytes"] = json!(file.as_file().metadata()?.len());
    file.persist(path)?;
    Ok(result)
}

pub(super) fn import_file(library: &Library, path: &Path) -> Result<Value> {
    check_extension(path)?;
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err("请选择普通的 .tjd 归档文件。".into());
    }
    library.with_connection(|db| transfer::read(db, file))
}

#[tauri::command]
pub async fn library_export(
    window: WebviewWindow,
    state: State<'_, Arc<Library>>,
    ids: Option<Vec<String>>,
    name: String,
) -> std::result::Result<Value, String> {
    let library = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let filename = Path::new(&name);
        if filename.file_name() != Some(name.as_ref()) || name.contains(':') || name.contains('\0')
        {
            return Err("无效的归档文件名。".to_owned());
        }
        check_extension(filename).map_err(|e| e.to_string())?;
        let Some(file) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(if ids.is_some() {
                "导出任务"
            } else {
                "备份会话库"
            })
            .set_file_name(&name)
            .add_filter("Trajectory Desk 归档", &["tjd"])
            .blocking_save_file()
        else {
            return Ok(Value::Null);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        export_file(&library, &path, ids).map_err(|e| format!("保存归档失败。{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn library_import(
    window: WebviewWindow,
    state: State<'_, Arc<Library>>,
) -> std::result::Result<Value, String> {
    let library = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("导入任务或恢复会话库")
            .add_filter("Trajectory Desk 归档", &["tjd"])
            .blocking_pick_file()
        else {
            return Ok(Value::Null);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        import_file(&library, &path).map_err(|e| format!("归档导入失败，原会话库保持不变。{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

const LATEST: &str = "https://api.github.com/repos/impecme/Trajectory-Desk/releases/latest";
const RELEASE_PAGE: &str = "https://github.com/impecme/Trajectory-Desk/releases/latest";

// Only the public release check uses this client. Do not change the routing of
// model requests or attach model credentials to update checks.
fn release_client() -> std::result::Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(10))
        .user_agent("Trajectory-Desk");
    #[cfg(windows)]
    let builder = match update_proxy() {
        Some(proxy) => builder.proxy(proxy),
        None => builder,
    };
    builder.build().map_err(|_| "无法初始化网络连接。".into())
}

#[cfg(windows)]
fn update_proxy() -> Option<reqwest::Proxy> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    if ["HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]
        .iter()
        .any(|k| std::env::var_os(k).is_some())
    {
        return None; // Keep reqwest's environment proxy handling.
    }
    let settings = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    if settings.get_value::<u32, _>("ProxyEnable").ok()? == 0 {
        return None;
    }
    let servers: String = settings.get_value("ProxyServer").ok()?;
    let server = if servers.contains('=') {
        servers.split(';').find_map(|entry| {
            let (scheme, address) = entry.split_once('=')?;
            scheme
                .trim()
                .eq_ignore_ascii_case("https")
                .then_some(address)
        })?
    } else {
        &servers
    }
    .trim();
    let endpoint = if server.contains("://") {
        server.to_owned()
    } else {
        format!("http://{server}")
    };
    let bypass: String = settings.get_value("ProxyOverride").unwrap_or_default();
    let exclusions = bypass
        .split(';')
        .map(|p| p.trim().trim_start_matches("*."))
        .collect::<Vec<_>>()
        .join(",");
    Some(
        reqwest::Proxy::https(endpoint)
            .ok()?
            .no_proxy(reqwest::NoProxy::from_string(&exclusions)),
    )
}

fn redirect_tag(location: &str) -> Option<&str> {
    let tag = location.strip_prefix("https://github.com/impecme/Trajectory-Desk/releases/tag/")?;
    let version = tag.strip_prefix('v').unwrap_or(tag);
    let parts = version.split('.');
    (tag.len() <= 64
        && parts.clone().count() == 3
        && parts
            .into_iter()
            .all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit())))
    .then_some(tag)
}

#[tauri::command]
pub async fn check_release() -> std::result::Result<Value, String> {
    let client = release_client()?;
    let failure = match release_details(&client).await {
        Ok(info) => return Ok(info),
        Err(msg) => msg,
    };
    // GitHub's public Releases URL also identifies the latest stable tag.
    // Inspect just its Location header. Never follow an arbitrary redirect.
    let response = client
        .head(RELEASE_PAGE)
        .send()
        .await
        .map_err(|_| failure.clone())?;
    if response.status().is_redirection() {
        if let Some(tag) = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(redirect_tag)
        {
            return Ok(
                json!({"tag":tag,"name":"GitHub Releases","body":"已通过仓库发布页核对版本号。更新详情请查看发布页。"}),
            );
        }
    }
    Err(failure)
}

async fn release_details(client: &reqwest::Client) -> std::result::Result<Value, String> {
    let mut response = client
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查网络后重试。")?;
    match response.status().as_u16() {
        200 => {}
        403 | 429 => return Err("GitHub 暂时限制访问，请稍后再试。".into()),
        404 => return Err("未找到公开的正式版本。".into()),
        status => return Err(format!("GitHub 返回 HTTP {status}，请稍后再试。")),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取更新信息失败。")? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("更新信息过大，已停止读取。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let release: Value = serde_json::from_slice(&bytes).map_err(|_| "更新信息格式无效。")?;
    let tag = release["tag_name"].as_str().ok_or("未找到版本号。")?;
    Ok(
        json!({"tag":tag, "name":release["name"].as_str(), "body":release["body"].as_str(),
        "publishedAt":release["published_at"].as_str()}),
    )
}

#[cfg(test)]
mod tests {
    use super::redirect_tag;

    #[test]
    fn update_redirect_is_scoped_to_numeric_tags_in_this_repository() {
        let prefix = "https://github.com/impecme/Trajectory-Desk/releases/tag/";
        assert_eq!(redirect_tag(&format!("{prefix}v1.10.0")), Some("v1.10.0"));
        assert_eq!(redirect_tag(&format!("{prefix}0.7.5")), Some("0.7.5"));
        for suffix in [
            "",
            "v1..0",
            "v1.1.0-rc",
            "v1.0.0/extra",
            "v1.2.3?next=example.org",
        ] {
            assert!(redirect_tag(&format!("{prefix}{suffix}")).is_none());
        }
        assert!(
            redirect_tag("https://github.com/elsewhere/Trajectory-Desk/releases/tag/v1.0.0")
                .is_none()
        );
    }
}
