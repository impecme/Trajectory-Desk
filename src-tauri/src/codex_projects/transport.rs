use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, Stdio},
    sync::mpsc::{channel, Receiver, Sender},
    thread,
    time::{Duration, Instant},
};

const MAX_FRAME: usize = 16 * 1024 * 1024;

// The app server owns the Codex project and rollout database. Its stdio stream
// interleaves request responses, item notifications and client-side tool calls.
pub(super) struct Server {
    child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    input: Sender<Vec<u8>>,
    events: Receiver<Result<Value, String>>,
    next_id: u64,
    deadline: Instant,
    pub(super) deferred: Vec<Value>,
}

impl Server {
    pub(super) fn start(
        cwd: &Path,
        timeout: Duration,
        permission: crate::analysis::AnalysisPermission,
    ) -> Result<Self, String> {
        let mut child = crate::local_analysis::codex_app_server(cwd, permission)?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动 Codex App Server：{e}"))?;
        #[cfg(windows)]
        let job = crate::local_analysis::contain(&child).map_err(|e| {
            let _ = child.kill();
            let _ = child.wait();
            format!("无法管理 Codex 子进程：{e}")
        })?;
        let mut reader = BufReader::new(child.stdout.take().expect("piped stdout"));
        let mut writer = child.stdin.take().expect("piped stdin");
        let (input, outbound) = channel::<Vec<u8>>();
        let (inbound, events) = std::sync::mpsc::sync_channel(32);
        thread::spawn(move || {
            for frame in outbound {
                if writer
                    .write_all(&frame)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });
        thread::spawn(move || loop {
            let mut line = Vec::new();
            match (&mut reader)
                .take((MAX_FRAME + 1) as u64)
                .read_until(b'\n', &mut line)
            {
                Ok(0) => return,
                Ok(n) if n <= MAX_FRAME => (),
                _ => {
                    let _ = inbound.send(Err("Codex 响应中断或协议消息过大。".into()));
                    return;
                }
            }
            let msg =
                serde_json::from_slice(&line).map_err(|_| "Codex 返回了无效的协议消息。".into());
            if inbound.send(msg).is_err() {
                return;
            }
        });
        let mut s = Self {
            child,
            #[cfg(windows)]
            _job: job,
            input,
            events,
            next_id: 0,
            deadline: Instant::now() + timeout,
            deferred: Vec::new(),
        };
        s.call("initialize",json!({"clientInfo":{"name":"trajectory_desk","title":"Trajectory Desk","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}))?;
        s.send(json!({"method":"initialized"}))?;
        Ok(s)
    }

    pub(super) fn send(&self, value: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        self.input
            .send(bytes)
            .map_err(|_| "Codex 已结束连接。".into())
    }

    pub(super) fn next(&self) -> Result<Value, String> {
        match self
            .events
            .recv_timeout(self.deadline.saturating_duration_since(Instant::now()))
        {
            Ok(v) => v,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Err("Codex 请求超时。".into()),
            Err(_) => {
                Err("Codex App Server 已结束；请检查本机 Codex 版本、账户和模型设置。".into())
            }
        }
    }

    pub(super) fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        self.send(json!({"id":self.next_id,"method":method,"params":params}))?;
        loop {
            let msg = self.next()?;
            if msg.get("method").is_some() {
                if self.deferred.len() >= 4096 {
                    return Err("Codex 在确认请求前发送了过多消息。".into());
                }
                self.deferred.push(msg);
                continue;
            }
            if msg["id"].as_u64() != Some(self.next_id) {
                continue;
            }
            if let Some(err) = msg.get("error") {
                if err["code"].as_i64() == Some(-32601) {
                    return Err(format!(
                        "当前 Codex 运行时不支持 {method}，请升级 Codex 桌面端。"
                    ));
                }
                let detail = err["message"]
                    .as_str()
                    .unwrap_or("未知错误")
                    .chars()
                    .take(280)
                    .collect::<String>();
                return Err(format!("Codex {method} 失败：{detail}"));
            }
            return msg
                .get("result")
                .cloned()
                .ok_or_else(|| "Codex 缺少协议结果。".into());
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
