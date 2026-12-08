//! The vault adapter against a stub vault: JSON shapes, events with causes, progress, errors.

use std::io::{BufRead, BufReader, Write, pipe};
use std::sync::mpsc;
use std::thread;

use postapad_sidecar::{ServeConfig, VaultEngine, serve};
use postapad_vault::api::*;
use serde_json::{Value, json};

struct Stub;

fn nope<T>() -> VResult<T> {
    Err(VaultError::new(ErrorCode::Unsupported, "stub"))
}

fn summary(id: &str, rev: &str) -> NoteSummary {
    NoteSummary {
        id: id.into(),
        rev: rev.into(),
        group: String::new(),
        path: format!("{id}.md"),
        size: 1,
        modified_at: 5,
        trashed_at: None,
        frontmatter: "valid",
        metadata: json!({}),
        text_id: Some(id.into()),
        read_only: None,
        title: None,
    }
}

struct StubSnap;
impl VaultSnapshot for StubSnap {
    fn verify(
        &self,
        cancel: &CancelFlag,
        progress: &mut dyn FnMut(u64, u64),
    ) -> VResult<VerifyReport> {
        progress(1, 2);
        let _ = cancel; // end of input cancels running reads, so the stub finishes without looking
        Ok(VerifyReport {
            checked: 2,
            problems: vec![],
            changed_during_check: false,
        })
    }
    fn search_candidates(&self, _text: &str, _cancel: &CancelFlag) -> VResult<Option<Vec<String>>> {
        Ok(None)
    }
}

