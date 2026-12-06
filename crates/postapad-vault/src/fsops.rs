//! Atomic file replacement and create-new writes (`docs/STORAGE.md` section 7.6). The writer is single
//! threaded; these helpers hold no state.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::api::{VResult, VaultError};
use crate::confine::{ensure_dir_chain, map_io};
use crate::sha256::{hex, sha256};

pub(crate) const POSTAPAD_DIR: &str = ".postapad";

#[cfg(test)]
fn hook(point: &str) -> io::Result<()> {
    use failpoint::At;
    let armed = failpoint::ARMED.with(std::cell::Cell::get);
    if matches!(
        (armed, point),
        (Some(At::AfterTemp), "after-temp") | (Some(At::BeforeRename), "before-rename")
    ) {
        failpoint::ARMED.with(|c| c.set(None));
        return Err(io::Error::other("failpoint"));
    }
    Ok(())
}

#[cfg(not(test))]
#[allow(clippy::unnecessary_wraps)] // same signature as the test hook
fn hook(_point: &str) -> io::Result<()> {
    Ok(())
}

fn injected(e: &io::Error) -> bool {
    cfg!(test) && e.kind() == io::ErrorKind::Other && e.to_string() == "failpoint"
}

/// Milliseconds since the Unix epoch.
#[must_use]
pub fn now_ms() -> i64 {
    system_time_ms(SystemTime::now())
}

pub(crate) fn system_time_ms(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

/// The current time as the file system of `root` stamps it: the modification time of a probe
/// file written in `.postapad` and removed again. Unlike [`now_ms`] it shares the clock (and
/// the timestamp granularity) of the note files, also on a network share whose server clock
/// differs from ours. Returns 0 (which makes every entry unreliable) when the probe fails.
/// Only called for a writable vault that keeps a scan index.
pub(crate) fn fs_clock_ms(root: &Path) -> i64 {
    let probe = root.join(POSTAPAD_DIR).join(format!(
        "{CLOCK_PROBE_PREFIX}{}{CLOCK_PROBE_SUFFIX}",
        token()
    ));
    let t = fs::write(&probe, b"x")
        .and_then(|()| fs::metadata(&probe))
        .and_then(|m| m.modified())
        .map_or(0, system_time_ms);
    let _ = fs::remove_file(&probe);
    t
}

const CLOCK_PROBE_PREFIX: &str = "clock.";
const CLOCK_PROBE_SUFFIX: &str = ".tmp";

/// Removes probe files a crash left in `.postapad` (between the write and the remove). Only
/// regular files are removed, never links or folders.
pub(crate) fn remove_clock_probes(root: &Path) {
    let Ok(items) = fs::read_dir(root.join(POSTAPAD_DIR)) else {
        return;
    };
    for item in items.flatten() {
        let name = item.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(CLOCK_PROBE_PREFIX)
            && name.ends_with(CLOCK_PROBE_SUFFIX)
            && item.file_type().is_ok_and(|t| t.is_file())
        {
            let _ = fs::remove_file(item.path());
        }
    }
}

/// A fresh unpredictable-enough token for temporary names (uniqueness, not secrecy).
pub(crate) fn token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let seed = format!("{}-{n}-{nanos}", std::process::id());
    hex(&sha256(seed.as_bytes()))[..24].to_string()
}

/// Random bytes for ULIDs, from the std hasher's per-instance random keys.
pub(crate) fn fill_random(buf: &mut [u8]) {
    use std::hash::{BuildHasher, Hasher, RandomState};
    for chunk in buf.chunks_mut(8) {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(u64::from_ne_bytes(
            token().as_bytes()[..8].try_into().unwrap_or([0; 8]),
        ));
        chunk.copy_from_slice(&h.finish().to_le_bytes()[..chunk.len()]);
    }
}

pub(crate) fn tmp_dir(root: &Path) -> VResult<PathBuf> {
    ensure_dir_chain(root, &[POSTAPAD_DIR, "tmp"])
}

fn write_temp(root: &Path, bytes: &[u8]) -> VResult<PathBuf> {
    let dir = tmp_dir(root)?;
    let path = dir.join(format!("{}.tmp", token()));
    let result = (|| -> io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    match result {
        Ok(()) => Ok(path),
        Err(e) => {
            if !injected(&e) {
                let _ = fs::remove_file(&path);
            }
            Err(map_io(&e))
        }
    }
}

/// Why `replace_atomic` did not replace.
pub(crate) enum ReplaceError {
    /// The target no longer holds the expected bytes (or is gone): an external program changed it.
    Changed,
    Failed(VaultError),
}

impl From<VaultError> for ReplaceError {
    fn from(e: VaultError) -> Self {
        ReplaceError::Failed(e)
    }
}

fn retry_delays() -> &'static [u64] {
    &[50, 100, 200, 400, 800]
}

