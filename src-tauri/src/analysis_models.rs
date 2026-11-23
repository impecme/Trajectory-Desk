use crate::analysis::{chat_endpoint, loopback};
use crate::local_analysis::{model_command, run};
use reqwest::{redirect::Policy, Client};
use serde::Serialize;
use serde_json::Value;
use std::{fs, time::Duration};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    id: String,
    label: String,
    efforts: Vec<String>,
    default_effort: Option<String>,
}

impl Model {
    fn new(id: &str, label: &str) -> Self {
        Self {
            id: id.to_owned(),
            label: label.to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        }
    }
}

#[derive(Serialize)]
pub struct Catalog {
    source: &'static str,
    models: Vec<Model>,
}

fn string(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_owned)
}

fn efforts(value: &Value, key: &str) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().or_else(|| v[key].as_str()))
        .map(str::to_owned)
        .collect()
}

fn codex_catalog() -> Result<Catalog, String> {
    let (entries, source) = match crate::codex_projects::model_catalog() {
        Ok(value) => (value, "Codex App Server"),
        Err(error) => {
            let file = crate::codex::home()
                .map_err(|e| e.to_string())?
                .join("models_cache.json");
            let cached = fs::read(file)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let models = cached
                .and_then(|mut v| v.get_mut("models").map(Value::take))
                .ok_or(error)?;
            (models, "Codex 本机模型缓存")
        }
    };
    let mut models = Vec::new();
    for row in entries.as_array().into_iter().flatten() {
        if row["hidden"] == true || row["visibility"] == "hide" {
            continue;
        }
        let Some(id) = row["model"]
            .as_str()
            .or_else(|| row["slug"].as_str())
            .or_else(|| row["id"].as_str())
        else {
            continue;
        };
        let label = row["displayName"]
            .as_str()
            .or_else(|| row["display_name"].as_str())
            .unwrap_or(id);
        let mut m = Model::new(id, label);
        m.efforts = efforts(
            row.get("supportedReasoningEfforts")
                .unwrap_or(&row["supported_reasoning_levels"]),
            "reasoningEffort",
        );
        if m.efforts.is_empty() {
            m.efforts = efforts(&row["supported_reasoning_levels"], "effort");
        }
        m.default_effort = string(row, "defaultReasoningEffort")
            .or_else(|| string(row, "default_reasoning_level"));
        models.push(m);
    }
    Ok(Catalog { source, models })
}

