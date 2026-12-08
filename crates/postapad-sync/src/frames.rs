//! `sync` channel frames (docs/SYNC.md 10.2) and the `awareness` channel framing (10.4): lib0
//! encoding, golden bytes in `fixtures/sync/frames.json`. A `y` frame carries one y-protocols sync
//! message unchanged. Twin of `packages/sync/src/frames.ts`.

use crate::lib0::{Reader, Writer};
use crate::policy::Access;

/// Frame kinds.
pub const KIND_SUBSCRIBE: u64 = 0;
pub const KIND_SUBSCRIBED: u64 = 1;
pub const KIND_UNSUBSCRIBE: u64 = 2;
pub const KIND_Y: u64 = 3;
pub const KIND_REFUSED: u64 = 4;
pub const KIND_LINEAGE_CHANGED: u64 = 5;

/// y-protocols sync message types (inside a `y` frame).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncMessageType {
    Step1,
    Step2,
    Update,
}

impl SyncMessageType {
    #[must_use]
    pub fn code(self) -> u64 {
        match self {
            SyncMessageType::Step1 => 0,
            SyncMessageType::Step2 => 1,
            SyncMessageType::Update => 2,
        }
    }

    #[must_use]
    pub fn from_code(n: u64) -> Option<Self> {
        match n {
            0 => Some(SyncMessageType::Step1),
            1 => Some(SyncMessageType::Step2),
            2 => Some(SyncMessageType::Update),
            _ => None,
        }
    }
}

/// One `sync` channel frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncFrame {
    /// guest → hub. `lineage` `""` = no local state; `epoch` 0 = none.
    Subscribe {
        note_id: String,
        lineage: String,
        epoch: u64,
    },
    /// hub → guest.
    Subscribed {
        note_id: String,
        lineage: String,
        epoch: u64,
        access: Access,
    },
    /// guest → hub.
    Unsubscribe { note_id: String },
    /// Both directions: one y-protocols sync message.
    Y {
        note_id: String,
        kind: SyncMessageType,
        payload: Vec<u8>,
    },
    /// hub → guest (10.6).
    Refused { note_id: String, reason: String },
    /// hub → guest: `state_vector` of the old lineage's final hub state.
    LineageChanged {
        note_id: String,
        lineage: String,
        epoch: u64,
        state_vector: Vec<u8>,
    },
}

impl SyncFrame {
    /// The note the frame is about.
    #[must_use]
    pub fn note_id(&self) -> &str {
        match self {
            SyncFrame::Subscribe { note_id, .. }
            | SyncFrame::Subscribed { note_id, .. }
            | SyncFrame::Unsubscribe { note_id }
            | SyncFrame::Y { note_id, .. }
            | SyncFrame::Refused { note_id, .. }
            | SyncFrame::LineageChanged { note_id, .. } => note_id,
        }
    }
}

/// Encodes one frame.
#[must_use]
pub fn encode_frame(f: &SyncFrame) -> Vec<u8> {
    let mut w = Writer::new();
    match f {
        SyncFrame::Subscribe {
            note_id,
            lineage,
            epoch,
        } => {
            w.var_uint(KIND_SUBSCRIBE);
            w.var_string(note_id);
            w.var_string(lineage);
            w.var_uint(*epoch);
        }
        SyncFrame::Subscribed {
            note_id,
            lineage,
            epoch,
            access,
        } => {
            w.var_uint(KIND_SUBSCRIBED);
            w.var_string(note_id);
            w.var_string(lineage);
            w.var_uint(*epoch);
            w.var_uint(u64::from(*access == Access::Edit));
        }
        SyncFrame::Unsubscribe { note_id } => {
            w.var_uint(KIND_UNSUBSCRIBE);
            w.var_string(note_id);
        }
        SyncFrame::Y {
            note_id,
            kind,
            payload,
        } => {
            w.var_uint(KIND_Y);
            w.var_string(note_id);
            w.var_uint(kind.code());
            w.var_bytes(payload);
        }
        SyncFrame::Refused { note_id, reason } => {
            w.var_uint(KIND_REFUSED);
            w.var_string(note_id);
            w.var_string(reason);
        }
        SyncFrame::LineageChanged {
            note_id,
            lineage,
            epoch,
            state_vector,
        } => {
            w.var_uint(KIND_LINEAGE_CHANGED);
            w.var_string(note_id);
            w.var_string(lineage);
            w.var_uint(*epoch);
            w.var_bytes(state_vector);
        }
    }
    w.finish()
}

