//! Storage and access control for the Postapad server, and with the `net` feature its network endpoint
//! (`net`: `/v1/info` and the `/v1/ws` device sessions, see `docs/SERVER.md`).
//!
//! Layout on disk (see `DataDir`): `server.toml`, `members.json`, `invites.json`, `vaults/<id>/` (a plain
//! folder vault), `state/<id>/policy.json`, `archive/` (everything that was "removed"; nothing is ever deleted).
#![forbid(unsafe_code)]
#![allow(clippy::missing_errors_doc)]

#[cfg(feature = "bot")]
pub mod bot;
pub mod config;
pub mod data;
pub mod invites;
pub mod members;
#[cfg(feature = "net")]
pub mod net;
pub mod policy;

use std::fmt;

/// Everything that can go wrong in this crate. Messages never contain secrets (invite codes, keys).
#[derive(Debug)]
pub enum Error {
    Io(std::io::Error),
    /// A stored file could not be parsed (corrupt or written by a newer version).
    Format(String),
    /// A caller-supplied value is not acceptable (bad vault id, bad key, ...).
    Invalid(&'static str),
    NotFound(&'static str),
    AlreadyExists(&'static str),
    /// The action is not allowed for this member and role.
    Denied,
    /// Removing or demoting the last owner of a vault is refused.
    LastOwner,
    /// The invite code is unknown, expired or already used (deliberately indistinguishable).
    InviteRejected,
    Config(config::ConfigError),
    Vault(postapad_vault::OpenError),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Io(e) => write!(f, "I/O error: {e}"),
            Error::Format(m) => write!(f, "bad file format: {m}"),
            Error::Invalid(m) | Error::NotFound(m) | Error::AlreadyExists(m) => f.write_str(m),
            Error::Denied => f.write_str("not allowed"),
            Error::LastOwner => f.write_str("a vault must keep at least one owner"),
            Error::InviteRejected => f.write_str("invite rejected"),
            Error::Config(e) => write!(f, "{e}"),
            Error::Vault(e) => write!(f, "vault: {e:?}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// Lower-case hex of `bytes`.
pub(crate) fn hex(bytes: &[u8]) -> String {
    postapad_vault::sha256::hex(bytes)
}

/// `n` random bytes from the OS.
pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|_| Error::Io(std::io::Error::other("no OS randomness")))?;
    Ok(b)
}

/// HMAC-SHA256 (RFC 2104) over the vault crate's SHA-256.
pub(crate) fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    use postapad_vault::sha256::sha256;
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&sha256(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(BLOCK + msg.len());
    inner.extend(k.iter().map(|b| b ^ 0x36));
    inner.extend_from_slice(msg);
    let mut outer = Vec::with_capacity(BLOCK + 32);
    outer.extend(k.iter().map(|b| b ^ 0x5c));
    outer.extend_from_slice(&sha256(&inner));
    sha256(&outer)
}

/// Compares two byte strings without an early exit on the first difference.
pub(crate) fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests;
