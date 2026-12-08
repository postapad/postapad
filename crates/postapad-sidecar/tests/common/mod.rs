//! In-process harness: a fake engine behind pipes.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Write, pipe};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use postapad_sidecar::engine::{CallCtx, Engine, HelloInfo, NullEngine, Snapshot};
use postapad_sidecar::log::{Level, Logger};
use postapad_sidecar::protocol::{Limits, WireError, WireEvent, code};
use postapad_sidecar::{Params, ServeConfig, serve};
use serde_json::{Value, json};

/// Test engine. `write` with text `block` waits for a release; every mutation emits one event.
pub struct FakeEngine {
    pub gate: Receiver<()>,
    pub limits: Limits,
    pub applied: Arc<Mutex<Vec<String>>>,
}

struct FakeSnapshot;

impl Snapshot for FakeSnapshot {
    fn call(&self, ctx: &mut CallCtx, params: Params) -> Result<Value, WireError> {
        match params {
            Params::Verify(_) => {
                ctx.progress(1, 10);
                while !ctx.is_cancelled() {
                    thread::sleep(Duration::from_millis(1));
                }
                Err(CallCtx::cancelled_error())
            }
            Params::SearchCandidates(_) => Ok(json!({"ids": null})),
            _ => Err(WireError::internal()),
        }
    }
}

impl Engine for FakeEngine {
    fn hello_info(&self) -> HelloInfo {
        let mut info = NullEngine::new("Test").hello_info();
        info.limits = self.limits.clone();
        info
    }

    fn snapshot(&self) -> Arc<dyn Snapshot> {
        Arc::new(FakeSnapshot)
    }

    fn call(&mut self, ctx: &mut CallCtx, params: Params) -> Result<Value, WireError> {
        match params {
            Params::Write(p) => {
                if p.text == "block" {
                    let _ = self.gate.recv();
                }
                self.applied.lock().unwrap().push(p.id.clone());
                ctx.event(WireEvent::Note {
                    change: "updated".into(),
                    id: p.id.clone(),
                    rev: Some(p.expected_rev),
                });
                Ok(json!({"id": p.id}))
            }
            Params::Create(p) => {
                ctx.event(WireEvent::Note {
                    change: "created".into(),
                    id: "N1".into(),
                    rev: Some("r1".into()),
                });
                Ok(json!({"id": "N1", "size": p.text.len()}))
            }
            Params::CreateMany(p) => {
                for (i, _) in p.items.iter().enumerate() {
                    ctx.event(WireEvent::Note {
                        change: "created".into(),
                        id: format!("M{i}"),
                        rev: None,
                    });
                    ctx.progress(i as u64 + 1, p.items.len() as u64);
                }
                Ok(json!([]))
            }
            Params::Read(p) if p.id == "big" => Ok(json!({"text": "x".repeat(4096)})),
            Params::Read(p) => Ok(json!({"id": p.id})),
            Params::Purge(p) => {
                ctx.event(WireEvent::Note {
                    change: "purged".into(),
                    id: p.id,
                    rev: None,
                });
                Err(WireError::new(code::CONFLICT, "stale").with_current_rev(Some("r9".into())))
            }
            Params::ListForeign(_) => {
                while !ctx.is_cancelled() {
                    thread::sleep(Duration::from_millis(1));
                }
                Err(CallCtx::cancelled_error())
            }
            Params::Locate(p) => Ok(json!({"path": format!("{}.md", p.id), "trashed": false})),
            _ => Err(WireError::new(code::UNSUPPORTED, "not in the fake")),
        }
    }
}

#[derive(Clone, Default)]
pub struct SharedBuf(pub Arc<Mutex<Vec<u8>>>);

impl Write for SharedBuf {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub struct Harness {
    input: Option<std::io::PipeWriter>,
    frames: Receiver<Value>,
    join: Option<JoinHandle<std::io::Result<()>>>,
    pub release: Sender<()>,
    pub applied: Arc<Mutex<Vec<String>>>,
    pub log: SharedBuf,
}

impl Harness {
    pub fn start() -> Self {
        Self::with(Limits::default(), None)
    }

    pub fn with(limits: Limits, max_frame: Option<usize>) -> Self {
        Self::configured(limits, max_frame, None)
    }

    /// With a `$serve` extension.
    pub fn with_extension(extension: postapad_sidecar::ExtensionFactory) -> Self {
        Self::configured(Limits::default(), None, Some(extension))
    }

    fn configured(
        limits: Limits,
        max_frame: Option<usize>,
        extension: Option<postapad_sidecar::ExtensionFactory>,
    ) -> Self {
        let (in_r, in_w) = pipe().unwrap();
        let (out_r, out_w) = pipe().unwrap();
        let (release, gate) = mpsc::channel();
        let applied = Arc::new(Mutex::new(Vec::new()));
        let log = SharedBuf::default();
        let engine = FakeEngine {
            gate,
            limits,
            applied: Arc::clone(&applied),
        };
        let cfg = ServeConfig {
            max_frame,
            log: Logger::new(Level::Debug, Box::new(log.clone())),
            extension,
            ..ServeConfig::default()
        };
        let join = thread::spawn(move || serve(BufReader::new(in_r), out_w, Box::new(engine), cfg));
        let (tx, frames) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(out_r).lines() {
                let v: Value =
                    serde_json::from_str(&line.unwrap()).expect("sidecar wrote invalid JSON");
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        Self {
            input: Some(in_w),
            frames,
            join: Some(join),
            release,
            applied,
            log,
        }
    }

    pub fn send_raw(&mut self, bytes: &[u8]) {
        self.input.as_mut().unwrap().write_all(bytes).unwrap();
    }

    pub fn send(&mut self, line: &str) {
        self.send_raw(line.as_bytes());
        self.send_raw(b"\n");
    }

    pub fn req(&mut self, id: u64, conn: u32, method: &str, params: &Value) {
        self.send(&format!(
            r#"{{"id":{id},"conn":{conn},"method":"{method}","params":{params}}}"#
        ));
    }

    /// The next frame (the timeout only turns a hang into a test failure).
    pub fn next(&self) -> Value {
        self.frames
            .recv_timeout(Duration::from_secs(20))
            .expect("expected a frame")
    }

    pub fn hello(&mut self) -> Value {
        self.req(
            1,
            0,
            "$hello",
            &json!({"client":"test/0","accept":{"min":1,"max":1}}),
        );
        let res = self.next();
        assert_eq!(self.next()["t"], "status");
        res
    }

    pub fn hello_and_open(&mut self, conn: u32) {
        assert_eq!(self.hello()["ok"], true);
        self.req(2, 0, "$open", &json!({"conn": conn}));
        assert_eq!(self.next()["ok"], true);
    }

    /// Closes stdin, waits for the serve loop and returns every frame still to come.
    pub fn finish(&mut self) -> Vec<Value> {
        drop(self.input.take());
        self.join.take().unwrap().join().unwrap().unwrap();
        let mut rest = Vec::new();
        while let Ok(v) = self.frames.recv_timeout(Duration::from_millis(500)) {
            rest.push(v);
        }
        rest
    }
}
