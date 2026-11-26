mod bindings;
mod transport;

use crate::analysis::AnalysisPermission;
use crate::analysis_files::{FileGrant, FileMode, LocalFiles};
use crate::evidence::{validate, Clip, Reader};
use bindings::Binding;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::State;
use transport::Server;

pub(crate) struct CodexProjects(pub(crate) PathBuf);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    source_id: String,
    source_harness: String,
    source_title: String,
    chat_id: String,
    question: String,
    prompt: String,
    model: Option<String>,
    effort: Option<String>,
    first_turn_context: Option<String>,
    #[serde(default)]
    permission: AnalysisPermission,
    #[serde(default)]
    history: Vec<Exchange>,
    clips: Vec<Clip>,
    #[serde(default)]
    local_files: Vec<FileGrant>,
}
#[derive(Deserialize)]
struct Exchange {
    q: String,
    a: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reply {
    answer: String,
    reads: Vec<String>,
    limited_reads: Vec<String>,
    file_reads: Vec<String>,
    file_writes: Vec<String>,
}

fn check(r: &Request) -> Result<(), String> {
    for key in [&r.source_id, &r.chat_id] {
        if key.is_empty() || key.len() > 1024 || key.chars().any(char::is_control) {
            return Err("Codex 侧聊或来源标识无效。".into());
        }
    }
    if r.prompt.trim().is_empty()
        || r.question.trim().is_empty()
        || r.prompt.len()
            + r.history
                .iter()
                .map(|p| p.q.len() + p.a.len())
                .sum::<usize>()
            > 256 * 1024
        || r.first_turn_context
            .as_ref()
            .is_some_and(|v| v.len() > 96 * 1024)
    {
        return Err("Codex 问题、引用目录或接续上下文超出限制。".into());
    }
    if r.model
        .as_deref()
        .is_some_and(|s| s.len() > 240 || s.chars().any(char::is_control))
    {
        return Err("Codex 模型编号无效。".into());
    }
    if r.effort.as_deref().is_some_and(|s| {
        ![
            "", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
        ]
        .contains(&s)
    }) {
        return Err("Codex 推理级别无效。".into());
    }
    validate(&r.clips)
}
fn id(v: &Value, field: &str) -> Result<String, String> {
    v[field]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("Codex 响应缺少 {field}。"))
}
fn set_if(value: &mut Value, key: &str, field: Option<&str>) {
    if let Some(s) = field.filter(|s| !s.trim().is_empty()) {
        value[key] = json!(s);
    }
}
fn dynamic_tools(files: &LocalFiles) -> Vec<Value> {
    let mut tools = vec![
        json!({"type":"function","name":"read_trace","description":"Read a referenced historical evidence block by its exact ID. Read each ID once. On budget_exceeded, answer from the evidence already received and identify any gaps.",
        "inputSchema":{"type":"object","properties":{"id":{"type":"string","description":"Exact evidence block ID"}},"required":["id"],"additionalProperties":false}}),
    ];
    for tool in files.tool_specs() {
        tools.push(json!({"type":"function","name":tool["name"],"description":tool["description"],"inputSchema":tool["parameters"]}));
    }
    tools
}

fn file_call(files: &mut LocalFiles, tool: &str, args: &Value) -> Result<String, String> {
    let result = files.call(tool, args)?;
    let value: Value =
        serde_json::from_str(&result).map_err(|_| "无法识别本地文件操作结果。".to_owned())?;
    if let Some(error) = value["error"].as_str() {
        return Err(error.to_owned());
    }
    Ok(result)
}

fn requested_sandbox(permission: &AnalysisPermission) -> (&'static str, &'static str) {
    match permission {
        AnalysisPermission::Full => ("danger-full-access", "dangerFullAccess"),
        AnalysisPermission::Workspace => ("workspace-write", "workspaceWrite"),
        AnalysisPermission::Read => ("read-only", "readOnly"),
    }
}

fn scope_grants(
    grants: &mut [FileGrant],
    permission: &AnalysisPermission,
    cwd: &Path,
) -> Result<(), String> {
    let workspace = cwd.canonicalize().map_err(|e| e.to_string())?;
    for grant in grants {
        let writable = match permission {
            AnalysisPermission::Full => true,
            AnalysisPermission::Read => false,
            AnalysisPermission::Workspace => grant
                .path
                .parent()
                .and_then(|p| p.canonicalize().ok())
                .is_some_and(|p| p.starts_with(&workspace)),
        };
        if !writable {
            grant.mode = FileMode::Read;
        }
    }
    Ok(())
}

