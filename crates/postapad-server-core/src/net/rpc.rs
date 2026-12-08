//! The `rpc` channel (`docs/SERVER.md` section 5): JSON requests, responses and storage events, split
//! into fragments because one session message carries at most 16,256 bytes, and the method table
//! with the action each method needs.

use postapad_protocol::session::wire::MESSAGE_MAX;
use postapad_sidecar::WireError;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::members::Action;

/// First byte of the last (or only) fragment of a message.
pub const FRAGMENT_LAST: u8 = 0;
/// First byte of a fragment that more fragments of the same message follow.
pub const FRAGMENT_MORE: u8 = 1;
/// Message bytes per fragment.
pub const FRAGMENT_DATA_MAX: usize = MESSAGE_MAX - 1;
/// Largest request id (JSON-safe integer).
pub const ID_MAX: u64 = (1 << 53) - 1;

/// Error codes the server adds to the storage codes of `docs/SIDECAR.md`.
pub mod code {
    /// The member's role or the vault policy does not allow it.
    pub const DENIED: &str = "denied";
    /// A storage method before `open`.
    pub const NO_VAULT: &str = "no-vault";
    /// The invite code is unknown, expired or used (deliberately indistinguishable).
    pub const INVITE_REJECTED: &str = "invite-rejected";
    /// Only an invite session may redeem, once; an invite session must redeem first.
    pub const NOT_ALLOWED: &str = "not-allowed";
    /// The vault must keep an owner.
    pub const LAST_OWNER: &str = "last-owner";
}

/// Splits one message into fragments (`[FRAGMENT_MORE] chunk`..., `[FRAGMENT_LAST] chunk`).
#[must_use]
pub fn fragment(message: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::with_capacity(message.len() / FRAGMENT_DATA_MAX + 1);
    let mut rest = message;
    loop {
        let n = rest.len().min(FRAGMENT_DATA_MAX);
        let (chunk, tail) = rest.split_at(n);
        let mut f = Vec::with_capacity(n + 1);
        f.push(if tail.is_empty() {
            FRAGMENT_LAST
        } else {
            FRAGMENT_MORE
        });
        f.extend_from_slice(chunk);
        out.push(f);
        if tail.is_empty() {
            return out;
        }
        rest = tail;
    }
}

/// What one received fragment completed.
#[derive(Debug, PartialEq, Eq)]
pub enum Assembled {
    /// A whole message.
    Message(Vec<u8>),
    /// The message was over the limit; its bytes were dropped.
    TooLarge,
    /// A fragment without a valid first byte.
    BadFragment,
}

/// Joins fragments of one direction of the channel (which is ordered and reliable).
#[derive(Debug)]
pub struct Reassembler {
    buf: Vec<u8>,
    max: usize,
    overflow: bool,
}

impl Reassembler {
    /// Messages over `max` bytes are dropped.
    #[must_use]
    pub fn new(max: usize) -> Self {
        Reassembler {
            buf: Vec::new(),
            max,
            overflow: false,
        }
    }

    /// One received fragment; `Some` when it ended a message.
    pub fn push(&mut self, fragment: &[u8]) -> Option<Assembled> {
        let Some((&kind, data)) = fragment.split_first() else {
            return Some(Assembled::BadFragment);
        };
        if kind != FRAGMENT_LAST && kind != FRAGMENT_MORE {
            return Some(Assembled::BadFragment);
        }
        if !self.overflow {
            if self.buf.len() + data.len() > self.max {
                self.overflow = true;
                self.buf = Vec::new();
            } else {
                self.buf.extend_from_slice(data);
            }
        }
        if kind == FRAGMENT_MORE {
            return None;
        }
        if std::mem::take(&mut self.overflow) {
            return Some(Assembled::TooLarge);
        }
        Some(Assembled::Message(std::mem::take(&mut self.buf)))
    }
}

/// A parsed request.
#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub id: u64,
    pub method: String,
    pub params: Value,
}

/// Parses `{"id", "method", "params"?}`. On failure returns the error and the id when it was readable.
///
/// # Errors
/// `bad-frame` (not JSON, unknown or missing fields, a bad id), `bad-params` (params not an object).
pub fn parse_request(bytes: &[u8]) -> Result<Request, (Option<u64>, WireError)> {
    let Ok(Value::Object(mut o)) = serde_json::from_slice::<Value>(bytes) else {
        return Err((None, WireError::bad_frame()));
    };
    let id = o
        .get("id")
        .and_then(Value::as_u64)
        .filter(|n| (1..=ID_MAX).contains(n));
    let Some(id) = id else {
        return Err((None, WireError::bad_frame()));
    };
    if o.keys()
        .any(|k| !matches!(k.as_str(), "id" | "method" | "params"))
    {
        return Err((Some(id), WireError::bad_frame()));
    }
    let Some(Value::String(method)) = o.remove("method") else {
        return Err((Some(id), WireError::bad_frame()));
    };
    let params = o
        .remove("params")
        .unwrap_or_else(|| Value::Object(Map::new()));
    if !params.is_object() {
        return Err((Some(id), WireError::bad_params()));
    }
    Ok(Request { id, method, params })
}

/// The params of `redeem`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RedeemParams {
    pub code: String,
    pub name: String,
    #[serde(default)]
    pub person: String,
}

/// Parses the params of `redeem` (the code, name and key are checked later, by the redemption).
///
/// # Errors
/// `bad-params` for anything but `{"code", "name", "person"?}` with string values.
pub fn parse_redeem(params: Value) -> Result<RedeemParams, WireError> {
    serde_json::from_value(params).map_err(|_| WireError::bad_params())
}

