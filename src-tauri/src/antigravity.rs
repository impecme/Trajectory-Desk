use crate::harness::{HarnessChat, HarnessLog, HarnessThread};
use serde_json::Value;
use std::{
    collections::HashMap,
    env, fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const SURFACES: [&str; 3] = ["antigravity", "antigravity-ide", "antigravity-cli"];

pub(crate) fn home() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("TJD_ANTIGRAVITY_ROOT").filter(|x| !x.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(|p| PathBuf::from(p).join(".gemini"))
        .ok_or_else(|| "无法定位 Antigravity 的用户目录。".into())
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

fn transcript(dir: &Path, names: [&str; 2]) -> Option<PathBuf> {
    names
        .into_iter()
        .map(|n| dir.join(n))
        .find(|path| fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0))
}

fn title(path: &Path) -> Option<String> {
    // The short transcript is sufficient for the picker; never load every full history to list titles.
    let reader = BufReader::new(fs::File::open(path).ok()?.take(256 * 1024));
    for line in reader.lines().take(80).map_while(Result::ok) {
        let Ok(step) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if step["type"] != "USER_INPUT" {
            continue;
        }
        let Some(raw) = step["content"].as_str() else {
            continue;
        };
        let prompt = match raw.split_once("<USER_REQUEST>") {
            Some((_, body)) => body.split("</USER_REQUEST>").next().unwrap_or(body),
            None => raw,
        };
        let text = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
        if !text.is_empty() {
            return Some(text.chars().take(110).collect());
        }
    }
    None
}

fn list_at(root: &Path) -> Result<Vec<HarnessThread>, String> {
    let mut rows = Vec::new();
    for surface in SURFACES {
        let base = root.join(surface);
        let dirs = match fs::read_dir(base.join("brain")) {
            Ok(dirs) => dirs,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("无法读取 {surface} 会话目录：{err}")),
        };
        // AGY CLI documents this cache as workspace -> last conversation ID.
        let by_project: HashMap<String, String> =
            fs::File::open(base.join("cache/last_conversations.json"))
                .ok()
                .and_then(|f| serde_json::from_reader(f).ok())
                .unwrap_or_default();
        let projects: HashMap<_, _> = by_project
            .into_iter()
            .map(|(path, id)| (id, path))
            .collect();
        for dir in dirs.flatten() {
            let id = dir.file_name().to_string_lossy().into_owned();
            if !valid_id(&id) || !dir.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let logs = dir.path().join(".system_generated/logs");
            let Some(path) = transcript(&logs, ["transcript.jsonl", "transcript_full.jsonl"])
            else {
                continue;
            };
            let updated_at = fs::metadata(&path)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |t| t.as_millis() as i64);
            rows.push(HarnessThread {
                id: format!("{surface}/{id}"),
                title: title(&path).unwrap_or_else(|| id.clone()),
                project: projects.get(&id).cloned().unwrap_or_default(),
                updated_at,
                archived: false,
            });
        }
    }
    rows.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(rows)
}

pub(crate) fn list() -> Result<Vec<HarnessThread>, String> {
    list_at(&home()?)
}

fn read_at(root: &Path, key: &str) -> Result<HarnessChat, String> {
    let (surface, id) = key
        .split_once('/')
        .filter(|(s, id)| SURFACES.contains(s) && valid_id(id))
        .ok_or("无效的 Antigravity 会话标识。")?;
    let logs = root
        .join(surface)
        .join("brain")
        .join(id)
        .join(".system_generated/logs");
    let path = transcript(&logs, ["transcript_full.jsonl", "transcript.jsonl"])
        .ok_or("此 Antigravity 会话没有可读取的轨迹。")?;
    let name = format!("antigravity-{id}.jsonl");
    let short = transcript(&logs, ["transcript.jsonl", "transcript_full.jsonl"]);
    let title = short
        .and_then(|p| title(&p))
        .unwrap_or_else(|| id.to_owned());
    let text = fs::read_to_string(path).map_err(|e| format!("无法读取 Antigravity 轨迹：{e}"))?;
    Ok(HarnessChat {
        name: name.clone(),
        title,
        entries: vec![HarnessLog {
            name,
            label: "主会话".into(),
            child: None,
            text,
        }],
    })
}

pub(crate) fn read(id: &str) -> Result<HarnessChat, String> {
    read_at(&home()?, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_prefers_full_transcript_and_preserves_native_lines() {
        let tmp = tempfile::tempdir().unwrap();
        let id = "12345678-1234-4321-abcd-1234567890ab";
        let base = tmp.path().join("antigravity-cli");
        let logs = base.join("brain").join(id).join(".system_generated/logs");
        fs::create_dir_all(&logs).unwrap();
        fs::create_dir_all(base.join("cache")).unwrap();
        fs::write(
            base.join("cache/last_conversations.json"),
            serde_json::json!({"/workspace/tjd":id}).to_string(),
        )
        .unwrap();
        let short = r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"<USER_REQUEST>复核会话</USER_REQUEST>"}"#;
        let full = format!("{short}\n{{\"step_index\":1,\"type\":\"PLANNER_RESPONSE\",\"source\":\"MODEL\",\"status\":\"DONE\",\"content\":\"完整回答\"}}\n");
        fs::write(logs.join("transcript.jsonl"), short).unwrap();
        fs::write(logs.join("transcript_full.jsonl"), &full).unwrap();
        let rows = list_at(tmp.path()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "复核会话");
        assert_eq!(rows[0].project, "/workspace/tjd");
        assert_eq!(
            read_at(tmp.path(), &rows[0].id).unwrap().entries[0].text,
            full
        );
        assert!(read_at(tmp.path(), "antigravity/../../private").is_err());
    }
}
