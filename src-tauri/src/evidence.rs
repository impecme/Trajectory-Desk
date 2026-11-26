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
    pub limited_reads: Vec<String>,
}

const READ_BUDGET: usize = 192 * 1024;

// Evidence lookup failures are tool replies. The model still owns the turn.
pub(crate) struct ToolRead {
    pub success: bool,
    pub output: String,
}

impl<'a> Reader<'a> {
    pub fn new(clips: &'a [Clip]) -> Self {
        Self {
            clips,
            bytes: 0,
            reads: Vec::new(),
            limited_reads: Vec::new(),
        }
    }
    pub fn read(&mut self, id: &str) -> ToolRead {
        use serde_json::json;
        let Some(clip) = self.clips.iter().find(|c| c.id == id) else {
            return ToolRead { success: false, output: json!({"status":"unknown_id","message":"目录中没有这个片段，请使用本轮目录中的 ID。"}).to_string() };
        };
        if self.reads.contains(&clip.id) {
            return ToolRead { success: true, output: json!({"id":id,"status":"already_read","message":"本轮已返回此片段，请使用前面的工具结果。"}).to_string() };
        }
        let remaining = READ_BUDGET - self.bytes;
        if clip.text.len() > remaining {
            if !self.limited_reads.contains(&clip.id) {
                self.limited_reads.push(clip.id.clone());
            }
            return ToolRead { success: false, output: json!({"id":id,"status":"budget_exceeded","remainingBytes":remaining,"message":"此片段超过剩余额度。请用已返回的证据回答，说明未核实的范围，不要重试此片段。"}).to_string() };
        }
        self.bytes += clip.text.len();
        self.reads.push(clip.id.clone());
        ToolRead {
            success: true,
            output: json!({"id":id,"title":clip.title,"text":clip.text}).to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_str, Value};

    #[test]
    fn rejected_and_repeated_clips_leave_room_for_smaller_utf8_evidence() {
        let mut clips: Vec<_> = (0..7)
            .map(|i| Clip {
                id: format!("R{i}"),
                title: String::new(),
                text: "x".repeat(32 * 1024),
            })
            .collect();
        clips[5].text.truncate(32 * 1024 - "好".len());
        clips.push(Clip {
            id: "tail".into(),
            title: String::new(),
            text: "好".into(),
        });
        validate(&clips).unwrap();
        let mut reader = Reader::new(&clips);
        for c in &clips[..6] {
            assert!(reader.read(&c.id).success);
        }
        let repeat = reader.read("R0");
        assert!(repeat.success);
        assert!(repeat.output.len() < 1024);
        for _ in 0..2 {
            let rejected = reader.read("R6");
            assert!(!rejected.success);
            assert_eq!(
                from_str::<Value>(&rejected.output).unwrap()["remainingBytes"],
                3
            );
        }
        assert!(!reader.read("missing").success);
        assert!(reader.read("tail").success);
        assert_eq!(reader.bytes, READ_BUDGET);
        assert_eq!(reader.reads.len(), 7);
        assert_eq!(reader.limited_reads, ["R6"]);
        assert!(Reader::new(&clips).read("R6").success);
    }
}
