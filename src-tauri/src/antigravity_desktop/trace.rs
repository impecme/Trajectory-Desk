use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use super::{markers, valid_uuid, Poll};

const MAX_LINE: usize = 4 * 1024 * 1024;
const MAX_ANSWER: usize = 2 * 1024 * 1024;
const POLL_BYTES: usize = 8 * 1024 * 1024;

// Bound both per-poll I/O and memory. A partially read active file continues at its
// byte cursor on the next poll. Fully read files are skipped until their stat changes.
#[derive(Default)]
pub(super) struct Search {
    files: HashMap<String, Cursor>,
    bound: Option<String>,
    last_budgeted_source: Option<String>,
}

#[derive(Default)]
struct Cursor {
    path: PathBuf,
    len: u64,
    mtime: u128,
    offset: u64,
    line: Vec<u8>,
    skipping: bool,
    // Tail of the previous read for detecting replacements/appends on actively rewritten exports.
    edge: Vec<u8>,
    turn: Turn,
}

#[derive(Clone, Default)]
struct Turn {
    matched: bool,
    open: bool,
    ambiguous: bool,
    incomplete: bool,
    answer: Option<String>,
    confirmed: bool,
    user_step: Option<(i64, String)>,
}

fn text_is_truncated(row: &Value) -> bool {
    row["truncated_fields"].as_array().is_some_and(|fields| {
        fields
            .iter()
            .filter_map(Value::as_str)
            .any(|s| s == "content" || s.starts_with("content.") || s.starts_with("tool_calls"))
    })
}

impl Turn {
    fn consume(&mut self, raw: &[u8], start: &str, end: &str) {
        // Before the tagged input, only USER_INPUT records can start this turn.
        if !self.matched && !raw.windows(b"USER_INPUT".len()).any(|w| w == b"USER_INPUT") {
            return;
        }
        let Ok(row) = serde_json::from_slice::<Value>(raw) else {
            return;
        };
        let kind = row["type"].as_str().unwrap_or("");
        let content = row["content"].as_str().unwrap_or("").trim();
        if kind == "USER_INPUT" {
            if row["source"] != "USER_EXPLICIT" {
                return;
            }
            let user = content.strip_prefix("<USER_REQUEST>").unwrap_or(content);
            let user = user.split("</USER_REQUEST>").next().unwrap_or("").trim();
            let marked = user.lines().next().is_some_and(|s| s.trim() == start);
            let key = (
                row["step_index"].as_i64().unwrap_or(-1),
                row["created_at"].as_str().unwrap_or("").to_owned(),
            );
            if marked {
                if self.matched && self.user_step.as_ref() != Some(&key) {
                    self.ambiguous = true;
                }
                if !self.matched {
                    self.matched = true;
                    self.open = true;
                    self.user_step = Some(key);
                }
            } else if self.open {
                self.open = false;
                if self.answer.is_some() {
                    self.confirmed = true;
                } else {
                    self.incomplete = true;
                }
            }
            return;
        }
        if !self.open || self.confirmed {
            return;
        }
        if kind == "ERROR_MESSAGE" {
            self.answer = None;
            self.incomplete = true;
            return;
        }
        if kind != "PLANNER_RESPONSE" || row["source"] != "MODEL" {
            return;
        }
        // A completed tool call can have preamble text. It is never the answer.
        if row["status"] != "DONE" || row["tool_calls"].as_array().is_some_and(|a| !a.is_empty()) {
            self.answer = None;
            return;
        }
        if text_is_truncated(&row) || content.len() > MAX_ANSWER {
            self.answer = None;
            self.incomplete = true;
            return;
        }
        if content.is_empty() {
            return;
        }
        self.incomplete = false;
        let last = content.lines().last().map(str::trim).unwrap_or("");
        let confirmed = last == end;
        let answer = if confirmed {
            content.strip_suffix(end).unwrap_or(content).trim_end()
        } else {
            content
        };
        if !answer.is_empty() {
            self.answer = Some(answer.to_owned());
            self.confirmed = confirmed;
        }
    }

    fn poll(&self, id: &str) -> Poll {
        let status = if self.ambiguous {
            "ambiguous"
        } else if self.confirmed {
            "done"
        } else if self.answer.is_some() {
            "candidate"
        } else if self.incomplete {
            "incomplete"
        } else {
            "working"
        };
        Poll::new(
            status,
            Some(id),
            if matches!(status, "done" | "candidate") {
                self.answer.clone()
            } else {
                None
            },
        )
    }
}

#[derive(Clone)]
struct Source {
    id: String,
    path: PathBuf,
    len: u64,
    mtime: u128,
}

