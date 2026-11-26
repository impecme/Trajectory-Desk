use crate::analysis_files::{FileGrant, LocalFiles};
use crate::evidence::{self, Clip, Reader};
use reqwest::{redirect::Policy, Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{net::IpAddr, time::Duration};

const MAX_PROMPT: usize = 256 * 1024;
const MAX_RESPONSE: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AnalysisPermission {
    #[default]
    Full,
    Workspace,
    Read,
}

pub(crate) fn project_directory_name(harness: &str, title: &str) -> String {
    let label = match harness.to_ascii_lowercase().as_str() {
        "codex" => "Codex",
        "claude" | "cc" => "Claude Code",
        "pi" => "Pi",
        "dsh" => "DSH",
        "antigravity" => "Antigravity",
        _ => "Session",
    };
    let clean: String = title
        .chars()
        .take(64)
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let joined = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let summary = joined.trim_matches([' ', '.']);
    format!(
        "Tj-{label}-{}",
        if summary.is_empty() {
            "会话"
        } else {
            summary
        }
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisRequest {
    provider: String,
    #[serde(default)]
    permission: AnalysisPermission,
    #[serde(default)]
    source_id: String,
    prompt: String,
    endpoint: Option<String>,
    model: Option<String>,
    api_key: Option<String>,
    effort: Option<String>,
    #[serde(default)]
    clips: Vec<Clip>,
    #[serde(default)]
    history: Vec<Exchange>,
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
pub struct AnalysisAnswer {
    answer: String,
    reads: Vec<String>,
    limited_reads: Vec<String>,
    file_reads: Vec<String>,
    file_writes: Vec<String>,
}

#[derive(Serialize)]
pub struct Provider {
    id: &'static str,
    label: &'static str,
    available: bool,
}

#[tauri::command]
pub async fn list_analysis_harnesses() -> Result<Vec<Provider>, String> {
    let (installed, desktop) = tauri::async_runtime::spawn_blocking(|| {
        (
            crate::local_analysis::available(),
            crate::antigravity_desktop::desktop_executable().is_some(),
        )
    })
    .await
    .map_err(|_| "读取本机 Harness 列表失败。".to_string())?;
    Ok([
        ("codex", "Codex"),
        ("claude", "Claude Code"),
        ("dsh", "DSH"),
        ("pi", "Pi"),
        ("antigravity-desktop", "Antigravity 桌面端"),
        ("antigravity", "Antigravity CLI"),
    ]
    .into_iter()
    .map(|(id, label)| Provider {
        id,
        label,
        available: if id == "antigravity-desktop" {
            desktop
        } else {
            installed.iter().any(|name| name == id)
        },
    })
    .collect())
}

pub(crate) fn loopback(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    host.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

pub(crate) fn chat_endpoint(input: &str) -> Result<Url, String> {
    let mut url = Url::parse(input.trim()).map_err(|_| "请输入包含协议的 API 地址。")?;
    if !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("API 地址须包含主机名，身份凭证请放入密钥栏。".into());
    }
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback(&url)) {
        return Err("远程 API 需要 HTTPS。本机服务可使用 http://localhost 或回环 IP。".into());
    }
    let path = url.path().trim_end_matches('/');
    let root = path.is_empty();
    let complete = path.ends_with("/chat/completions");
    let mut segments = url.path_segments_mut().map_err(|_| "API 地址无效。")?;
    segments.pop_if_empty();
    if !complete {
        if root {
            segments.push("v1");
        }
        segments.extend(["chat", "completions"]);
    }
    drop(segments);
    Ok(url)
}

fn answer(payload: &Value) -> Result<String, String> {
    let message = &payload["choices"][0]["message"];
    let text = match &message["content"] {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| matches!(b["type"].as_str(), Some("text" | "output_text")))
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    if text.trim().is_empty() {
        if let Some(reason) = message["refusal"].as_str().filter(|s| !s.trim().is_empty()) {
            return Err(format!("模型未生成分析。{}", reason));
        }
        return Err(
            "API 已响应，但未返回可显示的 Chat Completions 文本。请检查模型和端点。".into(),
        );
    }
    Ok(text)
}

async fn fetch_completion(
    client: &Client,
    url: &Url,
    raw_key: &str,
    body: Value,
) -> Result<Value, String> {
    let key = raw_key.trim();
    if key.chars().any(char::is_control) {
        return Err("API 密钥包含无效字符。".into());
    }
    let mut post = client.post(url.clone()).json(&body);
    if !key.is_empty() {
        post = post.bearer_auth(key);
    }
    let mut response = post.send().await.map_err(|err| {
        if err.is_timeout() {
            "API 请求超时，请稍后重试。"
        } else {
            "无法连接 API，请检查地址、代理及 TLS 证书。"
        }
    })?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "API 响应中断，请重试。")?
    {
        if chunk.len() > MAX_RESPONSE - bytes.len() {
            return Err("API 响应超过 2 MiB，请缩小分析范围。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let payload = serde_json::from_slice::<Value>(&bytes);
    if !status.is_success() {
        let message = payload
            .as_ref()
            .ok()
            .and_then(|v| v["error"]["message"].as_str())
            .unwrap_or("");
        let safe = if key.is_empty() {
            message.to_owned()
        } else {
            message.replace(key, "•••")
        };
        return Err(format!(
            "API 返回 HTTP {}。{}",
            status.as_u16(),
            safe.chars().take(320).collect::<String>()
        ));
    }
    payload.map_err(|_| "API 返回的内容不是有效的 Chat Completions JSON。".into())
}

async fn call_api(
    request: AnalysisRequest,
    files: &mut LocalFiles,
) -> Result<AnalysisAnswer, String> {
    let model = request.model.as_deref().unwrap_or("").trim();
    if model.is_empty() {
        return Err("请填写 API 模型名。".into());
    }
    let url = chat_endpoint(request.endpoint.as_deref().unwrap_or(""))?;
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(240));
    if loopback(&url) {
        builder = builder.no_proxy();
    }
    let client = builder.build().map_err(|_| "无法初始化 API 网络连接。")?;
    let key = request.api_key.as_deref().unwrap_or("");
    let mut messages = Vec::new();
    let catalog = files.catalog();
    if !catalog.is_empty() {
        messages.push(json!({"role":"system","content":catalog}));
    }
    for prior in &request.history {
        messages.push(json!({"role":"user","content":prior.q}));
        messages.push(json!({"role":"assistant","content":prior.a}));
    }
    messages.push(json!({"role":"user","content":request.prompt}));
    let mut evidence = Reader::new(&request.clips);
    let mut tools = Vec::new();
    if !request.clips.is_empty() {
        tools.push(json!({"type":"function","function":{"name":"read_trace",
            "description":"Read one selected local trajectory evidence clip by its catalogue ID.",
            "parameters":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}}}));
    }
    tools.extend(
        files
            .tool_specs()
            .into_iter()
            .map(|spec| json!({"type":"function","function":spec})),
    );
    for round in 0..=10 {
        let mut body = json!({"model":model,"stream":false,"messages":messages});
        if !tools.is_empty() && round < 10 {
            body["tools"] = json!(tools);
        }
        let payload = fetch_completion(&client, &url, key, body).await?;
        let reply = &payload["choices"][0]["message"];
        let calls = reply["tool_calls"]
            .as_array()
            .filter(|calls| !calls.is_empty());
        let Some(calls) = calls else {
            return Ok(AnalysisAnswer {
                answer: answer(&payload)?,
                reads: evidence.reads,
                limited_reads: evidence.limited_reads,
                file_reads: std::mem::take(&mut files.reads),
                file_writes: std::mem::take(&mut files.writes),
            });
        };
        if round == 10 {
            break;
        }
        if tools.is_empty() || calls.len() > 32 {
            return Err("模型返回了不适用的工具调用。".into());
        }
        messages.push(reply.clone());
        for call in calls {
            let tool_id = call["id"].as_str().ok_or("服务返回了无 ID 的工具调用。")?;
            let args: Value =
                serde_json::from_str(call["function"]["arguments"].as_str().unwrap_or(""))
                    .unwrap_or(Value::Null);
            let result = if call["function"]["name"] == "read_trace" && !request.clips.is_empty() {
                evidence.read(args["id"].as_str().unwrap_or("")).output
            } else if matches!(
                call["function"]["name"].as_str(),
                Some("read_local_file" | "write_local_file")
            ) && !request.local_files.is_empty()
            {
                files.call(call["function"]["name"].as_str().unwrap(), &args)?
            } else {
                "该工具不在本轮可用的工具中。".into()
            };
            messages.push(json!({"role":"tool","tool_call_id":tool_id,"content":result}));
        }
    }
    Err("模型已用完本轮工具调用次数，请缩小问题范围再试。".into())
}

fn requested_tool(answer: &str) -> Option<(String, Value)> {
    let raw = answer.trim();
    let json = if let Some(fence) = raw.strip_prefix("```") {
        let (language, body) = fence.split_once('\n')?;
        if !language.trim().is_empty() && !language.trim().eq_ignore_ascii_case("json") {
            return None;
        }
        body.trim_end().strip_suffix("```")?.trim()
    } else {
        raw
    };
    let mut obj = serde_json::from_str::<serde_json::Map<String, Value>>(json).ok()?;
    if obj.len() != 1 {
        return None;
    }
    let name = obj.keys().next()?.clone();
    let args = obj.remove(&name)?;
    Some((name, args))
}

fn call_local(
    request: AnalysisRequest,
    files: &mut LocalFiles,
    cwd: &std::path::Path,
) -> Result<AnalysisAnswer, String> {
    let mut prompt = request.prompt;
    let file_tools = files.tool_specs();
    if !file_tools.is_empty() {
        prompt.push_str("\n");
        prompt.push_str(&files.catalog());
        prompt.push_str("\n需要操作上述文件时，只返回一个 JSON 对象，例如 {\"read_local_file\":{\"id\":\"F1\"}}；写入选择为读写的文件使用 {\"write_local_file\":{\"id\":\"F1\",\"content\":\"完整的新内容\"}}。TjD 会执行并返回结果。以下是本轮文件工具：\n");
        prompt.push_str(&json!(file_tools).to_string());
    }
    let mut evidence = Reader::new(&request.clips);
    for round in 0..=10 {
        if round == 10 {
            prompt.push_str("\n本轮工具调用已结束。请根据已返回的结果直接回答，并说明证据缺口。");
        }
        let answer = crate::local_analysis::analyze(
            &request.provider,
            &prompt,
            request.model.as_deref(),
            request.effort.as_deref(),
            request.permission,
            cwd,
        )?;
        let tool = requested_tool(&answer).filter(|(name, _)| match name.as_str() {
            "read_trace" => !request.clips.is_empty(),
            "read_local_file" | "write_local_file" => !file_tools.is_empty(),
            _ => false,
        });
        let Some((name, args)) = tool else {
            return Ok(AnalysisAnswer {
                answer,
                reads: evidence.reads,
                limited_reads: evidence.limited_reads,
                file_reads: std::mem::take(&mut files.reads),
                file_writes: std::mem::take(&mut files.writes),
            });
        };
        if round == 10 {
            break;
        }
        if name == "read_trace" {
            let ids: Vec<String> =
                serde_json::from_value(args).map_err(|_| "模型返回了无效的证据读取请求。")?;
            if ids.is_empty() || ids.len() > 32 {
                return Err("模型返回了无效的证据读取请求。".into());
            }
            prompt.push_str("\n按模型请求返回的只读证据\n");
            for id in ids {
                prompt.push_str(&evidence.read(&id).output);
                prompt.push('\n');
            }
        } else {
            let result = files.call(&name, &args)?;
            prompt.push_str(&format!("\nTjD 本机文件操作结果（{}）：{}\n", name, result));
        }
    }
    Err("模型连续读取证据后仍未回答，请缩小问题范围再试。".into())
}

#[tauri::command]
pub async fn analyze_trajectory(
    state: tauri::State<'_, crate::codex_projects::CodexProjects>,
    request: AnalysisRequest,
) -> Result<AnalysisAnswer, String> {
    analyze_in_profile(state.0.clone(), request).await
}

async fn analyze_in_profile(
    profile: std::path::PathBuf,
    mut request: AnalysisRequest,
) -> Result<AnalysisAnswer, String> {
    if request.provider == "api" && request.permission == AnalysisPermission::Workspace {
        return Err("API 支持指定文件读写和只读。".into());
    }
    if request.prompt.trim().is_empty() {
        return Err("请选择轨迹并填写分析问题。".into());
    }
    if request.prompt.len()
        + request
            .history
            .iter()
            .map(|m| m.q.len() + m.a.len())
            .sum::<usize>()
        > MAX_PROMPT
    {
        return Err("初始请求超过 256 KiB，请减少引用或新建侧聊。".into());
    }
    evidence::validate(&request.clips)?;
    if request.permission == AnalysisPermission::Read {
        for f in &mut request.local_files {
            f.mode = crate::analysis_files::FileMode::Read;
        }
    }
    let mut files = LocalFiles::new(&request.local_files)?;
    if request.provider == "api" {
        return call_api(request, &mut files)
            .await
            .map_err(|e| files.report_writes(e));
    }
    tauri::async_runtime::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        let key = format!("{:x}", Sha256::digest(request.source_id.as_bytes()));
        let cwd = profile.join("Analysis Workspaces").join(key);
        std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
        call_local(request, &mut files, &cwd).map_err(|e| files.report_writes(e))
    })
    .await
    .map_err(|_| "本地 Harness 分析任务未完成。".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compatible_api_reads_and_edits_only_files_selected_for_this_turn() {
        run_api_file_exchange(false);
    }

    #[test]
    fn compatible_api_reports_committed_writes_after_upstream_error() {
        run_api_file_exchange(true);
    }

    fn run_api_file_exchange(fail_after_write: bool) {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::thread;

        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("input.txt");
        let output = dir.path().join("output.txt");
        std::fs::write(&input, "accounted input").unwrap();
        std::fs::write(&output, "existing").unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            for step in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(&stream);
                let mut size = 0;
                for line in (&mut reader).lines() {
                    let line = line.unwrap();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                        size = n.trim().parse().unwrap();
                    }
                }
                let mut buf = vec![0; size];
                reader.read_exact(&mut buf).unwrap();
                let body: Value = serde_json::from_slice(&buf).unwrap();
                let messages = body["messages"].as_array().unwrap();
                let tool_call = |id: &str, name: &str, args: Value| json!({"id":id,"type":"function","function":{"name":name,"arguments":args.to_string()}});
                let reply = match step {
                    0 => {
                        assert_eq!(body["tools"].as_array().unwrap().len(), 2);
                        assert_eq!(
                            body["tools"][1]["function"]["parameters"]["properties"]["id"]["enum"],
                            json!(["F2"])
                        );
                        json!({"role":"assistant","tool_calls":[
                            tool_call("a","read_local_file",json!({"id":"F1"})),
                            tool_call("b","write_local_file",json!({"id":"F1","content":"forbidden"})),
                            tool_call("c","read_local_file",json!({"id":"F999"}))]})
                    }
                    1 => {
                        let results: Vec<Value> = messages
                            .iter()
                            .filter(|m| m["role"] == "tool")
                            .map(|m| serde_json::from_str(m["content"].as_str().unwrap()).unwrap())
                            .collect();
                        assert!(results[1]["error"].is_string() && results[2]["error"].is_string());
                        let copied = results[0]["content"].as_str().unwrap();
                        json!({"role":"assistant","tool_calls":[tool_call("d","write_local_file",json!({"id":"F2","content":format!("Edited: {copied}")}))]})
                    }
                    _ => {
                        let result: Value = serde_json::from_str(
                            messages.last().unwrap()["content"].as_str().unwrap(),
                        )
                        .unwrap();
                        assert!(result["writtenBytes"].is_number(), "{result}");
                        if fail_after_write {
                            write!(stream, "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                            break;
                        }
                        json!({"role":"assistant","content":"Finished."})
                    }
                };
                let response = json!({"choices":[{"message":reply}]}).to_string();
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
            }
        });
        let request:AnalysisRequest=serde_json::from_value(json!({"provider":"api","prompt":"Reference F1 and update F2","model":"test","endpoint":endpoint,
            "localFiles":[{"path":input,"mode":"read"},{"path":output,"mode":"write"}]})).unwrap();
        let answer = tauri::async_runtime::block_on(analyze_in_profile(dir.path().into(), request));
        server.join().unwrap();
        if fail_after_write {
            let error = answer.err().expect("503 must reach the UI");
            assert!(error.contains("503"), "{error}");
            assert!(
                error.contains(&format!("本次已写入：{}", output.display())),
                "{error}"
            );
            assert!(!error.contains(input.to_string_lossy().as_ref()));
        } else {
            let answer = answer.unwrap();
            assert_eq!(answer.file_reads, vec![input.to_string_lossy()]);
            assert_eq!(answer.file_writes, vec![output.to_string_lossy()]);
        }
        assert_eq!(std::fs::read_to_string(input).unwrap(), "accounted input");
        assert_eq!(
            std::fs::read_to_string(output).unwrap(),
            "Edited: accounted input"
        );
    }

    #[test]
    fn text_harness_can_request_clips_as_json_or_a_fenced_json_document() {
        let request = r#"{"read_trace":["R1.1"]}"#;
        for text in [request.to_owned(), format!("```json\n{request}\n```")] {
            assert_eq!(
                requested_tool(&text).unwrap(),
                ("read_trace".into(), json!(["R1.1"]))
            );
        }
        assert!(requested_tool(&format!("For example:\n{request}")).is_none());
        assert!(requested_tool(r#"{"answer":"example","read_trace":[]}"#).is_none());
    }

    #[test]
    fn endpoint_handles_provider_prefixes_and_local_servers() {
        for (base, expected) in [
            (
                "https://example.org",
                "https://example.org/v1/chat/completions",
            ),
            (
                "https://example.org/provider/v1/",
                "https://example.org/provider/v1/chat/completions",
            ),
            (
                "http://[::1]:1234/v1/chat/completions/",
                "http://[::1]:1234/v1/chat/completions",
            ),
            (
                "http://127.0.0.1:1234/v1?version=2",
                "http://127.0.0.1:1234/v1/chat/completions?version=2",
            ),
        ] {
            assert_eq!(chat_endpoint(base).unwrap().as_str(), expected);
        }
        for bad in [
            "file:///tmp/test",
            "http://example.org",
            "https://id:key@example.org",
            "https://example.org/#fragment",
        ] {
            assert!(chat_endpoint(bad).is_err());
        }
    }

    #[test]
    fn only_returns_assistant_visible_text() {
        let blocks = json!({"choices":[{"message":{"content":[{"type":"text","text":"第 1 轮"},{"type":"reasoning","text":"private"},{"type":"text","text":"第 2 轮"}]}}]});
        assert_eq!(answer(&blocks).unwrap(), "第 1 轮\n第 2 轮");
        assert!(answer(&json!({"choices":[{"message":{"reasoning_content":"private"}}]})).is_err());
    }
}