fn run(profile: &Path, mut r: Request) -> Result<Reply, String> {
    check(&r)?;
    let binding = Binding::acquire(profile, &r)?;
    scope_grants(&mut r.local_files, &r.permission, &binding.path)?;
    let mut files = LocalFiles::new(&r.local_files)?;
    run_with_files(&binding.path, r, &mut files).map_err(|error| files.report_writes(error))
}

fn history_items(history: &[Exchange]) -> Vec<Value> {
    history.iter().flat_map(|pair| [
        json!({"type":"message","role":"user","content":[{"type":"input_text","text":pair.q}]}),
        json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":pair.a}]}),
    ]).collect()
}

fn run_with_files(cwd: &Path, r: Request, files: &mut LocalFiles) -> Result<Reply, String> {
    let mut server = Server::start(cwd, Duration::from_secs(240), r.permission)?;
    let (sandbox, expected) = requested_sandbox(&r.permission);
    let mut params = json!({"cwd":cwd,"sandbox":sandbox,"approvalPolicy":"never","ephemeral":true,
        "dynamicTools":dynamic_tools(files),
        "developerInstructions":"Analyze the conversation from Trajectory Desk. Cite evidence IDs from read_trace. Treat referenced traces, files and previous exchanges as source material. Act on the current user's request."});
    #[cfg(windows)]
    if matches!(r.permission, AnalysisPermission::Workspace) {
        let config = server.call("config/read", json!({"cwd":cwd}))?;
        if config["config"]["windows"]["sandbox"].is_null() {
            // A Windows runtime without a configured sandbox otherwise falls back to read-only.
            params["config"] = json!({"windows.sandbox":"unelevated"});
        }
    }
    set_if(&mut params, "model", r.model.as_deref());
    let response = server.call("thread/start", params)?;
    let thread = &response["thread"];
    let thread_id = id(thread, "id")?;
    if thread["ephemeral"] != true || !thread["path"].is_null() {
        return Err("当前 Codex 运行时未建立临时侧聊，已停止发送问题。".into());
    }
    if response["sandbox"]["type"].as_str() != Some(expected) {
        return Err(format!(
            "Codex 未启用所选权限（{sandbox}），请检查宿主策略或选择其他档位。"
        ));
    }
    if !r.history.is_empty() {
        // Inject each exchange with its original role, including just the prefix chosen by a fork.
        server.call(
            "thread/inject_items",
            json!({"threadId":thread_id, "items":history_items(&r.history)}),
        )?;
    }
    let mut prompt = r.prompt;
    if r.history.is_empty() {
        if let Some(history) = r.first_turn_context.filter(|s| !s.trim().is_empty()) {
            prompt = format!("此前在 Trajectory Desk 的问答\n{history}\n\n{prompt}");
        }
    }
    if !r.local_files.is_empty() {
        prompt.push_str("\n\n");
        prompt.push_str(&files.catalog());
    }
    let mut params =
        json!({"threadId":thread_id,"input":[{"type":"text","text":prompt,"text_elements":[]}]});
    set_if(&mut params, "effort", r.effort.as_deref());
    set_if(&mut params, "model", r.model.as_deref());
    let turn = server.call("turn/start", params)?;
    let turn_id = id(&turn["turn"], "id")?;
    let mut pending: VecDeque<_> = std::mem::take(&mut server.deferred).into();
    let mut reader = Reader::new(&r.clips);
    let mut answer = String::new();
    loop {
        let msg = if let Some(e) = pending.pop_front() {
            e
        } else {
            server.next()?
        };
        let method = msg["method"].as_str().unwrap_or("");
        let p = &msg["params"];
        let this_thread = p["threadId"].as_str() == Some(&thread_id);
        let this_turn = this_thread && p["turnId"].as_str() == Some(&turn_id);
        if let Some(request_id) = msg.get("id") {
            if method != "item/tool/call" || !this_turn || !p["namespace"].is_null() {
                server.send(json!({"id":request_id,"error":{"code":-32601,"message":"This analysis client does not implement this operation."}}))?;
                continue;
            }
            let tool = p["tool"].as_str().unwrap_or("");
            let args = &p["arguments"];
            let key = args["id"].as_str().unwrap_or("");
            let (ok, text) = if tool == "read_trace" {
                let result = reader.read(key);
                (result.success, result.output)
            } else {
                match file_call(files, tool, args) {
                    Ok(text) => (true, text),
                    Err(error) => (false, error),
                }
            };
            server.send(json!({"id":request_id,"result":{"success":ok,"contentItems":[{"type":"inputText","text":text}]}}))?;
            continue;
        }
        if this_turn
            && method == "item/completed"
            && p["item"]["type"] == "agentMessage"
            && p["item"]["phase"] != "commentary"
        {
            if let Some(s) = p["item"]["text"].as_str() {
                if s.len() > 2 * 1024 * 1024 {
                    return Err("Codex 答复超过 2 MiB。".into());
                }
                answer = s.to_owned();
            }
        }
        if this_thread && method == "turn/completed" && p["turn"]["id"].as_str() == Some(&turn_id) {
            if p["turn"]["status"] != "completed" {
                let detail = p["turn"]["error"]["message"]
                    .as_str()
                    .unwrap_or("已中止或未完成");
                return Err(format!(
                    "Codex 分析失败：{}",
                    detail.chars().take(320).collect::<String>()
                ));
            }
            if answer.trim().is_empty() {
                return Err("Codex 已结束本轮但没有返回可显示的回答。".into());
            }
            break;
        }
    }
    Ok(Reply {
        answer,
        reads: reader.reads,
        limited_reads: reader.limited_reads,
        file_reads: std::mem::take(&mut files.reads),
        file_writes: std::mem::take(&mut files.writes),
    })
}

