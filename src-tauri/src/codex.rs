use crate::harness::{HarnessChat, HarnessLog, HarnessThread};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, String>;

pub(crate) struct Thread {
    id: String,
    title: String,
    project: String,
    updated_at: i64,
    archived: bool,
    path: PathBuf,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "kebab-case", default)]
struct DesktopProjects {
    local_projects: HashMap<String, Project>,
    thread_project_assignments: HashMap<String, Assignment>,
    projectless_thread_ids: HashSet<String>,
}

#[derive(Deserialize)]
struct Project {
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Assignment {
    project_id: Option<String>,
}

impl DesktopProjects {
    fn label(&self, id: &str, cwd: &str, database_project: &str) -> String {
        let assigned = self
            .thread_project_assignments
            .get(id)
            .and_then(|a| a.project_id.as_ref())
            .and_then(|p| self.local_projects.get(p));
        if let Some(project) = assigned.filter(|p| !p.name.is_empty()) {
            return project.name.clone();
        }
        if self.projectless_thread_ids.contains(id) {
            return "无项目".into();
        }
        if !database_project.is_empty() {
            return database_project.into();
        }
        if cwd.is_empty() {
            return "无项目".into();
        }
        cwd.strip_prefix(r"\\?\").unwrap_or(cwd).to_owned()
    }
}

pub(crate) fn home() -> Result<PathBuf> {
    let dir = env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("USERPROFILE").map(|v| PathBuf::from(v).join(".codex")))
        .ok_or("找不到本机 Codex 数据目录。")?;
    Ok(dir)
}

fn uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

// A rotated file's first UUID names the logical thread; its final UUID names the physical segment.
pub(crate) fn file_ids(path: &Path) -> Option<(&str, &str)> {
    let name = path.file_name()?.to_str()?.strip_prefix("rollout-")?;
    let name = name
        .strip_suffix(".zst")
        .unwrap_or(name)
        .strip_suffix(".jsonl")?;
    let end = name.get(name.len().checked_sub(36)?..)?;
    if !uuid(end) {
        return None;
    }
    let prefix = name.get(..name.len() - 36)?;
    let logical = if let Some(pre) = prefix.strip_suffix('_') {
        let first = pre.get(pre.len().checked_sub(36)?..)?;
        if !uuid(first) {
            return None;
        }
        first
    } else if prefix.ends_with('-') {
        end
    } else {
        return None;
    };
    Some((logical, end))
}

fn visit_rollouts(home: &Path, mut visit: impl FnMut(&Path, &str, &str)) -> Result<()> {
    let mut dirs: Vec<_> = ["sessions", "archived_sessions"]
        .iter()
        .map(|s| home.join(s))
        .filter(|p| p.is_dir())
        .collect();
    while let Some(dir) = dirs.pop() {
        for item in fs::read_dir(&dir).map_err(|e| format!("无法读取 Codex 会话目录 · {e}"))?
        {
            let item = item.map_err(|e| e.to_string())?;
            let ty = item.file_type().map_err(|e| e.to_string())?;
            let p = item.path();
            if ty.is_dir() {
                dirs.push(p);
            } else if ty.is_file() {
                if let Some((logical, physical)) = file_ids(&p) {
                    visit(&p, logical, physical);
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn find_rollout(home: &Path, id: &str) -> Result<PathBuf> {
    if !uuid(id) {
        return Err("无效的 Codex 历史分段 ID。".into());
    }
    let mut matches = Vec::new();
    visit_rollouts(home, |p, _, physical| {
        if physical == id {
            matches.push(p.to_owned())
        }
    })?;
    matches.sort_by_key(|p| p.extension().is_some_and(|s| s == "zst"));
    matches
        .into_iter()
        .next()
        .ok_or_else(|| format!("本机缺少所需的 Codex 历史分段 {id}。请在保存父对话的电脑上导入。"))
}

fn state_database(home: &Path) -> Option<PathBuf> {
    fs::read_dir(home)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let n = p
                .file_name()?
                .to_str()?
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse::<u32>()
                .ok()?;
            Some((n, p))
        })
        .max_by_key(|(n, _)| *n)
        .map(|(_, p)| p)
}

fn db_rows(path: &Path, projects: &DesktopProjects) -> Result<Vec<Thread>> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let mut info = db
        .prepare("PRAGMA table_info(threads)")
        .map_err(|e| e.to_string())?;
    let cols = info
        .query_map([], |r| r.get::<_, String>(1))
        .and_then(|r| r.collect::<rusqlite::Result<HashSet<_>>>())
        .map_err(|e| e.to_string())?;
    let col = |name: &str, missing: &str| {
        if cols.contains(name) {
            format!("t.{name}")
        } else {
            missing.into()
        }
    };
    let has_projects =
        cols.contains("project_id") && db.table_exists(None, "projects").unwrap_or(false);
    let project = if has_projects {
        "coalesce(p.name,'')"
    } else {
        "''"
    };
    let join = if has_projects {
        " LEFT JOIN projects p ON p.id=t.project_id"
    } else {
        ""
    };
    let sql=format!("SELECT t.id,coalesce(nullif({},''),nullif({},''),t.id), coalesce({},''),coalesce({},0),coalesce({},0),t.rollout_path,{project},coalesce({},''),coalesce({},'') FROM threads t{join}",
        col("name","NULL"),col("title","NULL"),col("cwd","''"),col("updated_at_ms",&format!("{}*1000",col("updated_at","0"))),col("archived","0"),col("thread_source","''"),col("source","''"));
    let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
    let mut cursor = stmt.query([]).map_err(|e| e.to_string())?;
    let mut rows = Vec::new();
    while let Some(r) = cursor.next().map_err(|e| e.to_string())? {
        let string = |i| r.get::<_, String>(i).map_err(|e| e.to_string());
        let source = string(8)?;
        if string(7)? == "subagent"
            || source == "subagent"
            || source.starts_with('{')
                && serde_json::from_str::<Value>(&source)
                    .ok()
                    .is_some_and(|v| v.get("subagent").is_some())
        {
            continue;
        }
        let id = string(0)?;
        if !uuid(&id) {
            continue;
        }
        rows.push(Thread {
            project: projects.label(&id, &string(2)?, &string(6)?),
            id,
            title: string(1)?,
            updated_at: r.get(3).map_err(|e| e.to_string())?,
            archived: r.get(4).map_err(|e| e.to_string())?,
            path: PathBuf::from(string(5)?),
        });
    }
    Ok(rows)
}

fn legacy_index(home: &Path, projects: &DesktopProjects) -> Result<Vec<Thread>> {
    let mut names = HashMap::new();
    if let Ok(f) = fs::File::open(home.join("session_index.jsonl")) {
        for line in BufReader::new(f).lines().map_while(|r| r.ok()) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if let (Some(id), Some(name)) = (v["id"].as_str(), v["thread_name"].as_str()) {
                    names.insert(id.to_owned(), name.to_owned());
                }
            }
        }
    }
    let mut by_id: HashMap<String, PathBuf> = HashMap::new();
    visit_rollouts(home, |p, id, _| {
        let path = by_id.entry(id.to_owned()).or_default();
        if path.as_os_str().is_empty() || p.file_name() > path.file_name() {
            *path = p.to_owned();
        }
    })?;
    let mut rows = Vec::new();
    for (id, path) in by_id {
        let file = fs::File::open(&path).map_err(|e| e.to_string())?;
        let reader: Box<dyn std::io::Read> = if path.extension().is_some_and(|s| s == "zst") {
            Box::new(zstd::stream::read::Decoder::new(file).map_err(|e| e.to_string())?)
        } else {
            Box::new(file)
        };
        let mut header = String::new();
        if BufReader::new(reader).read_line(&mut header).is_err() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(header.trim()) else {
            continue;
        };
        let meta = &v["payload"];
        if meta["source"].get("subagent").is_some() || meta["thread_source"] == "subagent" {
            continue;
        }
        let project = projects.label(&id, meta["cwd"].as_str().unwrap_or(""), "");
        rows.push(Thread {
            title: names.remove(&id).unwrap_or_else(|| id.clone()),
            project,
            id,
            archived: path.starts_with(home.join("archived_sessions")),
            updated_at: fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |t| t.as_millis() as i64),
            path,
        });
    }
    Ok(rows)
}

