use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use serde::Deserialize;

use crate::codex::{file_ids, find_rollout};
use crate::harness::ProvidedLog;

const MARKER: &str = "trajectory_codex_history";

#[derive(Deserialize, PartialEq)]
struct Position {
    thread_id: String,
    end_ordinal_exclusive: u64,
    end_byte_offset: u64,
}

#[derive(Deserialize)]
struct Meta {
    id: Option<String>,
    session_id: Option<String>,
    history_base: Option<Position>,
    forked_from_id: Option<String>,
    forked_from_ordinal_exclusive: Option<u64>,
}

#[derive(Deserialize)]
struct Record<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    ordinal: Option<u64>,
}

#[derive(Deserialize)]
struct Envelope<P> {
    payload: P,
}

fn clean(line: &str) -> &str {
    line.trim_start_matches('\u{feff}').trim()
}

fn record(line: &str) -> Result<Record<'_>, String> {
    serde_json::from_str(clean(line))
        .map_err(|_| "Codex 日志中有无法解析的记录，请确认写入已完成。".into())
}

fn metadata(line: &str) -> Result<Meta, String> {
    if record(line)?.kind != "session_meta" {
        return Err("Codex 日志缺少会话头。".into());
    }
    let meta: Envelope<Meta> = serde_json::from_str(clean(line))
        .map_err(|_| "Codex 会话头或历史位置格式无效。".to_owned())?;
    if meta
        .payload
        .id
        .as_deref()
        .or(meta.payload.session_id.as_deref())
        .unwrap_or("")
        .is_empty()
    {
        return Err("Codex 会话头缺少 ID。".into());
    }
    Ok(meta.payload)
}

fn verify_owner(meta: &Meta, path: &Path) -> Result<(), String> {
    let (owner, _) = file_ids(path).ok_or("无法识别 Codex 日志文件名。")?;
    if meta.id.as_deref().or(meta.session_id.as_deref()) != Some(owner) {
        return Err("Codex 日志文件名与会话头的所属对话不一致。".into());
    }
    Ok(())
}

fn split_header(text: &str) -> Result<(&str, &str), String> {
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        offset += line.len();
        if !clean(line).is_empty() {
            return Ok((&text[..offset], &text[offset..]));
        }
    }
    Err("Codex 会话为空。".into())
}

fn last_header_line(header: &str) -> &str {
    header.lines().last().unwrap_or("")
}

// Older copied forks carry the parent's SessionMeta directly after the leaf's.
// That nested header is copied data. Its history_base must not be followed.
fn history_start(meta: &Meta, first: &Record, tail: &str) -> Result<u64, String> {
    let start = meta
        .history_base
        .as_ref()
        .map_or(0, |base| base.end_ordinal_exclusive);
    if first.ordinal.is_some_and(|ordinal| ordinal != start) {
        return Err("Codex 会话起始序号与历史位置不一致，无法确定完整历史。".into());
    }
    if meta.history_base.is_none()
        && meta.forked_from_id.is_some()
        && meta.forked_from_ordinal_exclusive != Some(0)
    {
        let copied = tail
            .lines()
            .find(|line| !clean(line).is_empty())
            .and_then(|line| metadata(line).ok())
            .is_some_and(|parent| {
                parent.id.as_ref().or(parent.session_id.as_ref()) == meta.forked_from_id.as_ref()
            });
        if !copied {
            return Err(
                "此 Codex 分支缺少可验证的分叉位置或随文件保存的父对话，无法确认历史完整。".into(),
            );
        }
    }
    Ok(start)
}

