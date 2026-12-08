//! Who may write to a live note (docs/SYNC.md 5.2 and 10.5): the guest's role for the vault, the
//! session mode, the per-note block and, in exclusive mode, the current editor. Also the JSON
//! messages of the `policy` channel. Twin of `packages/sync/src/policy.ts`.

use serde_json::{Map, Value, json};

/// A participant's role for the vault (server) or the share (live session).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Owner,
    Editor,
    Viewer,
}

/// Session mode: everyone with edit access, one editor at a time, or only the owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    CoEdit,
    Exclusive,
    View,
}

impl Mode {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::CoEdit => "co-edit",
            Mode::Exclusive => "exclusive",
            Mode::View => "view",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Mode> {
        match s {
            "co-edit" => Some(Mode::CoEdit),
            "exclusive" => Some(Mode::Exclusive),
            "view" => Some(Mode::View),
            _ => None,
        }
    }
}

/// Read or edit access (the `subscribed` frame and the `state` message).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    Edit,
}

impl Access {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Access::Read => "read",
            Access::Edit => "edit",
        }
    }
}

/// Refusal reasons that come from policy (5.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyRefusal {
    RoleViewer,
    PolicyView,
    PolicyBlocked,
    PolicyExclusive,
}

impl PolicyRefusal {
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            PolicyRefusal::RoleViewer => "role-viewer",
            PolicyRefusal::PolicyView => "policy-view",
            PolicyRefusal::PolicyBlocked => "policy-blocked",
            PolicyRefusal::PolicyExclusive => "policy-exclusive",
        }
    }
}

/// What decides whether one participant may write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WriteContext {
    pub role: Role,
    pub mode: Mode,
    /// "Block others' edits" is on for the note.
    pub blocked: bool,
    /// `exclusive` mode: this participant is the editor.
    pub is_editor: bool,
}

/// Why a participant may not write right now, or `None` when it may. Checked in a fixed order so
/// the reason is stable: role, then the block, then the mode. In `exclusive` mode only the editor
/// writes, the owner included.
#[must_use]
pub fn write_refusal(c: WriteContext) -> Option<PolicyRefusal> {
    if c.role == Role::Viewer {
        return Some(PolicyRefusal::RoleViewer);
    }
    if c.blocked && c.role != Role::Owner {
        return Some(PolicyRefusal::PolicyBlocked);
    }
    if c.mode == Mode::View && c.role != Role::Owner {
        return Some(PolicyRefusal::PolicyView);
    }
    if c.mode == Mode::Exclusive && !c.is_editor {
        return Some(PolicyRefusal::PolicyExclusive);
    }
    None
}

/// The `state` message of the `policy` channel (10.5), per recipient.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyState {
    pub note_id: String,
    pub mode: Mode,
    pub blocked: bool,
    pub access: Access,
    /// Device id of the editor in `exclusive` mode, else `None`.
    pub editor: Option<String>,
}

/// The identity carried by `takeover-ask`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyPerson {
    pub device_id: String,
    pub name: String,
}

/// One message of the `policy` channel (10.5): a JSON object with a `t` field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyMessage {
    State(PolicyState),
    SetMode {
        mode: Mode,
    },
    Block {
        note_id: String,
        blocked: bool,
    },
    TakeoverRequest {
        note_id: String,
        request_id: String,
    },
    TakeoverAsk {
        note_id: String,
        request_id: String,
        from: PolicyPerson,
    },
    TakeoverAnswer {
        note_id: String,
        request_id: String,
        accept: bool,
    },
    TakeoverResult {
        note_id: String,
        request_id: String,
        granted: bool,
    },
    TakeoverCancel {
        note_id: String,
        request_id: String,
    },
    /// A request the editor was asked about is no longer open (withdrawn, requester left,
    /// answered by the hub, or put to another editor).
    TakeoverWithdrawn {
        note_id: String,
        request_id: String,
    },
    /// A policy request was not allowed (`not-owner`, `unknown-note`, `not-exclusive`,
    /// `role-viewer`). `note_id` is the note the request named; `None` (JSON `null`) for a
    /// request that names none (`set-mode`).
    Error {
        note_id: Option<String>,
        request: String,
        reason: String,
    },
    /// Live share runtime, host to guest: an invitation to the live note. `hub` is the host's
    /// vault id (the guest's CRDT cache key).
    Share {
        note_id: String,
        hub: String,
        title: String,
        mode: Mode,
    },
    /// Live share runtime, host to guest: the host stopped sharing the note.
    Unshare {
        note_id: String,
    },
}

