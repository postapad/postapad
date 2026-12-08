//! Text-frame codec: size check, JSON parse, field validation, canonical encoding.

use std::fmt;

use crate::consts::{
    FORWARD_PAYLOAD_MAX, ICE_FIELD_MAX, ICE_SERVERS_MAX, ICE_URLS_MAX, MAX_TEXT_FRAME,
    SIGNAL_BODY_MAX,
};
use crate::ids::TOO_LARGE;
use crate::message::{ClientMessage, ErrorCode, RelayMessage, Welcome};

/// Why a frame was rejected. Carries no part of the frame (frames may hold tokens).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodeError {
    /// `bad-message` or `too-large`.
    pub code: ErrorCode,
    /// Fixed description of the rule that failed.
    pub reason: &'static str,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.reason)
    }
}

impl std::error::Error for DecodeError {}

fn bad(reason: &'static str) -> DecodeError {
    DecodeError {
        code: ErrorCode::BadMessage,
        reason,
    }
}

fn too_large(reason: &'static str) -> DecodeError {
    DecodeError {
        code: ErrorCode::TooLarge,
        reason,
    }
}

fn parse<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, DecodeError> {
    if text.len() > MAX_TEXT_FRAME as usize {
        return Err(too_large("frame is over the size limit"));
    }
    serde_json::from_str(text).map_err(|e| {
        // serde_json's message may quote input; only our own marker is inspected, nothing is kept.
        if e.is_data() && e.to_string().starts_with(TOO_LARGE) {
            too_large("field is over the size limit")
        } else if e.is_syntax() || e.is_eof() {
            bad("frame is not JSON")
        } else {
            bad("frame does not match the message schema")
        }
    })
}

/// Parses a client frame.
///
/// # Errors
/// `too-large` over the frame or body limit, `bad-message` for anything else invalid.
pub fn parse_client(text: &str) -> Result<ClientMessage, DecodeError> {
    let msg: ClientMessage = parse(text)?;
    if let ClientMessage::Hello(h) = &msg
        && h.v == 0
    {
        return Err(bad("protocol version 0"));
    }
    Ok(msg)
}

/// Parses a relay frame.
///
/// # Errors
/// `too-large` over the frame or body limit, `bad-message` for anything else invalid.
pub fn parse_relay(text: &str) -> Result<RelayMessage, DecodeError> {
    let msg: RelayMessage = parse(text)?;
    if let RelayMessage::Welcome(w) = &msg {
        check_welcome(w)?;
    }
    Ok(msg)
}

fn check_welcome(w: &Welcome) -> Result<(), DecodeError> {
    if w.v == 0 || w.min_client_v == 0 || w.min_client_v > w.v {
        return Err(bad("welcome versions are inconsistent"));
    }
    let l = &w.limits;
    if l.signal_body == 0
        || l.signal_body > SIGNAL_BODY_MAX
        || l.forward_payload > FORWARD_PAYLOAD_MAX
    {
        return Err(bad("welcome limits exceed the protocol maximum"));
    }
    if w.forward != (l.forward_payload > 0) {
        return Err(bad("welcome forward flag and forward limit disagree"));
    }
    if l.room_capacity < 2 || l.msg_rate == 0 || l.msg_burst == 0 || l.idle_sec == 0 {
        return Err(bad("welcome limits are zero"));
    }
    if w.ice.len() > ICE_SERVERS_MAX as usize {
        return Err(bad("too many ICE servers"));
    }
    let max = ICE_FIELD_MAX as usize;
    for s in &w.ice {
        if s.urls.is_empty() || s.urls.len() > ICE_URLS_MAX as usize {
            return Err(bad("ICE server needs 1-4 URLs"));
        }
        for u in &s.urls {
            let scheme_ok = ["stun:", "stuns:", "turn:", "turns:"]
                .iter()
                .any(|p| u.starts_with(p));
            if !scheme_ok || u.len() > max {
                return Err(bad("ICE URL is not stun:, stuns:, turn: or turns:"));
            }
        }
        if s.username.as_ref().is_some_and(|x| x.len() > max)
            || s.credential.as_ref().is_some_and(|x| x.len() > max)
        {
            return Err(bad("ICE credential is too long"));
        }
    }
    Ok(())
}

impl ClientMessage {
    /// Canonical text frame.
    ///
    /// # Panics
    /// Never: every field serializes.
    #[must_use]
    pub fn to_text(&self) -> String {
        serde_json::to_string(self).expect("client message serializes")
    }
}

impl RelayMessage {
    /// Canonical text frame.
    ///
    /// # Panics
    /// Never: every field serializes.
    #[must_use]
    pub fn to_text(&self) -> String {
        serde_json::to_string(self).expect("relay message serializes")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_never_quote_the_frame() {
        let secret = "hunter2-SECRET";
        for text in [
            format!(r#"{{"t":"hello","v":1,"client":"x","auth":"{secret}"}}"#),
            format!(r#"{{"t":"hello","v":1,"client":"x","auth":{{"token":1}},"z":"{secret}"}}"#),
            format!(r#"{{"t":"{secret}"}}"#),
            format!(
                r#"{{"t":"signal","id":"01JEXAMPLE0000000000000000","room":"nameplate:1","body":"{secret}"}}"#
            ),
        ] {
            let e = parse_client(&text).unwrap_err();
            assert!(!format!("{e} {e:?}").contains(secret));
        }
    }

    #[test]
    fn oversized_frames_are_too_large() {
        let text = "x".repeat(MAX_TEXT_FRAME as usize + 1);
        assert_eq!(parse_client(&text).unwrap_err().code, ErrorCode::TooLarge);
    }
}
