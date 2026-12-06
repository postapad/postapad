//! Wire types of the sidecar protocol (sections 4 and 15 of `docs/SIDECAR.md`).

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub const SIDECAR_API: u32 = 1;
/// Largest frame in either direction, including the terminating newline.
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
/// Largest request id (2^53 - 1, the biggest integer a JavaScript number holds exactly).
pub const MAX_ID: u64 = (1 << 53) - 1;
/// Largest connection number.
pub const MAX_CONN: u32 = i32::MAX as u32;

/// Error code strings (storage codes plus protocol codes).
pub mod code {
    pub const NOT_FOUND: &str = "not-found";
    pub const ALREADY_EXISTS: &str = "already-exists";
    pub const CONFLICT: &str = "conflict";
    pub const TRASHED: &str = "trashed";
    pub const NOT_TRASHED: &str = "not-trashed";
    pub const INVALID_INPUT: &str = "invalid-input";
    pub const NOT_EMPTY: &str = "not-empty";
    pub const READ_ONLY: &str = "read-only";
    pub const UNSUPPORTED: &str = "unsupported";
    pub const QUOTA_EXCEEDED: &str = "quota-exceeded";
    pub const UNAVAILABLE: &str = "unavailable";
    pub const BAD_FRAME: &str = "bad-frame";
    pub const BAD_PARAMS: &str = "bad-params";
    pub const TOO_LARGE: &str = "too-large";
    pub const UNKNOWN_METHOD: &str = "unknown-method";
    pub const NOT_READY: &str = "not-ready";
    pub const CANCELLED: &str = "cancelled";
    pub const INTERNAL: &str = "internal";

    /// Every code that can appear on the wire: the storage codes, then the protocol codes.
    pub const ALL: &[&str] = &[
        NOT_FOUND,
        ALREADY_EXISTS,
        CONFLICT,
        TRASHED,
        NOT_TRASHED,
        INVALID_INPUT,
        NOT_EMPTY,
        READ_ONLY,
        UNSUPPORTED,
        QUOTA_EXCEEDED,
        UNAVAILABLE,
        BAD_FRAME,
        BAD_PARAMS,
        TOO_LARGE,
        UNKNOWN_METHOD,
        NOT_READY,
        CANCELLED,
        INTERNAL,
    ];
}

/// `detail` strings of an error.
pub mod detail {
    pub const BUSY: &str = "busy";

    /// Every `detail` value: the vault's (`postapad_vault::api::Detail`), `busy`, and the two the host
    /// sets when the sidecar stops (`outcome-unknown`, `sidecar-exited`).
    pub const ALL: &[&str] = &[
        "locked",
        "disk-full",
        "permission",
        "vault-missing",
        "name-too-long",
        "path-too-long",
        "note-too-large",
        BUSY,
        "outcome-unknown",
        "sidecar-exited",
        "io",
    ];
}

/// Error object of a failed response. `message` never holds note text, names or paths.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct WireError {
    pub code: String,
    pub message: String,
    /// `None` = field absent, `Some(None)` = `null`.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub current_rev: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[allow(clippy::option_option)] // absent, null and a string are three different wire states
fn double_option<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

impl WireError {
    #[must_use]
    pub fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            current_rev: None,
            detail: None,
        }
    }

    #[must_use]
    pub fn with_detail(mut self, detail: &str) -> Self {
        self.detail = Some(detail.into());
        self
    }

    #[must_use]
    pub fn with_current_rev(mut self, rev: Option<String>) -> Self {
        self.current_rev = Some(rev);
        self
    }

    #[must_use]
    pub fn bad_frame() -> Self {
        Self::new(code::BAD_FRAME, "the frame is not a valid request")
    }

    #[must_use]
    pub fn bad_params() -> Self {
        Self::new(code::BAD_PARAMS, "the params do not match the method")
    }

    #[must_use]
    pub fn unknown_method() -> Self {
        Self::new(code::UNKNOWN_METHOD, "no such method")
    }

    #[must_use]
    pub fn internal() -> Self {
        Self::new(code::INTERNAL, "internal error")
    }
}

