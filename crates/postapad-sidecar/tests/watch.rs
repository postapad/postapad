//! The watcher wired into a live sidecar: external edits arrive as `evt` frames with cause 0,
//! the sidecar's own writes do not echo, and the status frame reports the watcher.

use std::fs;
use std::io::{BufRead, BufReader, PipeWriter, Write, pipe};
use std::sync::mpsc::{self, Receiver};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use postapad_sidecar::{ServeConfig, VaultEngine, serve};
use postapad_vault::folder::{FolderVault, OpenOptions};
use postapad_vault::watch::WatchConfig;
use serde_json::{Value, json};

const PATIENCE: Duration = Duration::from_secs(20);

fn id(n: u32) -> String {
    format!("01JFD3Q8ZK7W2N5V9XGMRT{n:04}")
}

fn note(n: u32, title: &str) -> String {
    format!("---\nid: {}\ntitle: {title}\n---\nbody", id(n))
}

struct Live {
    input: PipeWriter,
    frames: Receiver<Value>,
    join: JoinHandle<std::io::Result<()>>,
}

fn start(root: &std::path::Path) -> Live {
    let vault = FolderVault::open(root, OpenOptions::default()).expect("open");
    let (in_r, mut input) = pipe().unwrap();
    let (out_r, out_w) = pipe().unwrap();
    let cfg = ServeConfig {
        watch: Some(root.to_path_buf()),
        watch_config: WatchConfig {
            quiet: Duration::from_millis(60),
            ..WatchConfig::default()
        },
        ..ServeConfig::default()
    };
    let join = thread::spawn(move || {
        serve(
            BufReader::new(in_r),
            out_w,
            Box::new(VaultEngine::new(vault)),
            cfg,
        )
    });
    let (tx, frames) = mpsc::channel();
    thread::spawn(move || {
        for l in BufReader::new(out_r).lines() {
            if tx
                .send(serde_json::from_str::<Value>(&l.unwrap()).unwrap())
                .is_err()
            {
                break;
            }
        }
    });
    let hello = json!({"id":1,"conn":0,"method":"$hello","params":{"client":"t","accept":{"min":1,"max":1}}});
    let open = json!({"id":2,"conn":0,"method":"$open","params":{"conn":1}});
    writeln!(input, "{hello}").unwrap();
    writeln!(input, "{open}").unwrap();
    Live {
        input,
        frames,
        join,
    }
}

impl Live {
    fn next(&self) -> Value {
        self.frames.recv_timeout(PATIENCE).expect("no frame")
    }

    /// Reads frames until one matches, returning every frame seen up to and including it.
    fn until(&self, pred: impl Fn(&Value) -> bool) -> Vec<Value> {
        let mut seen = Vec::new();
        loop {
            let f = self.next();
            let done = pred(&f);
            seen.push(f);
            if done {
                return seen;
            }
        }
    }

    fn stop(self) {
        drop(self.input);
        self.join.join().unwrap().unwrap();
    }
}

fn evt(f: &Value, cause: u64, change: &str, who: &str) -> bool {
    f["t"] == "evt"
        && f["cause"] == cause
        && f["event"]["kind"] == "note"
        && f["event"]["change"] == change
        && f["event"]["id"] == who
}

#[test]
fn external_changes_become_cause_zero_events_and_own_writes_do_not_echo() {
    let dir = std::env::temp_dir().join(format!("postapad-sidecar-watch-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let root = fs::canonicalize(&dir).unwrap();
    let live = start(&root);

    let seen = live.until(|f| f["t"] == "res" && f["id"] == 2);
    assert!(
        seen.iter()
            .any(|f| *f == json!({"t":"status","vault":"ok","watcher":"ok"}))
    );

    // Our own write: cause 1 only.
    let own = json!({"id":10,"conn":1,"method":"create","params":{"text": note(1, "Own")}});
    writeln!(&live.input, "{own}").unwrap();
    let seen = live.until(|f| f["t"] == "res" && f["id"] == 10);
    assert!(seen.iter().any(|f| f["t"] == "evt" && f["cause"] == 1));

    // An external note in a Korean folder, then one more as a sentinel.
    fs::create_dir(root.join("메모")).unwrap();
    fs::write(root.join("메모").join("회의.md"), note(2, "회의")).unwrap();
    let seen = live.until(|f| evt(f, 0, "created", &id(2)));
    assert!(
        !seen
            .iter()
            .any(|f| f["event"]["id"] == id(1) && f["cause"] == 0),
        "echo of our own write: {seen:?}"
    );

    fs::write(root.join("메모").join("회의.md"), note(2, "회의 수정")).unwrap();
    live.until(|f| evt(f, 0, "updated", &id(2)));

    fs::remove_file(root.join("메모").join("회의.md")).unwrap();
    live.until(|f| evt(f, 0, "purged", &id(2)));

    live.stop();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn shutdown_stops_the_watcher() {
    let dir = std::env::temp_dir().join(format!("postapad-sidecar-stop-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let root = fs::canonicalize(&dir).unwrap();
    let live = start(&root);
    live.until(|f| f["t"] == "res" && f["id"] == 2);
    live.stop(); // would hang if the watcher thread kept the writer queue open
    let _ = fs::remove_dir_all(&root);
}
