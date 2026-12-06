//! Runs the `postapad sidecar` binary: scripted sessions from `fixtures/sidecar/sessions`, exit codes,
//! an oversize frame and stdout/stderr hygiene.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_postapad");

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/sidecar")
}

/// A fresh empty parent folder; the vault goes in `<parent>/vault`.
fn temp_parent(tag: &str) -> PathBuf {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "postapad-sidecar-test-{}-{n}-{tag}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for e in fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let target = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &target);
        } else {
            fs::copy(e.path(), target).unwrap();
        }
    }
}

struct Proc {
    child: Child,
    stdin: Option<std::process::ChildStdin>,
    frames: Receiver<Value>,
    stderr: thread::JoinHandle<String>,
}

impl Proc {
    fn spawn(args: &[&str]) -> Self {
        let mut child = Command::new(BIN)
            .arg("sidecar")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let out = child.stdout.take().unwrap();
        let (tx, frames) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                let line = line.unwrap();
                // Everything on stdout must be a frame.
                let v: Value = serde_json::from_str(&line)
                    .unwrap_or_else(|_| panic!("stdout line is not JSON: {line}"));
                assert!(v["t"].is_string(), "stdout frame without a tag: {line}");
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        let mut err = child.stderr.take().unwrap();
        let stderr = thread::spawn(move || {
            let mut s = String::new();
            let _ = err.read_to_string(&mut s);
            s
        });
        Self {
            child,
            stdin,
            frames,
            stderr,
        }
    }