fn source(brain: &Path, id: &str) -> Option<Source> {
    if !valid_uuid(id) {
        return None;
    }
    let session = brain.join(id);
    let generated = session.join(".system_generated");
    let dir = generated.join("logs");
    if ![&session, &generated, &dir]
        .into_iter()
        .all(|p| super::plain(p, true))
    {
        return None;
    }
    for name in ["transcript_full.jsonl", "transcript.jsonl"] {
        let path = dir.join(name);
        if !super::plain(&path, false) {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.is_file() && meta.len() > 0 {
            let mtime = meta
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_nanos();
            return Some(Source {
                id: id.to_owned(),
                path,
                len: meta.len(),
                mtime,
            });
        }
    }
    None
}

impl Cursor {
    fn advance(
        &mut self,
        src: &Source,
        budget: usize,
        start: &str,
        end: &str,
    ) -> Result<usize, String> {
        let changed = self.path != src.path || self.len != src.len || self.mtime != src.mtime;
        if !changed && self.offset >= src.len {
            return Ok(0);
        }
        let mut f = File::open(&src.path).map_err(|e| format!("无法读取 Antigravity 对话：{e}"))?;
        let mut reset = self.path != src.path
            || self.offset > src.len
            || (changed && (src.len <= self.len || (self.turn.matched && self.offset == self.len)));
        if changed && !reset && !self.edge.is_empty() {
            use std::io::Read;
            let offset = self.offset - self.edge.len() as u64;
            let mut sample = vec![0; self.edge.len()];
            reset = f.seek(SeekFrom::Start(offset)).is_err()
                || f.read_exact(&mut sample).is_err()
                || sample != self.edge;
        }
        if reset {
            *self = Self::default();
        }
        self.path = src.path.clone();
        self.mtime = src.mtime;
        self.len = src.len;
        f.seek(SeekFrom::Start(self.offset))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::with_capacity(64 * 1024, f);
        let mut bytes = 0;
        while bytes < budget && self.offset < src.len {
            let buf = reader.fill_buf().map_err(|e| e.to_string())?;
            if buf.is_empty() {
                break;
            }
            let buf = &buf[..buf
                .len()
                .min(budget - bytes)
                .min((src.len - self.offset) as usize)];
            let mut begin = 0;
            while begin < buf.len() {
                let part = &buf[begin..];
                let n = part
                    .iter()
                    .position(|b| *b == b'\n')
                    .map(|n| n + 1)
                    .unwrap_or(part.len());
                let data = &part[..n];
                if !self.skipping && self.line.len() + n <= MAX_LINE {
                    self.line.extend_from_slice(data);
                } else {
                    self.line.clear();
                    self.skipping = true;
                }
                if data.last() == Some(&b'\n') {
                    if !self.skipping {
                        self.turn.consume(&self.line, start, end);
                    } else if self.turn.open && !self.turn.confirmed {
                        self.turn.incomplete = true;
                        self.turn.open = false;
                        self.turn.answer = None;
                    }
                    self.line.clear();
                    self.skipping = false;
                }
                begin += n;
            }
            let read = buf.len();
            if read >= 96 {
                self.edge.clear();
                self.edge.extend_from_slice(&buf[read - 96..]);
            } else {
                self.edge.extend_from_slice(buf);
                if self.edge.len() > 96 {
                    self.edge.drain(..self.edge.len() - 96);
                }
            }
            self.offset += read as u64;
            bytes += read;
            reader.consume(read);
        }
        Ok(bytes)
    }

    fn snapshot(&self, start: &str, end: &str) -> Turn {
        let mut turn = self.turn.clone();
        // Some exporters omit the trailing newline. Parse a complete last JSON value
        // on a copy so a partially written line can still be extended on the next poll.
        if self.offset == self.len && !self.line.is_empty() && !self.skipping {
            turn.consume(&self.line, start, end);
        }
        turn
    }
}

impl Search {
    pub(super) fn poll(
        &mut self,
        brain: &Path,
        request: &str,
        begin_ms: u64,
        known: Option<&str>,
    ) -> Result<Poll, String> {
        let (start, end) = markers(request);
        // An acknowledgement from agentapi supersedes a provisional transcript match.
        let fixed = known.or(self.bound.as_deref());
        let mut sources = Vec::new();
        if let Some(id) = fixed {
            if let Some(src) = source(brain, id) {
                sources.push(src);
            }
        } else {
            let dirs = match fs::read_dir(brain) {
                Ok(d) => d,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(Poll::new("waiting", None, None))
                }
                Err(e) => return Err(format!("无法读取 Antigravity 的对话目录：{e}")),
            };
            for dir in dirs.flatten() {
                if !dir.file_type().is_ok_and(|v| v.is_dir()) {
                    continue;
                }
                let id = dir.file_name();
                if let Some(src) = id.to_str().and_then(|id| source(brain, id)) {
                    if src.mtime / 1_000_000 >= u128::from(begin_ms.saturating_sub(2000)) {
                        sources.push(src);
                    }
                }
            }
        }
        sources.sort_by_key(|s| std::cmp::Reverse(s.mtime));
        // Under sustained updates in several other long conversations give each
        // eligible transcript a turn even when a prior poll exhausted the byte limit.
        if let Some(last) = self.last_budgeted_source.take() {
            if let Some(i) = sources.iter().position(|s| s.id == last) {
                let next = (i + 1) % sources.len();
                sources.rotate_left(next);
            }
        }
        let live: HashSet<_> = sources.iter().map(|s| s.id.as_str()).collect();
        self.files.retain(|id, _| live.contains(id.as_str()));
        let mut budget = POLL_BYTES;
        let mut matched = Vec::new();
        let mut pending = false;
        for src in &sources {
            let scan = self.files.entry(src.id.clone()).or_default();
            if budget > 0 {
                budget -= scan.advance(src, budget.min(4 * 1024 * 1024), &start, &end)?;
                if budget == 0 {
                    self.last_budgeted_source = Some(src.id.clone());
                }
            }
            if scan.offset < src.len || scan.mtime != src.mtime {
                pending = true;
            }
            if scan.offset == src.len {
                let turn = scan.snapshot(&start, &end);
                if turn.matched {
                    matched.push((src.id.clone(), turn));
                }
            }
        }
        if matched.len() > 1 {
            return Ok(Poll::new("ambiguous", None, None));
        }
        if let Some((id, turn)) = matched.pop() {
            if pending && fixed.is_none() {
                return Ok(Poll::new("waiting", None, None));
            }
            self.bound = Some(id.clone());
            return Ok(turn.poll(&id));
        }
        Ok(Poll::new("waiting", fixed, None))
    }
}