fn native_catalog(provider: &str) -> Result<Catalog, String> {
    if provider == "antigravity-desktop" {
        return Ok(antigravity_desktop_catalog());
    }
    if provider == "codex" {
        return codex_catalog();
    }
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let mut cmd = model_command(provider, dir.path())?;
    cmd.env("NO_COLOR", "1").env("FORCE_COLOR", "0");
    let mut input = "";
    match provider {
        "claude" => {
            cmd.args([
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--safe-mode",
                "--tools",
                "",
                "--strict-mcp-config",
                "--no-session-persistence",
            ]);
            input="{\"type\":\"control_request\",\"request_id\":\"catalog\",\"request\":{\"subtype\":\"initialize\"}}\n";
        }
        "pi" => {
            cmd.args([
                "--no-extensions",
                "--no-context-files",
                "--no-session",
                "--no-tools",
                "--mode",
                "rpc",
            ]);
            input = "{\"id\":\"catalog\",\"type\":\"get_available_models\"}\n";
        }
        "dsh" => {}
        "antigravity" => {
            cmd.arg("models");
        }
        _ => return Err("未知模型目录。".into()),
    }
    let output = run(cmd, input, Duration::from_secs(22))?;
    let mut models = Vec::new();
    let source = match provider {
        "claude" => {
            let value = output
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .find(|v| {
                    v["type"] == "control_response" && v["response"]["request_id"] == "catalog"
                })
                .ok_or("Claude Code 未提供模型目录。")?;
            let entries = value["response"]["response"]["models"]
                .as_array()
                .ok_or("Claude Code 未提供模型目录。")?;
            for row in entries {
                let Some(id) = row["value"].as_str() else {
                    continue;
                };
                let name = row["displayName"].as_str().unwrap_or(id);
                let label = match row["resolvedModel"].as_str() {
                    Some(display) if display != name => format!("{name} · {display}"),
                    _ => name.to_owned(),
                };
                let mut model = Model::new(id, &label);
                model.efforts = efforts(&row["supportedEffortLevels"], "id");
                models.push(model);
            }
            "Claude Code"
        }
        "pi" => {
            let response = output
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|v| v["id"] == "catalog" && v["command"] == "get_available_models")
                .ok_or("Pi 未提供模型目录。")?;
            for entry in response["data"]["models"]
                .as_array()
                .ok_or("Pi 未提供可用模型。")?
            {
                let (Some(provider), Some(id)) = (entry["provider"].as_str(), entry["id"].as_str())
                else {
                    continue;
                };
                let label = format!("{} · {}", entry["name"].as_str().unwrap_or(id), provider);
                let mut model = Model::new(&format!("{provider}/{id}"), &label);
                if entry["reasoning"] == true {
                    let map = &entry["thinkingLevelMap"];
                    model.efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
                        .into_iter()
                        .filter(|level| match map.get(level) {
                            Some(v) => !v.is_null(),
                            None => !matches!(*level, "xhigh" | "max"),
                        })
                        .map(str::to_owned)
                        .collect();
                }
                models.push(model);
            }
            "Pi · get_available_models"
        }
        "dsh" => {
            let rows: Vec<Value> =
                serde_json::from_str(&output).map_err(|_| "DSH 模型目录格式无效。")?;
            for row in rows {
                if let Some(id) = row["id"].as_str() {
                    let mut model = Model::new(id, row["name"].as_str().unwrap_or(id));
                    model.efforts = efforts(&row["efforts"], "value");
                    models.push(model);
                }
            }
            "本机 DSH · DeepSeek provider"
        }
        "antigravity" => {
            models = antigravity_models(&output);
            "Antigravity CLI · agy models"
        }
        _ => unreachable!(),
    };
    Ok(Catalog { source, models })
}

fn antigravity_desktop_catalog() -> Catalog {
    // agentapi new-conversation --help documents these tiers. The desktop agentapi
    // accepts a concrete model ID, but has no command to list account entitlements.
    let mut models = vec![
        Model::new("pro", "Pro（桌面档位）"),
        Model::new("flash", "Flash（桌面档位）"),
        Model::new("flash_lite", "Flash Lite（桌面档位）"),
    ];
    // Published IDs: https://antigravity.google/docs/enterprise/#supported-models
    // Thinking levels and plan restrictions: https://antigravity.google/docs/models
    // The level is part of the wire ID; agentapi has no separate --effort option.
    let gemini = &["medium", "high", "low"][..];
    let gemini_extra = &["medium", "high", "xhigh", "low"][..];
    let claude = &["medium", "high", "max", "low"][..];
    for (id, label, levels) in [
        ("gemini-4-neon", "Gemini 4 Neon", gemini_extra),
        ("gemini-4-carbon", "Gemini 4 Carbon", gemini),
        ("gemini-4-argon", "Gemini 4 Argon", gemini),
        ("gemini-4-hydrogen", "Gemini 4 Hydrogen", gemini_extra),
        ("gemini-3.8-flash", "Gemini 3.8 Flash", gemini),
        ("claude-sonnet-5-5", "Claude Sonnet 5.5", claude),
        ("claude-opus-5-5", "Claude Opus 5.5", claude),
        ("gemini-3.7-flash", "Gemini 3.7 Flash（Enterprise）", gemini),
        ("gemini-3.6-flash", "Gemini 3.6 Flash（Enterprise）", gemini),
    ] {
        for level in levels {
            models.push(Model::new(
                &format!("{id}-{level}"),
                &format!("{label} · {level}"),
            ));
        }
    }
    models.extend([
        Model::new("gemini-3.1-pro-preview", "Gemini 3.1 Pro（Enterprise）"),
        Model::new("gemini-pro-orchestrator", "Orchestrator（Enterprise）"),
    ]);
    Catalog {
        source: "Antigravity 官方预设（可用模型取决于桌面账号）",
        models,
    }
}