/// Host to sidecar request. The field order puts `id` first, as the framing rules need.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestFrame {
    pub id: u64,
    pub conn: u32,
    pub method: String,
    #[serde(default = "empty_object")]
    pub params: Value,
}

fn empty_object() -> Value {
    Value::Object(serde_json::Map::new())
}

/// A JSON `true`, always present as `"ok": true`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct True;
/// A JSON `false`, always present as `"ok": false`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct False;

impl Serialize for True {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(true)
    }
}
impl Serialize for False {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(false)
    }
}
impl<'de> Deserialize<'de> for True {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        if bool::deserialize(d)? {
            Ok(True)
        } else {
            Err(serde::de::Error::custom("expected true"))
        }
    }
}
impl<'de> Deserialize<'de> for False {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        if bool::deserialize(d)? {
            Err(serde::de::Error::custom("expected false"))
        } else {
            Ok(False)
        }
    }
}

/// The two shapes of a `res` frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResFrame {
    Ok {
        id: u64,
        conn: u32,
        ok: True,
        result: Value,
    },
    Err {
        id: Option<u64>,
        conn: Option<u32>,
        ok: False,
        error: WireError,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultState {
    Ok,
    Missing,
    ReadOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WatcherState {
    Ok,
    Degraded,
    Off,
}

/// Frames the sidecar writes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum OutFrame {
    Res(ResFrame),
    Evt {
        cause: u32,
        event: WireEvent,
    },
    Progress {
        id: u64,
        conn: u32,
        handled: u64,
        total: u64,
    },
    Status {
        vault: VaultState,
        watcher: WatcherState,
    },
    /// Progress of the vault open, written before the first request is read: `done` of `total`
    /// files are accounted for (reused from the scan index or read).
    Opening {
        done: u64,
        total: u64,
    },
}

impl OutFrame {
    #[must_use]
    pub fn ok(id: u64, conn: u32, result: Value) -> Self {
        Self::Res(ResFrame::Ok {
            id,
            conn,
            ok: True,
            result,
        })
    }

    #[must_use]
    pub fn err(id: Option<u64>, conn: Option<u32>, error: WireError) -> Self {
        Self::Res(ResFrame::Err {
            id,
            conn,
            ok: False,
            error,
        })
    }
}

/// Storage event without `origin`; each client derives it from `cause`. `change` values are the
/// strings of `docs/STORAGE.md` (and `changed` for `foreign`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum WireEvent {
    Note {
        change: String,
        id: String,
        rev: Option<String>,
    },
    Group {
        change: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<String>,
    },
    Blob {
        change: String,
        note_id: String,
        name: String,
    },
    VaultFile {
        change: String,
        name: String,
        rev: String,
    },
    Revision {
        change: String,
        note_id: String,
        revision_ids: Vec<String>,
    },
    Reset,
    Foreign {
        change: String,
    },
}