#[allow(clippy::too_many_arguments)]
impl Vault for Stub {
    fn info(&self) -> &VaultInfo {
        static INFO: std::sync::OnceLock<VaultInfo> = std::sync::OnceLock::new();
        INFO.get_or_init(|| VaultInfo {
            id: "VID".into(),
            name: "Stub".into(),
            read_only: false,
            capabilities: Capabilities {
                kind: "folder",
                persistent: true,
                folders: true,
                file_names: true,
                blobs: true,
                external_changes: true,
                vault_files: true,
                revisions: true,
                text_search: false,
                foreign_files: true,
                revision_authors: true,
                revision_before_ai: true,
                ledger: false,
                ledger_read: false,
            },
            limits: Limits::standard(),
        })
    }
    fn list(&mut self, _s: ListScope) -> VResult<Vec<NoteSummary>> {
        Ok(vec![summary("A", "r1")])
    }
    fn read(&mut self, _id: &str) -> VResult<NoteRecord> {
        nope()
    }
    fn read_many(&mut self, _ids: &[String]) -> VResult<Vec<Option<NoteRecord>>> {
        nope()
    }
    fn create(&mut self, ev: &mut Events, _text: &str, _group: &str) -> VResult<NoteSummary> {
        ev.push(WireEvent::Note {
            change: NoteChange::Created,
            id: "A".into(),
            rev: Some("r1".into()),
        });
        ev.push_external(WireEvent::Reset);
        Ok(summary("A", "r1"))
    }
    fn create_many(
        &mut self,
        ev: &mut Events,
        items: &[CreateItem],
        _chunk: usize,
        progress: &mut dyn FnMut(usize, usize, &mut Events),
    ) -> VResult<Vec<Result<NoteSummary, VaultError>>> {
        let mut out = Vec::new();
        for (i, _) in items.iter().enumerate() {
            ev.push(WireEvent::Note {
                change: NoteChange::Created,
                id: format!("N{i}"),
                rev: None,
            });
            progress(i + 1, items.len(), ev);
            out.push(if i == 1 {
                Err(VaultError::new(ErrorCode::AlreadyExists, "dup"))
            } else {
                Ok(summary("A", "r"))
            });
        }
        Ok(out)
    }
    fn write(
        &mut self,
        ev: &mut Events,
        id: &str,
        _t: &str,
        expected: &Rev,
    ) -> VResult<NoteSummary> {
        if expected == "stale" {
            ev.push(WireEvent::Note {
                change: NoteChange::Updated,
                id: id.into(),
                rev: Some("r9".into()),
            });
            return Err(VaultError::conflict(Some("r9".into())).with_detail(Detail::Locked));
        }
        Ok(summary(id, "r2"))
    }
    fn move_note(
        &mut self,
        _e: &mut Events,
        _i: &str,
        _g: &str,
        _x: Option<&Rev>,
    ) -> VResult<NoteSummary> {
        nope()
    }
    fn trash(&mut self, _e: &mut Events, _i: &str, _x: Option<&Rev>) -> VResult<NoteSummary> {
        nope()
    }
    fn restore(&mut self, _e: &mut Events, _i: &str, _x: Option<&Rev>) -> VResult<NoteSummary> {
        nope()
    }
    fn purge(&mut self, _e: &mut Events, _i: &str, _x: Option<&Rev>) -> VResult<()> {
        Ok(())
    }
    fn list_groups(&mut self) -> VResult<Vec<String>> {
        Ok(vec!["a".into()])
    }
    fn create_group(&mut self, _e: &mut Events, _p: &str) -> VResult<()> {
        nope()
    }
    fn rename_group(&mut self, _e: &mut Events, _f: &str, _t: &str) -> VResult<()> {
        nope()
    }
    fn delete_group(&mut self, _e: &mut Events, _p: &str) -> VResult<()> {
        nope()
    }
    fn trash_group(&mut self, _e: &mut Events, _p: &str) -> VResult<GroupTrashResult> {
        nope()
    }
    fn put_blob(
        &mut self,
        _e: &mut Events,
        _n: &str,
        _name: &str,
        bytes: &[u8],
        _t: &str,
    ) -> VResult<BlobInfo> {
        Ok(BlobInfo {
            name: "b".into(),
            size: bytes.len() as u64,
            media_type: String::new(),
            modified_at: 1,
            trashed_at: None,
        })
    }
    fn get_blob(&mut self, _n: &str, _name: &str) -> VResult<Vec<u8>> {
        Ok(vec![0x89, 0x50, 0x4e, 0x47])
    }
    fn list_blobs(&mut self, _n: &str, _t: bool) -> VResult<Vec<BlobInfo>> {
        nope()
    }
    fn list_all_blobs(&mut self, _t: bool) -> VResult<Vec<(String, BlobInfo)>> {
        nope()
    }
    fn trash_blob(&mut self, _e: &mut Events, _n: &str, _name: &str) -> VResult<BlobInfo> {
        nope()
    }
    fn restore_blob(&mut self, _e: &mut Events, _n: &str, _name: &str) -> VResult<BlobInfo> {
        nope()
    }
    fn read_vault_file(&mut self, _n: &str) -> VResult<VaultFileRecord> {
        nope()
    }
    fn write_vault_file(
        &mut self,
        _e: &mut Events,
        _n: &str,
        _t: &str,
        _x: Option<&Rev>,
    ) -> VResult<VaultFileRecord> {
        nope()
    }
    fn list_vault_files(&mut self, _d: &str) -> VResult<Vec<VaultFileRecord>> {
        nope()
    }
    fn trash_vault_file(
        &mut self,
        _e: &mut Events,
        _n: &str,
        _x: &Rev,
    ) -> VResult<VaultFileRecord> {
        nope()
    }
    fn list_revisions(&mut self, _n: &str) -> VResult<RevisionHistory> {
        nope()
    }
    fn read_revision(&mut self, _n: &str, _r: &str) -> VResult<RevisionRecord> {
        nope()
    }
    fn save_revision(
        &mut self,
        _e: &mut Events,
        _n: &str,
        _r: SaveReason,
        p: Option<&RetentionPolicy>,
        _a: &[RevisionAuthor],
    ) -> VResult<SaveRevisionResult> {
        assert_eq!(
            p.map(|p| (p.keep_all_days, p.daily_days, p.cap)),
            Some((7, 30, 50))
        );
        nope()
    }
    fn restore_revision(
        &mut self,
        _e: &mut Events,
        _n: &str,
        _r: &str,
        _x: &Rev,
        _p: Option<&RetentionPolicy>,
        _a: &[RevisionAuthor],
    ) -> VResult<RestoreRevisionResult> {
        nope()
    }
    fn list_foreign(&mut self, _c: &CancelFlag) -> VResult<Vec<ForeignFile>> {
        Ok(vec![])
    }
    fn read_foreign(&mut self, _p: &str) -> VResult<ForeignRecord> {
        nope()
    }
    fn adopt_foreign(
        &mut self,
        _e: &mut Events,
        _p: &str,
        _t: &str,
        _x: &Rev,
    ) -> VResult<NoteSummary> {
        nope()
    }
    fn locate(&mut self, id: &str) -> VResult<(String, bool)> {
        Ok((format!("{id}.md"), false))
    }
    fn resolve(&mut self, _p: &str) -> VResult<Option<String>> {
        Ok(None)
    }
    fn reconcile(&mut self, _e: &mut Events, _s: ReconcileScope) -> VResult<()> {
        Ok(())
    }
    fn snapshot(&self) -> Box<dyn VaultSnapshot> {
        Box::new(StubSnap)
    }
}

/// Sends the lines, closes stdin, and returns every frame written.
fn run(lines: &[Value]) -> Vec<Value> {
    let (in_r, mut in_w) = pipe().unwrap();
    let (out_r, out_w) = pipe().unwrap();
    let t = thread::spawn(move || {
        serve(
            BufReader::new(in_r),
            out_w,
            Box::new(VaultEngine::new(Stub)),
            ServeConfig::default(),
        )
    });
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for l in BufReader::new(out_r).lines() {
            tx.send(serde_json::from_str::<Value>(&l.unwrap()).unwrap())
                .unwrap();
        }
    });
    let hello = json!({"id":1,"conn":0,"method":"$hello","params":{"client":"t","accept":{"min":1,"max":1}}});
    let open = json!({"id":2,"conn":0,"method":"$open","params":{"conn":1}});
    for l in std::iter::once(&hello)
        .chain(std::iter::once(&open))
        .chain(lines)
    {
        writeln!(in_w, "{l}").unwrap();
    }
    drop(in_w);
    t.join().unwrap().unwrap();
    let mut all: Vec<Value> = rx.iter().collect();
    all.drain(..3); // hello res, status, open res
    all
}

