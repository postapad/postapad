//! The sealed envelope of `docs/INBOX.md` section 5: a 22-byte header and an age v1 file with one
//! X25519 recipient stanza per device.

// The contract fixes X25519 recipients (the library deprecates them in favour of post-quantum ones).
#![allow(deprecated)]

use std::io::{Read, Write};

use serde_json::Value;

use crate::util::{is_ulid, ulid_bytes};

pub const MAGIC: &[u8; 4] = b"PPIN";
pub const VERSION: u8 = 1;
pub const HEADER_LEN: usize = 22;
/// The whole envelope.
pub const MAX_ENVELOPE: usize = 65_536;
/// The age plaintext.
pub const MAX_PLAINTEXT: usize = 60 * 1024;

/// Why a reader cannot open an envelope (section 5.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    TooLarge,
    NotEnvelope,
    Corrupt,
    UnsupportedVersion,
    WrongKey,
    EnvelopeMismatch,
}

impl OpenError {
    /// The code used in `fixtures/inbox/envelopes.json`.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            OpenError::TooLarge => "too-large",
            OpenError::NotEnvelope => "not-envelope",
            OpenError::Corrupt => "corrupt",
            OpenError::UnsupportedVersion => "unsupported-version",
            OpenError::WrongKey => "wrong-key",
            OpenError::EnvelopeMismatch => "envelope-mismatch",
        }
    }
}

/// Why sealing failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealError {
    /// A recipient is not an age X25519 recipient (or a weak point), or there is none.
    BadKey,
    /// The envelope would exceed [`MAX_ENVELOPE`].
    TooLarge,
    Io,
}

fn parse_recipient(s: &str) -> Result<age::x25519::Recipient, SealError> {
    let r: age::x25519::Recipient = s.parse().map_err(|_| SealError::BadKey)?;
    if recipient_bytes(s).is_none_or(|k| is_low_order(&k)) {
        return Err(SealError::BadKey);
    }
    Ok(r)
}

fn encrypt(plain: &[u8], recipients: &[age::x25519::Recipient]) -> Result<Vec<u8>, SealError> {
    let enc = age::Encryptor::with_recipients(recipients.iter().map(|r| r as &dyn age::Recipient))
        .map_err(|_| SealError::BadKey)?;
    let mut out = Vec::with_capacity(plain.len() + 512);
    let mut w = enc.wrap_output(&mut out).map_err(|_| SealError::BadKey)?;
    w.write_all(plain).map_err(|_| SealError::Io)?;
    w.finish().map_err(|_| SealError::Io)?;
    Ok(out)
}

/// Checks that `recipient` is a usable age X25519 recipient (valid checksum, not a low-order point, which
/// the age library refuses to wrap a key for).
#[must_use]
pub fn recipient_is_valid(recipient: &str) -> bool {
    recipient.starts_with("age1")
        && recipient
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && parse_recipient(recipient)
            .and_then(|r| encrypt(b"x", &[r]))
            .is_ok()
}

/// Seals `plain` (the message JSON) for `recipients` under the message id `id`.
///
/// # Errors
/// [`SealError`].
pub fn seal(id: &str, plain: &[u8], recipients: &[String]) -> Result<Vec<u8>, SealError> {
    let idb = ulid_bytes(id).ok_or(SealError::Io)?;
    if plain.len() > MAX_PLAINTEXT {
        return Err(SealError::TooLarge);
    }
    let rs: Vec<_> = recipients
        .iter()
        .map(|r| parse_recipient(r))
        .collect::<Result<_, _>>()?;
    let age_file = encrypt(plain, &rs)?;
    let mut out = Vec::with_capacity(HEADER_LEN + age_file.len());
    out.extend_from_slice(MAGIC);
    out.push(VERSION);
    out.push(0);
    out.extend_from_slice(&idb);
    out.extend_from_slice(&age_file);
    if out.len() > MAX_ENVELOPE {
        return Err(SealError::TooLarge);
    }
    Ok(out)
}

/// Opens an envelope with an age identity string. The host never does this; plugins and tests do.
///
/// # Errors
/// The first failing step of section 5.3.
pub fn open(envelope: &[u8], identity: &str) -> Result<(String, Vec<u8>), OpenError> {
    if envelope.len() > MAX_ENVELOPE {
        return Err(OpenError::TooLarge);
    }
    if envelope.len() < 4 || &envelope[..4] != MAGIC {
        return Err(OpenError::NotEnvelope);
    }
    if envelope.len() < 6 {
        return Err(OpenError::Corrupt);
    }
    if envelope[4] != VERSION || envelope[5] != 0 {
        return Err(OpenError::UnsupportedVersion);
    }
    if envelope.len() < HEADER_LEN {
        return Err(OpenError::Corrupt);
    }
    let id_bytes: [u8; 16] = envelope[6..HEADER_LEN]
        .try_into()
        .map_err(|_| OpenError::Corrupt)?;
    let ident: age::x25519::Identity = identity.parse().map_err(|_| OpenError::Corrupt)?;
    let dec =
        age::Decryptor::new_buffered(&envelope[HEADER_LEN..]).map_err(|_| OpenError::Corrupt)?;
    let mut reader = dec
        .decrypt(std::iter::once(&ident as &dyn age::Identity))
        .map_err(|e| match e {
            age::DecryptError::NoMatchingKeys => OpenError::WrongKey,
            _ => OpenError::Corrupt,
        })?;
    let mut plain = Vec::new();
    reader
        .read_to_end(&mut plain)
        .map_err(|_| OpenError::Corrupt)?;
    let v: Value = serde_json::from_slice(&plain).map_err(|_| OpenError::Corrupt)?;
    let obj = v.as_object().ok_or(OpenError::Corrupt)?;
    let version = obj
        .get("v")
        .and_then(Value::as_i64)
        .ok_or(OpenError::Corrupt)?;
    if version != 1 {
        return Err(OpenError::UnsupportedVersion);
    }
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| is_ulid(s))
        .ok_or(OpenError::Corrupt)?;
    if !obj.get("source").is_some_and(Value::is_string)
        || !obj.get("text").is_some_and(Value::is_string)
    {
        return Err(OpenError::Corrupt);
    }
    if ulid_bytes(id) != Some(id_bytes) {
        return Err(OpenError::EnvelopeMismatch);
    }
    Ok((id.to_owned(), plain))
}