    fn send_line(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(line.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn next(&self) -> Value {
        self.frames
            .recv_timeout(Duration::from_secs(30))
            .expect("expected a frame")
    }

    /// Closes stdin and checks for a clean exit; returns stderr.
    fn close(mut self) -> String {
        drop(self.stdin.take());
        let status = self.child.wait().unwrap();
        assert_eq!(status.code(), Some(0), "exit code on end of input");
        assert!(
            self.frames.recv_timeout(Duration::from_secs(5)).is_err(),
            "unexpected frame after the last step"
        );
        self.stderr.join().unwrap()
    }
}

/// Pattern matching of section 13: `$any`, `$bind:<name>`, `$ref:<name>`.
fn matches(pattern: &Value, value: &Value, binds: &mut Vec<(String, Value)>) -> bool {
    match (pattern, value) {
        (Value::String(p), v) if p == "$any" => {
            let _ = v;
            true
        }
        (Value::String(p), v) if p.starts_with("$bind:") => {
            binds.push((p[6..].to_string(), v.clone()));
            true
        }
        (Value::String(p), v) if p.starts_with("$ref:") => {
            binds.iter().any(|(n, b)| n == &p[5..] && b == v)
        }
        (Value::Object(p), Value::Object(v)) => {
            p.len() == v.len()
                && p.iter()
                    .all(|(k, pv)| v.get(k).is_some_and(|vv| matches(pv, vv, binds)))
        }
        (Value::Array(p), Value::Array(v)) => {
            p.len() == v.len() && p.iter().zip(v).all(|(a, b)| matches(a, b, binds))
        }
        (p, v) => p == v,
    }
}

fn apply_fs(root: &Path, step: &Value) {
    if let Some(w) = step.get("write") {
        let path = root.join(w.as_str().unwrap());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, step["text"].as_str().unwrap()).unwrap();
    } else if let Some(r) = step.get("remove") {
        fs::remove_file(root.join(r.as_str().unwrap())).unwrap();
    } else if let Some(r) = step.get("rename") {
        fs::rename(
            root.join(r[0].as_str().unwrap()),
            root.join(r[1].as_str().unwrap()),
        )
        .unwrap();
    } else {
        panic!("unknown fs step {step}");
    }
}

fn run_session(name: &str) {
    let path = fixtures().join("sessions").join(format!("{name}.json"));
    let session: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let parent = temp_parent(name);
    let vault = parent.join("vault");
    let mut args = vec!["--vault".to_string(), vault.to_str().unwrap().to_string()];
    match session["vault"].as_str() {
        Some(seed) => copy_dir(&fixtures().join("vaults").join(seed), &vault),
        None => args.push("--create".into()),
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut p = Proc::spawn(&args);
    let mut binds = Vec::new();
    for (i, step) in session["steps"].as_array().unwrap().iter().enumerate() {
        if let Some(f) = step.get("send") {
            p.send_line(&f.to_string());
        } else if let Some(raw) = step.get("sendRaw") {
            p.send_line(raw.as_str().unwrap());
        } else if let Some(pattern) = step.get("expect") {
            let got = p.next();
            assert!(
                matches(pattern, &got, &mut binds),
                "{name} step {i}: expected {pattern}, got {got}"
            );
        } else if let Some(patterns) = step.get("expectAnyOrder") {
            let mut got: Vec<Value> = (0..patterns.as_array().unwrap().len())
                .map(|_| p.next())
                .collect();
            for pattern in patterns.as_array().unwrap() {
                let at = got.iter().position(|g| matches(pattern, g, &mut binds));
                assert!(
                    at.is_some(),
                    "{name} step {i}: no frame matches {pattern}; got {got:?}"
                );
                got.remove(at.unwrap());
            }
        } else if let Some(f) = step.get("fs") {
            apply_fs(&vault, f);
        } else {
            panic!("{name} step {i}: unknown step");
        }
    }
    let log = p.close();
    assert!(
        !log.contains(parent.to_str().unwrap()),
        "the log must not hold the vault path"
    );
    for line in log.lines() {
        let v: Value = serde_json::from_str(line)
            .unwrap_or_else(|_| panic!("stderr line is not JSON: {line}"));
        assert!(
            v["at"].is_u64()
                && v["level"].is_string()
                && v["msg"].is_string()
                && v["fields"].is_object()
        );
    }
    let _ = fs::remove_dir_all(parent);
}

#[test]
fn every_session_fixture_passes() {
    let mut names: Vec<String> = fs::read_dir(fixtures().join("sessions"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .map(|p| p.file_stem().unwrap().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert!(names.len() >= 4);
    for n in names {
        run_session(&n);
    }
}

#[test]
fn matcher_binds_and_refs() {
    let mut b = Vec::new();
    assert!(matches(
        &json!({"a":"$bind:x","b":[1,"$any"]}),
        &json!({"a":7,"b":[1,"z"]}),
        &mut b
    ));
    assert!(matches(&json!({"c":"$ref:x"}), &json!({"c":7}), &mut b));
    assert!(!matches(&json!({"c":"$ref:x"}), &json!({"c":8}), &mut b));
    assert!(!matches(&json!({"a":1}), &json!({"a":1,"extra":2}), &mut b));
}

#[test]
fn usage_and_vault_errors_use_the_documented_exit_codes() {
    let parent = temp_parent("exit");
    let run = |args: &[&str]| {
        let out = Command::new(BIN)
            .arg("sidecar")
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(out.stdout.is_empty(), "nothing but frames on stdout");
        out.status.code()
    };
    assert_eq!(run(&[]), Some(2));
    assert_eq!(run(&["--vault", "relative"]), Some(2));
    assert_eq!(
        run(&["--vault", parent.to_str().unwrap(), "--log", "loud"]),
        Some(2)
    );
    let missing = parent.join("missing");
    assert_eq!(run(&["--vault", missing.to_str().unwrap()]), Some(3));
    assert!(!missing.exists());
    let file = parent.join("file.txt");
    fs::write(&file, "x").unwrap();
    assert_eq!(run(&["--vault", file.to_str().unwrap()]), Some(3));
    let deep = parent.join("a").join("b");
    assert_eq!(
        run(&["--vault", deep.to_str().unwrap(), "--create"]),
        Some(3)
    );
    let _ = fs::remove_dir_all(parent);
}

#[test]
fn an_oversize_frame_is_answered_and_the_process_survives() {
    let parent = temp_parent("oversize");
    let vault = parent.join("vault");
    let mut p = Proc::spawn(&["--vault", vault.to_str().unwrap(), "--create"]);
    p.send_line(
        r#"{"id":1,"conn":0,"method":"$hello","params":{"client":"t","accept":{"min":1,"max":1}}}"#,
    );
    assert_eq!(p.next()["ok"], true);
    assert_eq!(p.next()["t"], "status");
    // 64 MiB of payload makes the frame one byte too long with its braces and newline.
    {
        let stdin = p.stdin.as_mut().unwrap();
        stdin
            .write_all(br#"{"id":2,"conn":0,"method":"$ping","params":{"pad":""#)
            .unwrap();
        let chunk = vec![b'x'; 1024 * 1024];
        for _ in 0..64 {
            stdin.write_all(&chunk).unwrap();
        }
        stdin.write_all(b"\"}}\n").unwrap();
        stdin.flush().unwrap();
    }
    let r = p.next();
    assert_eq!(
        (
            r["id"].clone(),
            r["conn"].clone(),
            r["error"]["code"].clone()
        ),
        (json!(2), Value::Null, json!("too-large"))
    );
    p.send_line(r#"{"id":3,"conn":0,"method":"$ping","params":{}}"#);
    let r = p.next();
    assert_eq!((r["id"].clone(), r["ok"].clone()), (json!(3), json!(true)));
    p.close();
    let _ = fs::remove_dir_all(parent);
}

#[test]
fn a_large_cold_open_reports_opening_progress_before_the_hello() {
    let parent = temp_parent("opening");
    let vault = parent.join("vault");
    fs::create_dir_all(&vault).unwrap();
    let total = 300u64;
    for n in 0..total {
        fs::write(
            vault.join(format!("n{n}.md")),
            format!("---\nid: 01JFD3Q8ZK7W2N5V9XGMRT{n:04}\ntitle: T{n}\n---\nbody"),
        )
        .unwrap();
    }
    let mut p = Proc::spawn(&["--vault", vault.to_str().unwrap()]);
    let mut seen = Vec::new();
    loop {
        let f = p.next();
        assert_eq!(f["t"], "opening", "only opening frames precede the hello");
        let (d, n) = (f["done"].as_u64().unwrap(), f["total"].as_u64().unwrap());
        seen.push((d, n));
        if d == n {
            break;
        }
    }
    assert!(seen.iter().all(|c| c.1 == total), "total is constant");
    assert!(seen.windows(2).all(|w| w[0].0 <= w[1].0));
    assert!(seen.len() >= 2 && seen[0].0 < total);
    p.send_line(&json!({"id":1,"conn":0,"method":"$hello","params":{"client":"t/1","accept":{"min":1,"max":1}}}).to_string());
    assert_eq!(p.next()["ok"], true);
    assert_eq!(p.next()["t"], "status");
    p.close();

    // A small vault opens silently: the first frame is the hello answer.
    let small = parent.join("small");
    fs::create_dir_all(&small).unwrap();
    let mut q = Proc::spawn(&["--vault", small.to_str().unwrap()]);
    q.send_line(&json!({"id":1,"conn":0,"method":"$hello","params":{"client":"t/1","accept":{"min":1,"max":1}}}).to_string());
    assert_eq!(q.next()["t"], "res");
    assert_eq!(q.next()["t"], "status");
    q.close();
    let _ = fs::remove_dir_all(parent);
}
