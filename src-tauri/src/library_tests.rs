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

#[test]
fn binary_reader_preserves_log_bytes_and_refreshes_bookmarks_without_resending_logs() -> Result<()> {
    let tmp = tempdir()?;
    let db = Library::new(tmp.path().to_owned());
    let mut item=imported();
    let manifest=json!([{"slot":"","hash":"A"},{"slot":"worker","hash":"B"}]);
    item["summary"]["manifest"]=manifest.clone();
    item["logs"].as_array_mut().unwrap().push(json!({"slot":"worker","name":"子会话","text":"第二条\n"}));
    run(&db,item)?;
    fn split(bytes:&[u8])->(&[u8],Value){
        let end=bytes.len()-4;
        let size=u32::from_le_bytes(bytes[end..].try_into().unwrap()) as usize;
        (&bytes[..end-size],serde_json::from_slice(&bytes[end-size..end]).unwrap())
    }
    let fresh=db.open_reader("one",None)?;
    let (raw,header)=split(&fresh);
    assert_eq!(raw,"\u{feff}original\r\n第二条\n".as_bytes());
    assert_eq!(header["logs"][0][1],"\u{feff}original\r\n".len());
    assert_eq!(header["logs"][1][0]["slot"],"worker");
    run(&db,json!({"op":"bookmark","id":"one","bookmark":{"slot":"worker"}}))?;
    let cached=db.open_reader("one",Some(manifest))?;
    let (raw,header)=split(&cached);
    assert!(raw.is_empty());
    assert_eq!(header["unchanged"],true);
    assert_eq!(header["summary"]["bookmark"]["slot"],"worker");
    assert_eq!(db.open_reader("one",Some(json!([])))?,db.open_reader("one",None)?);
    assert!(db.open_reader("removed",None)?.is_empty());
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
    assert_eq!(run(&db, json!({"op":"open","id":"one"}))?["summary"]["revision"], 1);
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
