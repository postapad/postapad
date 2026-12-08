//! One-time invites. The code is shown once to the owner; only a salted SHA-256 of it is stored.
//! An invite has a vault, a role and an expiry, and works exactly once. Used and expired invites stay in
//! the file as history (never deleted).

use crate::data;
use crate::members::{Member, Members, Role};
use crate::{Error, Result, ct_eq, hex, random_bytes};
use postapad_vault::sha256::sha256;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

/// Default time to live: 10 minutes.
pub const DEFAULT_TTL_MS: i64 = 10 * 60 * 1000;
/// Longest allowed time to live: 7 days.
pub const MAX_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LEN: usize = 10;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub id: String,
    pub vault: String,
    pub role: Role,
    pub salt: String,
    /// Hex SHA-256 of `salt || normalized code`.
    pub secret_hash: String,
    pub created_by: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub used_at: Option<i64>,
    pub used_by: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    version: u32,
    invites: Vec<Invite>,
}

/// Brings a typed code to its canonical form: upper case, no separators, Crockford look-alikes folded.
fn normalize_code(code: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(CODE_LEN);
    for c in code.bytes() {
        let c = match c.to_ascii_uppercase() {
            b'-' | b' ' => continue,
            b'O' => b'0',
            b'I' | b'L' => b'1',
            x => x,
        };
        if !ALPHABET.contains(&c) {
            return None;
        }
        out.push(c);
    }
    (out.len() == CODE_LEN).then_some(out)
}

fn hash_code(salt: &[u8], code: &[u8]) -> String {
    let mut buf = salt.to_vec();
    buf.extend_from_slice(code);
    hex(&sha256(&buf))
}

fn format_code(code: &[u8]) -> String {
    let s = String::from_utf8_lossy(code);
    format!("{}-{}", &s[..5], &s[5..])
}

/// The invites file, serialised by a lock.
#[derive(Debug)]
pub struct Invites {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Invites {
    #[must_use]
    pub fn new(path: PathBuf) -> Invites {
        Invites {
            path,
            lock: Mutex::new(()),
        }
    }

    fn with<T>(&self, op: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut f = data::read_json::<File>(&self.path)?.unwrap_or_default();
        let out = op(&mut f)?;
        f.version = 1;
        data::write_json(&self.path, &f)?;
        Ok(out)
    }

    /// Creates an invite and returns the code (`XXXXX-XXXXX`). This is the only time the code exists in
    /// clear; callers must not log it.
    pub fn create(
        &self,
        vault: &str,
        role: Role,
        created_by: &str,
        ttl_ms: i64,
        now_ms: i64,
    ) -> Result<String> {
        if !data::is_valid_vault_id(vault) {
            return Err(Error::Invalid("invalid vault id"));
        }
        if ttl_ms <= 0 || ttl_ms > MAX_TTL_MS {
            return Err(Error::Invalid("invite lifetime out of range"));
        }
        let raw = random_bytes::<CODE_LEN>()?;
        let code: Vec<u8> = raw.iter().map(|b| ALPHABET[usize::from(b & 31)]).collect();
        let salt = random_bytes::<16>()?;
        let id = hex(&random_bytes::<8>()?);
        let invite = Invite {
            id,
            vault: vault.to_string(),
            role,
            salt: hex(&salt),
            secret_hash: hash_code(&salt, &code),
            created_by: created_by.to_string(),
            created_at: now_ms,
            expires_at: now_ms.saturating_add(ttl_ms),
            used_at: None,
            used_by: None,
        };
        self.with(|f| {
            f.invites.push(invite);
            Ok(())
        })?;
        Ok(format_code(&code))
    }

    /// Consumes the invite for `code` if it exists, is unused and has not expired, and records `used_by`.
    /// Unknown, expired and used codes all give `InviteRejected`. The "used" mark is on disk before this
    /// returns, so a crash cannot leave a redeemable invite behind a granted membership.
    pub fn redeem(&self, code: &str, used_by: &str, now_ms: i64) -> Result<Invite> {
        let code = normalize_code(code).ok_or(Error::InviteRejected)?;
        self.with(|f| {
            let mut hit = None;
            for (i, inv) in f.invites.iter().enumerate() {
                let salt = unhex(&inv.salt);
                // Every invite is hashed and compared, so timing does not reveal which one matched.
                let h = hash_code(&salt, &code);
                if ct_eq(h.as_bytes(), inv.secret_hash.as_bytes()) {
                    hit = Some(i);
                }
            }
            let i = hit.ok_or(Error::InviteRejected)?;
            let inv = &mut f.invites[i];
            if inv.used_at.is_some() || now_ms >= inv.expires_at {
                return Err(Error::InviteRejected);
            }
            inv.used_at = Some(now_ms);
            inv.used_by = Some(used_by.to_string());
            Ok(inv.clone())
        })
    }

    /// All invites (hashes only), for the owner's list.
    pub fn list(&self) -> Result<Vec<Invite>> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(data::read_json::<File>(&self.path)?
            .unwrap_or_default()
            .invites)
    }

    /// Expires an unused invite right away (it stays in the file).
    pub fn revoke(&self, id: &str, now_ms: i64) -> Result<()> {
        self.with(|f| {
            let inv = f
                .invites
                .iter_mut()
                .find(|i| i.id == id)
                .ok_or(Error::NotFound("no such invite"))?;
            inv.expires_at = inv.expires_at.min(now_ms);
            Ok(())
        })
    }
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap_or(0))
        .collect()
}

/// Redeems `code` for the device `noise_pub` and adds it to the vault with the invite's role.
pub fn redeem_into_members(
    invites: &Invites,
    members: &Members,
    code: &str,
    noise_pub: &str,
    name: &str,
    person: &str,
    now_ms: i64,
) -> Result<Member> {
    let pub_hex = crate::members::normalize_pub(noise_pub)?;
    let inv = invites.redeem(code, &pub_hex, now_ms)?;
    members.grant(
        &pub_hex,
        name,
        person,
        &inv.vault,
        inv.role,
        &inv.created_by,
        now_ms,
    )
}