// Read the uncompressed offsets Codex stored, even when an ancestor was archived as zstd.
fn read_rollout(path: &Path, cutoff: Option<u64>) -> Result<String, String> {
    let file =
        File::open(path).map_err(|e| format!("无法读取 Codex 日志 {}：{e}", path.display()))?;
    let compressed = path.extension().is_some_and(|extension| extension == "zst");
    let reader: Box<dyn Read> = if compressed {
        Box::new(
            zstd::stream::read::Decoder::new(file)
                .map_err(|e| format!("无法解压 Codex 日志：{e}"))?,
        )
    } else {
        let length = file.metadata().map_err(|e| e.to_string())?.len();
        Box::new(file.take(length))
    };
    let mut text = String::new();
    reader
        .take(cutoff.unwrap_or(u64::MAX))
        .read_to_string(&mut text)
        .map_err(|e| format!("Codex 日志读取失败或字节边界无效：{e}"))?;
    if cutoff.is_some_and(|limit| text.len() as u64 != limit || !text.ends_with('\n')) {
        return Err("Codex 父日志短于分叉位置，或分叉字节没有落在完整记录末尾。".into());
    }
    Ok(text)
}

fn validate_tail(tail: &str, header_ordinal: Option<u64>) -> Result<bool, String> {
    let mut lines = tail.lines().filter(|line| !clean(line).is_empty());
    let mut next = header_ordinal;
    let mut portable = false;
    if let Some(first) = lines.next() {
        let event = record(first)?;
        if event.kind == MARKER {
            validate_inherited_marker(first, &mut lines, header_ordinal)?;
            portable = true;
        } else {
            validate_leaf_ordinal(&mut next, &event)?;
        }
    }
    for line in lines {
        let event = record(line)?;
        if event.kind == MARKER {
            return Err("Codex 快照中的历史标记位置无效。".into());
        }
        validate_leaf_ordinal(&mut next, &event)?;
    }
    Ok(portable)
}

fn validate_leaf_ordinal(previous: &mut Option<u64>, record: &Record) -> Result<(), String> {
    if let Some(last) = *previous {
        let expected = last.checked_add(1).ok_or("Codex 日志序号溢出。")?;
        if record.ordinal != Some(expected) {
            return Err("Codex 会话记录的序号缺失或不连续，请重新读取完整文件。".into());
        }
        *previous = Some(expected);
    }
    Ok(())
}

fn validate_inherited_marker<'a>(
    first: &str,
    lines: &mut impl Iterator<Item = &'a str>,
    header_ordinal: Option<u64>,
) -> Result<(), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Marker {
        version: u32,
        inherited_records: usize,
    }
    let marker: Envelope<Marker> = serde_json::from_str(clean(first))
        .map_err(|_| "已打包的 Codex 历史标记无效。".to_owned())?;
    if marker.payload.version != 1 {
        return Err("此 Codex 历史快照版本不受支持。".into());
    }
    let mut previous = None;
    for _ in 0..marker.payload.inherited_records {
        let line = lines.next().ok_or("已打包的 Codex 父历史缺少记录。")?;
        let event = record(line)?;
        if matches!(event.kind, "session_meta" | MARKER)
            || event.ordinal.is_some_and(|n| {
                previous.is_some_and(|p| n <= p) || header_ordinal.is_some_and(|bound| n >= bound)
            })
        {
            return Err("已打包的 Codex 父历史格式无效。".into());
        }
        if let Some(ordinal) = event.ordinal {
            previous = Some(ordinal);
        }
    }
    Ok(())
}

fn inherited_segment(
    text: &str,
    owner: &str,
    end: u64,
) -> Result<(Option<Position>, String, usize), String> {
    let (header, tail) = split_header(text)?;
    let line = last_header_line(header);
    let meta = metadata(line)?;
    if meta.id.as_deref().or(meta.session_id.as_deref()) != Some(owner) {
        return Err("Codex 父分段所属对话不一致。".into());
    }
    let first = record(line)?;
    let start = history_start(&meta, &first, tail)?;
    let mut ordinal = start.checked_add(1).ok_or("Codex 日志序号溢出。")?;
    let mut prefix = String::new();
    let mut count = 0;
    for line in tail.split_inclusive('\n') {
        if clean(line).is_empty() {
            continue;
        }
        let event = record(line)?;
        if first.ordinal.is_some() && event.ordinal != Some(ordinal) {
            return Err("Codex 父日志记录序号不连续。".into());
        }
        ordinal = ordinal.checked_add(1).ok_or("Codex 日志序号溢出。")?;
        if event.kind != "session_meta" {
            prefix.push_str(line);
            count += 1;
        }
    }
    if ordinal != end {
        return Err("Codex 父日志的字节位置与截止序号不一致，无法确认分叉边界。".into());
    }
    Ok((meta.history_base, prefix, count))
}