/// Limits reported in `$hello`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Limits {
    pub max_frame_bytes: usize,
    pub max_note_bytes: usize,
    pub max_blob_bytes: usize,
    pub max_batch_items: usize,
    pub max_read_many: usize,
    pub max_in_flight_per_conn: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_frame_bytes: MAX_FRAME_BYTES,
            max_note_bytes: 16 * 1024 * 1024,
            max_blob_bytes: 32 * 1024 * 1024,
            max_batch_items: 1000,
            max_read_many: 1000,
            max_in_flight_per_conn: 256,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HelloVault {
    pub id: String,
    pub name: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HelloResult {
    pub sidecar_api: u32,
    pub version: String,
    pub vault: HelloVault,
    pub capabilities: Value,
    pub limits: Limits,
}

/// Reads the request id from the exact prefix `{"id":<digits>,` of a frame that cannot be parsed.
#[must_use]
pub fn recover_id(frame: &[u8]) -> Option<u64> {
    let rest = frame.strip_prefix(br#"{"id":"#)?;
    let digits = rest.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || digits > 16 || rest.get(digits) != Some(&b',') {
        return None;
    }
    let id: u64 = std::str::from_utf8(&rest[..digits]).ok()?.parse().ok()?;
    (1..=MAX_ID).contains(&id).then_some(id)
}

/// Why a line was rejected: the error and the id recovered from it, if any.
#[derive(Debug, Clone, PartialEq)]
pub struct Rejection {
    pub id: Option<u64>,
    pub error: WireError,
}

impl Rejection {
    /// The `res` frame answering this rejection (`conn` is `null`, as the spec says).
    #[must_use]
    pub fn into_frame(self) -> OutFrame {
        OutFrame::err(self.id, None, self.error)
    }
}

/// Parses one frame line into a request, checking the envelope rules.
///
/// # Errors
/// `bad-frame` when the line is not a valid request envelope.
pub fn parse_request(line: &[u8]) -> Result<RequestFrame, Rejection> {
    let reject = || Rejection {
        id: recover_id(line),
        error: WireError::bad_frame(),
    };
    let req: RequestFrame = serde_json::from_slice(line).map_err(|_| reject())?;
    if !(1..=MAX_ID).contains(&req.id) || req.conn > MAX_CONN || !req.params.is_object() {
        return Err(reject());
    }
    Ok(req)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_id_from_prefix_only() {
        assert_eq!(recover_id(br#"{"id":17,"conn":1,"meth"#), Some(17));
        assert_eq!(recover_id(br#"{"id":0,"x"#), None);
        assert_eq!(recover_id(br#"{"id":"17","x"#), None);
        assert_eq!(recover_id(br#"{ "id":17,"#), None);
        assert_eq!(recover_id(br#"{"id":17}"#), None);
        assert_eq!(recover_id(br#"{"id":9007199254740992,"#), None);
        assert_eq!(recover_id(br#"{"id":9007199254740991,"#), Some(MAX_ID));
    }

    #[test]
    fn envelope_rules() {
        let ok = br#"{"id":1,"conn":0,"method":"$ping","params":{}}"#;
        assert!(parse_request(ok).is_ok());
        assert!(parse_request(br#"{"id":1,"conn":0,"method":"$ping"}"#).is_ok());
        for bad in [
            &br#"{"id":1,"conn":0,"method":"$ping","params":[]}"#[..],
            br#"{"id":1,"conn":0,"method":"$ping","params":{},"x":1}"#,
            br#"{"id":1,"conn":2147483648,"method":"a","params":{}}"#,
            br#"{"id":0,"conn":0,"method":"a","params":{}}"#,
            br#"{"id":-1,"conn":0,"method":"a","params":{}}"#,
            br#"{"id":1.5,"conn":0,"method":"a","params":{}}"#,
            br"[1]",
            b"\xff\xfe",
        ] {
            assert_eq!(parse_request(bad).unwrap_err().error.code, code::BAD_FRAME);
        }
        let r = parse_request(br#"{"id":9,"conn":0,"method":"a","params":[]}"#).unwrap_err();
        assert_eq!(r.id, Some(9));
    }

    #[test]
    fn res_frames_serialize_with_ok_always_present() {
        let v = serde_json::to_value(OutFrame::ok(3, 1, Value::Null)).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"t":"res","id":3,"conn":1,"ok":true,"result":null})
        );
        let e = WireError::new(code::CONFLICT, "m").with_current_rev(None);
        let v = serde_json::to_value(OutFrame::err(Some(3), Some(1), e)).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"t":"res","id":3,"conn":1,"ok":false,
                "error":{"code":"conflict","message":"m","currentRev":null}})
        );
        let back: OutFrame = serde_json::from_value(v).unwrap();
        assert!(matches!(back, OutFrame::Res(ResFrame::Err { .. })));
    }
}
