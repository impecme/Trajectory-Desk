use super::*;
use tempfile::tempdir;

fn run(db: &Library, operation: Value) -> Result<Value> {
    db.execute(serde_json::from_value(operation)?)
}

fn imported() -> Value {
    json!({"op":"commit","identity":"dsh:sample","expected":[],
        "summary":{"id":"one","identity":"dsh:sample","revision":1,"source":"dsh","title":"sample"},
        "logs":[{"slot":"","name":"session.jsonl","text":"\u{feff}original\r\n"}]})
}

fn other(id: &str, identity: &str) -> Value {
    let mut input = imported();
    input["identity"] = json!(identity);
    input["summary"]["identity"] = json!(identity);
    input["summary"]["id"] = json!(id);
    input
}

#[test]
fn bulk_changes_are_atomic_and_projects_survive_native_refresh() -> Result<()> {
    let tmp = tempdir()?;
    let db = Library::new(tmp.path().into());
    run(&db, imported())?;
    run(&db, other("two", "dsh:second"))?;
    let open = json!({"op":"open","id":"one"});
    for op in [
        json!({"op":"bulkPin","ids":["one","missing"],"pinned":true}),
        json!({"op":"bulkProject","ids":["one","one"],"project":"A"}),
        json!({"op":"bulkProject","ids":[],"project":"A"}),
        json!({"op":"project","id":"one","project":"bad\ncontrol"}),
    ] {
        assert!(run(&db, op).is_err());
    }
    assert_eq!(run(&db, open.clone())?["summary"]["revision"], 1);
    run(
        &db,
        json!({"op":"bulkPin","ids":["one","two"],"pinned":true}),
    )?;
    run(
        &db,
        json!({"op":"bulkProject","ids":["one","two"],"project":"  论文  "}),
    )?;
    let list = run(&db, json!({"op":"list"}))?;
    for row in list.as_array().unwrap() {
        assert_eq!(row["customProject"], "论文");
        assert_eq!(row["pinned"], true);
        assert_eq!(row["revision"], 3);
    }
    let mut update = imported();
    update["expected"] = json!([{"id":"one","revision":3}]);
    update["summary"]["revision"] = json!(4);
    update["summary"]["title"] = json!("新版");
    assert_eq!(run(&db, update)?, true);
    assert_eq!(run(&db, open.clone())?["summary"]["customProject"], "论文");
    assert_eq!(run(&db, open.clone())?["summary"]["pinned"], true);
    run(&db, json!({"op":"project","id":"one","project":" "}))?;
    assert!(run(&db, open)?["summary"].get("customProject").is_none());
    Ok(())
}

