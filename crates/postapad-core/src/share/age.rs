//! Encrypted share bundle (`docs/SHARE.md`, "Encrypted bundles"): age v1
//! (<https://age-encryption.org/v1>) over the plain bundle bytes, either with one passphrase
//! (scrypt) or for age recipients (X25519 or hybrid post-quantum), never both. The Rust twin of
//! `packages/core/src/share/age.ts`; both pass `fixtures/share/age/`. Behind the `age` feature.

use std::fmt;
use std::io::{Read, Write};

use age::secrecy::SecretString;

/// scrypt work factor (log2 N) the writer uses: 64 MiB of memory, about a second on a phone.
pub const AGE_SCRYPT_WRITE_LOG_N: u8 = 16;
/// Readers refuse a passphrase file whose scrypt work factor is above this (1 GiB; a guard against denial of service).
pub const AGE_SCRYPT_MAX_LOG_N: u8 = 20;
/// A passphrase the writer accepts has at least this many characters (Unicode scalar values).
pub const SHARE_PASSPHRASE_MIN_CHARS: usize = 12;

const AGE_V1_LINE: &[u8] = b"age-encryption.org/v1\n";
const ARMOR_BEGIN: &[u8] = b"-----BEGIN AGE ENCRYPTED FILE-----";
const BECH32_CHARS: &str = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
/// A header line longer than this refuses the file (the longest real one, a post-quantum
/// stanza, is about 1.5 KB).
const AGE_HEADER_LINE_MAX: usize = 64 * 1024;

/// Why an encrypted bundle could not be read or written; the same codes as the TypeScript twin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareAgeErrorCode {
    /// The file is not an age v1 file (binary or armored).
    NotAge,
    /// A damaged or invalid header, armor or payload, or a passphrase stanza next to others.
    Corrupt,
    /// The passphrase file asks for scrypt above [`AGE_SCRYPT_MAX_LOG_N`].
    WorkFactorTooHigh,
    /// No passphrase and no identity were given (read), or no recipient (write).
    NoKey,
    /// None of the given passphrase or identities opens the file.
    WrongKey,
    /// A recipient or identity is not an X25519 or hybrid post-quantum age key, or the
    /// recipients mix the two kinds.
    InvalidKey,
    /// The writer's passphrase is shorter than [`SHARE_PASSPHRASE_MIN_CHARS`].
    WeakPassphrase,
    /// The writer's work factor is not from 1 to [`AGE_SCRYPT_MAX_LOG_N`].
    InvalidWorkFactor,
}

impl ShareAgeErrorCode {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotAge => "not-age",
            Self::Corrupt => "corrupt",
            Self::WorkFactorTooHigh => "work-factor-too-high",
            Self::NoKey => "no-key",
            Self::WrongKey => "wrong-key",
            Self::InvalidKey => "invalid-key",
            Self::WeakPassphrase => "weak-passphrase",
            Self::InvalidWorkFactor => "invalid-work-factor",
        }
    }
}

/// An encrypted bundle error: a stable code and an English explanation (not part of the contract).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareAgeError {
    pub code: ShareAgeErrorCode,
    pub message: String,
}

impl ShareAgeError {
    fn new(code: ShareAgeErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for ShareAgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.message, self.code.as_str())
    }
}

impl std::error::Error for ShareAgeError {}

/// What the header of an encrypted bundle says, read without any key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShareAgeHeader {
    Passphrase {
        log_n: u8,
    },
    /// The first argument of every recipient stanza, in header order (e.g. `X25519`).
    Recipients {
        stanza_types: Vec<String>,
    },
}

/// How to lock a bundle: one passphrase, or one or more recipients, all X25519 (`age1…`) or all
/// hybrid post-quantum (`age1pq1…`). No `Debug`, so a passphrase cannot end up in a log.
#[derive(Clone, Copy)]
pub enum ShareAgeLock<'a> {
    Passphrase {
        passphrase: &'a str,
        /// [`AGE_SCRYPT_WRITE_LOG_N`] unless a test needs a faster one.
        work_factor: u8,
    },
    Recipients(&'a [String]),
}