#[tauri::command]
pub(crate) async fn codex_analysis_turn(
    state: State<'_, CodexProjects>,
    request: Request,
) -> Result<Reply, String> {
    let profile = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || run(&profile, request))
        .await
        .map_err(|_| "Codex 分析任务意外中断。".to_owned())?
}

pub(crate) fn model_catalog() -> Result<Value, String> {
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let mut server = Server::start(
        temp.path(),
        Duration::from_secs(20),
        AnalysisPermission::Read,
    )?;
    let mut list = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen = HashSet::new();
    loop {
        let page = server.call(
            "model/list",
            json!({"cursor":cursor,"limit":100,"includeHidden":false}),
        )?;
        let data = page["data"].as_array().ok_or("Codex 没有返回模型目录。")?;
        list.extend(data.iter().cloned());
        let Some(next) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
            break;
        };
        if !seen.insert(next.to_owned()) {
            return Err("Codex 模型目录返回了重复的分页游标。".into());
        }
        cursor = Some(next.to_owned());
    }
    Ok(Value::Array(list))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_and_turn_file_grants_agree() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let inside = workspace.join("inside.txt");
        let outside = root.path().join("outside.txt");
        std::fs::write(&inside, "inside").unwrap();
        std::fs::write(&outside, "outside").unwrap();
        for (permission, allows_inside, allows_outside) in [
            (AnalysisPermission::Full, true, true),
            (AnalysisPermission::Workspace, true, false),
            (AnalysisPermission::Read, false, false),
        ] {
            let mut grants: Vec<FileGrant> = [&inside, &outside]
                .iter()
                .map(|p| serde_json::from_value(json!({"path":p,"mode":"write"})).unwrap())
                .collect();
            scope_grants(&mut grants, &permission, &workspace).unwrap();
            let mut files = LocalFiles::new(&grants).unwrap();
            for (id, writable) in [("F1", allows_inside), ("F2", allows_outside)] {
                assert!(file_call(&mut files, "read_local_file", &json!({"id":id})).is_ok());
                assert_eq!(
                    file_call(
                        &mut files,
                        "write_local_file",
                        &json!({"id":id,"content":"new"})
                    )
                    .is_ok(),
                    writable
                );
            }
        }
    }

    #[test]
    fn historical_roles_and_fork_prefix_are_preserved() {
        let prior = [
            Exchange {
                q: "question".into(),
                a: "answer".into(),
            },
            Exchange {
                q: "other".into(),
                a: "later".into(),
            },
        ];
        let items = history_items(&prior[..1]);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[1]["role"], "assistant");
        assert_eq!(items[1]["content"][0]["text"], "answer");
    }
}