#[test]
fn recycled_rows_are_invisible_until_restored_and_stale_writes_fail() -> Result<()> {
    let tmp = tempdir()?;
    let db = Library::new(tmp.path().into());
    run(&db, imported())?;
    let read = json!({"op":"readData","id":"one","key":"workspace.annotations"});
    let write = json!({"op":"writeData","id":"one","key":"workspace.annotations",
        "data":{"notes":["有价值的片段"]},"expected":null});
    assert_eq!(run(&db, read.clone())?, Value::Null);
    assert_eq!(run(&db, write.clone())?, true);
    assert_eq!(run(&db, write.clone())?, false);
    let save = json!({"op":"saveAnalysisChat","id":"one","revision":0,"data":{"threads":[]}});
    assert_eq!(run(&db, save.clone())?, 1);
    assert!(run(&db, json!({"op":"recycle","ids":["one","absent"]})).is_err());
    assert_eq!(run(&db, read.clone())?, write["data"]);
    run(&db, json!({"op":"recycle","ids":["one"]}))?;
    drop(db);
    let db = Library::new(tmp.path().into());
    assert!(db.open_reader("one", None)?.is_empty());
    for operation in [
        json!({"op":"body","id":"one"}),
        json!({"op":"body","id":"one","rootOnly":true}),
        json!({"op":"open","id":"one"}),
        json!({"op":"readAnalysisChat","id":"one"}),
        save.clone(),
        read.clone(),
        json!({"op":"delete","id":"one"}),
    ] {
        assert_eq!(run(&db, operation)?, Value::Null);
    }
    for operation in [
        json!({"op":"list"}),
        json!({"op":"family","identity":"dsh:sample"}),
    ] {
        assert_eq!(run(&db, operation)?, json!([]));
    }
    for operation in [
        json!({"op":"bookmark","id":"one","bookmark":{}}),
        json!({"op":"pin","id":"one","pinned":true}),
        json!({"op":"project","id":"one","project":"new"}),
        json!({"op":"rename","id":"one","title":"new"}),
        json!({"op":"writeData","id":"one","key":"workspace.annotations","data":"unsaved"}),
    ] {
        assert_eq!(run(&db, operation)?, false);
    }
    assert!(run(&db, imported()).is_err());
    let trash = run(&db, json!({"op":"trash"}))?;
    assert_eq!(trash[0]["id"], "one");
    assert!(trash[0]["deletedAt"].as_i64().unwrap() > 0);
    assert!(run(&db, json!({"op":"restore","ids":["one","missing"]})).is_err());
    assert!(run(&db, json!({"op":"purge","ids":["one","missing"]})).is_err());
    run(&db, json!({"op":"restore","ids":["one"]}))?;
    assert_eq!(run(&db, read.clone())?, write["data"]);
    assert!(run(
        &db,
        json!({"op":"saveAnalysisChat","id":"one","revision":1,"data":{}})
    )
    .is_err());
    assert_eq!(
        run(
            &db,
            json!({"op":"commit","identity":"dsh:sample",
        "expected":[{"id":"one","revision":1}],"summary":null,"logs":null})
        )?,
        false
    );
    assert!(run(&db, json!({"op":"purge","ids":["one"]})).is_err());
    run(&db, json!({"op":"recycle","ids":["one"]}))?;
    for action in ["restore", "purge"] {
        assert!(run(&db, json!({"op":action,"ids":["one"],"expected":[{"id":"one","revision":trash[0]["revision"]}]})).is_err());
    }
    let latest = run(&db, json!({"op":"trash"}))?;
    run(
        &db,
        json!({"op":"purge","ids":["one"],"expected":[{"id":"one","revision":latest[0]["revision"]}]}),
    )?;
    run(&db, imported())?;
    assert_eq!(run(&db, read)?, Value::Null);
    assert_eq!(
        run(&db, json!({"op":"readAnalysisChat","id":"one"}))?,
        Value::Null
    );
    Ok(())
}

#[test]
fn full_backup_restores_metadata_raw_slots_chat_notes_bookmarks_and_trash() -> Result<()> {
    let folder = tempdir()?;
    let first = Library::new(folder.path().join("source"));
    let second = Library::new(folder.path().join("target"));
    let path = folder.path().join("完整库.tjd");
    let mut one = imported();
    one["logs"]
        .as_array_mut()
        .unwrap()
        .push(json!({"slot":"s/1","name":"子代理","text":"\u{feff}未改变\r\n  "}));
    one["summary"]["project"] = json!("原始项目");
    one["summary"]["bookmark"] = json!({"slot":"s/1","position":{"turn":8}});
    run(&first, one)?;
    run(&first, other("two", "dsh:second"))?;
    run(
        &first,
        json!({"op":"project","id":"one","project":"整理后的项目"}),
    )?;
    run(
        &first,
        json!({"op":"writeData","id":"one","key":"lab.workspace","data":[{"n":42}]}),
    )?;
    run(
        &first,
        json!({"op":"writeData","id":"two","key":"workspace.annotations","data":{"text":"回收站笔记"}}),
    )?;
    run(
        &first,
        json!({"op":"saveAnalysisChat","id":"one","revision":0,
        "data":{"version":1,"threads":[{"id":"foo","draft":"草稿","messages":[{"q":"问题","a":"回答"}]}]}}),
    )?;
    run(&first, json!({"op":"recycle","ids":["two"]}))?;
    let stats = archive::export_file(&first, &path, None)?;
    assert_eq!(stats["count"], 2);
    assert_eq!(stats["logs"], 3);
    assert_eq!(stats["trash"], 1);
    let result = archive::import_file(&second, &path)?;
    assert_eq!(result["added"], 2);
    assert_eq!(result["trash"], 1);
    assert_eq!(
        first.open_reader("one", None)?,
        second.open_reader("one", None)?
    );
    for request in [
        json!({"op":"list"}),
        json!({"op":"trash"}),
        json!({"op":"readAnalysisChat","id":"one"}),
        json!({"op":"readData","id":"one","key":"lab.workspace"}),
    ] {
        assert_eq!(run(&first, request.clone())?, run(&second, request)?);
    }
    assert_eq!(archive::import_file(&second, &path)?["skipped"], 2);
    run(&second, json!({"op":"restore","ids":["two"]}))?;
    assert_eq!(
        run(
            &second,
            json!({"op":"readData","id":"two","key":"workspace.annotations"})
        )?["text"],
        "回收站笔记"
    );
    Ok(())
}