fn get_str(o: &Map<String, Value>, k: &str) -> Option<String> {
    o.get(k)?.as_str().map(str::to_string)
}

fn get_bool(o: &Map<String, Value>, k: &str) -> Option<bool> {
    o.get(k)?.as_bool()
}

impl PolicyMessage {
    /// The message as a JSON value.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            PolicyMessage::State(s) => json!({
                "t": "state",
                "noteId": s.note_id,
                "mode": s.mode.as_str(),
                "blocked": s.blocked,
                "access": s.access.as_str(),
                "editor": s.editor,
            }),
            PolicyMessage::SetMode { mode } => json!({"t": "set-mode", "mode": mode.as_str()}),
            PolicyMessage::Block { note_id, blocked } => {
                json!({"t": "block", "noteId": note_id, "blocked": blocked})
            }
            PolicyMessage::TakeoverRequest {
                note_id,
                request_id,
            } => json!({"t": "takeover-request", "noteId": note_id, "requestId": request_id}),
            PolicyMessage::TakeoverAsk {
                note_id,
                request_id,
                from,
            } => json!({
                "t": "takeover-ask",
                "noteId": note_id,
                "requestId": request_id,
                "from": {"deviceId": from.device_id, "name": from.name},
            }),
            PolicyMessage::TakeoverAnswer {
                note_id,
                request_id,
                accept,
            } => json!({
                "t": "takeover-answer", "noteId": note_id, "requestId": request_id, "accept": accept,
            }),
            PolicyMessage::TakeoverResult {
                note_id,
                request_id,
                granted,
            } => json!({
                "t": "takeover-result", "noteId": note_id, "requestId": request_id, "granted": granted,
            }),
            PolicyMessage::TakeoverCancel {
                note_id,
                request_id,
            } => json!({"t": "takeover-cancel", "noteId": note_id, "requestId": request_id}),
            PolicyMessage::TakeoverWithdrawn {
                note_id,
                request_id,
            } => json!({"t": "takeover-withdrawn", "noteId": note_id, "requestId": request_id}),
            PolicyMessage::Error {
                note_id,
                request,
                reason,
            } => {
                json!({"t": "error", "noteId": note_id, "request": request, "reason": reason})
            }
            PolicyMessage::Share {
                note_id,
                hub,
                title,
                mode,
            } => json!({
                "t": "share", "noteId": note_id, "hub": hub, "title": title, "mode": mode.as_str(),
            }),
            PolicyMessage::Unshare { note_id } => json!({"t": "unshare", "noteId": note_id}),
        }
    }

    /// The UTF-8 JSON text of the message.
    #[must_use]
    pub fn encode(&self) -> String {
        self.to_json().to_string()
    }

    /// Parses one message; `None` for unknown `t` values or missing / mistyped fields.
    #[must_use]
    pub fn decode(text: &str) -> Option<PolicyMessage> {
        let v: Value = serde_json::from_str(text).ok()?;
        let o = v.as_object()?;
        let note_id = || get_str(o, "noteId");
        let request_id = || get_str(o, "requestId");
        Some(match o.get("t")?.as_str()? {
            "state" => PolicyMessage::State(PolicyState {
                note_id: note_id()?,
                mode: Mode::parse(o.get("mode")?.as_str()?)?,
                blocked: get_bool(o, "blocked")?,
                access: match o.get("access")?.as_str()? {
                    "edit" => Access::Edit,
                    "read" => Access::Read,
                    _ => return None,
                },
                editor: match o.get("editor")? {
                    Value::Null => None,
                    Value::String(s) => Some(s.clone()),
                    _ => return None,
                },
            }),
            "set-mode" => PolicyMessage::SetMode {
                mode: Mode::parse(o.get("mode")?.as_str()?)?,
            },
            "block" => PolicyMessage::Block {
                note_id: note_id()?,
                blocked: get_bool(o, "blocked")?,
            },
            "takeover-request" => PolicyMessage::TakeoverRequest {
                note_id: note_id()?,
                request_id: request_id()?,
            },
            "takeover-ask" => {
                let from = o.get("from")?.as_object()?;
                PolicyMessage::TakeoverAsk {
                    note_id: note_id()?,
                    request_id: request_id()?,
                    from: PolicyPerson {
                        device_id: get_str(from, "deviceId")?,
                        name: get_str(from, "name")?,
                    },
                }
            }
            "takeover-answer" => PolicyMessage::TakeoverAnswer {
                note_id: note_id()?,
                request_id: request_id()?,
                accept: get_bool(o, "accept")?,
            },
            "takeover-result" => PolicyMessage::TakeoverResult {
                note_id: note_id()?,
                request_id: request_id()?,
                granted: get_bool(o, "granted")?,
            },
            "takeover-cancel" => PolicyMessage::TakeoverCancel {
                note_id: note_id()?,
                request_id: request_id()?,
            },
            "takeover-withdrawn" => PolicyMessage::TakeoverWithdrawn {
                note_id: note_id()?,
                request_id: request_id()?,
            },
            "error" => PolicyMessage::Error {
                // Present: a string, or null for a request that names no note.
                note_id: match o.get("noteId")? {
                    Value::Null => None,
                    Value::String(s) => Some(s.clone()),
                    _ => return None,
                },
                request: get_str(o, "request")?,
                reason: get_str(o, "reason")?,
            },
            "share" => PolicyMessage::Share {
                note_id: note_id()?,
                hub: get_str(o, "hub")?,
                title: get_str(o, "title")?,
                mode: Mode::parse(o.get("mode")?.as_str()?)?,
            },
            "unshare" => PolicyMessage::Unshare {
                note_id: note_id()?,
            },
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(role: Role, mode: Mode, blocked: bool, is_editor: bool) -> WriteContext {
        WriteContext {
            role,
            mode,
            blocked,
            is_editor,
        }
    }

    #[test]
    fn refusal_order_and_no_owner_exemption_in_exclusive() {
        use PolicyRefusal::*;
        assert_eq!(
            write_refusal(ctx(Role::Viewer, Mode::View, true, false)),
            Some(RoleViewer)
        );
        assert_eq!(
            write_refusal(ctx(Role::Editor, Mode::View, true, false)),
            Some(PolicyBlocked)
        );
        assert_eq!(
            write_refusal(ctx(Role::Editor, Mode::View, false, false)),
            Some(PolicyView)
        );
        assert_eq!(
            write_refusal(ctx(Role::Owner, Mode::View, true, false)),
            None
        );
        assert_eq!(
            write_refusal(ctx(Role::Owner, Mode::Exclusive, false, false)),
            Some(PolicyExclusive)
        );
        assert_eq!(
            write_refusal(ctx(Role::Editor, Mode::Exclusive, false, true)),
            None
        );
    }

    #[test]
    fn messages_round_trip() {
        let msgs = [
            PolicyMessage::State(PolicyState {
                note_id: "N1".into(),
                mode: Mode::Exclusive,
                blocked: false,
                access: Access::Read,
                editor: Some("d2".into()),
            }),
            PolicyMessage::SetMode { mode: Mode::View },
            PolicyMessage::TakeoverAsk {
                note_id: "N1".into(),
                request_id: "r".into(),
                from: PolicyPerson {
                    device_id: "d".into(),
                    name: "Ana".into(),
                },
            },
            PolicyMessage::Error {
                note_id: Some("N1".into()),
                request: "block".into(),
                reason: "not-owner".into(),
            },
            PolicyMessage::Error {
                note_id: None,
                request: "set-mode".into(),
                reason: "not-owner".into(),
            },
            PolicyMessage::TakeoverWithdrawn {
                note_id: "N1".into(),
                request_id: "r".into(),
            },
            PolicyMessage::Share {
                note_id: "N1".into(),
                hub: "V".into(),
                title: "Ana's list".into(),
                mode: Mode::CoEdit,
            },
            PolicyMessage::Unshare {
                note_id: "N1".into(),
            },
        ];
        for m in msgs {
            assert_eq!(PolicyMessage::decode(&m.encode()), Some(m));
        }
        assert_eq!(PolicyMessage::decode(r#"{"t":"nope"}"#), None);
        // An error must say which note it is about (null when none).
        assert_eq!(
            PolicyMessage::decode(r#"{"t":"error","request":"block","reason":"not-owner"}"#),
            None
        );
    }
}
