//! Small encoders the host needs: base64, Crockford base32, ULIDs, RFC 3339 times, hex.

use postapad_vault::sha256::{hex, sha256};

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Standard base64 with padding.
#[must_use]
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(char::from(B64[((n >> (18 - 6 * i)) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Inverse of [`base64_encode`]; `None` for anything that is not canonical padded base64.
#[must_use]
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    if !b.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(b.len() / 4 * 3);
    for (ci, chunk) in b.chunks(4).enumerate() {
        let last = ci == b.len() / 4 - 1;
        let pad = chunk.iter().rev().take_while(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut n = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            let v = if i >= 4 - pad {
                0
            } else {
                u32::try_from(B64.iter().position(|&x| x == c)?).ok()?
            };
            n = (n << 6) | v;
        }
        let bytes = n.to_be_bytes();
        out.extend_from_slice(&bytes[1..4 - pad]);
    }
    Some(out)
}

/// Lower-case hex of `bytes`.
#[must_use]
pub fn to_hex(bytes: &[u8]) -> String {
    hex(bytes)
}

/// `SHA-256(token)` as lower-case hex, the form in which tokens are stored.
#[must_use]
pub fn token_hash(token: &str) -> String {
    hex(&sha256(token.as_bytes()))
}

/// Whether `s` is 64 lower-case hex characters.
#[must_use]
pub fn is_token_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// `n` random bytes from the operating system.
pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("the operating system has a random source");
    b
}

/// A new ULID for `ms` milliseconds since 1970 (upper-case Crockford base32, 26 characters).
#[must_use]
pub fn new_ulid(ms: u64) -> String {
    let mut n = (u128::from(ms & 0xFFFF_FFFF_FFFF) << 80)
        | (u128::from_be_bytes(random::<16>()) & ((1u128 << 80) - 1));
    let mut out = [b'0'; 26];
    for i in (0..26).rev() {
        out[i] = CROCKFORD[(n & 31) as usize];
        n >>= 5;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The 128-bit big-endian number of a ULID, or `None` when `s` is not one.
#[must_use]
pub fn ulid_bytes(s: &str) -> Option<[u8; 16]> {
    if s.len() != 26 {
        return None;
    }
    let mut n: u128 = 0;
    for (i, c) in s.bytes().enumerate() {
        let v = CROCKFORD
            .iter()
            .position(|&x| x == c.to_ascii_uppercase())?;
        if i == 0 && v > 7 {
            return None;
        }
        n = (n << 5) | v as u128;
    }
    Some(n.to_be_bytes())
}

/// Whether `s` has the ULID shape (any case).
#[must_use]
pub fn is_ulid(s: &str) -> bool {
    ulid_bytes(s).is_some()
}

/// 26 lower-case base32 characters from the OS random source (a device id).
#[must_use]
pub fn new_device_id() -> String {
    let b = random::<17>();
    let mut bits = 0u32;
    let mut have = 0u32;
    let mut out = String::with_capacity(26);
    for byte in b {
        bits = (bits << 8) | u32::from(byte);
        have += 8;
        while have >= 5 && out.len() < 26 {
            have -= 5;
            out.push(char::from(
                CROCKFORD[((bits >> have) & 31) as usize].to_ascii_lowercase(),
            ));
        }
    }
    out
}

/// `YYYY-MM-DDTHH:MM:SSZ` for milliseconds since 1970.
#[must_use]
pub fn rfc3339(ms: u64) -> String {
    let secs = i64::try_from(ms / 1000).unwrap_or(i64::MAX / 2);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// The text of the UTF-16 range `[offset, offset + length)` of `s` (Telegram entity offsets).
#[must_use]
pub fn utf16_slice(s: &str, offset: usize, length: usize) -> Option<String> {
    let units: Vec<u16> = s.encode_utf16().collect();
    let end = offset.checked_add(length)?;
    String::from_utf16(units.get(offset..end)?).ok()
}

/// Length of `s` in UTF-16 code units.
#[must_use]
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trip() {
        for n in 0..20u8 {
            let data: Vec<u8> = (0..n).collect();
            assert_eq!(
                base64_decode(&base64_encode(&data)).as_deref(),
                Some(&data[..])
            );
        }
        assert_eq!(base64_encode(b"Man"), "TWFu");
        assert_eq!(base64_encode(b"Ma"), "TWE=");
        assert!(base64_decode("TWE").is_none());
    }

    #[test]
    fn ulid_round_trip_and_time() {
        let u = new_ulid(1_765_704_600_000);
        assert_eq!(u.len(), 26);
        assert!(is_ulid(&u));
        assert_eq!(
            ulid_bytes("01KCFX3Z8Q7W2N4R6T8V0Y2B4D").map(|b| b[0]),
            Some(0x01)
        );
        assert!(!is_ulid("81KCFX3Z8Q7W2N4R6T8V0Y2B4D"));
    }

    #[test]
    fn rfc3339_known_dates() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(1_765_704_600_000), "2025-12-14T09:30:00Z");
    }

    #[test]
    fn device_ids_have_26_lower_case_characters() {
        let d = new_device_id();
        assert_eq!(d.len(), 26);
        assert!(
            d.bytes()
                .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
        );
    }
}