fn catalog(home: &Path) -> Result<Vec<Thread>> {
    if !home.is_dir() {
        return Err("找不到本机 Codex 数据目录，请先在本机使用 Codex。".into());
    }
    let projects = fs::File::open(home.join(".codex-global-state.json"))
        .ok()
        .and_then(|f| serde_json::from_reader(BufReader::new(f)).ok())
        .unwrap_or_default();
    let mut rows = match state_database(home) {
        Some(db) => {
            db_rows(&db, &projects).map_err(|e| format!("读取 Codex 会话列表失败 · {e}"))?
        }
        None => legacy_index(home, &projects)?,
    };
    rows.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(rows)
}

fn selected(home: &Path, id: &str) -> Result<(Thread, PathBuf)> {
    let row = catalog(home)?
        .into_iter()
        .find(|r| r.id == id)
        .ok_or("在本机 Codex 中找不到这条对话。")?;
    let (logical, physical) = file_ids(&row.path).ok_or("无法识别这个 Codex 日志文件名。")?;
    if logical != id {
        return Err("Codex 索引中的对话 ID 与日志文件名不一致。".into());
    }
    // Resolve through the local rollout directories; stored paths may predate compression or a move.
    let path = find_rollout(home, physical)?;
    Ok((row, path))
}

pub(crate) fn list() -> Result<Vec<HarnessThread>> {
    let home = home()?;
    if !home.exists() {
        return Ok(Vec::new());
    }
    Ok(catalog(&home)?
        .into_iter()
        .map(|r| HarnessThread {
            id: r.id,
            title: r.title,
            project: r.project,
            updated_at: r.updated_at,
            archived: r.archived,
        })
        .collect())
}