/// Encodes a request (the client side).
#[must_use]
pub fn encode_request(id: u64, method: &str, params: &Value) -> Vec<u8> {
    json!({"id": id, "method": method, "params": params})
        .to_string()
        .into_bytes()
}

/// Encodes a response.
#[must_use]
pub fn encode_response(id: Option<u64>, result: &Result<Value, WireError>) -> Vec<u8> {
    let v = match result {
        Ok(r) => json!({"t": "res", "id": id, "ok": true, "result": r}),
        Err(e) => json!({"t": "res", "id": id, "ok": false, "error": e}),
    };
    v.to_string().into_bytes()
}

/// Encodes a storage event; `local` when the receiving session's own request caused it.
#[must_use]
pub fn encode_event(local: bool, event: &Value) -> Vec<u8> {
    json!({"t": "evt", "origin": if local { "local" } else { "external" }, "event": event})
        .to_string()
        .into_bytes()
}

/// `WireError` with a server code.
#[must_use]
pub fn error(code: &str, message: &str) -> WireError {
    WireError::new(code, message)
}

/// Methods served by the session itself, without a vault thread.
pub const SESSION_METHODS: &[&str] = &[
    "hello",
    "redeem",
    "open",
    "invites.create",
    "invites.list",
    "invites.revoke",
    "members.list",
    "members.setRole",
    "members.remove",
];

/// The action a storage method needs in the open vault; `None` for a method remote access does not
/// serve (desktop-only methods, the sidecar's host methods, `verify`, `searchCandidates`).
#[must_use]
pub fn vault_action(method: &str) -> Option<Action> {
    Some(match method {
        "list" | "read" | "readMany" | "listGroups" | "getBlob" | "listBlobs" | "readVaultFile"
        | "listVaultFiles" | "listRevisions" | "readRevision" => Action::Read,
        "create" | "createMany" | "write" | "move" | "restore" | "createGroup" | "renameGroup"
        | "deleteGroup" | "putBlob" | "restoreBlob" | "writeVaultFile" | "saveRevision"
        | "restoreRevision" => Action::Write,
        "trash" | "trashGroup" | "trashBlob" | "trashVaultFile" => Action::Trash,
        // Permanent deletion from the trash: owners only.
        "purge" => Action::ManageVault,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragments_round_trip_at_the_edges() {
        for n in [
            0,
            1,
            FRAGMENT_DATA_MAX - 1,
            FRAGMENT_DATA_MAX,
            FRAGMENT_DATA_MAX + 1,
            3 * FRAGMENT_DATA_MAX + 7,
        ] {
            let msg: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
            let frags = fragment(&msg);
            assert_eq!(frags.len(), n.max(1).div_ceil(FRAGMENT_DATA_MAX), "{n}");
            assert!(frags.iter().all(|f| f.len() <= MESSAGE_MAX));
            let mut r = Reassembler::new(usize::MAX);
            let mut got = None;
            for (i, f) in frags.iter().enumerate() {
                let out = r.push(f);
                if i + 1 < frags.len() {
                    assert_eq!(out, None);
                } else {
                    got = out;
                }
            }
            assert_eq!(got, Some(Assembled::Message(msg)));
        }
    }

    #[test]
    fn oversize_messages_are_dropped_and_the_next_one_works() {
        let mut r = Reassembler::new(10);
        let big = fragment(&vec![7; 30_000]);
        let mut last = None;
        for f in &big {
            last = r.push(f);
        }
        assert_eq!(last, Some(Assembled::TooLarge));
        assert_eq!(
            r.push(&fragment(b"{}")[0]),
            Some(Assembled::Message(b"{}".to_vec()))
        );
        assert_eq!(r.push(&[]), Some(Assembled::BadFragment));
        assert_eq!(r.push(&[9, 1]), Some(Assembled::BadFragment));
    }

    #[test]
    fn requests_parse_strictly() {
        let ok = parse_request(br#"{"id":3,"method":"read","params":{"id":"x"}}"#).unwrap();
        assert_eq!((ok.id, ok.method.as_str()), (3, "read"));
        let no_params = parse_request(br#"{"id":4,"method":"list"}"#).unwrap();
        assert_eq!(no_params.params, json!({}));
        let code = |b: &[u8]| parse_request(b).unwrap_err();
        assert_eq!(code(b"nope").0, None);
        assert_eq!(code(br#"{"id":0,"method":"x"}"#).0, None);
        assert_eq!(code(br#"{"id":5,"method":"x","extra":1}"#).0, Some(5));
        assert_eq!(
            code(br#"{"id":5,"method":"x","params":[]}"#).1.code,
            "bad-params"
        );
        assert_eq!(code(br#"{"id":5}"#).1.code, "bad-frame");
    }

    #[test]
    fn desktop_and_host_methods_are_not_served() {
        for m in [
            "listForeign",
            "readForeign",
            "adoptForeign",
            "verify",
            "searchCandidates",
            "$hello",
            "$open",
            "$locate",
            "$resolve",
            "nope",
        ] {
            assert_eq!(vault_action(m), None, "{m}");
        }
        assert_eq!(vault_action("read"), Some(Action::Read));
        assert_eq!(vault_action("write"), Some(Action::Write));
        assert_eq!(vault_action("trash"), Some(Action::Trash));
        assert_eq!(vault_action("purge"), Some(Action::ManageVault));
    }
}
