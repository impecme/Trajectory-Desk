use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

const READ_CHUNK: usize = 32 * 1024;
const MAX_READ: usize = 512 * 1024;
const MAX_WRITE: usize = 1024 * 1024;

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FileMode {
    Read,
    Write,
}

#[derive(Clone, Deserialize)]
pub(crate) struct FileGrant {
    pub(crate) path: PathBuf,
    pub(crate) mode: FileMode,
}

#[derive(PartialEq)]
struct Version(u64, SystemTime);

impl Version {
    fn of(meta: &Metadata) -> Result<Self, String> {
        if !meta.is_file() {
            return Err("请选择普通文件。".into());
        }
        Ok(Self(
            meta.len(),
            meta.modified().map_err(|e| e.to_string())?,
        ))
    }
}

struct Target {
    grant: FileGrant,
    path: PathBuf,
    version: Option<Version>,
}

pub(crate) struct LocalFiles {
    targets: Vec<Target>,
    bytes_read: usize,
    pub(crate) reads: Vec<String>,
    pub(crate) writes: Vec<String>,
}

fn check_path(path: &Path) -> Result<(), String> {
    use std::path::Component;
    if !path.is_absolute()
        || path.file_name().is_none()
        || path.components().any(|c| c == Component::ParentDir)
    {
        return Err("请选择本机文件的绝对路径。".into());
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        {
            return Err("请选择本机磁盘上的普通文件。".into());
        }
        for part in path.components().filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy()),
            _ => None,
        }) {
            let stem = part
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_uppercase();
            let port = stem
                .strip_prefix("COM")
                .or_else(|| stem.strip_prefix("LPT"));
            if part.ends_with([' ', '.'])
                || part.contains([':', '\\', '/'])
                || part.chars().any(char::is_control)
                || matches!(
                    stem.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                || port.is_some_and(|n| {
                    matches!(
                        n,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            {
                return Err("不能选择设备名称、替代数据流或特殊路径。".into());
            }
        }
    }
    Ok(())
}

fn destination(path: &Path) -> Result<(PathBuf, Option<Version>), String> {
    let parent = path
        .parent()
        .ok_or("文件目录无效。")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let final_path = parent.join(path.file_name().ok_or("文件名无效。")?);
    match fs::symlink_metadata(&final_path) {
        Ok(meta) => {
            let version = Version::of(&meta)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err("请选择文件本身，而非重解析点。".into());
                }
            }
            Ok((final_path, Some(version)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((final_path, None)),
        Err(e) => Err(e.to_string()),
    }
}

impl LocalFiles {
    pub(crate) fn report_writes(&self, error: String) -> String {
        if self.writes.is_empty() {
            error
        } else {
            format!("{error} 本次已写入：{}", self.writes.join("、"))
        }
    }

    pub(crate) fn new(grants: &[FileGrant]) -> Result<Self, String> {
        let mut targets = Vec::new();
        let mut seen = HashSet::new();
        for grant in grants {
            check_path(&grant.path)?;
            let (path, version) = destination(&grant.path)?;
            check_path(&path)?;
            if version.is_none() && grant.mode == FileMode::Read {
                return Err(format!("文件不存在：{}", grant.path.display()));
            }
            if !seen.insert(path.clone()) {
                return Err("同一文件被多次添加，请保留一个访问方式。".into());
            }
            targets.push(Target {
                grant: grant.clone(),
                path,
                version,
            });
        }
        Ok(Self {
            targets,
            bytes_read: 0,
            reads: vec![],
            writes: vec![],
        })
    }

    pub(crate) fn catalog(&self) -> String {
        if self.targets.is_empty() {
            return String::new();
        }
        let rows: Vec<_> = self.targets.iter().enumerate().map(|(i,t)| json!({
            "id":format!("F{}",i+1),"name":t.path.file_name().unwrap_or_default().to_string_lossy(),
            "access":if t.grant.mode==FileMode::Write {"read/write"} else {"read"},
            "exists":t.version.is_some()
        })).collect();
        format!(
            "本次用户选择的本机文件（使用 F 编号调用文件工具）\n{}",
            json!(rows)
        )
    }

    pub(crate) fn tool_specs(&self) -> Vec<Value> {
        let ids: Vec<_> = (1..=self.targets.len()).map(|i| format!("F{i}")).collect();
        if ids.is_empty() {
            return Vec::new();
        }
        let mut specs = file_tool_specs();
        specs[0]["parameters"]["properties"]["id"]["enum"] = json!(ids);
        let writable: Vec<_> = self
            .targets
            .iter()
            .enumerate()
            .filter(|(_, t)| t.grant.mode == FileMode::Write)
            .map(|(i, _)| format!("F{}", i + 1))
            .collect();
        if writable.is_empty() {
            specs.pop();
        } else {
            specs[1]["parameters"]["properties"]["id"]["enum"] = json!(writable);
        }
        specs
    }

    pub(crate) fn call(&mut self, name: &str, args: &Value) -> Result<String, String> {
        let id = args["id"].as_str().unwrap_or("");
        let Some(index) = id
            .strip_prefix('F')
            .and_then(|s| s.parse::<usize>().ok())
            .and_then(|n| n.checked_sub(1))
            .filter(|i| format!("F{}", i + 1) == id)
        else {
            return Ok(json!({"error":"请使用本轮文件目录中的 F 编号。"}).to_string());
        };
        let Some(t) = self.targets.get_mut(index) else {
            return Ok(json!({"error":"此文件未被选入本次提问。"}).to_string());
        };
        let result = (|| {
            let format = match args.get("format") {
                None => Some("utf8"),
                Some(v) => v.as_str(),
            };
            let binary = match format {
                Some("utf8") => false,
                Some("base64") => true,
                _ => return Err("文件格式应为 utf8 或 base64。".into()),
            };
            let (path, version) = destination(&t.grant.path)?;
            if path != t.path || version != t.version {
                return Err("文件自提问后已更改，请重新选择并提问。".into());
            }
            let audit = t.grant.path.to_string_lossy().into_owned();
            match name {
                "read_local_file" => {
                    let size = version.ok_or("此文件尚未创建。")?.0;
                    let offset = match args.get("offset") {
                        None => 0,
                        Some(v) => v.as_u64().ok_or("offset 应为非负字节位置。")?,
                    };
                    if offset > size {
                        return Err("offset 超过文件长度。".into());
                    }
                    let mut file = File::open(&path).map_err(|e| e.to_string())?;
                    file.seek(SeekFrom::Start(offset))
                        .map_err(|e| e.to_string())?;
                    let mut bytes = vec![];
                    file.take(READ_CHUNK as u64)
                        .read_to_end(&mut bytes)
                        .map_err(|e| e.to_string())?;
                    if bytes.len() + self.bytes_read > MAX_READ {
                        return Err("本轮文件读取总量已达 512 KiB。".into());
                    }
                    let content = if binary {
                        STANDARD.encode(&bytes)
                    } else {
                        if let Err(e) = std::str::from_utf8(&bytes) {
                            if e.error_len().is_some() || offset + bytes.len() as u64 >= size {
                                return Err("此段不是 UTF-8 文本，可使用 base64 读取。".into());
                            }
                            bytes.truncate(e.valid_up_to());
                        }
                        std::str::from_utf8(&bytes)
                            .map_err(|e| e.to_string())?
                            .to_owned()
                    };
                    self.bytes_read += bytes.len();
                    if !self.reads.contains(&audit) {
                        self.reads.push(audit);
                    }
                    let next = offset + bytes.len() as u64;
                    Ok(
                        json!({"id":id,"offset":offset,"nextOffset":(next<size).then_some(next),"size":size,"content":content}),
                    )
                }
                "write_local_file" => {
                    if t.grant.mode != FileMode::Write {
                        return Err("此文件本轮仅供读取。".into());
                    }
                    let text = args["content"].as_str().ok_or("请提供完整的文件内容。")?;
                    let bytes = if binary {
                        STANDARD
                            .decode(text)
                            .map_err(|_| "无效的 base64 文件内容。")?
                    } else {
                        text.as_bytes().to_owned()
                    };
                    if bytes.len() > MAX_WRITE {
                        return Err("单次写入超过 1 MiB。".into());
                    }
                    let mut tmp =
                        tempfile::NamedTempFile::new_in(path.parent().ok_or("文件目录无效。")?)
                            .map_err(|e| e.to_string())?;
                    tmp.write_all(&bytes).map_err(|e| e.to_string())?;
                    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
                    if version.is_none() {
                        tmp.persist_noclobber(&path)
                            .map_err(|e| e.error.to_string())?;
                    } else {
                        // Only one TjD writer may validate and replace this revision at a time.
                        let mut options = OpenOptions::new();
                        options.read(true).write(true);
                        #[cfg(windows)]
                        {
                            use std::os::windows::fs::OpenOptionsExt;
                            options.share_mode(1 | 4); // FILE_SHARE_READ | FILE_SHARE_DELETE
                        }
                        let original = options.open(&path).map_err(|e| e.to_string())?;
                        original.try_lock().map_err(|e| e.to_string())?;
                        if destination(&t.grant.path)? != (path.clone(), version) {
                            return Err("写入前文件已更改。".into());
                        }
                        replace_existing(tmp, &path, &original)?;
                    }
                    if !self.writes.contains(&audit) {
                        self.writes.push(audit);
                    }
                    t.version = Some(Version::of(
                        &fs::metadata(&path).map_err(|e| e.to_string())?,
                    )?);
                    Ok(json!({"id":id,"writtenBytes":bytes.len()}))
                }
                _ => Err("未知的本机文件工具。".into()),
            }
        })();
        Ok(result
            .unwrap_or_else(|e: String| json!({"error":e}))
            .to_string())
    }
}

pub(crate) fn file_tool_specs() -> Vec<Value> {
    let format = json!({"type":"string","enum":["utf8","base64"]});
    vec![
        json!({"name":"read_local_file","description":"Read one chunk of a file explicitly selected for this turn. Use nextOffset for more or base64 for binary files.",
            "parameters":{"type":"object","properties":{"id":{"type":"string"},"format":format,"offset":{"type":"integer","minimum":0}},"required":["id"],"additionalProperties":false}}),
        json!({"name":"write_local_file","description":"Create or replace the complete contents of one selected writable file. Preserve unrelated contents when editing.",
            "parameters":{"type":"object","properties":{"id":{"type":"string"},"content":{"type":"string"},"format":format},"required":["id","content"],"additionalProperties":false}}),
    ]
}

fn replace_existing(
    tmp: tempfile::NamedTempFile,
    path: &Path,
    original: &File,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
        let _ = original;
        let temp = tmp.into_temp_path();
        let wz = |p: &Path| {
            p.as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<u16>>()
        };
        let (target, replacement) = (wz(path), wz(&temp));
        // ReplaceFile preserves the destination file's ACL and other Windows metadata.
        let ok = unsafe {
            ReplaceFileW(
                target.as_ptr(),
                replacement.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
    }
    #[cfg(not(windows))]
    {
        tmp.as_file()
            .set_permissions(
                original
                    .metadata()
                    .map_err(|e| e.to_string())?
                    .permissions(),
            )
            .map_err(|e| e.to_string())?;
        tmp.persist(path).map_err(|e| e.error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn result(files: &mut LocalFiles, name: &str, args: Value) -> Value {
        serde_json::from_str(&files.call(name, &args).unwrap()).unwrap()
    }
    #[test]
    fn existing_files_are_replaced_atomically_and_user_edits_are_retained() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("实验.txt");
        fs::write(&path, "old data").unwrap();
        let mut files = LocalFiles::new(&[FileGrant {
            mode: FileMode::Write,
            path: path.clone(),
        }])
        .unwrap();
        assert_eq!(
            result(&mut files, "read_local_file", json!({"id":"F1"}))["content"],
            "old data"
        );
        let written = result(
            &mut files,
            "write_local_file",
            json!({"id":"F1","content":"新数据"}),
        );
        assert_eq!(written["writtenBytes"], 9, "{written}");
        assert_eq!(
            result(&mut files, "read_local_file", json!({"id":"F1"}))["content"],
            "新数据"
        );
        fs::write(&path, "separate local user edit").unwrap();
        assert!(result(
            &mut files,
            "write_local_file",
            json!({"id":"F1","content":"model's stale edit"})
        )["error"]
            .is_string());
        assert_eq!(
            fs::read_to_string(path).unwrap(),
            "separate local user edit"
        );
    }
    #[test]
    fn binary_and_multibyte_chunks_preserve_content_and_the_file_scope() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reads.txt");
        let out = dir.path().join("out.bin");
        fs::write(&path, format!("{}测试", "x".repeat(READ_CHUNK - 1))).unwrap();
        let mut files = LocalFiles::new(&[
            FileGrant {
                path: path.clone(),
                mode: FileMode::Read,
            },
            FileGrant {
                path: out.clone(),
                mode: FileMode::Write,
            },
        ])
        .unwrap();
        assert!(!files.catalog().contains(&dir.path().to_string_lossy()[..]));
        assert_eq!(
            files.tool_specs()[1]["parameters"]["properties"]["id"]["enum"],
            json!(["F2"])
        );
        let first = result(&mut files, "read_local_file", json!({"id":"F1"}));
        assert_eq!(first["nextOffset"], READ_CHUNK - 1);
        assert_eq!(
            result(
                &mut files,
                "read_local_file",
                json!({"id":"F1","offset":first["nextOffset"]})
            )["content"],
            "测试"
        );
        for id in [path.to_str().unwrap(), "F1", "F99"] {
            assert!(result(
                &mut files,
                "write_local_file",
                json!({"id":id,"content":"incorrect target"})
            )["error"]
                .is_string());
        }
        let data = vec![0, 255, 153, 0];
        let encoded = STANDARD.encode(&data);
        assert_eq!(
            result(
                &mut files,
                "write_local_file",
                json!({"id":"F2","format":"base64","content":encoded})
            )["writtenBytes"],
            4
        );
        assert_eq!(fs::read(out).unwrap(), data);
        assert_eq!(
            result(
                &mut files,
                "read_local_file",
                json!({"id":"F2","format":"base64"})
            )["content"],
            encoded
        );
    }
}