pub(crate) fn read(id: &str) -> Result<HarnessChat> {
    let home = home()?;
    let (thread, path) = selected(&home, id)?;
    let text = crate::codex_history::read_for_picker(&path)?;
    let name = format!("codex-{id}.jsonl");
    Ok(HarnessChat {
        name: name.clone(),
        title: thread.title,
        entries: vec![HarnessLog {
            name: name.clone(),
            label: name,
            child: None,
            text,
        }],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use tempfile::tempdir;

    #[test]
    fn desktop_project_and_name_win_and_old_subagent_rows_stay_out_of_the_picker() {
        let home = tempdir().unwrap();
        let id = "01000000-0000-7000-8000-000000000011";
        let agent = "01000000-0000-7000-8000-000000000012";
        let db = Connection::open(home.path().join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT,name TEXT,title TEXT,cwd TEXT,updated_at INTEGER,source TEXT,rollout_path TEXT)").unwrap();
        for (key, source) in [
            (id, "vscode"),
            (agent, r#"{"subagent":{"other":"worker"}}"#),
        ] {
            db.execute("INSERT INTO threads VALUES (?1,'The renamed chat','Prompt','old folder',123,?2,?3)",
                params![key,source,format!("rollout-a-{key}.jsonl")]).unwrap();
        }
        fs::write(
            home.path().join(".codex-global-state.json"),
            serde_json::to_vec(&serde_json::json!({
                "local-projects":{"p":{"name":"Desktop project"}},
                "thread-project-assignments":{id:{"projectKind":"local","projectId":"p"}}
            }))
            .unwrap(),
        )
        .unwrap();
        let rows = catalog(home.path()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (&rows[0].title, &rows[0].project, rows[0].updated_at),
            (
                &"The renamed chat".into(),
                &"Desktop project".into(),
                123000
            )
        );
    }
}
