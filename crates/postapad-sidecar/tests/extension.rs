//! The `$serve` extension hook: its calls run off the reader, its writer handle runs storage calls on
//! the writer thread (one writer), it sees the host's own events but not its own, and it is stopped
//! while the writer still runs.

mod common;

use std::sync::{Arc, Mutex};

use common::Harness;
use postapad_sidecar::params::WriteParams;
use postapad_sidecar::protocol::{WireError, WireEvent};
use postapad_sidecar::{DIRECT_CONN, HostExtension, Params, WriterHandle};
use serde_json::{Value, json};

#[derive(Default)]
struct Seen {
    events: Vec<(u32, WireEvent)>,
    shutdown_write: Option<bool>,
}

struct Ext {
    writer: Mutex<Option<WriterHandle>>,
    seen: Arc<Mutex<Seen>>,
}

fn write(id: &str) -> Params {
    Params::Write(WriteParams {
        id: id.into(),
        text: "t".into(),
        expected_rev: "r0".into(),
    })
}

impl HostExtension for Ext {
    fn call(&self, params: Value) -> Result<Value, WireError> {
        let Some(id) = params["write"].as_str() else {
            return Ok(json!({"op": params["op"]}));
        };
        let w = self.writer.lock().unwrap().clone().unwrap();
        let (result, events) = w.call(7, write(id));
        Ok(
            json!({"result": result.is_ok(), "causes": events.iter().map(|(c, _)| *c).collect::<Vec<_>>()}),
        )
    }

    fn events(&self, events: &[(u32, WireEvent)]) {
        self.seen.lock().unwrap().events.extend_from_slice(events);
    }

    fn shutdown(&self) {
        // The writer still runs: a last write goes through.
        let w = self.writer.lock().unwrap().take().unwrap();
        let ok = w.call(0, write("LAST")).0.is_ok();
        self.seen.lock().unwrap().shutdown_write = Some(ok);
    }
}

fn harness() -> (Harness, Arc<Mutex<Seen>>) {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let s = Arc::clone(&seen);
    let h = Harness::with_extension(Box::new(move |writer, info| {
        assert_eq!(info.vault.name, "Test");
        Arc::new(Ext {
            writer: Mutex::new(Some(writer)),
            seen: s,
        }) as Arc<dyn HostExtension>
    }));
    (h, seen)
}

#[test]
fn serve_without_an_extension_is_unsupported() {
    let mut h = Harness::start();
    h.hello();
    h.req(3, 0, "$serve", &json!({"op": "status"}));
    let r = h.next();
    assert_eq!(r["error"]["code"], "unsupported");
    // A renderer connection may not send it.
    h.req(4, 1, "$serve", &json!({"op": "status"}));
    assert_eq!(h.next()["error"]["code"], "unknown-method");
    h.finish();
}

#[test]
fn serve_calls_reach_the_extension_and_direct_writes_use_the_one_writer() {
    let (mut h, seen) = harness();
    h.hello_and_open(1);
    h.req(3, 0, "$serve", &json!({"op": "status"}));
    let r = h.next();
    assert_eq!(
        (r["id"].clone(), r["result"].clone()),
        (json!(3), json!({"op": "status"}))
    );

    // A direct write: its event goes out with the reserved cause, and the caller gets it mapped back.
    h.req(4, 0, "$serve", &json!({"op": "write", "write": "REMOTE"}));
    let evt = h.next();
    assert_eq!(evt["t"], "evt");
    assert_eq!(evt["cause"], DIRECT_CONN);
    let r = h.next();
    assert_eq!(r["result"], json!({"result": true, "causes": [7]}));

    // The host's own write: the extension is told, once.
    h.req(
        5,
        1,
        "write",
        &json!({"id": "LOCAL", "text": "t", "expectedRev": "r0"}),
    );
    assert_eq!(h.next()["cause"], 1);
    assert_eq!(h.next()["ok"], true);
    assert_eq!(*h.applied.lock().unwrap(), vec!["REMOTE", "LOCAL"]);

    let rest = h.finish();
    let seen = seen.lock().unwrap();
    let ids: Vec<String> = seen
        .events
        .iter()
        .map(|(_, e)| match e {
            WireEvent::Note { id, .. } => id.clone(),
            other => format!("{other:?}"),
        })
        .collect();
    assert_eq!(
        ids,
        vec!["LOCAL"],
        "only the host's own events are reported"
    );
    assert_eq!(
        seen.shutdown_write,
        Some(true),
        "the writer runs during shutdown"
    );
    assert!(rest.iter().any(|f| f["cause"] == DIRECT_CONN));
    assert_eq!(
        h.applied.lock().unwrap().last().map(String::as_str),
        Some("LAST")
    );
}
