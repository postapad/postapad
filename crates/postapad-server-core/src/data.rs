//! The data directory: where everything lives, safe file writes, and the vault registry.
//!
//! Removing a vault moves its folder to `archive/vaults/` (user data is never deleted).

use crate::{Error, Result};
use postapad_core::format::WINDOWS_RESERVED_NAMES;
use postapad_vault::{FolderVault, OpenOptions};
use serde::{Serialize, de::DeserializeOwned};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Writes `bytes` to `path` so a reader (or a crash) sees either the old or the new file, never a mix:
/// write a unique temporary file in the same directory, flush it to disk, then rename over the target.
/// Concurrent writers each use their own temporary name; the last rename wins.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().ok_or(Error::Invalid("path has no parent"))?;
    let name = path
        .file_name()
        .ok_or(Error::Invalid("path has no file name"))?;
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut tmp_name = name.to_os_string();
    tmp_name.push(format!(".{}.{n}.tmp", std::process::id()));
    let tmp = dir.join(tmp_name);
    let result = (|| -> std::io::Result<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        // Best effort; a leftover temporary file is harmless and never read.
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(Error::Io)
}

/// Writes `value` as pretty JSON (atomic).
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let mut s = serde_json::to_string_pretty(value).map_err(|e| Error::Format(e.to_string()))?;
    s.push('\n');
    atomic_write(path, s.as_bytes())
}

/// An exclusive advisory lock on `<path>.lock`, held until dropped. It serialises read-modify-write
/// cycles of a data file between processes (the running server and the command line), which an
/// in-process mutex cannot do. The lock file stays on disk and holds nothing.
#[derive(Debug)]
pub struct FileLock {
    file: fs::File,
}

impl FileLock {
    /// Waits for and takes the lock that belongs to `path`.
    pub fn acquire(path: &Path) -> Result<FileLock> {
        let mut name = path
            .file_name()
            .ok_or(Error::Invalid("path has no file name"))?
            .to_os_string();
        name.push(".lock");
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_file_name(name))?;
        file.lock()?;
        Ok(FileLock { file })
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Reads JSON; a missing file is `Ok(None)`.
pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read(path) {
        Ok(b) => serde_json::from_slice(&b)
            .map(Some)
            .map_err(|e| Error::Format(format!("{}: {e}", path.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::Io(e)),
    }
}

/// Writes a secret file atomically with owner-only permissions (Unix); an existing file is kept.
fn write_secret(path: &Path, bytes: &[u8]) -> Result<()> {
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("{}.{n}.tmp", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut o = fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        // A hard link fails when the target exists, so a concurrent first start keeps one key.
        fs::hard_link(&tmp, path)
    })();
    let _ = fs::remove_file(&tmp);
    match result {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(Error::Io(e)),
    }
}

/// A vault id is a short ASCII slug, so it is always a single safe path component.
#[must_use]
pub fn is_valid_vault_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        && !id.starts_with('-')
        && !WINDOWS_RESERVED_NAMES
            .iter()
            .any(|r| r.eq_ignore_ascii_case(id))
}

/// A note id is a ULID (26 Crockford base32 characters).
#[must_use]
pub fn is_valid_note_id(id: &str) -> bool {
    id.len() == 26
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
}

/// The server data directory.
#[derive(Debug, Clone)]
pub struct DataDir {
    root: PathBuf,
}

impl DataDir {
    /// Creates the directory skeleton (idempotent) and returns the handle. `root` must be absolute.
    pub fn init(root: &Path) -> Result<DataDir> {
        if !root.is_absolute() {
            return Err(Error::Invalid("data directory must be an absolute path"));
        }
        let d = DataDir {
            root: root.to_path_buf(),
        };
        for p in [
            d.root.clone(),
            d.vaults_dir(),
            d.state_root(),
            d.keys_dir(),
            d.archive_dir(),
        ] {
            fs::create_dir_all(p)?;
        }
        Ok(d)
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }
    #[must_use]
    pub fn config_path(&self) -> PathBuf {
        self.root.join("server.toml")
    }
    #[must_use]
    pub fn members_path(&self) -> PathBuf {
        self.root.join("members.json")
    }
    #[must_use]
    pub fn invites_path(&self) -> PathBuf {
        self.root.join("invites.json")
    }
    #[must_use]
    pub fn keys_dir(&self) -> PathBuf {
        self.root.join("keys")
    }

