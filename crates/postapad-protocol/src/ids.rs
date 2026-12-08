//! Validated scalar types of the wire format. Each one checks its canonical text form when it is
//! deserialized, so two equal values always have the same bytes (dedup keys, room hashes).
//!
//! Types that carry secrets or opaque payloads print `***` in `Debug` (never in logs).

use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::consts::{AUTH_TOKEN_MAX, CLIENT_NAME_MAX, SIGNAL_BODY_MAX};

/// Marker at the start of the error text of a value that is well-formed but over a size limit;
/// the codec maps it to the `too-large` error code.
pub(crate) const TOO_LARGE: &str = "too-large";

/// Why a scalar was rejected. The text never contains the rejected value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidValue(pub &'static str);

impl fmt::Display for InvalidValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for InvalidValue {}

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

macro_rules! string_newtype {
    ($(#[$meta:meta])* $name:ident, $check:path) => {
        $(#[$meta])*
        #[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            /// The canonical text form.
            #[must_use]
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = InvalidValue;
            fn try_from(s: String) -> Result<Self, InvalidValue> {
                $check(&s)?;
                Ok(Self(s))
            }
        }

        impl TryFrom<&str> for $name {
            type Error = InvalidValue;
            fn try_from(s: &str) -> Result<Self, InvalidValue> {
                Self::try_from(s.to_string())
            }
        }

        impl From<$name> for String {
            fn from(v: $name) -> String {
                v.0
            }
        }
    };
}

macro_rules! debug_plain {
    ($name:ident) => {
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({})", stringify!($name), self.0)
            }
        }
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

macro_rules! debug_redacted {
    ($name:ident) => {
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}(***)", stringify!($name))
            }
        }
    };
}

string_newtype!(
    /// Message id: a ULID in canonical form (26 upper-case Crockford base32 characters, first one
    /// `0`..`7`). Every client request carries one; replies echo it as `re`.
    MsgId,
    check_msg_id
);
debug_plain!(MsgId);

string_newtype!(
    /// Resume token: 16 random bytes, base64url without padding (22 characters). A bearer secret.
    ResumeToken,
    check_resume_token
);
debug_redacted!(ResumeToken);

string_newtype!(
    /// Relay-assigned connection id: 1-64 characters of `[A-Za-z0-9_-]`. Opaque to clients.
    SessionId,
    check_session_id
);
debug_plain!(SessionId);

string_newtype!(
    /// Nameplate: the public half of a short code, a decimal number 1-9999 without leading zeros.
    Nameplate,
    check_nameplate
);
debug_plain!(Nameplate);

string_newtype!(
    /// Room id: `nameplate:<nameplate>` (pairing by short code) or `pair:<43 base64url characters>`
    /// (paired devices; 32 bytes, canonical encoding).
    RoomId,
    check_room_id
);
debug_plain!(RoomId);

string_newtype!(
    /// Free-form client name and version, for example `postapad-web/1.2.3`: 1-64 printable ASCII
    /// characters. Must not identify the user.
    ClientName,
    check_client_name
);
debug_plain!(ClientName);

string_newtype!(
    /// Relay access token (auth mode `token`): 1-256 visible ASCII characters. A secret: it is sent
    /// only inside `hello`, never in a URL.
    AuthToken,
    check_auth_token
);
debug_redacted!(AuthToken);

string_newtype!(
    /// Opaque `signal` payload: standard base64 with padding, canonical, 1-16384 decoded bytes.
    /// The relay never interprets it.
    Body,
    check_body
);
debug_redacted!(Body);

/// Relay-assigned peer id, unique within a relay instance while the seat lives. Also the 4-byte
/// peer field of a forwarder frame (big-endian).
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Debug, Serialize, Deserialize, TS)]
pub struct PeerId(pub u32);

impl MsgId {
    /// Builds the canonical ULID from a millisecond timestamp (low 48 bits used) and 80 random bits
    /// (low 80 bits used).
    #[must_use]
    pub fn from_parts(ms: u64, random: u128) -> Self {
        let value: u128 =
            (u128::from(ms & 0xFFFF_FFFF_FFFF) << 80) | (random & ((1u128 << 80) - 1));
        let mut s = String::with_capacity(26);
        for i in (0..26).rev() {
            let idx = ((value >> (i * 5)) & 0x1F) as usize;
            s.push(char::from(CROCKFORD[idx]));
        }
        Self(s)
    }
}

impl ResumeToken {
    /// Encodes 16 random bytes.
    #[must_use]
    pub fn from_bytes(bytes: &[u8; 16]) -> Self {
        Self(b64_encode(bytes, B64URL, false))
    }

    /// Constant-time comparison, for checking a presented token against a stored one.
    #[must_use]
    pub fn ct_eq(&self, other: &Self) -> bool {
        ct_eq(self.0.as_bytes(), other.0.as_bytes())
    }
}