fn supplied_segment(
    file: &ProvidedLog,
    base: &Position,
) -> Option<Result<(Option<Position>, String, usize), String>> {
    let filename = Path::new(&file.name);
    let ids = file_ids(filename);
    if ids.is_some_and(|(_, physical)| physical != base.thread_id) {
        return None;
    }
    let (head, tail) = split_header(&file.text).ok()?;
    let line = last_header_line(head);
    let meta = metadata(line).ok()?;
    let owner = meta.id.as_deref().or(meta.session_id.as_deref())?;
    if ids.is_none() && owner != base.thread_id {
        return None;
    }
    Some((|| {
        if ids.is_some_and(|(logical, _)| logical != owner) {
            return Err("补选日志的会话头与文件名不符。".into());
        }
        let mut inherited = String::new();
        let mut inherited_count = 0;
        let mut leaf_tail = tail;
        let mut is_portable = false;
        if let Some(marker_line) = tail.lines().next().filter(|s| s.contains(MARKER)) {
            if record(marker_line)?.kind == MARKER {
                is_portable = validate_tail(tail, record(line)?.ordinal)?;
                let marker: serde_json::Value =
                    serde_json::from_str(marker_line).map_err(|e| e.to_string())?;
                let count = marker["payload"]["inheritedRecords"]
                    .as_u64()
                    .ok_or("父历史标记无效。")?;
                let mut lines = tail.split_inclusive('\n');
                // Keep CRLF intact: Codex records byte positions in the original file.
                let mut consumed = lines.next().ok_or("缺少历史标记。")?.len();
                for _ in 0..count {
                    let row = lines.next().ok_or("补选的父历史不完整。")?;
                    inherited.push_str(row);
                    consumed += row.len();
                    inherited_count += 1;
                }
                leaf_tail = &tail[consumed..];
            }
        }
        let limit = usize::try_from(base.end_byte_offset).map_err(|_| "父历史字节位置过大。")?;
        let end = limit
            .checked_sub(head.len())
            .ok_or("父日志分叉位置位于会话头内部。")?;
        let prefix = leaf_tail
            .get(..end)
            .ok_or("补选的父日志未覆盖指定字节位置。")?;
        if !prefix.ends_with('\n') && (end != 0 || !head.ends_with('\n')) {
            return Err("父日志截止位置不在完整记录末尾，请使用原始日志。".into());
        }
        let (parent, body, count) =
            inherited_segment(&[head, prefix].concat(), owner, base.end_ordinal_exclusive)?;
        inherited.push_str(&body);
        Ok((
            if is_portable { None } else { parent },
            inherited,
            count + inherited_count,
        ))
    })())
}

fn parent_segment(
    home: &Path,
    base: &Position,
    provided: &[ProvidedLog],
) -> Result<(Option<Position>, String, usize), String> {
    let mut matched = None;
    let mut invalid = None;
    for file in provided {
        match supplied_segment(file, base) {
            Some(Ok(found)) => {
                if matched.as_ref().is_some_and(|old| old != &found) {
                    return Err(format!(
                        "补选的文件包含互相冲突的 Codex 父历史 {}。",
                        base.thread_id
                    ));
                }
                matched = Some(found);
            }
            Some(Err(e)) => invalid = Some(e),
            None => {}
        }
    }
    if let Some(found) = matched {
        return Ok(found);
    }
    if let Some(e) = invalid {
        return Err(format!(
            "MISSING_HISTORY|补选文件未能验证父分段 {}：{e}",
            base.thread_id
        ));
    }
    let path = find_rollout(home, &base.thread_id).map_err(|_| {
        format!(
            "MISSING_HISTORY|需要 Codex 父分段 {}。请补选来源电脑上的原始 rollout 日志。",
            base.thread_id
        )
    })?;
    let (owner, _) = file_ids(&path).ok_or("Codex 父日志的文件名无效。")?;
    let prefix = read_rollout(&path, Some(base.end_byte_offset))
        .map_err(|e| format!("MISSING_HISTORY|本机父分段 {} 不完整：{e}", base.thread_id))?;
    inherited_segment(&prefix, owner, base.end_ordinal_exclusive)
}

