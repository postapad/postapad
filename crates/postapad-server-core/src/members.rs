//! Members, roles and the permission matrix.
//!
//! A member is a device, identified by its Noise static public key. Roles are per vault. A "person" is only a
//! label that groups devices. Removed members are kept in `removed` and can no longer act.

use crate::data::{self, is_valid_vault_id};
use crate::{Error, Result, hex};
use postapad_vault::sha256::sha256;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Editor,
    Owner,
}

/// What a member asks to do in one vault. Every entry point of the server maps its request to one of these.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Action {
    /// list, read, revisions, subscribe (read-only sync), awareness.
    Read,
    /// create, write, move, label and attachment changes, sync updates.
    Write,
    /// trash and restore notes.
    Trash,
    /// change the vault policy mode, block notes, hand over exclusive editing.
    ManagePolicy,
    /// create invites, add, remove and re-role members.
    ManageMembers,
    /// archive the vault.
    ManageVault,
}

impl Role {
    /// The permission matrix. Viewers read; editors also write and trash; owners do everything.
    #[must_use]
    pub fn allows(self, action: Action) -> bool {
        match action {
            Action::Read => true,
            Action::Write | Action::Trash => self >= Role::Editor,
            Action::ManagePolicy | Action::ManageMembers | Action::ManageVault => {
                self == Role::Owner
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub device_id: String,
    /// 32-byte X25519 public key, lower-case hex.
    pub noise_pub: String,
    pub name: String,
    pub person: String,
    pub roles: BTreeMap<String, Role>,
    pub added_by: String,
    pub added_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedMember {
    pub member: Member,
    pub removed_at: i64,
    pub removed_by: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    version: u32,
    members: Vec<Member>,
    #[serde(default)]
    removed: Vec<RemovedMember>,
}

const VERSION: u32 = 1;

/// The device id is the first 16 bytes of SHA-256 of the public key, in hex.
#[must_use]
pub fn device_id_of(noise_pub: &[u8; 32]) -> String {
    hex(&sha256(noise_pub)[..16])
}

/// Parses a 64-character hex public key (case-insensitive) into its canonical lower-case form.
pub fn normalize_pub(s: &str) -> Result<String> {
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(s.to_ascii_lowercase())
    } else {
        Err(Error::Invalid("public key must be 64 hex characters"))
    }
}

/// Longest device name or person label, in bytes.
pub const MAX_PROFILE_BYTES: usize = 100;

/// Checks a device name and person label before anything is stored.
pub fn check_profile(name: &str, person: &str) -> Result<()> {
    if name.len() > MAX_PROFILE_BYTES || person.len() > MAX_PROFILE_BYTES {
        return Err(Error::Invalid("name too long"));
    }
    Ok(())
}

fn device_id_from_hex(pub_hex: &str) -> String {
    let mut b = [0u8; 32];
    for (i, o) in b.iter_mut().enumerate() {
        *o = u8::from_str_radix(&pub_hex[2 * i..2 * i + 2], 16).unwrap_or(0);
    }
    device_id_of(&b)
}

/// The members file with a lock around every read-modify-write (in this process and, by a file lock,
/// between the server and the command line).
#[derive(Debug)]
pub struct Members {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Members {
    #[must_use]
    pub fn new(path: PathBuf) -> Members {
        Members {
            path,
            lock: Mutex::new(()),
        }
    }

    fn load(&self) -> Result<File> {
        Ok(data::read_json::<File>(&self.path)?.unwrap_or(File {
            version: VERSION,
            ..File::default()
        }))
    }

    fn save(&self, f: &mut File) -> Result<()> {
        f.version = VERSION;
        data::write_json(&self.path, f)
    }

    fn with<T>(&self, op: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _file = data::FileLock::acquire(&self.path)?;
        let mut f = self.load()?;
        let out = op(&mut f)?;
        self.save(&mut f)?;
        Ok(out)
    }

    pub fn list(&self) -> Result<Vec<Member>> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(self.load()?.members)
    }

    pub fn get(&self, noise_pub: &str) -> Result<Option<Member>> {
        let p = normalize_pub(noise_pub)?;
        Ok(self.list()?.into_iter().find(|m| m.noise_pub == p))
    }

    #[allow(clippy::too_many_arguments)] // one flat call per invite redemption; a struct would only rename the fields
    /// Adds a device with one role in one vault, or adds the vault role to an existing device
    /// (the higher role wins, so a redeemed invite never lowers access).
    pub fn grant(
        &self,
        noise_pub: &str,
        name: &str,
        person: &str,
        vault: &str,
        role: Role,
        added_by: &str,
        now_ms: i64,
    ) -> Result<Member> {
        let p = normalize_pub(noise_pub)?;
        if !is_valid_vault_id(vault) {
            return Err(Error::Invalid("invalid vault id"));
        }
        check_profile(name, person)?;
        self.with(|f| {
            if let Some(m) = f.members.iter_mut().find(|m| m.noise_pub == p) {
                let e = m.roles.entry(vault.to_string()).or_insert(role);
                if role > *e {
                    *e = role;
                }
                return Ok(m.clone());
            }
            let m = Member {
                device_id: device_id_from_hex(&p),
                noise_pub: p,
                name: name.to_string(),
                person: if person.is_empty() {
                    name.to_string()
                } else {
                    person.to_string()
                },
                roles: BTreeMap::from([(vault.to_string(), role)]),
                added_by: added_by.to_string(),
                added_at: now_ms,
            };
            f.members.push(m.clone());
            Ok(m)
        })
    }

    /// Sets (or changes) the role of a member in a vault. Demoting the last owner is refused.
    pub fn set_role(&self, noise_pub: &str, vault: &str, role: Role) -> Result<()> {
        let p = normalize_pub(noise_pub)?;
        self.with(|f| {
            let owners = f
                .members
                .iter()
                .filter(|m| m.roles.get(vault) == Some(&Role::Owner))
                .count();
            let m = f
                .members
                .iter_mut()
                .find(|m| m.noise_pub == p)
                .ok_or(Error::NotFound("no such member"))?;
            if m.roles.get(vault) == Some(&Role::Owner) && role != Role::Owner && owners <= 1 {
                return Err(Error::LastOwner);
            }
            m.roles.insert(vault.to_string(), role);
            Ok(())
        })
    }

    /// Removes a device. Its record moves to `removed` (never deleted). Refused if it is the last owner of
    /// any vault.
    pub fn remove(&self, noise_pub: &str, removed_by: &str, now_ms: i64) -> Result<()> {
        let p = normalize_pub(noise_pub)?;
        self.with(|f| {
            let i = f
                .members
                .iter()
                .position(|m| m.noise_pub == p)
                .ok_or(Error::NotFound("no such member"))?;
            for (vault, role) in &f.members[i].roles {
                if *role == Role::Owner {
                    let owners = f
                        .members
                        .iter()
                        .filter(|m| m.roles.get(vault) == Some(&Role::Owner))
                        .count();
                    if owners <= 1 {
                        return Err(Error::LastOwner);
                    }
                }
            }
            let member = f.members.remove(i);
            f.removed.push(RemovedMember {
                member,
                removed_at: now_ms,
                removed_by: removed_by.to_string(),
            });
            Ok(())
        })
    }

    pub fn removed(&self) -> Result<Vec<RemovedMember>> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(self.load()?.removed)
    }

    /// Removes a device from one vault only (the server-wide `remove` is for the server admin). When it
    /// has no vault left, its record moves to `removed` (never deleted). Removing the last owner of the
    /// vault is refused; a device without a role in the vault is `NotFound`.
    pub fn remove_from_vault(
        &self,
        noise_pub: &str,
        vault: &str,
        removed_by: &str,
        now_ms: i64,
    ) -> Result<()> {
        let p = normalize_pub(noise_pub)?;
        self.with(|f| {
            let owners = f
                .members
                .iter()
                .filter(|m| m.roles.get(vault) == Some(&Role::Owner))
                .count();
            let i = f
                .members
                .iter()
                .position(|m| m.noise_pub == p && m.roles.contains_key(vault))
                .ok_or(Error::NotFound("no such member"))?;
            if f.members[i].roles.get(vault) == Some(&Role::Owner) && owners <= 1 {
                return Err(Error::LastOwner);
            }
            f.members[i].roles.remove(vault);
            if f.members[i].roles.is_empty() {
                let member = f.members.remove(i);
                f.removed.push(RemovedMember {
                    member,
                    removed_at: now_ms,
                    removed_by: removed_by.to_string(),
                });
            }
            Ok(())
        })
    }

    /// The current member with this device id, if any.
    pub fn find_device(&self, device_id: &str) -> Result<Option<Member>> {
        Ok(self.list()?.into_iter().find(|m| m.device_id == device_id))
    }

    /// The role of a device in a vault, if it is a current member.
    pub fn role_of(&self, noise_pub: &str, vault: &str) -> Result<Option<Role>> {
        Ok(self
            .get(noise_pub)?
            .and_then(|m| m.roles.get(vault).copied()))
    }

    /// Checks one request. Unknown keys, removed members and members without a role in this vault are `Denied`.
    /// Call it again on every message so role changes and removal apply to live sessions.
    pub fn authorize(&self, noise_pub: &str, vault: &str, action: Action) -> Result<Role> {
        match self.role_of(noise_pub, vault) {
            Ok(Some(r)) if r.allows(action) => Ok(r),
            Ok(_) | Err(Error::Invalid(_)) => Err(Error::Denied),
            Err(e) => Err(e),
        }
    }
}