fn antigravity_models(output: &str) -> Vec<Model> {
    output
        .lines()
        .map(str::trim)
        .filter_map(|line| {
            let (id, label) = line.split_once(char::is_whitespace).unwrap_or((line, line));
            if id.is_empty()
                || id.len() > 240
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_./:".contains(&b))
                || id.ends_with(':')
            {
                return None;
            }
            Some(Model::new(id, label.trim()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_catalog_works_without_agy_and_uses_distinct_agentapi_model_ids() {
        let catalog = native_catalog("antigravity-desktop").unwrap();
        let ids: std::collections::HashSet<_> =
            catalog.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids.len(), catalog.models.len());
        for id in [
            "pro",
            "flash",
            "flash_lite",
            "gemini-3.8-flash-high",
            "gemini-4-neon-xhigh",
            "claude-sonnet-5-5-max",
        ] {
            assert!(ids.contains(id), "missing model selector {id}");
        }
        assert!(!ids.contains("gemini-4-carbon-xhigh"));
        assert!(catalog
            .models
            .iter()
            .all(|m| m.efforts.is_empty() && !m.id.contains(' ')));
    }
    #[test]
    fn agy_model_argument_is_the_slug() {
        let list=antigravity_models("Fetching available models...\n\ngemini-4-argon-high    Gemini 4 Argon (High)\ncustom-standalone");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "gemini-4-argon-high");
        assert_eq!(list[0].label, "Gemini 4 Argon (High)");
        assert_eq!(list[1].id, list[1].label);
    }
}

async fn api_catalog(endpoint: &str, key: &str) -> Result<Catalog, String> {
    let mut url = chat_endpoint(endpoint)?;
    if url.query().is_some() || key.chars().any(char::is_control) {
        return Err("API 配置无效。".into());
    }
    url.path_segments_mut()
        .map_err(|_| "API 地址无效。")?
        .pop()
        .pop()
        .push("models");
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20));
    if loopback(&url) {
        builder = builder.no_proxy();
    }
    let mut request = builder.build().map_err(|_| "无法建立网络连接。")?.get(url);
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let mut resp = request
        .send()
        .await
        .map_err(|_| "无法连接模型目录，请检查地址与网络。")?;
    if !resp.status().is_success() {
        return Err(format!(
            "模型目录返回 HTTP {}，可检查凭据或填写自定义模型。",
            resp.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "读取模型目录失败。")? {
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("模型目录超过 4 MiB。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| "模型目录没有返回 JSON。")?;
    let rows = parsed["data"]
        .as_array()
        .ok_or("此 API 没有返回 OpenAI 兼容的模型列表。")?;
    let mut models: Vec<_> = rows
        .iter()
        .filter_map(|r| r["id"].as_str())
        .filter(|id| !id.is_empty() && id.len() <= 240 && !id.chars().any(char::is_control))
        .map(|id| Model::new(id, id))
        .collect();
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    Ok(Catalog {
        source: "API · /models",
        models,
    })
}

#[tauri::command]
pub async fn list_analysis_models(
    provider: String,
    endpoint: Option<String>,
    api_key: Option<String>,
) -> Result<Catalog, String> {
    if provider == "api" {
        return api_catalog(
            endpoint.as_deref().unwrap_or(""),
            api_key.as_deref().unwrap_or("").trim(),
        )
        .await;
    }
    tauri::async_runtime::spawn_blocking(move || native_catalog(&provider))
        .await
        .map_err(|e| e.to_string())?
}