fn is_sharing_violation(e: &io::Error) -> bool {
    cfg!(windows)
        && (e.kind() == io::ErrorKind::PermissionDenied
            || matches!(e.raw_os_error(), Some(32 | 33)))
}

/// Replaces the bytes of `target`: temp file in `.postapad/tmp`, sync, compare the target with
/// `expected` (a SHA-256 of the bytes the caller last saw; `None` skips the check), rename over.
pub(crate) fn replace_atomic(
    root: &Path,
    target: &Path,
    bytes: &[u8],
    expected: Option<[u8; 32]>,
) -> Result<(), ReplaceError> {
    let tmp = write_temp(root, bytes)?;
    let cleanup = |e: &io::Error| {
        if !injected(e) {
            let _ = fs::remove_file(&tmp);
        }
    };
    if let Err(e) = hook("after-temp") {
        cleanup(&e);
        return Err(map_io(&e).into());
    }
    let mut attempt = 0;
    loop {
        if let Some(h) = expected {
            match fs::read(target) {
                Ok(current) if sha256(&current) == h => {}
                Ok(_) => {
                    let _ = fs::remove_file(&tmp);
                    return Err(ReplaceError::Changed);
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    let _ = fs::remove_file(&tmp);
                    return Err(ReplaceError::Changed);
                }
                Err(e) if is_sharing_violation(&e) && attempt < retry_delays().len() => {
                    std::thread::sleep(std::time::Duration::from_millis(retry_delays()[attempt]));
                    attempt += 1;
                    continue;
                }
                Err(e) => {
                    cleanup(&e);
                    return Err(map_io(&e).into());
                }
            }
        }
        if let Err(e) = hook("before-rename") {
            cleanup(&e);
            return Err(map_io(&e).into());
        }
        match fs::rename(&tmp, target) {
            Ok(()) => break,
            Err(e) if is_sharing_violation(&e) && attempt < retry_delays().len() => {
                std::thread::sleep(std::time::Duration::from_millis(retry_delays()[attempt]));
                attempt += 1;
            }
            Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
                return replace_same_folder(&tmp, target, bytes);
            }
            Err(e) => {
                cleanup(&e);
                return Err(map_io(&e).into());
            }
        }
    }
    sync_parent(target);
    Ok(())
}

/// Fallback when the temp folder is on another volume: a hidden temp file next to the target.
fn replace_same_folder(tmp: &Path, target: &Path, bytes: &[u8]) -> Result<(), ReplaceError> {
    let _ = fs::remove_file(tmp);
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let local = target.with_file_name(format!(".{name}.postapad-tmp"));
    let result = (|| -> io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&local)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&local, target)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&local);
        return Err(map_io(&e).into());
    }
    sync_parent(target);
    Ok(())
}

/// Creates `target` with `bytes`, failing with `AlreadyExists` when the name is taken. The bytes
/// appear at once (hard link of a synced temp file); where hard links are unavailable a plain
/// create-new write is used.
pub(crate) fn create_new_atomic(root: &Path, target: &Path, bytes: &[u8]) -> VResult<()> {
    let tmp = write_temp(root, bytes)?;
    if let Err(e) = hook("after-temp") {
        if !injected(&e) {
            let _ = fs::remove_file(&tmp);
        }
        return Err(map_io(&e));
    }
    match fs::hard_link(&tmp, target) {
        Ok(()) => {
            let _ = fs::remove_file(&tmp);
            sync_parent(target);
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(&tmp);
            Err(map_io(&e))
        }
        Err(_) => {
            let _ = fs::remove_file(&tmp);
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .map_err(|e| map_io(&e))?;
            // The file exists now and is ours: do not leave a half-written one under the final name.
            let written = f.write_all(bytes).and_then(|()| f.sync_all());
            if let Err(e) = written {
                drop(f);
                let _ = fs::remove_file(target);
                return Err(map_io(&e));
            }
            Ok(())
        }
    }
}

/// Renames `src` to `dst` only when `dst` does not exist (create-new semantics for moves).
/// The OS no-replace rename is used (`MoveFileExW` without replace, `renameat2` with
/// `RENAME_NOREPLACE`, `renamex_np` with `RENAME_EXCL`), so a move is one atomic step and a sync
/// client sees a rename, not a new file plus a delete. Where the file system rejects it (FAT,
/// some network shares) a check followed by a rename is used.
pub(crate) fn rename_new(src: &Path, dst: &Path) -> VResult<()> {
    rename_new_with(src, dst, true)
}