/// Keys to try when opening: a passphrase and/or identities (`AGE-SECRET-KEY-1…`,
/// `AGE-SECRET-KEY-PQ-1…`).
/// No `Debug`, so a passphrase cannot end up in a log.
#[derive(Clone, Copy, Default)]
pub struct ShareAgeKeys<'a> {
    pub passphrase: Option<&'a str>,
    pub identities: &'a [String],
}

/// True when the bytes start like an age v1 file, binary or armored (a cheap sniff, no parsing).
#[must_use]
pub fn is_age_file(data: &[u8]) -> bool {
    data.starts_with(AGE_V1_LINE) || data.starts_with(ARMOR_BEGIN)
}

/// Reads the header of an encrypted bundle without a key: passphrase (with its work factor) or
/// recipients.
///
/// # Errors
/// `not-age`, `corrupt` or `work-factor-too-high`.
pub fn inspect_share_age(data: &[u8]) -> Result<ShareAgeHeader, ShareAgeError> {
    inspect_binary(&dearmor(data)?)
}

fn bech32_tail(s: &str, prefix: &str, upper: bool, len: Option<usize>) -> bool {
    let Some(rest) = s.strip_prefix(prefix) else {
        return false;
    };
    let ok_len = len.map_or(!rest.is_empty(), |n| rest.len() == n);
    // Identities are upper case and recipients lower case, as age writes them; mixed case is refused.
    ok_len
        && rest.bytes().all(|b| {
            let lower = if upper && !b.is_ascii_lowercase() {
                b.to_ascii_lowercase()
            } else if upper {
                return false;
            } else {
                b
            };
            BECH32_CHARS.as_bytes().contains(&lower)
        })
}

fn is_x25519_recipient(s: &str) -> bool {
    bech32_tail(s, "age1", false, Some(58))
}
fn is_pq_recipient(s: &str) -> bool {
    bech32_tail(s, "age1pq1", false, None)
}
fn is_x25519_identity(s: &str) -> bool {
    bech32_tail(s, "AGE-SECRET-KEY-1", true, Some(58))
}
fn is_pq_identity(s: &str) -> bool {
    bech32_tail(s, "AGE-SECRET-KEY-PQ-1", true, Some(58))
}

fn invalid_key(what: &str) -> ShareAgeError {
    ShareAgeError::new(ShareAgeErrorCode::InvalidKey, format!("not an age {what}"))
}

#[allow(deprecated)] // age 0.13 calls X25519 "classic"; it is still the common age key and is kept.
fn parse_recipient(s: &str) -> Result<Box<dyn age::Recipient>, ShareAgeError> {
    if is_pq_recipient(s) {
        let r: age::pq::Recipient = s.parse().map_err(|_| invalid_key("recipient"))?;
        Ok(Box::new(r))
    } else if is_x25519_recipient(s) {
        let r: age::x25519::Recipient = s.parse().map_err(|_| invalid_key("recipient"))?;
        Ok(Box::new(r))
    } else {
        Err(invalid_key("recipient"))
    }
}

fn parse_identity(s: &str) -> Result<Box<dyn age::Identity>, ShareAgeError> {
    if is_pq_identity(s) {
        let i: age::pq::Identity = s.parse().map_err(|_| invalid_key("identity"))?;
        Ok(Box::new(i))
    } else if is_x25519_identity(s) {
        let i: age::x25519::Identity = s.parse().map_err(|_| invalid_key("identity"))?;
        Ok(Box::new(i))
    } else {
        Err(invalid_key("identity"))
    }
}