    /// A 32-byte secret in `keys/<name>.key`, created from OS randomness on first use (owner-only
    /// permissions on Unix). Used for the server's Noise private key (`server`) and the invite MAC
    /// key (`invite`). Never logged.
    pub fn secret_key(&self, name: &str) -> Result<[u8; 32]> {
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_lowercase()) {
            return Err(Error::Invalid("invalid key name"));
        }
        let path = self.keys_dir().join(format!("{name}.key"));
        match fs::read(&path) {
            Ok(b) => {
                return <[u8; 32]>::try_from(b.as_slice())
                    .map_err(|_| Error::Format(format!("{}: not a 32-byte key", path.display())));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(Error::Io(e)),
        }
        fs::create_dir_all(self.keys_dir())?;
        write_secret(&path, &crate::random_bytes::<32>()?)?;
        // Read back: after a concurrent first start the file holds the other process's key.
        <[u8; 32]>::try_from(fs::read(&path)?.as_slice())
            .map_err(|_| Error::Format(format!("{}: not a 32-byte key", path.display())))
    }
    #[must_use]
    pub fn vaults_dir(&self) -> PathBuf {
        self.root.join("vaults")
    }
    #[must_use]
    pub fn state_root(&self) -> PathBuf {
        self.root.join("state")
    }
    #[must_use]
    pub fn archive_dir(&self) -> PathBuf {
        self.root.join("archive")
    }

    /// `vaults/<id>`.
    pub fn vault_dir(&self, id: &str) -> Result<PathBuf> {
        check_id(id)?;
        Ok(self.vaults_dir().join(id))
    }

    /// `state/<id>` (derived state and `policy.json`).
    pub fn state_dir(&self, id: &str) -> Result<PathBuf> {
        check_id(id)?;
        Ok(self.state_root().join(id))
    }

    /// `state/<id>/policy.json`, creating the state directory.
    pub fn policy_path(&self, id: &str) -> Result<PathBuf> {
        let d = self.state_dir(id)?;
        fs::create_dir_all(&d)?;
        Ok(d.join("policy.json"))
    }

    #[must_use]
    pub fn vault_exists(&self, id: &str) -> bool {
        self.vault_dir(id).is_ok_and(|p| p.is_dir())
    }

    /// Ids of all vaults, sorted.
    pub fn list_vaults(&self) -> Result<Vec<String>> {
        let mut out = Vec::new();
        for e in fs::read_dir(self.vaults_dir())? {
            let e = e?;
            if e.file_type()?.is_dir()
                && let Some(n) = e.file_name().to_str()
                && is_valid_vault_id(n)
            {
                out.push(n.to_string());
            }
        }
        out.sort();
        Ok(out)
    }

    /// Creates an empty folder vault. Fails if the id is taken (including by an archived copy's live twin).
    pub fn create_vault(&self, id: &str) -> Result<FolderVault> {
        let dir = self.vault_dir(id)?;
        if dir.exists() {
            return Err(Error::AlreadyExists("vault already exists"));
        }
        fs::create_dir(&dir)?;
        self.open_vault(id)
    }

    /// Opens an existing vault through `postapad-vault` (which confines every later path access and keeps
    /// the one-writer lock). The folder must be absolute and canonicalisable; the data dir root is.
    pub fn open_vault(&self, id: &str) -> Result<FolderVault> {
        let dir = self.vault_dir(id)?;
        if !dir.is_dir() {
            return Err(Error::NotFound("no such vault"));
        }
        FolderVault::open(
            &dir,
            OpenOptions {
                create: false,
                cache_dir: Some(self.state_dir(id)?.join("scan")),
            },
        )
        .map_err(Error::Vault)
    }

    /// Takes the vault out of service by moving its folder (and derived state) to
    /// `archive/vaults/<id>-<time>/`. Nothing is deleted. Returns the archive folder.
    pub fn archive_vault(&self, id: &str, now_ms: i64) -> Result<PathBuf> {
        let dir = self.vault_dir(id)?;
        if !dir.is_dir() {
            return Err(Error::NotFound("no such vault"));
        }
        let dest_root = self
            .archive_dir()
            .join("vaults")
            .join(format!("{id}-{now_ms}"));
        fs::create_dir_all(&dest_root)?;
        let dest = dest_root.join("vault");
        if dest.exists() {
            return Err(Error::AlreadyExists("archive target exists"));
        }
        fs::rename(&dir, &dest)?;
        let state = self.state_dir(id)?;
        if state.is_dir() {
            fs::rename(&state, dest_root.join("state"))?;
        }
        Ok(dest_root)
    }
}

fn check_id(id: &str) -> Result<()> {
    if is_valid_vault_id(id) {
        Ok(())
    } else {
        Err(Error::Invalid("invalid vault id"))
    }
}
