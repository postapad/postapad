//! Test support: the shared corpus loader, the `fixtures/sync/scenarios` runner (contract:
//! `fixtures/sync/README.md`) and small hub helpers. Mirrors `packages/sync/test/scenario-runner.ts`.
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use postapad_sync::doc::{
    LineageInfo, NoteDoc, ORIGIN_EXTERNAL, ORIGIN_LOCAL, ORIGIN_REMOTE, check_guest_update,
};
use postapad_sync::frames::{SyncFrame, SyncMessageType, decode_frame, encode_frame};
use postapad_sync::hub::{
    HubLimits, HubOptions, HubOutput, Identity, NoteHub, Outgoing, PeerId, Target,
};
use postapad_sync::policy::{Mode, Role};
use postapad_sync::rebase::rebase;
use postapad_sync::yrs::Map;
use serde_json::Value;

pub fn corpus_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/sync")
}

/// Parses one corpus file.
///
/// # Panics
/// When the file is missing or not JSON.
pub fn load(name: &str) -> Value {
    let path = corpus_dir().join(name);
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// Every `scenarios/*.json` as (file name, scenario), sorted by file name.
pub fn scenarios() -> Vec<(String, Value)> {
    let dir = corpus_dir().join("scenarios");
    let mut names: Vec<String> = fs::read_dir(&dir)
        .expect("scenarios dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| {
            std::path::Path::new(n)
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("json"))
        })
        .collect();
    names.sort();
    names
        .into_iter()
        .map(|n| {
            let v = load(&format!("scenarios/{n}"));
            (n, v)
        })
        .collect()
}

/// Bytes from lower-case hex pairs separated by spaces.
pub fn from_hex(s: &str) -> Vec<u8> {
    s.split_whitespace()
        .map(|h| u8::from_str_radix(h, 16).expect("hex byte"))
        .collect()
}

pub fn to_hex(b: &[u8]) -> String {
    b.iter()
        .map(|x| format!("{x:02x}"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Standard base64 (with padding) to bytes.
pub fn from_base64(s: &str) -> Vec<u8> {
    let val = |c: u8| -> u32 {
        match c {
            b'A'..=b'Z' => u32::from(c - b'A'),
            b'a'..=b'z' => u32::from(c - b'a') + 26,
            b'0'..=b'9' => u32::from(c - b'0') + 52,
            b'+' => 62,
            b'/' => 63,
            _ => panic!("bad base64"),
        }
    };
    let clean: Vec<u8> = s.bytes().filter(|&c| c != b'=').collect();
    let mut out = Vec::new();
    for chunk in clean.chunks(4) {
        let mut n = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            n |= val(c) << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        out.extend_from_slice(&bytes[1..chunk.len()]);
    }
    out
}

pub const NOTE_ID: &str = "01JF0000000000000000000001";
pub const LINEAGE: &str = "01JF00000000000000000000A1";

pub fn info() -> LineageInfo {
    LineageInfo {
        note_id: NOTE_ID.into(),
        lineage: LINEAGE.into(),
        epoch: 1,
    }
}

pub fn host() -> Identity {
    Identity {
        device_id: "host".into(),
        name: "Host".into(),
    }
}

pub fn options(limits: HubLimits) -> HubOptions {
    HubOptions {
        host: host(),
        client_id: Some(1),
        limits,
    }
}

pub fn open(file: &str) -> NoteHub {
    NoteHub::open(file, &info(), &options(HubLimits::default())).expect("open hub")
}

pub fn subscribe_frame(lineage: &str) -> Vec<u8> {
    encode_frame(&SyncFrame::Subscribe {
        note_id: NOTE_ID.into(),
        lineage: lineage.into(),
        epoch: 0,
    })
}

pub fn y_frame(kind: SyncMessageType, payload: Vec<u8>) -> Vec<u8> {
    encode_frame(&SyncFrame::Y {
        note_id: NOTE_ID.into(),
        kind,
        payload,
    })
}

pub fn update_frame(payload: Vec<u8>) -> Vec<u8> {
    y_frame(SyncMessageType::Update, payload)
}

pub fn guest_identity(peer: PeerId) -> Identity {
    Identity {
        device_id: format!("device-{peer}"),
        name: format!("Guest {peer}"),
    }
}

/// Connects and subscribes `peer`; returns the guest replica (client id `peer + 100`) that has
/// synced the hub's state.
pub fn join(hub: &mut NoteHub, peer: PeerId, role: Role) -> NoteDoc {
    hub.connect(peer, guest_identity(peer), role);
    let out = hub.handle_frame(peer, &subscribe_frame(""));
    assert_eq!(out.refused, None);
    let doc = NoteDoc::new(Some(peer + 100));
    doc.apply_update(&hub.encode_state(), ORIGIN_REMOTE)
        .expect("guest syncs");
    doc
}

/// One local insert on a guest replica; returns the update the guest sends.
pub fn type_text(doc: &NoteDoc, index: u32, text: &str) -> Vec<u8> {
    let sv = doc.state_vector();
    doc.insert_body(index, text, ORIGIN_LOCAL).expect("insert");
    doc.encode_diff_v1(&sv)
}

/// The decoded `sync` frames of an output.
pub fn sync_frames(send: &[Outgoing]) -> Vec<SyncFrame> {
    send.iter()
        .filter_map(|o| match o {
            Outgoing::Sync { frame, .. } => Some(decode_frame(frame).expect("hub frame decodes")),
            _ => None,
        })
        .collect()
}

fn str_of<'a>(s: &'a Value, k: &str) -> Result<&'a str, String> {
    s.get(k)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{}: field {k} is not a string", s["op"]))
}

fn num_of(s: &Value, k: &str) -> Result<u64, String> {
    s.get(k)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("{}: field {k} is not a number", s["op"]))
}