/// Encrypts plain bundle bytes. The output is binary age v1 (`.zip.age`); age encryption is
/// randomised.
///
/// # Errors
/// `invalid-work-factor`, `weak-passphrase`, `no-key` or `invalid-key`.
pub fn encrypt_share_bundle(
    plain: &[u8],
    lock: ShareAgeLock<'_>,
) -> Result<Vec<u8>, ShareAgeError> {
    let recipients: Vec<Box<dyn age::Recipient>> = match lock {
        ShareAgeLock::Passphrase {
            passphrase,
            work_factor,
        } => {
            if !(1..=AGE_SCRYPT_MAX_LOG_N).contains(&work_factor) {
                return Err(ShareAgeError::new(
                    ShareAgeErrorCode::InvalidWorkFactor,
                    format!("work factor must be 1 to {AGE_SCRYPT_MAX_LOG_N}"),
                ));
            }
            if passphrase.chars().count() < SHARE_PASSPHRASE_MIN_CHARS {
                return Err(ShareAgeError::new(
                    ShareAgeErrorCode::WeakPassphrase,
                    format!("a passphrase needs at least {SHARE_PASSPHRASE_MIN_CHARS} characters"),
                ));
            }
            let mut r = age::scrypt::Recipient::new(SecretString::from(passphrase.to_owned()));
            r.set_work_factor(work_factor);
            vec![Box::new(r)]
        }
        ShareAgeLock::Recipients(list) => {
            if list.is_empty() {
                return Err(ShareAgeError::new(ShareAgeErrorCode::NoKey, "no recipient"));
            }
            let parsed = list
                .iter()
                .map(|s| parse_recipient(s))
                .collect::<Result<Vec<_>, _>>()?;
            let pq = list.iter().filter(|s| is_pq_recipient(s)).count();
            if pq != 0 && pq != list.len() {
                return Err(ShareAgeError::new(
                    ShareAgeErrorCode::InvalidKey,
                    "X25519 and post-quantum recipients cannot be mixed in one file",
                ));
            }
            parsed
        }
    };
    let encryptor = age::Encryptor::with_recipients(recipients.iter().map(AsRef::as_ref))
        .map_err(|e| ShareAgeError::new(ShareAgeErrorCode::InvalidKey, e.to_string()))?;
    let mut out = Vec::with_capacity(plain.len() + 1024);
    let io = |e: std::io::Error| ShareAgeError::new(ShareAgeErrorCode::Corrupt, e.to_string());
    let mut w = encryptor.wrap_output(&mut out).map_err(io)?;
    w.write_all(plain).map_err(io)?;
    w.finish().map_err(io)?;
    Ok(out)
}

/// Decrypts an encrypted bundle (binary or armored) to the plain bundle bytes. The header is
/// checked first (so a too-high work factor is refused before any scrypt work), then the keys
/// are tried.
///
/// # Errors
/// Any [`ShareAgeErrorCode`] a reader can give.
pub fn decrypt_share_bundle(data: &[u8], keys: ShareAgeKeys<'_>) -> Result<Vec<u8>, ShareAgeError> {
    let binary = dearmor(data)?;
    inspect_binary(&binary)?;
    if keys.passphrase.is_none() && keys.identities.is_empty() {
        return Err(ShareAgeError::new(
            ShareAgeErrorCode::NoKey,
            "no passphrase or identity given",
        ));
    }
    let mut identities: Vec<Box<dyn age::Identity>> = Vec::new();
    if let Some(p) = keys.passphrase {
        let mut i = age::scrypt::Identity::new(SecretString::from(p.to_owned()));
        // A fixed cap, never the library's default derived from this machine's speed.
        i.set_max_work_factor(AGE_SCRYPT_MAX_LOG_N);
        identities.push(Box::new(i));
    }
    for s in keys.identities {
        identities.push(parse_identity(s)?);
    }
    let decryptor = age::Decryptor::new_buffered(&binary[..]).map_err(|e| map_decrypt_error(&e))?;
    let mut reader = decryptor
        .decrypt(identities.iter().map(AsRef::as_ref))
        .map_err(|e| map_decrypt_error(&e))?;
    let mut out = Vec::with_capacity(binary.len());
    reader
        .read_to_end(&mut out)
        .map_err(|e| ShareAgeError::new(ShareAgeErrorCode::Corrupt, e.to_string()))?;
    Ok(out)
}