impl AuthToken {
    /// The token text, for hashing by the relay. Do not log it.
    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl Nameplate {
    /// The numeric value.
    #[must_use]
    pub fn number(&self) -> u16 {
        self.0.parse().unwrap_or(0)
    }

    /// The nameplate for `n` (1-9999).
    ///
    /// # Errors
    /// When `n` is 0 or above 9999.
    pub fn from_number(n: u16) -> Result<Self, InvalidValue> {
        Self::try_from(n.to_string())
    }

    /// The room that the two sides of a short code join.
    #[must_use]
    pub fn room(&self) -> RoomId {
        RoomId(format!("nameplate:{}", self.0))
    }
}

/// The kind of a room, from its prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomKind {
    /// `nameplate:N`: a pairing room behind an allocated nameplate.
    Nameplate,
    /// `pair:...`: the rotating room of two paired devices.
    Pair,
}

impl RoomId {
    /// The room kind.
    #[must_use]
    pub fn kind(&self) -> RoomKind {
        if self.0.starts_with("nameplate:") {
            RoomKind::Nameplate
        } else {
            RoomKind::Pair
        }
    }

    /// The nameplate of a `nameplate:` room.
    #[must_use]
    pub fn nameplate(&self) -> Option<Nameplate> {
        self.0
            .strip_prefix("nameplate:")
            .map(|n| Nameplate(n.to_string()))
    }

    /// The `pair:` room for a 32-byte room key (derived by the clients; the relay never sees the key).
    #[must_use]
    pub fn pair(key: &[u8; 32]) -> Self {
        Self(format!("pair:{}", b64_encode(key, B64URL, false)))
    }
}

impl Body {
    /// Encodes bytes.
    ///
    /// # Errors
    /// When `bytes` is empty or longer than [`SIGNAL_BODY_MAX`].
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, InvalidValue> {
        if bytes.is_empty() {
            return Err(InvalidValue("body is empty"));
        }
        if bytes.len() > SIGNAL_BODY_MAX as usize {
            return Err(InvalidValue("too-large: body"));
        }
        Ok(Self(b64_encode(bytes, B64, true)))
    }

    /// Decodes the bytes.
    #[must_use]
    pub fn to_bytes(&self) -> Vec<u8> {
        // Validated on construction.
        b64_decode(&self.0, B64, true).unwrap_or_default()
    }

    /// Decoded length in bytes.
    #[must_use]
    pub fn decoded_len(&self) -> usize {
        let pad = self.0.bytes().rev().take_while(|&b| b == b'=').count();
        self.0.len() / 4 * 3 - pad
    }
}

fn check_msg_id(s: &str) -> Result<(), InvalidValue> {
    let b = s.as_bytes();
    if b.len() != 26 || !b.iter().all(|c| CROCKFORD.contains(c)) || b[0] > b'7' {
        return Err(InvalidValue("message id is not a canonical ULID"));
    }
    Ok(())
}

fn check_resume_token(s: &str) -> Result<(), InvalidValue> {
    match b64_decode(s, B64URL, false) {
        Some(v) if v.len() == 16 => Ok(()),
        _ => Err(InvalidValue(
            "resume token is not 16 bytes of canonical base64url",
        )),
    }
}

fn check_session_id(s: &str) -> Result<(), InvalidValue> {
    if s.is_empty() || s.len() > 64 || !s.bytes().all(is_url_safe) {
        return Err(InvalidValue("session id is not 1-64 base64url characters"));
    }
    Ok(())
}

fn check_nameplate(s: &str) -> Result<(), InvalidValue> {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 4 || b[0] == b'0' || !b.iter().all(u8::is_ascii_digit) {
        return Err(InvalidValue("nameplate is not a number 1-9999"));
    }
    Ok(())
}

fn check_room_id(s: &str) -> Result<(), InvalidValue> {
    if let Some(n) = s.strip_prefix("nameplate:") {
        return check_nameplate(n);
    }
    if let Some(k) = s.strip_prefix("pair:") {
        return match b64_decode(k, B64URL, false) {
            Some(v) if v.len() == 32 => Ok(()),
            _ => Err(InvalidValue(
                "pair room is not 32 bytes of canonical base64url",
            )),
        };
    }
    Err(InvalidValue("room id has an unknown kind"))
}

fn check_client_name(s: &str) -> Result<(), InvalidValue> {
    if s.is_empty()
        || s.len() > CLIENT_NAME_MAX as usize
        || !s.bytes().all(|c| (0x20..0x7f).contains(&c))
    {
        return Err(InvalidValue(
            "client name is not 1-64 printable ASCII characters",
        ));
    }
    Ok(())
}

fn check_auth_token(s: &str) -> Result<(), InvalidValue> {
    if s.is_empty()
        || s.len() > AUTH_TOKEN_MAX as usize
        || !s.bytes().all(|c| (0x21..0x7f).contains(&c))
    {
        return Err(InvalidValue(
            "auth token is not 1-256 visible ASCII characters",
        ));
    }
    Ok(())
}