pub(crate) fn read_for_picker(path: &Path) -> Result<String, String> {
    let text = read_rollout(path, None)?;
    let (head, tail) = split_header(&text)?;
    let line = last_header_line(head);
    let meta = metadata(line)?;
    verify_owner(&meta, path)?;
    let first = record(line)?;
    history_start(&meta, &first, tail)?;
    validate_tail(tail, first.ordinal)?;
    Ok(text)
}

#[cfg(test)]
fn resolve(home: &Path, path: &Path) -> Result<String, String> {
    complete_with_files(home, read_for_picker(path)?, &[])
}

#[cfg(test)]
pub(crate) fn complete_import(home: &Path, text: String) -> Result<String, String> {
    complete_with_files(home, text, &[])
}

pub(crate) fn complete_with_files(
    home: &Path,
    text: String,
    provided: &[ProvidedLog],
) -> Result<String, String> {
    let (header, tail) = split_header(&text)?;
    let line = last_header_line(header);
    let meta = metadata(line)?;
    let first = record(line)?;
    history_start(&meta, &first, tail)?;
    if validate_tail(tail, first.ordinal)? {
        return Ok(text);
    }
    let Some(mut base) = meta.history_base else {
        return Ok(text);
    };

    let mut segments = Vec::new();
    let mut inherited = 0;
    let mut seen = HashSet::new();
    loop {
        if !seen.insert(base.thread_id.clone()) {
            return Err("Codex 历史引用形成循环，无法还原此会话。".into());
        }
        let (parent, segment, count) = parent_segment(home, &base, provided)?;
        inherited += count;
        segments.push(segment);
        match parent {
            Some(parent) => base = parent,
            None => break,
        }
    }
    let mut complete = header.to_owned();
    if !complete.ends_with('\n') {
        complete.push('\n');
    }
    complete.push_str(&format!("{{\"type\":\"{MARKER}\",\"payload\":{{\"version\":1,\"inheritedRecords\":{inherited}}}}}\n"));
    for segment in segments.into_iter().rev() {
        complete.push_str(&segment);
    }
    complete.push_str(tail);
    Ok(complete)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;
    use tempfile::tempdir;

    const ROOT: &str = "00000000-0000-4000-8000-000000000001";
    const SEGMENT: &str = "00000000-0000-4000-8000-000000000002";
    const CHILD: &str = "00000000-0000-4000-8000-000000000003";

    fn header(id: &str, ordinal: u64, base: Value) -> String {
        format!(
            "{}\n",
            json!({"type":"session_meta","ordinal":ordinal,"payload":{"id":id,"history_base":base}})
        )
    }

    fn event(ordinal: u64, label: &str) -> String {
        format!(
            "{}\n",
            json!({"type":"event_msg","ordinal":ordinal,"payload":{"label":label}})
        )
    }

    fn bookmark(id: &str, ordinal: u64, prefix: &str) -> Value {
        json!({"thread_id":id,"end_ordinal_exclusive":ordinal,"end_byte_offset":prefix.len()})
    }

    fn rollout(home: &Path, id: &str, compressed: bool, contents: &str) -> std::path::PathBuf {
        let folder = home.join(if compressed {
            "archived_sessions"
        } else {
            "sessions"
        });
        fs::create_dir_all(&folder).unwrap();
        let filename = format!("rollout-2026-11-22T14-51-29-{id}.jsonl");
        let path = folder.join(if compressed {
            format!("{filename}.zst")
        } else {
            filename
        });
        if compressed {
            fs::write(
                &path,
                zstd::stream::encode_all(contents.as_bytes(), 1).unwrap(),
            )
            .unwrap();
        } else {
            fs::write(&path, contents).unwrap();
        }
        path
    }

    #[test]
    fn supplied_foreign_logs_resolve_only_the_selected_lineage_without_local_files() {
        let home = tempdir().unwrap();
        let root = header(ROOT, 0, Value::Null) + &event(1, "父亲");
        let mid = header(SEGMENT, 2, bookmark(ROOT, 2, &root)) + &event(3, "中间分支");
        let leaf = header(CHILD, 4, bookmark(SEGMENT, 4, &mid)) + &event(5, "selected branch");
        let supplied = |id: &str, text: String| ProvidedLog {
            name: format!("rollout-copy-{id}.jsonl"),
            text,
        };
        assert!(complete_with_files(home.path(), leaf.clone(), &[])
            .unwrap_err()
            .contains("MISSING_HISTORY|"));
        let root_file = supplied(ROOT, root.clone() + &event(2, "exclude grandparent future"));
        let mid_file = supplied(SEGMENT, mid.clone() + &event(4, "exclude parent future"));
        assert!(
            complete_with_files(home.path(), leaf.clone(), std::slice::from_ref(&mid_file))
                .unwrap_err()
                .contains(ROOT)
        );
        let portable_parent = complete_with_files(
            home.path(),
            mid_file.text.clone(),
            std::slice::from_ref(&root_file),
        )
        .unwrap();
        let out = complete_with_files(home.path(), leaf.clone(), &[mid_file, root_file]).unwrap();
        assert!(
            out.contains("父亲")
                && out.contains("中间分支")
                && out.contains("selected branch")
                && !out.contains("future")
        );
        assert_eq!(
            complete_with_files(
                home.path(),
                leaf,
                &[ProvidedLog {
                    name: "export.jsonl".into(),
                    text: portable_parent
                }]
            )
            .unwrap(),
            out
        );
        assert_eq!(
            complete_with_files(home.path(), out.clone(), &[]).unwrap(),
            out
        );
    }

    #[test]
    fn branch_uses_each_physical_byte_cutoff_across_rotated_and_compressed_files() {
        let home = tempdir().unwrap();
        let root = header(ROOT, 0, Value::Null) + &event(1, "父对话");
        rollout(
            home.path(),
            ROOT,
            true,
            &(root.clone() + &event(2, "root diverged")),
        );
        let rotated = header(ROOT, 2, bookmark(ROOT, 2, &root)) + &event(3, "after rotation");
        rollout(
            home.path(),
            &format!("{ROOT}_{SEGMENT}"),
            false,
            &(rotated.clone() + &event(4, "rotated diverged")),
        );
        let leaf_header = header(CHILD, 4, bookmark(SEGMENT, 4, &rotated));
        let leaf_tail = event(5, "chosen message");
        let leaf_snapshot = leaf_header.clone() + &leaf_tail;
        let leaf_path = rollout(
            home.path(),
            CHILD,
            false,
            &(leaf_snapshot.clone() + &event(6, "newer disk data")),
        );
        let complete = complete_import(home.path(), leaf_snapshot).unwrap();
        let marker = format!(
            "{{\"type\":\"{MARKER}\",\"payload\":{{\"version\":1,\"inheritedRecords\":2}}}}\n"
        );
        assert_eq!(
            complete,
            leaf_header + &marker + &event(1, "父对话") + &event(3, "after rotation") + &leaf_tail
        );
        assert_eq!(
            resolve(home.path(), &leaf_path).unwrap(),
            complete.clone() + &event(6, "newer disk data")
        );
        let empty_home = tempdir().unwrap();
        assert_eq!(
            complete_import(empty_home.path(), complete.clone()).unwrap(),
            complete
        );
    }

    #[test]
    fn invalid_or_missing_parent_prefix_never_yields_a_partial_snapshot() {
        let home = tempdir().unwrap();
        let parent = header(ROOT, 0, Value::Null) + &event(1, "included");
        let mut pos = bookmark(ROOT, 2, &parent);
        let load = |pos| complete_import(home.path(), header(CHILD, 2, pos));
        assert!(load(pos.clone()).is_err());
        rollout(home.path(), ROOT, false, &parent);
        for offset in [1, parent.len() - 1, parent.len() + 15] {
            pos["end_byte_offset"] = json!(offset);
            assert!(load(pos.clone()).is_err());
        }
        assert!(load(bookmark(ROOT, 3, &parent)).is_err());
        let wrong = header(ROOT, 0, Value::Null) + &event(8, "broken ordinal");
        rollout(home.path(), ROOT, false, &wrong);
        assert!(load(bookmark(ROOT, 2, &wrong)).is_err());
    }

    #[test]
    fn copied_forks_do_not_replay_parent_headers_but_ambiguous_ones_fail() {
        let home = tempdir().unwrap();
        let first = format!(
            "{}\n",
            json!({"type":"session_meta","payload":{"id":CHILD,"forked_from_id":ROOT}})
        );
        let copied =
            first.clone() + &header(ROOT, 0, Value::Null) + &event(1, "copied") + &event(2, "own");
        assert_eq!(
            complete_import(home.path(), copied.clone()).unwrap(),
            copied
        );
        assert!(complete_import(home.path(), first + &event(1, "missing")).is_err());
    }

    #[test]
    fn self_reference_and_truncated_portable_snapshot_are_rejected() {
        let home = tempdir().unwrap();
        let parent = header(ROOT, 1, bookmark(ROOT, 1, "fake"));
        rollout(home.path(), ROOT, false, &parent);
        assert!(
            complete_import(home.path(), header(CHILD, 2, bookmark(ROOT, 2, &parent))).is_err()
        );
        let truncated = header(CHILD, 2, Value::Null)
            + &format!(
                "{{\"type\":\"{MARKER}\",\"payload\":{{\"version\":1,\"inheritedRecords\":2}}}}\n"
            )
            + &event(1, "only one");
        assert!(complete_import(home.path(), truncated).is_err());
    }

    #[test]
    fn incomplete_leaf_records_or_mismatching_owners_are_rejected() {
        let home = tempdir().unwrap();
        let parent = header(ROOT, 0, Value::Null) + &event(1, "parent");
        let leaf = header(CHILD, 2, bookmark(ROOT, 2, &parent));
        let bad_path = rollout(home.path(), SEGMENT, false, &parent);
        assert!(resolve(home.path(), &bad_path).is_err());
        for tail in [
            "{\"type\":",
            "{\"type\":\"event_msg\"}\n",
            &event(4, "skipped"),
        ] {
            assert!(complete_import(home.path(), parent.clone() + tail).is_err());
        }
        rollout(home.path(), ROOT, false, &parent);
        let portable = complete_import(home.path(), leaf + &event(3, "child")).unwrap();
        assert!(complete_import(home.path(), portable + "{\"type\":").is_err());
        let wrong_owner = header(SEGMENT, 0, Value::Null) + &event(1, "parent");
        rollout(home.path(), ROOT, false, &wrong_owner);
        assert!(complete_import(
            home.path(),
            header(CHILD, 2, bookmark(ROOT, 2, &wrong_owner))
        )
        .is_err());
    }

    #[test]
    fn empty_fork_at_zero_does_not_read_a_parent() {
        let home = tempdir().unwrap();
        let raw = format!(
            "{}\n",
            json!({"type":"session_meta","ordinal":0,"payload":{"id":CHILD,"forked_from_id":ROOT,"forked_from_ordinal_exclusive":0}})
        ) + &event(1, "only child");
        assert_eq!(complete_import(home.path(), raw.clone()).unwrap(), raw);
    }
}