fn map_decrypt_error(e: &age::DecryptError) -> ShareAgeError {
    use age::DecryptError as E;
    let code = match e {
        // A wrong passphrase fails the passphrase stanza's AEAD (DecryptionFailed); a wrong
        // identity matches no stanza.
        E::DecryptionFailed | E::NoMatchingKeys | E::KeyDecryptionFailed => {
            ShareAgeErrorCode::WrongKey
        }
        E::ExcessiveWork { .. } => ShareAgeErrorCode::WorkFactorTooHigh,
        E::UnknownFormat => ShareAgeErrorCode::NotAge,
        _ => ShareAgeErrorCode::Corrupt,
    };
    ShareAgeError::new(code, e.to_string())
}

/// Armored input (starts with the BEGIN line) → binary age; other input is returned as is.
fn dearmor(data: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, ShareAgeError> {
    if !data.starts_with(ARMOR_BEGIN) {
        return Ok(std::borrow::Cow::Borrowed(data));
    }
    if data.iter().any(|&b| b > 0x7e) {
        return Err(ShareAgeError::new(
            ShareAgeErrorCode::Corrupt,
            "armored file has non-ASCII bytes",
        ));
    }
    let mut out = Vec::with_capacity(data.len() / 4 * 3);
    age::armor::ArmoredReader::new(data)
        .read_to_end(&mut out)
        .map_err(|e| ShareAgeError::new(ShareAgeErrorCode::Corrupt, format!("bad armor: {e}")))?;
    Ok(std::borrow::Cow::Owned(out))
}

/// Checks the binary header lines up to `--- ` (`docs/SHARE.md`): the version line, at least one
/// stanza, a passphrase (scrypt) stanza only on its own with a canonical work factor not above the
/// cap. The full syntax and the MAC are checked by the age library while decrypting.
fn inspect_binary(data: &[u8]) -> Result<ShareAgeHeader, ShareAgeError> {
    let corrupt = |m: &str| ShareAgeError::new(ShareAgeErrorCode::Corrupt, m);
    if !data.starts_with(AGE_V1_LINE) {
        return Err(ShareAgeError::new(
            ShareAgeErrorCode::NotAge,
            "not an age v1 file",
        ));
    }
    let mut stanzas: Vec<Vec<&[u8]>> = Vec::new();
    let mut pos = AGE_V1_LINE.len();
    loop {
        let Some(len) = data[pos..].iter().position(|&b| b == b'\n') else {
            return Err(corrupt("age header has no end"));
        };
        if len > AGE_HEADER_LINE_MAX {
            return Err(corrupt("age header has no end"));
        }
        let line = &data[pos..pos + len];
        pos += len + 1;
        if line.starts_with(b"--- ") {
            break;
        }
        if let Some(args) = line.strip_prefix(b"-> ") {
            stanzas.push(args.split(|&b| b == b' ').collect());
        }
    }
    if stanzas.is_empty() {
        return Err(corrupt("age header has no recipient"));
    }
    let Some(scrypt) = stanzas.iter().find(|s| s[0] == b"scrypt") else {
        return Ok(ShareAgeHeader::Recipients {
            stanza_types: stanzas
                .iter()
                .map(|s| String::from_utf8_lossy(s[0]).into_owned())
                .collect(),
        });
    };
    if stanzas.len() != 1 {
        return Err(corrupt(
            "a passphrase stanza must be the only one in the header",
        ));
    }
    let log_n = match scrypt.as_slice() {
        [_, _, n] if !n.is_empty() && n[0] != b'0' && n.iter().all(u8::is_ascii_digit) => *n,
        _ => return Err(corrupt("invalid passphrase stanza")),
    };
    // At most two digits here, so the parse cannot overflow.
    let value = if log_n.len() > 2 {
        None
    } else {
        std::str::from_utf8(log_n)
            .ok()
            .and_then(|s| s.parse::<u8>().ok())
    };
    match value {
        Some(v) if v <= AGE_SCRYPT_MAX_LOG_N => Ok(ShareAgeHeader::Passphrase { log_n: v }),
        _ => Err(ShareAgeError::new(
            ShareAgeErrorCode::WorkFactorTooHigh,
            format!(
                "passphrase work factor {} is above {AGE_SCRYPT_MAX_LOG_N}",
                String::from_utf8_lossy(log_n)
            ),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALICE_ID: &str =
        "AGE-SECRET-KEY-1VJTDZ8RMRU5HM0YP0MTQA37FQRHDTLH2YVQFNGWDGA2THWEZ09EQCNU84E";

    fn header(lines: &str) -> Vec<u8> {
        format!("age-encryption.org/v1\n{lines}--- AAAA\n").into_bytes()
    }

    #[test]
    fn sniff() {
        assert!(is_age_file(b"age-encryption.org/v1\n-> X25519 a\n"));
        assert!(is_age_file(b"-----BEGIN AGE ENCRYPTED FILE-----\n"));
        assert!(!is_age_file(b"PK\x03\x04"));
        assert!(!is_age_file(b" age-encryption.org/v1\n"));
    }

    #[test]
    fn inspect_cases() {
        let code = |d: &[u8]| inspect_share_age(d).unwrap_err().code;
        assert_eq!(code(b"PK\x03\x04"), ShareAgeErrorCode::NotAge);
        assert_eq!(
            code(b"age-encryption.org/v1\n-> X25519 a\n"),
            ShareAgeErrorCode::Corrupt
        );
        assert_eq!(code(&header("")), ShareAgeErrorCode::Corrupt);
        assert_eq!(
            inspect_share_age(&header("-> scrypt c2FsdA 16\nAAAA\n")),
            Ok(ShareAgeHeader::Passphrase { log_n: 16 })
        );
        assert_eq!(
            inspect_share_age(&header("-> scrypt c2FsdA 20\nAAAA\n")),
            Ok(ShareAgeHeader::Passphrase { log_n: 20 })
        );
        for n in ["21", "99", "100", "18446744073709551617"] {
            let h = header(&format!("-> scrypt c2FsdA {n}\nAAAA\n"));
            assert_eq!(code(&h), ShareAgeErrorCode::WorkFactorTooHigh, "{n}");
        }
        for n in ["016", "0", "1a", ""] {
            let h = header(&format!("-> scrypt c2FsdA {n}\nAAAA\n"));
            assert_eq!(code(&h), ShareAgeErrorCode::Corrupt, "{n}");
        }
        assert_eq!(
            code(&header("-> scrypt c2FsdA\nAAAA\n")),
            ShareAgeErrorCode::Corrupt
        );
        assert_eq!(
            code(&header("-> scrypt c2FsdA 10\nAAAA\n-> X25519 a\nAAAA\n")),
            ShareAgeErrorCode::Corrupt
        );
        assert_eq!(
            inspect_share_age(&header("-> X25519 a\nAAAA\n-> mlkem768x25519 b\nAAAA\n")),
            Ok(ShareAgeHeader::Recipients {
                stanza_types: vec!["X25519".into(), "mlkem768x25519".into()]
            })
        );
    }

    #[test]
    fn key_shapes() {
        assert!(is_x25519_identity(ALICE_ID));
        assert!(!is_x25519_identity(&ALICE_ID.to_lowercase()));
        assert!(!is_pq_identity(ALICE_ID));
        assert!(!is_x25519_recipient("age1"));
        assert!(!is_x25519_recipient(
            "AGE1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"
        ));
        assert!(is_pq_recipient("age1pq1qqqq"));
        assert!(!is_pq_recipient("age1pq1"));
        assert!(!is_pq_recipient("age1pq1QQQQ"));
    }

    #[test]
    fn writer_checks() {
        let code = |lock| encrypt_share_bundle(b"x", lock).unwrap_err().code;
        let p = |passphrase, work_factor| ShareAgeLock::Passphrase {
            passphrase,
            work_factor,
        };
        assert_eq!(
            code(p("0123456789a", 10)),
            ShareAgeErrorCode::WeakPassphrase
        );
        assert_eq!(
            code(p("주간 회의 열두 글자다", 0)),
            ShareAgeErrorCode::InvalidWorkFactor
        );
        assert_eq!(
            code(p("0123456789ab", 21)),
            ShareAgeErrorCode::InvalidWorkFactor
        );
        assert_eq!(
            code(ShareAgeLock::Recipients(&[])),
            ShareAgeErrorCode::NoKey
        );
        assert_eq!(
            code(ShareAgeLock::Recipients(&["age1xyz".into()])),
            ShareAgeErrorCode::InvalidKey
        );
    }

    #[test]
    fn round_trip_and_reader_errors() {
        let plain = b"PK\x05\x06 any bytes".repeat(5000);
        let lock = ShareAgeLock::Passphrase {
            passphrase: "주간 회의 열두 글자다",
            work_factor: 10,
        };
        let enc = encrypt_share_bundle(&plain, lock).unwrap();
        assert_eq!(
            inspect_share_age(&enc),
            Ok(ShareAgeHeader::Passphrase { log_n: 10 })
        );
        let open = |passphrase, identities: &[String]| {
            decrypt_share_bundle(
                &enc,
                ShareAgeKeys {
                    passphrase,
                    identities,
                },
            )
        };
        assert_eq!(open(Some("주간 회의 열두 글자다"), &[]).unwrap(), plain);
        assert_eq!(
            open(Some("wrong"), &[]).unwrap_err().code,
            ShareAgeErrorCode::WrongKey
        );
        assert_eq!(open(None, &[]).unwrap_err().code, ShareAgeErrorCode::NoKey);
        assert_eq!(
            open(None, &[ALICE_ID.into()]).unwrap_err().code,
            ShareAgeErrorCode::WrongKey
        );
        assert_eq!(
            open(None, &["AGE-SECRET-KEY-1XYZ".into()])
                .unwrap_err()
                .code,
            ShareAgeErrorCode::InvalidKey
        );
        let mut cut = enc.clone();
        cut.truncate(enc.len() - 10);
        let keys = ShareAgeKeys {
            passphrase: Some("주간 회의 열두 글자다"),
            identities: &[],
        };
        assert_eq!(
            decrypt_share_bundle(&cut, keys).unwrap_err().code,
            ShareAgeErrorCode::Corrupt
        );
        let mut flipped = enc.clone();
        let last = flipped.len() - 1;
        flipped[last] ^= 1;
        assert_eq!(
            decrypt_share_bundle(&flipped, keys).unwrap_err().code,
            ShareAgeErrorCode::Corrupt
        );
    }

    #[test]
    fn recipients_round_trip() {
        let x: age::x25519::Identity = ALICE_ID.parse().unwrap();
        let x_pub = x.to_public().to_string();
        let pq = age::pq::Identity::generate();
        let pq_id = age::secrecy::ExposeSecret::expose_secret(&pq.to_string()).to_owned();
        let pq_pub = pq.to_public().to_string();
        assert!(is_x25519_recipient(&x_pub) && is_pq_recipient(&pq_pub) && is_pq_identity(&pq_id));
        for (rcpt, id) in [(&x_pub, ALICE_ID.to_owned()), (&pq_pub, pq_id.clone())] {
            let enc = encrypt_share_bundle(
                b"bundle",
                ShareAgeLock::Recipients(std::slice::from_ref(rcpt)),
            )
            .unwrap();
            let keys = [id];
            let got = decrypt_share_bundle(
                &enc,
                ShareAgeKeys {
                    passphrase: None,
                    identities: &keys,
                },
            );
            assert_eq!(got.unwrap(), b"bundle");
        }
        assert_eq!(
            encrypt_share_bundle(b"x", ShareAgeLock::Recipients(&[x_pub, pq_pub]))
                .unwrap_err()
                .code,
            ShareAgeErrorCode::InvalidKey
        );
    }
}