/// Decodes one frame; `None` for an unknown kind, trailing bytes or bytes that do not parse (hubs
/// refuse those as `malformed`, guests ignore them).
#[must_use]
pub fn decode_frame(bytes: &[u8]) -> Option<SyncFrame> {
    let mut r = Reader::new(bytes);
    let kind = r.var_uint()?;
    let note_id = r.var_string()?.to_string();
    let out = match kind {
        KIND_SUBSCRIBE => SyncFrame::Subscribe {
            note_id,
            lineage: r.var_string()?.to_string(),
            epoch: r.var_uint()?,
        },
        KIND_SUBSCRIBED => SyncFrame::Subscribed {
            note_id,
            lineage: r.var_string()?.to_string(),
            epoch: r.var_uint()?,
            access: if r.var_uint()? == 1 {
                Access::Edit
            } else {
                Access::Read
            },
        },
        KIND_UNSUBSCRIBE => SyncFrame::Unsubscribe { note_id },
        KIND_Y => SyncFrame::Y {
            note_id,
            kind: SyncMessageType::from_code(r.var_uint()?)?,
            payload: r.var_bytes()?.to_vec(),
        },
        KIND_REFUSED => SyncFrame::Refused {
            note_id,
            reason: r.var_string()?.to_string(),
        },
        KIND_LINEAGE_CHANGED => SyncFrame::LineageChanged {
            note_id,
            lineage: r.var_string()?.to_string(),
            epoch: r.var_uint()?,
            state_vector: r.var_bytes()?.to_vec(),
        },
        _ => return None,
    };
    (!r.has_content()).then_some(out)
}

/// One awareness entry: Yjs client id, clock and the state as JSON (`"null"` = removed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwarenessEntry {
    pub client: u64,
    pub clock: u64,
    pub json: String,
}

/// A y-protocols awareness update (`encodeAwarenessUpdate`): `varUint` count, then per entry
/// `varUint client`, `varUint clock`, `varString json`.
#[must_use]
pub fn encode_awareness_update(entries: &[AwarenessEntry]) -> Vec<u8> {
    let mut w = Writer::new();
    w.var_uint(entries.len() as u64);
    for e in entries {
        w.var_uint(e.client);
        w.var_uint(e.clock);
        w.var_string(&e.json);
    }
    w.finish()
}

/// Decodes an awareness update; `None` when it does not parse or has trailing bytes.
#[must_use]
pub fn decode_awareness_update(bytes: &[u8]) -> Option<Vec<AwarenessEntry>> {
    let mut r = Reader::new(bytes);
    let n = r.var_uint()?;
    let mut out = Vec::new();
    for _ in 0..n {
        out.push(AwarenessEntry {
            client: r.var_uint()?,
            clock: r.var_uint()?,
            json: r.var_string()?.to_string(),
        });
    }
    (!r.has_content()).then_some(out)
}

/// An `awareness` channel frame (10.4): `varString noteId` + one awareness update.
#[must_use]
pub fn encode_awareness_frame(note_id: &str, entries: &[AwarenessEntry]) -> Vec<u8> {
    let mut w = Writer::new();
    w.var_string(note_id);
    w.raw(&encode_awareness_update(entries));
    w.finish()
}

/// Splits an `awareness` channel frame into the note id and the awareness update bytes.
#[must_use]
pub fn split_awareness_frame(bytes: &[u8]) -> Option<(&str, &[u8])> {
    let mut r = Reader::new(bytes);
    let note_id = r.var_string()?;
    Some((note_id, r.rest()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscribed_epoch_300() {
        let f = SyncFrame::Subscribed {
            note_id: "N1".into(),
            lineage: "L1".into(),
            epoch: 300,
            access: Access::Read,
        };
        let bytes = encode_frame(&f);
        assert_eq!(bytes, [1, 2, b'N', b'1', 2, b'L', b'1', 0xac, 0x02, 0]);
        assert_eq!(decode_frame(&bytes), Some(f));
    }

    #[test]
    fn junk_does_not_decode() {
        assert_eq!(decode_frame(&[9, 0]), None);
        assert_eq!(decode_frame(&[3, 0, 7, 0]), None);
        assert_eq!(decode_frame(&[2, 0, 0]), None);
        assert_eq!(decode_frame(&[]), None);
    }

    #[test]
    fn awareness_round_trip() {
        let entries = vec![AwarenessEntry {
            client: 7,
            clock: 3,
            json: "{\"typing\":true}".into(),
        }];
        let frame = encode_awareness_frame("N1", &entries);
        let (note, update) = split_awareness_frame(&frame).unwrap();
        assert_eq!(note, "N1");
        assert_eq!(decode_awareness_update(update), Some(entries));
    }
}