fn rename_new_with(src: &Path, dst: &Path, atomic: bool) -> VResult<()> {
    let mut attempt = 0;
    let mut use_atomic = atomic;
    loop {
        let result = if use_atomic {
            match renamore::rename_exclusive(src, dst) {
                Err(e) if e.kind() == io::ErrorKind::Unsupported => {
                    use_atomic = false;
                    continue;
                }
                other => other,
            }
        } else {
            match fs::symlink_metadata(dst) {
                Ok(_) => Err(io::Error::from(io::ErrorKind::AlreadyExists)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => fs::rename(src, dst),
                Err(e) => Err(e),
            }
        };
        match result {
            Ok(()) => return Ok(()),
            Err(e) if is_sharing_violation(&e) && attempt < retry_delays().len() => {
                std::thread::sleep(std::time::Duration::from_millis(retry_delays()[attempt]));
                attempt += 1;
            }
            Err(e) => return Err(map_io(&e)),
        }
    }
}

/// Best effort: sets a file's modification time to now (a locked file keeps its time).
pub(crate) fn touch_now(path: &Path) {
    if let Ok(f) = OpenOptions::new().write(true).open(path) {
        let _ = f.set_modified(SystemTime::now());
    }
}

#[cfg(unix)]
fn sync_parent(target: &Path) {
    if let Some(parent) = target.parent()
        && let Ok(dir) = fs::File::open(parent)
    {
        let _ = dir.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_parent(_target: &Path) {}

/// Test hook that aborts a write between its steps, like a crash would.
#[cfg(test)]
pub(crate) mod failpoint {
    use std::cell::Cell;

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    pub enum At {
        AfterTemp,
        BeforeRename,
    }

    thread_local! {
        pub static ARMED: Cell<Option<At>> = const { Cell::new(None) };
    }
}

#[cfg(test)]
mod move_tests {
    use super::*;
    use crate::api::ErrorCode;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("postapad-fsops-{tag}-{}", token()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rename_new_moves_a_file_and_never_replaces() {
        let dir = scratch("move");
        let (a, b, c) = (dir.join("a"), dir.join("b"), dir.join("c"));
        fs::write(&a, b"one").unwrap();
        fs::write(&b, b"two").unwrap();
        let err = rename_new(&a, &b).unwrap_err();
        assert_eq!(err.code, ErrorCode::AlreadyExists);
        assert_eq!(fs::read(&a).unwrap(), b"one");
        assert_eq!(fs::read(&b).unwrap(), b"two");
        rename_new(&a, &c).unwrap();
        assert!(!a.exists());
        assert_eq!(fs::read(&c).unwrap(), b"one");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rename_new_moves_a_folder_and_refuses_an_existing_target() {
        let dir = scratch("folder");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::create_dir(&a).unwrap();
        fs::write(a.join("f"), b"x").unwrap();
        rename_new(&a, &b).unwrap();
        assert!(b.join("f").exists());
        fs::create_dir(&a).unwrap();
        assert_eq!(
            rename_new(&a, &b).unwrap_err().code,
            ErrorCode::AlreadyExists
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fallback_path_moves_files_and_folders_and_never_replaces() {
        let dir = scratch("fallback");
        let (a, b, c) = (dir.join("a"), dir.join("b"), dir.join("c"));
        fs::write(&a, b"one").unwrap();
        fs::write(&b, b"two").unwrap();
        let err = rename_new_with(&a, &b, false).unwrap_err();
        assert_eq!(err.code, ErrorCode::AlreadyExists);
        assert_eq!(fs::read(&a).unwrap(), b"one");
        assert_eq!(fs::read(&b).unwrap(), b"two");
        rename_new_with(&a, &c, false).unwrap();
        assert!(!a.exists());
        assert_eq!(fs::read(&c).unwrap(), b"one");
        let (d, e) = (dir.join("d"), dir.join("e"));
        fs::create_dir(&d).unwrap();
        fs::write(d.join("f"), b"x").unwrap();
        rename_new_with(&d, &e, false).unwrap();
        assert!(e.join("f").exists());
        fs::create_dir(&d).unwrap();
        assert_eq!(
            rename_new_with(&d, &e, false).unwrap_err().code,
            ErrorCode::AlreadyExists
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_move_leaves_exactly_one_name() {
        let dir = scratch("one-name");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"one").unwrap();
        rename_new(&a, &b).unwrap();
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