fn check_body(s: &str) -> Result<(), InvalidValue> {
    // Size first, from the length alone, so an oversized body is reported as such.
    if s.len() > (SIGNAL_BODY_MAX as usize).div_ceil(3) * 4 {
        return Err(InvalidValue("too-large: body"));
    }
    match b64_decode(s, B64, true) {
        None => Err(InvalidValue("body is not canonical base64")),
        Some(v) if v.is_empty() => Err(InvalidValue("body is empty")),
        Some(v) if v.len() > SIGNAL_BODY_MAX as usize => Err(InvalidValue("too-large: body")),
        Some(_) => Ok(()),
    }
}

fn is_url_safe(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'-' || c == b'_'
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub(crate) fn b64_encode(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let chars = chunk.len() + 1;
        for i in 0..4 {
            if i < chars {
                out.push(char::from(alphabet[((n >> (18 - 6 * i)) & 0x3F) as usize]));
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

/// Strict decoder: rejects anything that would not re-encode to the same text.
pub(crate) fn b64_decode(s: &str, alphabet: &[u8; 64], pad: bool) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    let data = if pad {
        if !bytes.len().is_multiple_of(4) {
            return None;
        }
        let n = bytes.iter().rev().take_while(|&&b| b == b'=').count();
        if n > 2 {
            return None;
        }
        &bytes[..bytes.len() - n]
    } else {
        if bytes.len() % 4 == 1 {
            return None;
        }
        bytes
    };
    let mut out = Vec::with_capacity(data.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0;
    for &c in data {
        let v = u32::try_from(alphabet.iter().position(|&a| a == c)?).ok()?;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xFF) as u8);
        }
    }
    // Leftover bits must be zero (canonical form).
    if acc & ((1 << bits) - 1) != 0 {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ulid_from_parts_is_canonical() {
        let id = MsgId::from_parts(0x0193_5B2A_0000, 0x1234);
        assert_eq!(id.as_str().len(), 26);
        assert!(MsgId::try_from(id.as_str()).is_ok());
        assert_eq!(
            MsgId::from_parts(0, 0).as_str(),
            "00000000000000000000000000"
        );
        assert_eq!(
            MsgId::from_parts(u64::MAX, u128::MAX).as_str(),
            "7ZZZZZZZZZZZZZZZZZZZZZZZZZ"
        );
    }

    #[test]
    fn base64_round_trip_and_strictness() {
        for n in 0..10 {
            let bytes: Vec<u8> = (0..n)
                .map(|i: u8| i.wrapping_mul(37).wrapping_add(11))
                .collect();
            let s = b64_encode(&bytes, B64, true);
            assert_eq!(b64_decode(&s, B64, true).unwrap(), bytes);
            let u = b64_encode(&bytes, B64URL, false);
            assert_eq!(b64_decode(&u, B64URL, false).unwrap(), bytes);
        }
        assert!(
            b64_decode("QR==", B64, true).is_none(),
            "non-zero padding bits"
        );
        assert!(b64_decode("QQ=", B64, true).is_none());
        assert!(b64_decode("Q===", B64, true).is_none());
    }

    #[test]
    fn secrets_are_redacted_in_debug() {
        let t = AuthToken::try_from("s3cret-token").unwrap();
        assert_eq!(format!("{t:?}"), "AuthToken(***)");
        let b = Body::from_bytes(b"canary").unwrap();
        assert!(!format!("{b:?}").contains(b.as_str()));
        let r = ResumeToken::from_bytes(&[7; 16]);
        assert!(!format!("{r:?}").contains(r.as_str()));
        assert!(r.ct_eq(&ResumeToken::from_bytes(&[7; 16])));
        assert!(!r.ct_eq(&ResumeToken::from_bytes(&[8; 16])));
    }

    #[test]
    fn body_limits() {
        let max = vec![0u8; SIGNAL_BODY_MAX as usize];
        let b = Body::from_bytes(&max).unwrap();
        assert_eq!(b.decoded_len(), max.len());
        assert_eq!(b.to_bytes(), max);
        assert!(Body::from_bytes(&[]).is_err());
        assert!(Body::from_bytes(&vec![0u8; SIGNAL_BODY_MAX as usize + 1]).is_err());
    }

    #[test]
    fn nameplates_and_rooms() {
        assert_eq!(
            Nameplate::from_number(42).unwrap().room().as_str(),
            "nameplate:42"
        );
        assert!(Nameplate::from_number(0).is_err());
        assert!(Nameplate::from_number(10_000).is_err());
        assert!(Nameplate::try_from("042").is_err());
        let room = RoomId::pair(&[0xAB; 32]);
        assert_eq!(room.kind(), RoomKind::Pair);
        assert!(RoomId::try_from(room.as_str()).is_ok());
        assert_eq!(
            RoomId::try_from("nameplate:7")
                .unwrap()
                .nameplate()
                .unwrap()
                .number(),
            7
        );
        assert!(RoomId::try_from("lobby:1").is_err());
    }
}
