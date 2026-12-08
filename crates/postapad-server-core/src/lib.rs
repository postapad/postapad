//! Storage and access control for the Postapad server. No networking: the server and the embedded server
//! build their sockets on top of this crate.
//!
//! Layout on disk (see `DataDir`): `server.toml`, `members.json`, `invites.json`, `vaults/<id>/` (a plain
//! folder vault), `state/<id>/policy.json`, `archive/` (everything that was "removed"; nothing is ever deleted).
#![forbid(unsafe_code)]
#![allow(clippy::missing_errors_doc)]

pub mod config;
pub mod data;
pub mod invites;
pub mod members;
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

/// Compares two byte strings without an early exit on the first difference.
pub(crate) fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests;
