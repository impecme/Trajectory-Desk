use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Clip {
    pub id: String,
    pub title: String,
    pub text: String,
}

pub fn validate(clips: &[Clip]) -> Result<(), String> {
    let mut ids = HashSet::new();
    let mut bytes = 0;
    for clip in clips {
        if clip.id.is_empty()
            || clip.id.len() > 128
            || !clip
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
            || !ids.insert(&clip.id)
            || clip.text.len() > 32 * 1024
            || clip.title.len() > 2048
        {
            return Err("引用片段的标识或长度无效，请重新选择引用。".into());
        }
        bytes += clip.text.len();
    }
    if clips.len() > 4096 || bytes > 16 * 1024 * 1024 {
        return Err("所选引用过大，请缩小范围或切换到逐轮摘要。".into());
    }
    Ok(())
}

pub(crate) struct Reader<'a> {
    clips: &'a [Clip],
    bytes: usize,
    pub reads: Vec<String>,
}

impl<'a> Reader<'a> {
    pub fn new(clips: &'a [Clip]) -> Self {
        Self {
            clips,
            bytes: 0,
            reads: Vec::new(),
        }
    }
    pub fn read(&mut self, id: &str) -> Result<String, String> {
        let Some(clip) = self.clips.iter().find(|c| c.id == id) else {
            return Ok("目录中没有这个片段，请使用本轮已列出的 ID。".into());
        };
        self.bytes += clip.text.len();
        if self.bytes > 192 * 1024 {
            return Err("本轮已达到证据读取上限，请缩小引用范围再试。".into());
        }
        if !self.reads.contains(&clip.id) {
            self.reads.push(clip.id.clone());
        }
        Ok(serde_json::json!({"id":clip.id,"title":clip.title,"text":clip.text}).to_string())
    }
}
