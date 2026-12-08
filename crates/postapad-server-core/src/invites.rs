//! One-time invites. The code is shown once to the owner; only an HMAC-SHA256 of it (keyed with a
//! server secret from `keys/`, salted per invite) is stored, so a leaked `invites.json` cannot be
//! brute-forced offline. An invite has a vault, a role and an expiry, and works exactly once. Used
//! and expired invites stay in the file as history (never deleted).

use crate::data::{self, DataDir};
use crate::members::{self, Member, Members, Role};
use crate::{Error, Result, ct_eq, hex, hmac_sha256, random_bytes};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

/// Default time to live: 10 minutes.
pub const DEFAULT_TTL_MS: i64 = 10 * 60 * 1000;
/// Longest allowed time to live: 7 days.
pub const MAX_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Most unused, unexpired invites one vault may have at once.
pub const MAX_OPEN_INVITES: usize = 100;
/// Name of the invite MAC key in `keys/`.
pub const INVITE_KEY_NAME: &str = "invite";

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LEN: usize = 10;

/// One stored invite. The salt and MAC never leave this module.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    id: String,
    vault: String,
    role: Role,
    salt: String,
    /// Hex HMAC-SHA256(server invite key, `salt || normalized code`).
    mac: String,
    created_by: String,
    created_at: i64,
    expires_at: i64,
    used_at: Option<i64>,
    used_by: Option<String>,
}

/// What owners see of an invite: no salt, no MAC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub id: String,
    pub vault: String,
    pub role: Role,
    pub created_by: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub used_at: Option<i64>,
    pub used_by: Option<String>,
}

impl From<&Stored> for Invite {
    fn from(s: &Stored) -> Invite {
        Invite {
            id: s.id.clone(),
            vault: s.vault.clone(),
            role: s.role,
            created_by: s.created_by.clone(),
            created_at: s.created_at,
            expires_at: s.expires_at,
            used_at: s.used_at,
            used_by: s.used_by.clone(),
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    version: u32,
    invites: Vec<Stored>,
}

/// Brings a typed code to its canonical form: upper case, no separators, Crockford look-alikes folded.
/// `None` when it cannot be a code (wrong length or characters).
#[must_use]
pub fn normalize_code(code: &str) -> Option<Vec<u8>> {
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

fn format_code(code: &[u8]) -> String {
    let s = String::from_utf8_lossy(code);
    format!("{}-{}", &s[..5], &s[5..])
}

/// The invites file, serialised by a lock in this process and a file lock between processes.
pub struct Invites {
    path: PathBuf,
    key: [u8; 32],
    lock: Mutex<()>,
}

impl std::fmt::Debug for Invites {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the key.
        f.debug_struct("Invites")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl Invites {
    /// Invites stored at `path`, authenticated with `key` (keep it secret, outside the file).
    #[must_use]
    pub fn new(path: PathBuf, key: [u8; 32]) -> Invites {
        Invites {
            path,
            key,
            lock: Mutex::new(()),
        }
    }

    /// The invites of a data directory, with the key `keys/invite.key` (created on first use).
    pub fn open(data: &DataDir) -> Result<Invites> {
        let key = data.secret_key(INVITE_KEY_NAME)?;
        Ok(Invites::new(data.invites_path(), key))
    }

    fn mac(&self, salt: &[u8], code: &[u8]) -> String {
        let mut msg = salt.to_vec();
        msg.extend_from_slice(code);
        hex(&hmac_sha256(&self.key, &msg))
    }

    fn with<T>(&self, op: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // The file lock covers the other process (`serve invite` next to a running server): without
        // it a stale copy written back could make a used invite valid again.
        let _file = data::FileLock::acquire(&self.path)?;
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
        let invite = Stored {
            id,
            vault: vault.to_string(),
            role,
            salt: hex(&salt),
            mac: self.mac(&salt, &code),
            created_by: created_by.to_string(),
            created_at: now_ms,
            expires_at: now_ms.saturating_add(ttl_ms),
            used_at: None,
            used_by: None,
        };
        self.with(|f| {
            let open = f
                .invites
                .iter()
                .filter(|i| i.vault == vault && i.used_at.is_none() && now_ms < i.expires_at)
                .count();
            if open >= MAX_OPEN_INVITES {
                return Err(Error::Invalid("too many open invites"));
            }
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
                // Used and expired invites stay in the file as history; they cannot match, so the
                // work per attempt grows with the open invites only.
                if inv.used_at.is_some() || now_ms >= inv.expires_at {
                    continue;
                }
                let salt = unhex(&inv.salt)?;
                // Every open invite is checked, so timing does not reveal which one matched.
                let mac = self.mac(&salt, &code);
                if ct_eq(mac.as_bytes(), inv.mac.as_bytes()) {
                    hit = Some(i);
                }
            }
            let i = hit.ok_or(Error::InviteRejected)?;
            let inv = &mut f.invites[i];
            inv.used_at = Some(now_ms);
            inv.used_by = Some(used_by.to_string());
            Ok(Invite::from(&*inv))
        })
    }

    /// The invites of one vault (without secrets), for that vault's owners.
    pub fn list(&self, vault: &str) -> Result<Vec<Invite>> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(data::read_json::<File>(&self.path)?
            .unwrap_or_default()
            .invites
            .iter()
            .filter(|i| i.vault == vault)
            .map(Invite::from)
            .collect())
    }

    /// Expires every unused invite of `vault` that the device `created_by` made (they stay in the
    /// file): used when that device is removed from the vault or is no longer an owner.
    pub fn revoke_created_by(&self, vault: &str, created_by: &str, now_ms: i64) -> Result<()> {
        self.with(|f| {
            for inv in f
                .invites
                .iter_mut()
                .filter(|i| i.vault == vault && i.created_by == created_by && i.used_at.is_none())
            {
                inv.expires_at = inv.expires_at.min(now_ms);
            }
            Ok(())
        })
    }

    /// Expires an unused invite of `vault` right away (it stays in the file). An invite of another
    /// vault is `NotFound`, like an unknown id.
    pub fn revoke(&self, id: &str, vault: &str, now_ms: i64) -> Result<()> {
        self.with(|f| {
            let inv = f
                .invites
                .iter_mut()
                .find(|i| i.id == id && i.vault == vault)
                .ok_or(Error::NotFound("no such invite"))?;
            inv.expires_at = inv.expires_at.min(now_ms);
            Ok(())
        })
    }
}

/// Bytes of a lower-case hex string; anything else is a format error (never a panic).
fn unhex(s: &str) -> Result<Vec<u8>> {
    let b = s.as_bytes();
    if !b.len().is_multiple_of(2) {
        return Err(Error::Format("invites.json: bad salt".into()));
    }
    let nibble = |c: u8| -> Result<u8> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err(Error::Format("invites.json: bad salt".into())),
        }
    };
    b.chunks(2)
        .map(|p| Ok((nibble(p[0])? << 4) | nibble(p[1])?))
        .collect()
}

/// Redeems `code` for the device `noise_pub` and adds it to the vault with the invite's role. The key,
/// name and person are checked first, so a bad profile never uses up an invite.
pub fn redeem_into_members(
    invites: &Invites,
    members: &Members,
    code: &str,
    noise_pub: &str,
    name: &str,
    person: &str,
    now_ms: i64,
) -> Result<Member> {
    let pub_hex = members::normalize_pub(noise_pub)?;
    members::check_profile(name, person)?;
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

#[cfg(test)]
pub(crate) fn unhex_for_tests(s: &str) -> Result<Vec<u8>> {
    unhex(s)
}