fn req(id: u64, method: &str, params: &Value) -> Value {
    json!({"id": id, "conn": 1, "method": method, "params": params})
}

#[test]
fn hello_comes_from_the_vault_info() {
    let (in_r, mut in_w) = pipe().unwrap();
    let (out_r, out_w) = pipe().unwrap();
    writeln!(in_w, r#"{{"id":1,"conn":0,"method":"$hello","params":{{"client":"t","accept":{{"min":1,"max":1}}}}}}"#).unwrap();
    drop(in_w);
    serve(
        BufReader::new(in_r),
        out_w,
        Box::new(VaultEngine::new(Stub)),
        ServeConfig::default(),
    )
    .unwrap();
    let lines: Vec<Value> = BufReader::new(out_r)
        .lines()
        .map(|l| serde_json::from_str(&l.unwrap()).unwrap())
        .collect();
    assert_eq!(
        lines[0]["result"]["vault"],
        json!({"id":"VID","name":"Stub","readOnly":false})
    );
    assert_eq!(lines[0]["result"]["capabilities"]["foreignFiles"], true);
    assert_eq!(lines[0]["result"]["limits"]["maxReadMany"], 1000);
    // The stub runs without a folder watcher, so the status says external changes are not detected.
    assert_eq!(lines[1], json!({"t":"status","vault":"ok","watcher":"off"}));
}

#[test]
fn results_events_and_causes() {
    let out = run(&[
        req(10, "create", &json!({"text":"x"})),
        req(11, "list", &json!({})),
        req(12, "getBlob", &json!({"noteId":"A","name":"n"})),
    ]);
    assert_eq!(
        out[0],
        json!({"t":"evt","cause":1,"event":{"kind":"note","change":"created","id":"A","rev":"r1"}})
    );
    assert_eq!(
        out[1],
        json!({"t":"evt","cause":0,"event":{"kind":"reset"}})
    );
    assert_eq!(out[2]["id"], 10);
    assert_eq!(out[2]["result"]["rev"], "r1");
    assert_eq!(out[3]["result"][0]["id"], "A");
    assert_eq!(out[4]["result"], json!({"bytes":"iVBORw=="}));
}

#[test]
fn errors_keep_code_rev_and_detail_and_events_come_first() {
    let out = run(&[req(
        10,
        "write",
        &json!({"id":"A","text":"t","expectedRev":"stale"}),
    )]);
    assert_eq!(out[0]["t"], "evt");
    assert_eq!(
        out[1],
        json!({"t":"res","id":10,"conn":1,"ok":false,
            "error":{"code":"conflict","message":"The stored state differs from the expected revision.","currentRev":"r9","detail":"locked"}})
    );
}

#[test]
fn create_many_interleaves_events_and_progress_and_wraps_item_errors() {
    let out = run(&[req(
        10,
        "createMany",
        &json!({"items":[{"text":"a"},{"text":"b"}]}),
    )]);
    let kinds: Vec<&str> = out.iter().map(|v| v["t"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["evt", "progress", "evt", "progress", "res"]);
    assert_eq!(out[4]["result"][0]["ok"], true);
    assert_eq!(
        out[4]["result"][1],
        json!({"ok":false,"error":{"code":"already-exists","message":"dup"}})
    );
}

#[test]
fn bad_base64_and_bad_retention_are_bad_params() {
    let out = run(&[
        req(
            10,
            "putBlob",
            &json!({"noteId":"A","name":"n","bytes":"not base64!"}),
        ),
        req(
            11,
            "saveRevision",
            &json!({"noteId":"A","retention":{"keepAllDays":7}}),
        ),
        req(
            12,
            "putBlob",
            &json!({"noteId":"A","name":"n","bytes":"iVBORw=="}),
        ),
    ]);
    assert_eq!(out[0]["error"]["code"], "bad-params");
    assert_eq!(out[1]["error"]["code"], "bad-params");
    assert_eq!(out[2]["result"]["size"], 4);
}

#[test]
fn snapshot_methods_and_host_methods_work() {
    let out = run(&[
        req(10, "verify", &json!({})),
        req(11, "searchCandidates", &json!({"text":"x"})),
        json!({"id":12,"conn":0,"method":"$locate","params":{"id":"A"}}),
        req(13, "purge", &json!({"id":"A"})),
    ]);
    let by_id = |id: u64| {
        out.iter()
            .find(|v| v["t"] == "res" && v["id"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(
        by_id(10)["result"],
        json!({"checked":2,"problems":[],"changedDuringCheck":false})
    );
    assert!(out.iter().any(|v| v["t"] == "progress" && v["id"] == 10));
    assert_eq!(by_id(11)["result"], json!({"ids":null}));
    assert_eq!(by_id(12)["result"], json!({"path":"A.md","trashed":false}));
    assert_eq!(by_id(13)["result"], Value::Null);
}
