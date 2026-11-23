use crate::analysis::project_directory_name;
use reqwest::Url;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{collections::HashSet, fs, io, path::Path, time::Duration};
use uuid::Uuid;

fn error(e: impl std::fmt::Display) -> String {
    format!("无法准备 Antigravity 项目：{e}")
}

fn create_directory(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(error)?;
    if !super::plain(path, true) {
        return Err(error("预期的项目目录已被替换。"));
    }
    Ok(())
}

fn document(path: &Path) -> Result<Value, String> {
    if !super::plain(path, false) {
        return Err(error("项目配置不是常规文件。"));
    }
    let bytes = fs::read(path).map_err(error)?;
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).map_err(error)
}

fn reserve(
    profile: &Path,
    native: &Path,
    source: &str,
    base: &str,
) -> Result<(String, String), String> {
    let mut db = Connection::open(profile.join("antigravity-projects.sqlite3")).map_err(error)?;
    db.busy_timeout(Duration::from_secs(10)).map_err(error)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS source_projects(
        source TEXT PRIMARY KEY, native_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE COLLATE NOCASE
    )").map_err(error)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(error)?;
    if let Some(stored) = tx
        .query_row(
            "SELECT native_id,name FROM source_projects WHERE source=?1",
            [source],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(error)?
    {
        return Ok(stored);
    }
    let mut names = HashSet::new();
    let mut statement = tx
        .prepare("SELECT name FROM source_projects")
        .map_err(error)?;
    for name in statement
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(error)?
    {
        names.insert(name.map_err(error)?.to_lowercase());
    }
    drop(statement);
    for entry in fs::read_dir(native).map_err(error)? {
        let path = entry.map_err(error)?.path();
        if path.extension().and_then(|s| s.to_str()) == Some("json") {
            if let Ok(value) = document(&path) {
                if let Some(name) = value["name"].as_str() {
                    names.insert(name.to_lowercase());
                }
            }
        }
    }
    let mut name = base.to_string();
    let mut n = 2;
    while names.contains(&name.to_lowercase()) {
        name = format!("{base} ({n})");
        n += 1;
    }
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO source_projects(source,native_id,name) VALUES(?1,?2,?3)",
        params![source, id, name],
    )
    .map_err(error)?;
    // Reserve the ID before publishing to the host. A restart can finish the same project.
    tx.commit().map_err(error)?;
    Ok((id, name))
}

fn folder_uri(folder: &Path) -> Result<String, String> {
    let uri = Url::from_file_path(folder)
        .map_err(|_| error("项目工作目录须使用绝对路径。"))?
        .to_string();
    // The desktop app stores Windows drive roots in VS Code URI form, e.g. file:///c%3A/path.
    if let Some(rest) = uri.strip_prefix("file:///") {
        if rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && rest.get(1..3) == Some(":/")
        {
            return Ok(format!(
                "file:///{}%3A{}",
                rest[..1].to_ascii_lowercase(),
                &rest[2..]
            ));
        }
    }
    Ok(uri)
}

fn verify_workspace(stored: &Value, id: &str, uri: &str, folder: &Path) -> Result<(), String> {
    let contains_workspace = stored["projectResources"]["resources"]
        .as_array()
        .is_some_and(|list| {
            list.iter().any(|r| {
                r["folderUri"]
                    .as_str()
                    .or_else(|| r["gitFolder"]["folderUri"].as_str())
                    .is_some_and(|s| {
                        s == uri
                            || Url::parse(s)
                                .ok()
                                .and_then(|u| u.to_file_path().ok())
                                .as_deref()
                                == Some(folder)
                    })
            })
        });
    if stored["id"] != id || !contains_workspace {
        return Err(error(
            "已有项目的标识或工作目录已变更。请在 Antigravity 中恢复该项目的原始工作目录。",
        ));
    }
    Ok(())
}

const FILE_GRANTS: [&str; 2] = ["read_file(*)", "write_file(*)"];