#[test]
fn task_import_preserves_both_versions_and_remaps_analysis_references() -> Result<()> {
    let folder = tempdir()?;
    let first = Library::new(folder.path().join("source"));
    let second = Library::new(folder.path().join("target"));
    let path = folder.path().join("任务.tjd");
    let mut parent = other("one", r#"["session","codex","root"]"#);
    parent["summary"]["source"] = json!("codex");
    let mut child = other("two", r#"["session","codex","child"]"#);
    child["summary"]["source"] = json!("codex");
    child["summary"]["taskParent"] = json!("root");
    child["summary"]["spawnTask"] = json!({"childId":"child","parentId":"root","body":"子任务"});
    run(&first, parent.clone())?;
    run(&first, child.clone())?;
    run(&first, other("three", "dsh:outside"))?;
    run(
        &first,
        json!({"op":"saveAnalysisChat","id":"two","revision":0,"data":{"threads":[
            {"draft":"","pendingDesktop":{"requestId":"do-not-resume","q":"待处理问题"},"desktopToFinish":["x"],
              "permissions":{"api":"full"},"draftFiles":[{"path":"x"}],"refs":[{"sessionId":"one"}],
              "messages":[{"q":"之前","a":"回复","refs":[{"sessionId":"one"}]}]}
        ]}}),
    )?;
    let selected = vec![String::from("one"), String::from("two")];
    assert_eq!(
        archive::export_file(&first, &path, Some(selected))?["count"],
        2
    );
    parent["logs"][0]["text"] = json!("本机版本");
    run(&second, parent)?;
    let added = archive::import_file(&second, &path)?;
    assert_eq!(added["added"], 2);
    assert_eq!(added["conflicts"], 1);
    let cloned = added["ids"][0].as_str().unwrap();
    assert_ne!(cloned, "one");
    assert_eq!(
        run(&second, json!({"op":"body","id":"one"}))?["logs"][0]["text"],
        "本机版本"
    );
    assert_eq!(
        run(&second, json!({"op":"body","id":cloned}))?["logs"][0]["text"],
        "\u{feff}original\r\n"
    );
    let restored = run(&second, json!({"op":"open","id":"two"}))?;
    assert_eq!(
        restored["summary"]["spawnTask"],
        child["summary"]["spawnTask"]
    );
    assert_eq!(restored["summary"]["taskParent"], "root");
    assert_eq!(restored["summary"]["archiveParentId"], cloned);
    assert_eq!(
        run(&second, json!({"op":"open","id":"three"}))?,
        Value::Null
    );
    let chat = run(&second, json!({"op":"readAnalysisChat","id":"two"}))?;
    let thread = &chat["data"]["threads"][0];
    for key in [
        "pendingDesktop",
        "desktopToFinish",
        "draftFiles",
        "permissions",
    ] {
        assert!(thread.get(key).is_none());
    }
    assert_eq!(thread["draft"], "待处理问题");
    assert_eq!(thread["refs"][0]["sessionId"], cloned);
    assert_eq!(thread["messages"][0]["refs"][0]["sessionId"], cloned);
    assert_eq!(archive::import_file(&second, &path)?["skipped"], 2);
    run(
        &second,
        json!({"op":"writeData","id":"two","key":"notes","data":{"text":"已有笔记"}}),
    )?;
    let changed = archive::import_file(&second, &path)?;
    assert_eq!(changed["added"], 1);
    assert_eq!(changed["conflicts"], 1);
    assert_eq!(
        run(&second, json!({"op":"readData","id":"two","key":"notes"}))?["text"],
        "已有笔记"
    );
    assert_eq!(archive::import_file(&second, &path)?["skipped"], 2);
    Ok(())
}

#[test]
fn conflicting_codex_parents_keep_their_own_identical_children_across_restores() -> Result<()> {
    let folder = tempdir()?;
    let local = Library::new(folder.path().join("local"));
    let remote = Library::new(folder.path().join("remote"));
    let clean = Library::new(folder.path().join("clean"));
    let path = folder.path().join("task.tjd");
    let mut root = other("root", r#"["session","codex","r"]"#);
    let mut agent = other("agent", r#"["session","codex","a"]"#);
    let mut leaf = other("leaf", r#"["session","codex","b"]"#);
    for row in [&mut root, &mut agent, &mut leaf] {
        row["summary"]["source"] = json!("codex");
    }
    root["summary"]["tokenThread"] = json!({"id":"r","children":[{"id":"a"}]});
    agent["summary"]["tokenThread"] = json!({"id":"a","children":[{"id":"b"}]});
    leaf["summary"]["tokenThread"] = json!({"id":"b","parent":"a"});
    for row in [&root, &agent, &leaf] {
        run(&local, row.clone())?;
        run(&remote, row.clone())?;
    }
    run(
        &local,
        json!({"op":"rename","id":"root","title":"原始本机版本"}),
    )?;
    let selection = ["leaf", "agent", "root"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    archive::export_file(&remote, &path, Some(selection))?;
    let imported = archive::import_file(&local, &path)?;
    assert_eq!(imported["added"], 3);
    let ids = &imported["ids"];
    for index in 0..2 {
        let row = run(&local, json!({"op":"open","id":ids[index]}))?;
        assert_eq!(row["summary"]["archiveParentId"], ids[index + 1]);
    }
    assert_eq!(archive::import_file(&local, &path)?["skipped"], 3);
    archive::export_file(&local, &path, None)?;
    assert_eq!(archive::import_file(&clean, &path)?["added"], 6);
    assert_eq!(
        run(&local, json!({"op":"list"}))?,
        run(&clean, json!({"op":"list"}))?
    );
    assert_eq!(archive::import_file(&clean, &path)?["skipped"], 6);
    Ok(())
}

#[test]
fn large_raw_logs_keep_bom_and_line_endings_even_when_manifests_collide() -> Result<()> {
    let folder = tempdir()?;
    let first = Library::new(folder.path().join("first"));
    let second = Library::new(folder.path().join("second"));
    let path = folder.path().join("large.tjd");
    let mut one = imported();
    one["summary"]["manifest"] = json!([{"slot":"","hash":"same-metadata"}]);
    one["logs"][0]["hash"] = json!("same-metadata");
    run(&second, one.clone())?;
    let raw = format!(
        "\u{feff}{}   \r\n",
        "{\"text\":\"中文、空格与换行\"}\r\n".repeat(65536)
    );
    one["logs"][0]["text"] = json!(raw);
    run(&first, one)?;
    archive::export_file(&first, &path, None)?;
    let result = archive::import_file(&second, &path)?;
    assert_eq!(result["conflicts"], 1);
    let body = run(&second, json!({"op":"body","id":result["ids"][0]}))?;
    assert_eq!(
        body["logs"][0]["text"].as_str().unwrap().as_bytes(),
        raw.as_bytes()
    );
    assert_eq!(archive::import_file(&second, &path)?["skipped"], 1);
    Ok(())
}

#[test]
fn invalid_archives_and_interrupted_exports_leave_destination_untouched() -> Result<()> {
    let folder = tempdir()?;
    let first = Library::new(folder.path().join("before"));
    let second = Library::new(folder.path().join("after"));
    let path = folder.path().join("test.tjd");
    run(&first, imported())?;
    run(&first, other("two", "dsh:other"))?;
    run(&second, other("local", "dsh:local"))?;
    let baseline = run(&second, json!({"op":"list"}))?;
    archive::export_file(&first, &path, None)?;
    let original = fs::read(&path)?;
    for ids in [
        vec![],
        vec!["one".to_string(), "one".to_string()],
        vec!["one".into(), "missing".into()],
    ] {
        assert!(archive::export_file(&first, &path, Some(ids)).is_err());
        assert_eq!(fs::read(&path)?, original);
    }
    assert!(archive::export_file(&first, &folder.path().join("library.sqlite3"), None).is_err());
    let mut trailing = original.clone();
    trailing.push(0);
    let mut damaged = original.clone();
    *damaged.last_mut().unwrap() ^= 1;
    let mut decoded = zstd::decode_all(&original[8..])?;
    let place = decoded
        .windows(10)
        .position(|w| w == br#""id":"two""#)
        .unwrap();
    decoded[place + 6..place + 9].copy_from_slice(b"one");
    // Even if the archive checksum is recomputed, a duplicate ID is invalid.
    use sha2::{Digest, Sha256};
    decoded.truncate(decoded.len() - 32);
    decoded.extend_from_slice(&Sha256::digest(&decoded));
    let mut duplicate = original[..8].to_vec();
    duplicate.extend_from_slice(&zstd::encode_all(&decoded[..], 1)?);
    for bad in [
        duplicate,
        vec![0; 20],
        original[..original.len() - 5].to_vec(),
        trailing,
        damaged,
    ] {
        fs::write(&path, bad)?;
        assert!(archive::import_file(&second, &path).is_err());
        assert_eq!(run(&second, json!({"op":"list"}))?, baseline);
        assert_eq!(run(&second, json!({"op":"trash"}))?, json!([]));
    }
    Ok(())
}

#[test]
fn binary_reader_preserves_log_bytes_and_refreshes_bookmarks_without_resending_logs() -> Result<()>
{
    let tmp = tempdir()?;
    let db = Library::new(tmp.path().to_owned());
    let mut item = imported();
    let manifest = json!([{"slot":"","hash":"A"},{"slot":"worker","hash":"B"}]);
    item["summary"]["manifest"] = manifest.clone();
    item["logs"]
        .as_array_mut()
        .unwrap()
        .push(json!({"slot":"worker","name":"子会话","text":"第二条\n"}));
    run(&db, item)?;
    fn split(bytes: &[u8]) -> (&[u8], Value) {
        let end = bytes.len() - 4;
        let size = u32::from_le_bytes(bytes[end..].try_into().unwrap()) as usize;
        (
            &bytes[..end - size],
            serde_json::from_slice(&bytes[end - size..end]).unwrap(),
        )
    }
    let fresh = db.open_reader("one", None)?;
    let (raw, header) = split(&fresh);
    assert_eq!(raw, "\u{feff}original\r\n第二条\n".as_bytes());
    assert_eq!(header["logs"][0][1], "\u{feff}original\r\n".len());
    assert_eq!(header["logs"][1][0]["slot"], "worker");
    run(
        &db,
        json!({"op":"bookmark","id":"one","bookmark":{"slot":"worker"}}),
    )?;
    let cached = db.open_reader("one", Some(manifest))?;
    let (raw, header) = split(&cached);
    assert!(raw.is_empty());
    assert_eq!(header["unchanged"], true);
    assert_eq!(header["summary"]["bookmark"]["slot"], "worker");
    assert_eq!(
        db.open_reader("one", Some(json!([])))?,
        db.open_reader("one", None)?
    );
    assert!(db.open_reader("removed", None)?.is_empty());
    Ok(())
}

#[test]
fn analysis_history_migrates_persists_and_cascades_independently_of_bookmarks() -> Result<()> {
    let tmp = tempdir()?;
    let directory = tmp.path().to_path_buf();
    let db = Library::new(directory.clone());
    run(&db, imported())?;
    drop(db);
    let old = Connection::open(directory.join("library.sqlite3"))?;
    old.execute_batch("DROP TABLE analysis_chats; PRAGMA user_version=1;")?;
    drop(old);
    let db = Library::new(directory.clone());
    let read = json!({"op":"readAnalysisChat","id":"one"});
    let save = json!({"op":"saveAnalysisChat","id":"one","revision":0,"data":{"threads":[{"draft":"第 2 轮"}]}});
    assert_eq!(run(&db, read.clone())?, Value::Null);
    assert_eq!(run(&db, save.clone())?, 1);
    assert!(run(&db, save.clone()).is_err());
    assert_eq!(
        run(&db, json!({"op":"open","id":"one"}))?["summary"]["revision"],
        1
    );
    drop(db);
    let db = Library::new(directory);
    assert_eq!(run(&db, read.clone())?["data"], save["data"]);
    run(&db, json!({"op":"delete","id":"one"}))?;
    assert_eq!(run(&db, read)?, Value::Null);
    assert_eq!(run(&db, save)?, Value::Null);
    Ok(())
}

#[test]
fn a_stale_import_cannot_overwrite_a_rename_or_bookmark() -> Result<()> {
    let tmp = tempdir()?;
    let db = Library::new(tmp.path().to_path_buf());
    assert_eq!(run(&db, json!({"op":"list"}))?, json!([]));
    assert_eq!(run(&db, imported())?, true);
    let revision = json!([{"id":"one","revision":1}]);
    run(&db, json!({"op":"rename","id":"one","title":"工作记录"}))?;
    run(
        &db,
        json!({"op":"bookmark","id":"one","bookmark":{"slot":"","position":{"turn":5}}}),
    )?;
    let stale = json!({"op":"commit","identity":"dsh:sample","expected":revision,"summary":null,"logs":null});
    assert_eq!(run(&db, stale)?, false);
    drop(db);
    let reopened = Library::new(tmp.path().to_path_buf());
    let item = run(&reopened, json!({"op":"open","id":"one"}))?;
    assert_eq!(item["summary"]["customTitle"], "工作记录");
    assert_eq!(item["summary"]["bookmark"]["position"]["turn"], 5);
    assert_eq!(item["record"]["logs"][0]["text"], "\u{feff}original\r\n");
    Ok(())
}

#[test]
fn a_failed_write_rolls_back_and_delete_removes_the_entire_conversation() -> Result<()> {
    let tmp = tempdir()?;
    let db = Library::new(tmp.path().to_path_buf());
    run(&db, imported())?;
    let bad = json!({"op":"commit","identity":"dsh:sample","expected":[{"id":"one","revision":1}],
        "summary":{"id":"one","identity":"dsh:sample","revision":2,"title":"incorrect"},"logs":[]});
    assert!(run(&db, bad).is_err());
    let item = run(&db, json!({"op":"open","id":"one"}))?;
    assert_eq!(item["summary"]["revision"], 1);
    assert_eq!(item["record"]["logs"][0]["text"], "\u{feff}original\r\n");
    run(&db, json!({"op":"delete","id":"one"}))?;
    assert_eq!(run(&db, json!({"op":"body","id":"one"}))?, Value::Null);
    assert_eq!(
        run(&db, json!({"op":"family","identity":"dsh:sample"}))?,
        json!([])
    );
    assert_eq!(
        run(
            &db,
            json!({"op":"bookmark","id":"one","bookmark":{"turn":5}})
        )?,
        false
    );
    Ok(())
}
