//! Derivations: PAKE passwords, the Noise pre-shared key, the pair key, daily room names and
//! fingerprints. Every label is versioned (`…-v1`) and every output is pinned by
//! `fixtures/crypto/derive.json`.

use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::CryptoError;
use crate::keys::{KEY_LEN, key32, public_key, x25519};

/// Length of an invite secret (QR invite).
pub const INVITE_SECRET_LEN: usize = 16;
/// Number of digits after the nameplate in a short code.
pub const CODE_DIGITS: usize = 6;

/// Checks a nameplate: decimal `1`-`9999` without a leading zero (the protocol's `Nameplate`).
fn check_nameplate(nameplate: &str) -> Result<(), CryptoError> {
    let b = nameplate.as_bytes();
    let ok = (1..=4).contains(&b.len()) && b.iter().all(u8::is_ascii_digit) && b[0] != b'0';
    if ok {
        Ok(())
    } else {
        Err(CryptoError::BadInput)
    }
}

/// The SPAKE2 password of the short code `<nameplate>-<digits>`:
/// UTF-8 `"postapad-code-v1 <nameplate>-<digits>"`.
///
/// # Errors
/// [`CryptoError::BadInput`] unless `nameplate` is `1`-`9999` without a leading zero and `digits`
/// is exactly six ASCII digits.
pub fn code_password(nameplate: &str, digits: &str) -> Result<Vec<u8>, CryptoError> {
    check_nameplate(nameplate)?;
    if digits.len() != CODE_DIGITS || !digits.bytes().all(|c| c.is_ascii_digit()) {
        return Err(CryptoError::BadInput);
    }
    Ok(format!("postapad-code-v1 {nameplate}-{digits}").into_bytes())
}

/// The SPAKE2 password of a QR invite: UTF-8
/// `"postapad-invite-v1 <nameplate>-<secret as 32 lower-case hex digits>"`.
///
/// # Errors
/// [`CryptoError::BadInput`] for a malformed nameplate or a secret that is not 16 bytes.
pub fn invite_password(nameplate: &str, secret: &[u8]) -> Result<Vec<u8>, CryptoError> {
    check_nameplate(nameplate)?;
    if secret.len() != INVITE_SECRET_LEN {
        return Err(CryptoError::BadInput);
    }
    let mut s = format!("postapad-invite-v1 {nameplate}-");
    for b in secret {
        s.push(char::from(HEX[usize::from(b >> 4)]));
        s.push(char::from(HEX[usize::from(b & 15)]));
    }
    Ok(s.into_bytes())
}

const HEX: &[u8; 16] = b"0123456789abcdef";

/// The Noise `XXpsk3` pre-shared key from the 32-byte SPAKE2 key:
/// `HKDF-SHA256(salt = none, ikm = key, info = "postapad psk v1")`, 32 bytes.
///
/// # Errors
/// [`CryptoError::BadInput`] when `pake_key` is not 32 bytes.
pub fn pake_psk(pake_key: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
    let ikm = key32(pake_key)?;
    let mut out = [0u8; KEY_LEN];
    Hkdf::<Sha256>::new(None, &ikm)
        .expand(b"postapad psk v1", &mut out)
        .map_err(|_| CryptoError::BadInput)?;
    Ok(out)
}

/// The pair key two paired devices share, computable by each from its own private key and the
/// other's public key: `HKDF-SHA256(salt = lower public key ‖ higher public key (byte order),
/// ikm = X25519(local, remote), info = "postapad pair v1")`, 32 bytes.
///
/// # Errors
/// [`CryptoError::BadInput`] for a wrong length or when both public keys are equal,
/// [`CryptoError::WeakKey`] when `remote_public` is a low-order point.
pub fn pair_key(local_private: &[u8], remote_public: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
    let local_public = public_key(local_private)?;
    let remote_public = key32(remote_public)?;
    if local_public == remote_public {
        return Err(CryptoError::BadInput);
    }
    let shared = x25519(local_private, &remote_public)?;
    let (lo, hi) = if local_public < remote_public {
        (local_public, remote_public)
    } else {
        (remote_public, local_public)
    };
    let mut salt = [0u8; 2 * KEY_LEN];
    salt[..KEY_LEN].copy_from_slice(&lo);
    salt[KEY_LEN..].copy_from_slice(&hi);
    let mut out = [0u8; KEY_LEN];
    Hkdf::<Sha256>::new(Some(&salt), &shared)
        .expand(b"postapad pair v1", &mut out)
        .map_err(|_| CryptoError::BadInput)?;
    Ok(out)
}

/// Checks `YYYY-MM-DD` (month 01-12, day 01-31; the calendar is not checked further).
fn check_day(day: &str) -> Result<(), CryptoError> {
    let b = day.as_bytes();
    let digits = [0, 1, 2, 3, 5, 6, 8, 9];
    let shape = b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && digits.iter().all(|&i| b[i].is_ascii_digit());
    if !shape {
        return Err(CryptoError::BadInput);
    }
    let month = (b[5] - b'0') * 10 + (b[6] - b'0');
    let dom = (b[8] - b'0') * 10 + (b[9] - b'0');
    if (1..=12).contains(&month) && (1..=31).contains(&dom) {
        Ok(())
    } else {
        Err(CryptoError::BadInput)
    }
}

/// The relay room of two paired devices on one UTC day (`YYYY-MM-DD`):
/// `"pair:" + base64url-no-padding(HMAC-SHA256(key = pair key, "postapad room v1 " ‖ day))`.
/// Clients try today and yesterday around midnight UTC.
///
/// # Errors
/// [`CryptoError::BadInput`] for a pair key that is not 32 bytes or a malformed day.
pub fn pair_room(pair_key: &[u8], utc_day: &str) -> Result<String, CryptoError> {
    let key = key32(pair_key)?;
    check_day(utc_day)?;
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&key).map_err(|_| CryptoError::BadInput)?;
    mac.update(b"postapad room v1 ");
    mac.update(utc_day.as_bytes());
    let tag = mac.finalize().into_bytes();
    Ok(format!("pair:{}", base64url(&tag)))
}

/// Base64url without padding.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |acc, (i, &b)| acc | (u32::from(b) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(char::from(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize]));
        }
    }
    out
}

/// Number of five-digit groups in a fingerprint.
pub const FINGERPRINT_GROUPS: usize = 6;

/// The fingerprint of a Noise public key, for people to compare: `h = SHA-256("postapad-fp-v1" ‖
/// public key)`; group `i` (0-5) is the big-endian 40-bit number `h[5i..5i+5]` modulo 100000,
/// written as five digits; groups are separated by one space. Six groups carry about 100 bits.
///
/// # Errors
/// [`CryptoError::BadInput`] when `public` is not 32 bytes.
pub fn fingerprint(public: &[u8]) -> Result<String, CryptoError> {
    let public = key32(public)?;
    let mut h = Sha256::new();
    h.update(b"postapad-fp-v1");
    h.update(public);
    let h = h.finalize();
    let groups: Vec<String> = (0..FINGERPRINT_GROUPS)
        .map(|i| {
            let v = h[5 * i..5 * i + 5]
                .iter()
                .fold(0u64, |acc, &b| (acc << 8) | u64::from(b));
            format!("{:05}", v % 100_000)
        })
        .collect();
    Ok(groups.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_lengths() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(base64url(&[0u8; 32]).len(), 43);
    }
}