/// Ops the document-level runner understands.
pub const DOC_OPS: [&str; 13] = [
    "create",
    "replica",
    "sync",
    "insert",
    "delete",
    "setFm",
    "deleteFm",
    "setMeta",
    "setPrefix",
    "external",
    "expect",
    "expectLineage",
    "expectConverged",
];

/// Ops that need the hub (`needs: ["hub"]`).
pub const HUB_OPS: [&str; 9] = [
    "policy",
    "setMode",
    "role",
    "send",
    "rateWindow",
    "disconnect",
    "takeoverRequest",
    "takeoverAnswer",
    "takeoverCancel",
];

fn role_of(s: &str) -> Result<Role, String> {
    match s {
        "owner" => Ok(Role::Owner),
        "editor" => Ok(Role::Editor),
        "viewer" => Ok(Role::Viewer),
        other => Err(format!("unknown role {other}")),
    }
}

/// The y-protocols message type of a `sync` or `send` step into the hub (`update` by default).
fn y_type_of(s: &Value) -> Result<SyncMessageType, String> {
    match s.get("type").and_then(Value::as_str) {
        None | Some("update") => Ok(SyncMessageType::Update),
        Some("step1") => Ok(SyncMessageType::Step1),
        Some("step2") => Ok(SyncMessageType::Step2),
        Some(other) => Err(format!("unknown y message type {other}")),
    }
}

struct Runner {
    docs: BTreeMap<String, NoteDoc>,
    hub: Option<NoteHub>,
    /// Forged updates waiting for the next `sync` from their replica.
    forged: BTreeMap<String, Vec<u8>>,
}

impl Runner {
    /// The replica whose client id is `peer` (the runner's peer ids are client ids).
    fn name_of(&self, peer: PeerId) -> String {
        self.docs
            .iter()
            .find(|(_, d)| d.client_id() == peer)
            .map_or_else(|| format!("#{peer}"), |(n, _)| n.clone())
    }

    fn hub_mut(&mut self, at: &str) -> Result<&mut NoteHub, String> {
        self.hub
            .as_mut()
            .ok_or_else(|| format!("{at}: needs the hub runner"))
    }