const BECH32: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/// The 32 key bytes inside an `age1...` recipient (the checksum is checked by the age parser, not here).
fn recipient_bytes(recipient: &str) -> Option<[u8; 32]> {
    let data = recipient.strip_prefix("age1")?;
    let mut bits = 0u32;
    let mut have = 0u32;
    let mut out = Vec::new();
    // The last six characters are the checksum.
    let body = data.get(..data.len().checked_sub(6)?)?;
    for c in body.bytes() {
        let v = u32::try_from(BECH32.iter().position(|&x| x == c)?).ok()?;
        bits = (bits << 5) | v;
        have += 5;
        if have >= 8 {
            have -= 8;
            out.push(u8::try_from((bits >> have) & 0xff).ok()?);
        }
    }
    out.try_into().ok()
}
const SMALL: [&str; 5] = [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
];
/// Whether the X25519 public key is one of the points of small order (the age library panics instead of
/// refusing to wrap a key for them). Values are reduced modulo 2^255 - 19 first, so the non-canonical
/// encodings are covered too.
fn is_low_order(key: &[u8; 32]) -> bool {
    // p = 2^255 - 19, little endian.
    let mut p = [0xffu8; 32];
    p[0] = 0xed;
    p[31] = 0x7f;
    let mut v = *key;
    v[31] &= 0x7f;
    let ge_p = v
        .iter()
        .rev()
        .zip(p.iter().rev())
        .find(|(a, b)| a != b)
        .is_none_or(|(a, b)| a > b);
    if ge_p {
        let mut borrow = 0i16;
        for (a, b) in v.iter_mut().zip(p.iter()) {
            let d = i16::from(*a) - i16::from(*b) - borrow;
            borrow = i16::from(d < 0);
            *a = u8::try_from(d.rem_euclid(256)).unwrap_or(0);
        }
    }
    SMALL.iter().any(|h| crate::util::to_hex(&v) == *h)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bech32_polymod(values: &[u8]) -> u32 {
        const GEN: [u32; 5] = [
            0x3b6a_57b2,
            0x2650_8e6d,
            0x1ea1_19fa,
            0x3d42_33dd,
            0x2a14_62b3,
        ];
        let mut chk = 1u32;
        for v in values {
            let top = chk >> 25;
            chk = ((chk & 0x01ff_ffff) << 5) ^ u32::from(*v);
            for (i, g) in GEN.iter().enumerate() {
                if (top >> i) & 1 == 1 {
                    chk ^= g;
                }
            }
        }
        chk
    }

    /// An `age1...` string for 32 raw key bytes, with a correct checksum.
    fn recipient_of(key: &[u8; 32]) -> String {
        let mut data = Vec::new();
        let (mut bits, mut have) = (0u32, 0u32);
        for b in key {
            bits = (bits << 8) | u32::from(*b);
            have += 8;
            while have >= 5 {
                have -= 5;
                data.push(u8::try_from((bits >> have) & 31).unwrap());
            }
        }
        if have > 0 {
            data.push(u8::try_from((bits << (5 - have)) & 31).unwrap());
        }
        let mut values: Vec<u8> = b"age".iter().map(|c| c >> 5).collect();
        values.push(0);
        values.extend(b"age".iter().map(|c| c & 31));
        values.extend(&data);
        values.extend([0u8; 6]);
        let m = bech32_polymod(&values) ^ 1;
        data.extend((0..6).map(|i| u8::try_from((m >> (5 * (5 - i))) & 31).unwrap()));
        let s: String = data
            .iter()
            .map(|d| char::from(BECH32[usize::from(*d)]))
            .collect();
        format!("age1{s}")
    }

    fn unhex(s: &str) -> [u8; 32] {
        let v: Vec<u8> = (0..64)
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect();
        v.try_into().unwrap()
    }

    #[test]
    fn low_order_keys_are_refused_without_panicking() {
        let bad = [
            "0000000000000000000000000000000000000000000000000000000000000000",
            "0100000000000000000000000000000000000000000000000000000000000000",
            "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
            "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
            "0000000000000000000000000000000000000000000000000000000000000080",
        ];
        for h in bad {
            let r = recipient_of(&unhex(h));
            assert!(
                r.parse::<age::x25519::Recipient>().is_ok(),
                "test key {h} must parse"
            );
            assert!(!recipient_is_valid(&r), "{h}");
            assert!(
                seal("01KCFX3Z8Q7W2N4R6T8V0Y2B4D", b"{}", &[r]).is_err(),
                "{h}"
            );
        }
        // A real key still works, and its bytes round trip through the decoder.
        let good = "age18yl3s4zwfu95qlvewdew3t8gft650wynzng9vf6swy76xf3nn5rq8v8vgz";
        assert!(recipient_is_valid(good));
        let bytes = recipient_bytes(good).unwrap();
        assert_eq!(recipient_of(&bytes), good);
    }
}
