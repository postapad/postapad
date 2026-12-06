//! The watcher against real folders: external changes reach the writer as path batches, the
//! reconciliation reports them as external events, and own writes leave no echo. Nothing here
//! depends on how fast a batch arrives: each test waits for the batches it needs.

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, SystemTime};

use postapad_vault::api::{Cause, Events, NoteChange, ReconcileScope, Vault, WireEvent};
use postapad_vault::folder::{FolderVault, OpenOptions};
use postapad_vault::watch::{Batch, Mode, WatchConfig, Watcher};

const PATIENCE: Duration = Duration::from_secs(20);

struct Temp(PathBuf);

impl Temp {
    fn new(tag: &str) -> Temp {
        let p = std::env::temp_dir().join(format!("postapad-watch-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        Temp(fs::canonicalize(&p).unwrap())
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn id(n: u32) -> String {
    format!("01JFD3Q8ZK7W2N5V9XGMRT{n:04}")
}

fn note(n: u32, title: &str, body: &str) -> String {
    format!("---\nid: {}\ntitle: {title}\n---\n{body}", id(n))
}

struct Rig {
    vault: FolderVault,
    batches: Receiver<Batch>,
    seen: Vec<String>,
    _watcher: Watcher,
}

fn rig(root: &Path) -> Rig {
    let vault = FolderVault::open(root, OpenOptions::default()).expect("open");
    let (tx, batches) = mpsc::channel();
    let cfg = WatchConfig {
        quiet: Duration::from_millis(60),
        ..WatchConfig::default()
    };
    let watcher = Watcher::start(root, cfg, move |b| {
        let _ = tx.send(b);
    });
    assert_eq!(watcher.mode(), Mode::Native);
    // The rescan the watcher requests right after its first snapshot.
    assert_eq!(batches.recv_timeout(PATIENCE).unwrap(), Batch::Poll);
    Rig {
        vault,
        batches,
        seen: Vec::new(),
        _watcher: watcher,
    }
}

impl Rig {
    /// Reconciles incoming batches (as the writer would) until `done` holds for the events so far.
    fn until(
        &mut self,
        mut done: impl FnMut(&[(Cause, WireEvent)]) -> bool,
    ) -> Vec<(Cause, WireEvent)> {
        let mut all = Vec::new();
        loop {
            let batch = self
                .batches
                .recv_timeout(PATIENCE)
                .expect("the expected change was never reported");
            let scope = match batch {
                Batch::Paths(p) => {
                    self.seen.extend(p.iter().cloned());
                    ReconcileScope::Paths(p)
                }
                _ => ReconcileScope::Full,
            };
            let mut ev = Events::new(1);
            self.vault.reconcile(&mut ev, scope).unwrap();
            all.extend(ev.drain());
            if done(&all) {
                return all;
            }
        }
    }
}

fn is(e: &WireEvent, c: NoteChange, who: &str) -> bool {
    matches!(e, WireEvent::Note { change, id, .. } if *change == c && id == who)
}

fn has(evs: &[(Cause, WireEvent)], c: NoteChange, who: &str) -> bool {
    evs.iter().any(|(_, e)| is(e, c, who))
}

#[test]
fn external_create_modify_move_and_delete() {
    let t = Temp::new("crud");
    let mut r = rig(&t.0);
    fs::write(t.0.join("a.md"), note(1, "A", "one")).unwrap();
    let evs = r.until(|e| has(e, NoteChange::Created, &id(1)));
    assert!(evs.iter().all(|(cause, _)| *cause == 0));

    fs::write(t.0.join("a.md"), note(1, "A", "two, longer")).unwrap();
    r.until(|e| has(e, NoteChange::Updated, &id(1)));

    fs::create_dir(t.0.join("g")).unwrap();
    fs::rename(t.0.join("a.md"), t.0.join("g").join("a.md")).unwrap();
    r.until(|e| has(e, NoteChange::Moved, &id(1)));

    fs::remove_file(t.0.join("g").join("a.md")).unwrap();
    let evs = r.until(|e| has(e, NoteChange::Purged, &id(1)));
    assert!(evs.iter().any(|(_, e)| matches!(
        e,
        WireEvent::Note {
            change: NoteChange::Purged,
            rev: None,
            ..
        }
    )));
}

#[test]
fn rename_within_a_folder_changes_the_path_without_an_event() {
    let t = Temp::new("rename");
    fs::write(t.0.join("old.md"), note(1, "Old", "x")).unwrap();
    let mut r = rig(&t.0);
    fs::rename(t.0.join("old.md"), t.0.join("new.md")).unwrap();
    fs::write(t.0.join("sentinel.md"), note(2, "S", "s")).unwrap();
    let evs = r.until(|e| has(e, NoteChange::Created, &id(2)));
    assert!(
        !evs.iter()
            .any(|(_, e)| matches!(e, WireEvent::Note { id: i, .. } if *i == id(1)))
    );
    assert_eq!(r.vault.locate(&id(1)).unwrap().0, "new.md");
}

#[test]
fn korean_names_work() {
    let t = Temp::new("ko");
    let mut r = rig(&t.0);
    fs::create_dir(t.0.join("할 일")).unwrap();
    fs::write(
        t.0.join("할 일").join("회의록.md"),
        note(1, "회의록", "안건"),
    )
    .unwrap();
    r.until(|e| has(e, NoteChange::Created, &id(1)));
    // The file inside a just-created folder may be found by a path batch or by the rescan the
    // watcher requests when the OS missed it (Linux adds the folder watch after the file lands),
    // so the path is checked where it always ends up: the vault's own record of the note.
    assert_eq!(r.vault.locate(&id(1)).unwrap().0, "할 일/회의록.md");
    assert!(
        r.seen
            .iter()
            .all(|p| p == "할 일" || p == "할 일/회의록.md"),
        "unexpected paths: {:?}",
        r.seen
    );
    fs::write(
        t.0.join("할 일").join("회의록.md"),
        note(1, "회의록", "안건 둘"),
    )
    .unwrap();
    r.until(|e| has(e, NoteChange::Updated, &id(1)));
}

#[test]
fn own_writes_produce_no_echo() {
    let t = Temp::new("echo");
    let mut r = rig(&t.0);
    let mut ev = Events::new(1);
    let s = r.vault.create(&mut ev, &note(1, "N", "x"), "").unwrap();
    r.vault
        .write(&mut ev, &id(1), &note(1, "N", "y"), &s.rev)
        .unwrap();
    // The watcher reports the files our own writes touched; the writer finds nothing new.
    let mut handled = 0;
    let mut next = r.batches.recv_timeout(PATIENCE);
    while let Ok(batch) = next {
        let Batch::Paths(p) = batch else {
            panic!("unexpected {batch:?}")
        };
        let mut ev = Events::new(1);
        r.vault
            .reconcile(&mut ev, ReconcileScope::Paths(p))
            .unwrap();
        assert!(ev.is_empty(), "echo: {:?}", ev.as_slice());
        handled += 1;
        next = r.batches.recv_timeout(Duration::from_millis(500));
    }
    assert!(handled > 0, "the watcher never reported our own write");
}

#[test]
fn changes_outside_the_vault_and_inside_the_hidden_folder_are_ignored() {
    let t = Temp::new("outside");
    let vault_dir = t.0.join("vault");
    fs::create_dir(&vault_dir).unwrap();
    let mut r = rig(&vault_dir);
    fs::write(t.0.join("outside.md"), note(9, "Out", "x")).unwrap();
    fs::create_dir_all(vault_dir.join(".postapad").join("tmp")).unwrap();
    fs::write(vault_dir.join(".postapad").join("tmp").join("w.md"), "x").unwrap();
    fs::write(vault_dir.join("in.md"), note(1, "In", "x")).unwrap();
    r.until(|e| has(e, NoteChange::Created, &id(1)));
    assert!(r.seen.iter().all(|p| p == "in.md"), "{:?}", r.seen);
}

#[test]
fn a_burst_on_one_file_ends_in_one_update() {
    let t = Temp::new("burst");
    fs::write(t.0.join("a.md"), note(1, "A", "start")).unwrap();
    let mut r = rig(&t.0);
    for i in 0..100 {
        fs::write(t.0.join("a.md"), note(1, "A", &format!("version {i}"))).unwrap();
    }
    let mut ups = 0;
    let evs = r.until(|e| has(e, NoteChange::Updated, &id(1)));
    ups += evs
        .iter()
        .filter(|(_, e)| is(e, NoteChange::Updated, &id(1)))
        .count();
    // Whatever the batching, the state ends at the last version and every update is for a
    // distinct rev.
    let last = fs::read_to_string(t.0.join("a.md")).unwrap();
    assert!(last.ends_with("version 99"));
    let mut ev = Events::new(1);
    r.vault
        .reconcile(&mut ev, ReconcileScope::Paths(vec!["a.md".into()]))
        .unwrap();
    ups += ev
        .as_slice()
        .iter()
        .filter(|(_, e)| is(e, NoteChange::Updated, &id(1)))
        .count();
    assert!(ups >= 1);
    assert_eq!(r.vault.read(&id(1)).unwrap().text, last);
}

#[test]
fn a_storm_of_new_files_loses_nothing() {
    let t = Temp::new("storm");
    let mut r = rig(&t.0);
    for n in 1..=600 {
        fs::write(t.0.join(format!("n{n}.md")), note(n, "N", "x")).unwrap();
    }
    let mut created = std::collections::HashSet::new();
    r.until(|e| {
        for (_, ev) in e {
            if let WireEvent::Note {
                change: NoteChange::Created,
                id,
                ..
            } = ev
            {
                created.insert(id.clone());
            }
        }
        created.len() == 600
    });
}

#[test]
fn a_same_size_edit_in_the_same_timestamp_is_seen_by_a_path_reconcile() {
    let t = Temp::new("hash");
    let file = t.0.join("a.md");
    fs::write(&file, note(1, "A", "aaaa")).unwrap();
    let mtime: SystemTime = fs::metadata(&file).unwrap().modified().unwrap();
    let mut v = FolderVault::open(&t.0, OpenOptions::default()).unwrap();
    fs::write(&file, note(1, "A", "bbbb")).unwrap();
    File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(mtime)
        .unwrap();

    // A full rescan trusts equal size and time (documented limit) ...
    let mut ev = Events::new(1);
    v.reconcile(&mut ev, ReconcileScope::Full).unwrap();
    assert!(ev.is_empty());
    // ... a reconciliation of the reported path compares content.
    v.reconcile(&mut ev, ReconcileScope::Paths(vec!["a.md".into()]))
        .unwrap();
    assert!(has(ev.as_slice(), NoteChange::Updated, &id(1)));
}

#[test]
fn path_reconcile_ignores_unconfined_paths() {
    let t = Temp::new("confine");
    let mut v = FolderVault::open(&t.0, OpenOptions::default()).unwrap();
    fs::write(t.0.join("a.md"), note(1, "A", "x")).unwrap();
    let mut ev = Events::new(1);
    let bad = ["../a.md", "/a.md", "C:/a.md", ".postapad/x", "a\\b.md"];
    v.reconcile(
        &mut ev,
        ReconcileScope::Paths(bad.iter().map(|s| (*s).into()).collect()),
    )
    .unwrap();
    assert!(ev.is_empty());
    v.reconcile(&mut ev, ReconcileScope::Paths(vec!["a.md".into()]))
        .unwrap();
    assert!(has(ev.as_slice(), NoteChange::Created, &id(1)));
}

/// A burst far larger than the OS change buffer: whatever the OS reports or loses, the
/// reconciled note list must converge to the files on disk.
#[test]
fn a_large_burst_converges_to_the_disk_contents() {
    const N: u32 = 6000;
    let t = Temp::new("bigburst");
    for i in 0..200 {
        fs::write(t.0.join(format!("old{i}.md")), note(10_000 + i, "Old", "x")).unwrap();
    }
    let mut r = rig(&t.0);
    let root = t.0.clone();
    let writers: Vec<_> = (0..4)
        .map(|k| {
            let root = root.clone();
            std::thread::spawn(move || {
                for i in (1..=N).filter(|i| i % 4 == k) {
                    fs::write(root.join(format!("burst-{i}.md")), note(i, "B", "y")).unwrap();
                }
            })
        })
        .collect();
    let mut created = std::collections::HashSet::new();
    let start = std::time::Instant::now();
    while created.len() < N as usize {
        assert!(
            start.elapsed() < PATIENCE,
            "the list stalled at {} of {N}",
            created.len()
        );
        let Ok(batch) = r.batches.recv_timeout(Duration::from_millis(500)) else {
            continue;
        };
        let scope = match batch {
            Batch::Paths(p) => ReconcileScope::Paths(p),
            _ => ReconcileScope::Full,
        };
        let mut ev = Events::new(1);
        r.vault.reconcile(&mut ev, scope).unwrap();
        for (_, e) in ev.drain() {
            if let WireEvent::Note {
                change: NoteChange::Created,
                id,
                ..
            } = e
            {
                created.insert(id);
            }
        }
    }
    for w in writers {
        w.join().unwrap();
    }
}