    /// Compares the `policy` messages of `out` with the step's `sends`, when it has one.
    fn check_sends(&self, at: &str, s: &Value, out: &HubOutput, failures: &mut Vec<String>) {
        let Some(want) = s.get("sends") else {
            return;
        };
        let got: Vec<Value> = out
            .send
            .iter()
            .filter_map(|o| match o {
                Outgoing::Policy { to, message } => {
                    let to = match to {
                        Target::Peer(p) => Value::String(self.name_of(*p)),
                        other => Value::String(format!("{other:?}")),
                    };
                    Some(serde_json::json!({"to": to, "message": message.to_json()}))
                }
                _ => None,
            })
            .collect();
        if Value::Array(got.clone()) != *want {
            failures.push(format!("{at}: sent {}", Value::Array(got)));
        }
    }

    fn get(&self, name: &str) -> Result<&NoteDoc, String> {
        if name == "hub"
            && let Some(h) = &self.hub
        {
            return Ok(h.doc());
        }
        self.docs
            .get(name)
            .ok_or_else(|| format!("unknown replica {name}"))
    }
}

/// Runs one scenario. With `hub` the hub runs through `NoteHub` (frames in, refusals out) and the
/// hub-only ops run too. A step marked `forged` is not executed: yrs cannot produce every forged
/// change (a split surrogate pair), so its `update` is sent at the next `sync` from that replica,
/// as the corpus contract allows. Returns the failures (empty = pass); `Err` for a broken case.
///
/// # Errors
/// A malformed step or an op the runner does not know.
pub fn run_scenario(sc: &Value, hub_mode: bool) -> Result<Vec<String>, String> {
    let mut failures = Vec::new();
    let mut r = Runner {
        docs: BTreeMap::new(),
        hub: None,
        forged: BTreeMap::new(),
    };
    let steps = sc["steps"].as_array().ok_or("steps is not an array")?;
    for (i, s) in steps.iter().enumerate() {
        let op = str_of(s, "op")?;
        let at = format!("step {i} ({op})");
        if s.get("forged").and_then(Value::as_bool) == Some(true) {
            let replica = str_of(s, "replica")?.to_string();
            r.forged.insert(replica, from_base64(str_of(s, "update")?));
            continue;
        }
        match op {
            "create" => {
                let info = LineageInfo {
                    note_id: str_of(s, "noteId")?.into(),
                    lineage: str_of(s, "lineage")?.into(),
                    epoch: num_of(s, "epoch")?,
                };
                let file = str_of(s, "file")?;
                let client = num_of(s, "clientId")?;
                if hub_mode {
                    let max = s
                        .get("maxUpdatesPerWindow")
                        .and_then(Value::as_u64)
                        .map(|n| u32::try_from(n).map_err(|e| e.to_string()))
                        .transpose()?;
                    let max_requests = s
                        .get("maxRequestsPerWindow")
                        .and_then(Value::as_u64)
                        .map(|n| u32::try_from(n).map_err(|e| e.to_string()))
                        .transpose()?;
                    let hub = NoteHub::open(
                        file,
                        &info,
                        &HubOptions {
                            host: host(),
                            client_id: Some(client),
                            limits: HubLimits {
                                max_updates_per_window: max,
                                max_requests_per_window: max_requests,
                                ..HubLimits::default()
                            },
                        },
                    )
                    .map_err(|e| format!("{at}: {e}"))?;
                    r.hub = Some(hub);
                } else {
                    let doc = NoteDoc::create_lineage(file, &info, Some(client))
                        .map_err(|e| format!("{at}: {e}"))?;
                    r.docs.insert(str_of(s, "replica")?.into(), doc);
                }
            }
            "replica" => {
                let name = str_of(s, "replica")?;
                let client = num_of(s, "clientId")?;
                r.docs.insert(name.into(), NoteDoc::new(Some(client)));
                let role = role_of(s.get("role").and_then(Value::as_str).unwrap_or("editor"))?;
                if let Some(hub) = &mut r.hub {
                    hub.connect(
                        client,
                        Identity {
                            device_id: format!("device-{name}"),
                            name: name.into(),
                        },
                        role,
                    );
                    let note_id = hub.note_id().to_string();
                    hub.handle_frame(
                        client,
                        &encode_frame(&SyncFrame::Subscribe {
                            note_id,
                            lineage: String::new(),
                            epoch: 0,
                        }),
                    );
                }
            }
            "sync" => {
                let from = str_of(s, "from")?;
                let to = str_of(s, "to")?;
                if from != "hub" && to != "hub" {
                    return Err(format!("{at}: guests never sync with each other"));
                }
                let update = match r.forged.remove(from) {
                    Some(u) => u,
                    None => r.get(from)?.encode_diff_v1(&r.get(to)?.state_vector()),
                };
                let expected = s.get("refused").and_then(Value::as_str);
                if to == "hub" && r.hub.is_some() {
                    let peer = r.get(from)?.client_id();
                    let Some(hub) = r.hub.as_mut() else {
                        unreachable!("checked above")
                    };
                    let out = hub.handle_frame(peer, &y_frame_for(hub, y_type_of(s)?, update));
                    let got = out.refused.map(postapad_sync::hub::RefusalReason::code);
                    if got != expected {
                        failures.push(format!("{at}: refusal {got:?}, expected {expected:?}"));
                    }
                    continue;
                }
                if to == "hub" {
                    let got = check_guest_update(r.get(to)?, &update)
                        .err()
                        .map(postapad_sync::doc::UpdateRefusal::code);
                    if got != expected {
                        failures.push(format!("{at}: refusal {got:?}, expected {expected:?}"));
                    }
                    if got.is_some() {
                        continue;
                    }
                }
                r.get(to)?
                    .apply_update(&update, ORIGIN_REMOTE)
                    .map_err(|e| format!("{at}: {e}"))?;
            }
            "insert" => {
                let index = u32::try_from(num_of(s, "index")?).map_err(|e| e.to_string())?;
                r.get(str_of(s, "replica")?)?
                    .insert_body(index, str_of(s, "text")?, ORIGIN_LOCAL)
                    .map_err(|e| format!("{at}: {e}"))?;
            }
            "delete" => {
                let index = u32::try_from(num_of(s, "index")?).map_err(|e| e.to_string())?;
                let len = u32::try_from(num_of(s, "length")?).map_err(|e| e.to_string())?;
                r.get(str_of(s, "replica")?)?
                    .delete_body(index, len, ORIGIN_LOCAL)
                    .map_err(|e| format!("{at}: {e}"))?;
            }
            "setFm" | "deleteFm" => {
                let key = str_of(s, "key")?;
                let raw = if op == "setFm" {
                    Some(str_of(s, "raw")?)
                } else {
                    None
                };
                let _ = r
                    .get(str_of(s, "replica")?)?
                    .transact(ORIGIN_LOCAL, |d, txn| d.write_fm(txn, key, raw));
            }
            "setMeta" => {
                let key = str_of(s, "key")?;
                let value = str_of(s, "value")?;
                let _ = r
                    .get(str_of(s, "replica")?)?
                    .transact(ORIGIN_LOCAL, |d, txn| {
                        d.meta_ref().insert(txn, key, value);
                    });
            }
            "setPrefix" => {
                let (ok, _) = r
                    .get(str_of(s, "replica")?)?
                    .set_prefix(str_of(s, "prefix")?, ORIGIN_LOCAL);
                if Some(ok) != s.get("ok").and_then(Value::as_bool) {
                    failures.push(format!("{at}: setPrefix returned {ok}"));
                }
            }
            "external" => {
                let got = rebase(
                    r.get(str_of(s, "replica")?)?,
                    str_of(s, "file")?,
                    ORIGIN_EXTERNAL,
                )
                .map_err(|e| format!("{at}: {e}"))?
                .kind
                .as_str();
                let want = str_of(s, "result")?;
                if got != want {
                    failures.push(format!("{at}: rebase {got}, expected {want}"));
                }
            }
            "send" => {
                let peer = r.get(str_of(s, "from")?)?.client_id();
                let kind = y_type_of(s)?;
                let bytes = from_base64(str_of(s, "update")?);
                let hub = r.hub_mut(&at)?;
                let out = hub.handle_frame(peer, &y_frame_for(hub, kind, bytes));
                let got = out.refused.map(postapad_sync::hub::RefusalReason::code);
                let expected = s.get("refused").and_then(Value::as_str);
                if got != expected {
                    failures.push(format!("{at}: refusal {got:?}, expected {expected:?}"));
                }
            }
            "role" => {
                let peer = r.get(str_of(s, "replica")?)?.client_id();
                let role = role_of(str_of(s, "role")?)?;
                let out = r.hub_mut(&at)?.set_role(peer, role);
                r.check_sends(&at, s, &out, &mut failures);
            }
            "rateWindow" => r.hub_mut(&at)?.end_rate_window(),
            "setMode" => {
                let mode = Mode::parse(str_of(s, "mode")?).ok_or("unknown mode")?;
                let out = r.hub_mut(&at)?.set_mode(mode);
                r.check_sends(&at, s, &out, &mut failures);
            }
            "disconnect" => {
                let peer = r.get(str_of(s, "replica")?)?.client_id();
                let out = r.hub_mut(&at)?.disconnect(peer);
                r.check_sends(&at, s, &out, &mut failures);
            }
            "takeoverRequest" | "takeoverAnswer" | "takeoverCancel" => {
                let peer = r.get(str_of(s, "replica")?)?.client_id();
                let id = str_of(s, "requestId")?;
                let hub = r.hub_mut(&at)?;
                let out = match op {
                    "takeoverRequest" => hub.takeover_request(peer, id),
                    "takeoverAnswer" => {
                        let accept = s
                            .get("accept")
                            .and_then(Value::as_bool)
                            .ok_or("accept is not a bool")?;
                        hub.takeover_answer(peer, id, accept)
                    }
                    _ => hub.takeover_cancel(peer, id),
                };
                r.check_sends(&at, s, &out, &mut failures);
            }
            "policy" => {
                let hub = r
                    .hub
                    .as_mut()
                    .ok_or_else(|| format!("{at}: needs the hub runner"))?;
                let mode = Mode::parse(str_of(s, "mode")?).ok_or("unknown mode")?;
                hub.set_mode(mode);
                hub.set_blocked(s.get("blocked").and_then(Value::as_bool) == Some(true));
            }
            "expect" => {
                let name = str_of(s, "replica")?;
                let text = r.get(name)?.materialize();
                let ok = match s.get("oneOf").and_then(Value::as_array) {
                    Some(list) => list.iter().any(|v| v.as_str() == Some(text.as_str())),
                    None => text == str_of(s, "text")?,
                };
                if !ok {
                    failures.push(format!("{at}: {name} materialized {text:?}"));
                }
            }
            "expectLineage" => {
                let got = r.get(str_of(s, "replica")?)?.read_lineage();
                let want = LineageInfo {
                    note_id: str_of(s, "noteId")?.into(),
                    lineage: str_of(s, "lineage")?.into(),
                    epoch: num_of(s, "epoch")?,
                };
                if got.as_ref() != Some(&want) {
                    failures.push(format!("{at}: lineage {got:?}"));
                }
            }
            "expectConverged" => {
                let mut texts: Vec<String> = r.docs.values().map(NoteDoc::materialize).collect();
                if let Some(h) = &r.hub {
                    texts.push(h.doc().materialize());
                }
                texts.sort();
                texts.dedup();
                if texts.len() != 1 {
                    failures.push(format!("{at}: replicas differ: {texts:?}"));
                }
            }
            other => return Err(format!("{at}: op {other} not supported by the runner")),
        }
    }
    Ok(failures)
}

fn y_frame_for(hub: &NoteHub, kind: SyncMessageType, payload: Vec<u8>) -> Vec<u8> {
    encode_frame(&SyncFrame::Y {
        note_id: hub.note_id().to_string(),
        kind,
        payload,
    })
}