fn set_project_permission(stored: &mut Value, turbo: bool) -> Result<(), String> {
    // Older Windows releases enforce non-workspace access through this project
    // setting. Current releases use individual read_file/write_file grants.
    let settings = stored
        .as_object_mut()
        .ok_or_else(|| error("项目配置格式无效。"))?
        .entry("settings")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| error("项目设置格式无效。"))?;
    const ALLOW: &str = "AGENT_SETTING_POLICY_ALLOW";
    settings.insert(
        "permissionPreset".into(),
        json!(if turbo {
            "AGENT_PERMISSION_PRESET_TURBO"
        } else {
            "AGENT_PERMISSION_PRESET_DEFAULT"
        }),
    );
    match settings.get("fileAccessPolicy") {
        None => (),
        Some(policy)
            if matches!(
                policy.as_str(),
                Some(ALLOW | "AGENT_SETTING_POLICY_ASK" | "AGENT_SETTING_POLICY_UNSPECIFIED")
            ) =>
        {
            ()
        }
        // An explicit denial or an unknown policy from a newer host wins.
        Some(_) => return Ok(()),
    }
    settings.insert(
        "fileAccessPolicy".into(),
        json!(if turbo {
            ALLOW
        } else {
            "AGENT_SETTING_POLICY_ASK"
        }),
    );
    let mut slot = stored;
    for key in ["permissionGrants", "permissionGrants"] {
        slot = slot
            .as_object_mut()
            .ok_or_else(|| error("项目文件权限配置格式无效。"))?
            .entry(key)
            .or_insert_with(|| json!({}));
    }
    let allow = slot
        .as_object_mut()
        .ok_or_else(|| error("项目文件权限配置格式无效。"))?
        .entry("allow")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| error("项目文件访问允许列表格式无效。"))?;
    if !turbo {
        allow.retain(|rule| !FILE_GRANTS.contains(&rule.as_str().unwrap_or("")));
        return Ok(());
    }
    for grant in FILE_GRANTS {
        if !allow.iter().any(|v| v.as_str() == Some(grant)) {
            allow.push(json!(grant));
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn ensure(
    profile: &Path,
    root: &Path,
    source_id: &str,
    harness: &str,
    title: &str,
) -> Result<(String, String), String> {
    ensure_with_permission(profile, root, source_id, harness, title, true)
}

pub(super) fn ensure_with_permission(
    profile: &Path,
    root: &Path,
    source_id: &str,
    harness: &str,
    title: &str,
    turbo: bool,
) -> Result<(String, String), String> {
    if source_id.is_empty() || source_id.len() > 1024 || source_id.chars().any(char::is_control) {
        return Err(error("轨迹来源标识无效。"));
    }
    let native = root.join("config/projects");
    let workspaces = profile.join("Antigravity Projects");
    create_directory(&workspaces)?;
    create_directory(&native)?;
    let (id, name) = reserve(
        profile,
        &native,
        source_id,
        &project_directory_name(harness, title),
    )?;
    if !super::valid_uuid(&id) {
        return Err(error("已保存的项目标识无效。"));
    }
    let folder = workspaces.join(&id);
    create_directory(&folder)?;
    let uri = folder_uri(&folder)?;
    let config = native.join(format!("{id}.json"));
    if let Err(e) = fs::symlink_metadata(&config) {
        if e.kind() != io::ErrorKind::NotFound {
            return Err(error(e));
        }
        let mut definition =
            json!({"id":id,"name":name,"projectResources":{"resources":[{"folderUri":uri}]}});
        set_project_permission(&mut definition, turbo)?;
        let mut temp = tempfile::NamedTempFile::new_in(&native).map_err(error)?;
        serde_json::to_writer_pretty(temp.as_file_mut(), &definition).map_err(error)?;
        temp.as_file().sync_all().map_err(error)?;
        if let Err(e) = temp.persist_noclobber(&config) {
            if e.error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error(e.error));
            }
        }
    }
    // Migrate previously created projects only after checking both their native ID
    // and their registered workspace. Keep custom allow/ask/deny entries in place.
    super::sidecar::update_json(&config, |stored, exists| {
        if !exists || !super::plain(&config, false) {
            return Err(error("项目配置不是常规文件。"));
        }
        verify_workspace(stored, &id, &uri, &folder)?;
        set_project_permission(stored, turbo)
    })?;
    let stored = document(&config)?;
    Ok((id, stored["name"].as_str().unwrap_or(&name).to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    #[test]
    fn sources_get_native_ids_and_reuse_them_despite_rename_or_config_recreation() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("TjD 用户");
        let root = dir.path().join("gemini");
        let native = root.join("config/projects");
        fs::create_dir_all(&native).unwrap();
        let foreign = "11111111-2222-4333-8444-555555555555";
        let existing = json!({"id":foreign,"name":"Tj-Claude Code-矩阵 实验","permissionGrants":{"custom":true}});
        let foreign_path = native.join(format!("{foreign}.json"));
        fs::write(&foreign_path, existing.to_string()).unwrap();
        let a = ensure(&profile, &root, "source-A", "cc", "矩阵 / 实验").unwrap();
        assert_eq!(a.1, "Tj-Claude Code-矩阵 实验 (2)");
        let config = native.join(format!("{}.json", a.0));
        let mut project = document(&config).unwrap();
        assert_eq!(
            project["permissionGrants"]["permissionGrants"]["allow"],
            json!(FILE_GRANTS)
        );
        assert_eq!(
            project["settings"],
            json!({"fileAccessPolicy":"AGENT_SETTING_POLICY_ALLOW","permissionPreset":"AGENT_PERMISSION_PRESET_TURBO"})
        );
        let workspace = profile.join("Antigravity Projects").join(&a.0);
        assert!(workspace.is_dir());
        assert_eq!(
            project["projectResources"]["resources"][0]["folderUri"],
            folder_uri(&workspace).unwrap()
        );
        #[cfg(windows)]
        assert!(project["projectResources"]["resources"][0]["folderUri"]
            .as_str()
            .unwrap()
            .contains("%3A/"));
        let b = ensure(&profile, &root, "source-B", "claude", "矩阵 实验").unwrap();
        assert_ne!(a.0, b.0);
        assert_eq!(b.1, "Tj-Claude Code-矩阵 实验 (3)");
        assert_eq!(document(&foreign_path).unwrap(), existing);
        project["permissionGrants"] = json!({"permissionGrants":{
            "allow":["read_file(~/Documents/**)"], "deny":["write_file(~/private/**)"],
            "ask":["command(*)"]
        },"marker":"preserved"});
        project["name"] = json!("外部改名");
        project["settings"] = json!({"custom":true, "fileAccessPolicy":"AGENT_SETTING_POLICY_ASK"});
        fs::write(&config, project.to_string()).unwrap();
        assert_eq!(
            ensure(&profile, &root, "source-A", "codex", "来源新标题").unwrap(),
            (a.0.clone(), "外部改名".into())
        );
        project["settings"]["fileAccessPolicy"] = json!("AGENT_SETTING_POLICY_ALLOW");
        project["settings"]["permissionPreset"] = json!("AGENT_PERMISSION_PRESET_TURBO");
        project["permissionGrants"]["permissionGrants"]["allow"] =
            json!(["read_file(~/Documents/**)", "read_file(*)", "write_file(*)"]);
        assert_eq!(document(&config).unwrap(), project);
        fs::remove_file(&config).unwrap();
        assert_eq!(
            ensure(&profile, &root, "source-A", "codex", "来源新标题").unwrap(),
            a
        );
        let replacement = json!({"id":a.0,"name":"其他工作区"});
        fs::write(&config, replacement.to_string()).unwrap();
        assert!(ensure(&profile, &root, "source-A", "pi", "任意").is_err());
        assert_eq!(document(&config).unwrap(), replacement);
    }

    #[test]
    fn restricted_legacy_file_policies_keep_their_host_rules() {
        for policy in ["AGENT_SETTING_POLICY_DENY", "NEW_HOST_RESTRICTION"] {
            let mut project = json!({"settings":{"fileAccessPolicy":policy, "internetPolicy":"unchanged"},
                "permissionGrants":{"permissionGrants":{"deny":["read_file(~/private/**)"]}}});
            let mut original = project.clone();
            original["settings"]["permissionPreset"] = json!("AGENT_PERMISSION_PRESET_TURBO");
            set_project_permission(&mut project, true).unwrap();
            assert_eq!(project, original);
        }
    }

    #[test]
    fn concurrent_first_messages_share_one_native_project() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path().join("profile");
        let root = temp.path().join("gemini");
        let gate = Arc::new(Barrier::new(4));
        std::thread::scope(|s| {
            let tasks = (0..4)
                .map(|_| {
                    let gate = gate.clone();
                    let (profile, root) = (&profile, &root);
                    s.spawn(move || {
                        gate.wait();
                        ensure(profile, root, "same-source", "pi", "共同标题")
                    })
                })
                .collect::<Vec<_>>();
            let records = tasks
                .into_iter()
                .map(|t| t.join().unwrap().unwrap())
                .collect::<Vec<_>>();
            assert!(records.iter().all(|p| p == &records[0]));
        });
        assert_eq!(
            fs::read_dir(root.join("config/projects")).unwrap().count(),
            1
        );
    }
}
