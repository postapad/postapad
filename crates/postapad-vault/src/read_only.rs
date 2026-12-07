//! A read-only view of a vault folder for tools that must never change it (for example an MCP
//! server that runs beside the app). Unlike [`crate::FolderVault`] it takes no lock, creates no
//! `.postapad` folder, recovers nothing, keeps no scan index and never probes the clock: it only
//! lists and reads. It sees the same notes as the folder vault (same scan), minus the trash.
//!
//! Confinement: the scan never follows a link (file, folder or Windows junction), every read path
//! is rebuilt from validated segments with each component checked not to be a link, and the
//! resolved path must still lie below the vault root just before the file is read.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::api::{ErrorCode, MAX_NOTE_BYTES, NoteRecord, NoteSummary, VResult, VaultError};
use crate::confine::{map_io, safe_path, validate_file_name};
use crate::folder::{OpenError, normalize_id, summary_of, utf16_cmp};
use crate::fsops::POSTAPAD_DIR;
use crate::scan::{Entry, facts_of, note_rev, scan};
use crate::sha256::sha256;

/// A note as listed by [`ReadOnlyVault::list`].
#[derive(Debug, Clone)]
pub struct ListedNote {
    pub summary: NoteSummary,
    /// The display title (FORMAT.md 3.5), as of the last refresh.
    pub display_title: String,
}

/// Read-only view of a vault folder. Call [`ReadOnlyVault::refresh`] before the first use and
/// whenever the folder may have changed; it re-reads only files whose size or modification time
/// changed.
pub struct ReadOnlyVault {
    root: PathBuf,
    notes: HashMap<String, Entry>,
}

fn not_found() -> VaultError {
    VaultError::new(ErrorCode::NotFound, "No such note.")
}

impl ReadOnlyVault {
    /// Checks that `path` is a listable folder (and that `.postapad`, when present, is a real
    /// folder) without reading any note. Relative paths are taken from the current directory.
    pub fn open(path: &Path) -> Result<ReadOnlyVault, OpenError> {
        let root = fs::canonicalize(path).map_err(|_| OpenError::NotAvailable)?;
        if !fs::metadata(&root).is_ok_and(|m| m.is_dir()) {
            return Err(OpenError::NotAvailable);
        }
        fs::read_dir(&root).map_err(|_| OpenError::NotAvailable)?;
        if let Ok(md) = fs::symlink_metadata(root.join(POSTAPAD_DIR))
            && (md.file_type().is_symlink() || !md.is_dir())
        {
            return Err(OpenError::NotAvailable);
        }
        Ok(ReadOnlyVault {
            root,
            notes: HashMap::new(),
        })
    }

    /// The canonical vault folder.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Rescans the folder, reusing what is known about files whose path, size and modification
    /// time did not change. Writes nothing.
    pub fn refresh(&mut self) -> VResult<()> {
        let s = scan(&self.root, &self.notes, false)?;
        self.notes = s.notes;
        Ok(())
    }

    /// Notes outside the trash, in vault path order (UTF-16), as of the last refresh.
    #[must_use]
    pub fn list(&self) -> Vec<ListedNote> {
        let mut out: Vec<ListedNote> = self
            .notes
            .values()
            .filter(|e| e.trashed_at.is_none())
            .map(|e| ListedNote {
                summary: summary_of(e),
                display_title: e.facts.display_title.clone(),
            })
            .collect();
        out.sort_by(|a, b| utf16_cmp(&a.summary.path, &b.summary.path));
        out
    }

    /// Whether a note with this id is outside the trash (as of the last refresh).
    #[must_use]
    pub fn contains(&self, id: &str) -> bool {
        normalize_id(id)
            .ok()
            .and_then(|id| self.notes.get(&id))
            .is_some_and(|e| e.trashed_at.is_none())
    }

    /// Reads a note outside the trash. When the file changed since the last refresh the summary
    /// describes what is on disk now. Invalid UTF-8 is replaced (U+FFFD).
    pub fn read(&self, id: &str) -> VResult<NoteRecord> {
        let id = normalize_id(id).map_err(|_| not_found())?;
        let e = self
            .notes
            .get(&id)
            .filter(|e| e.trashed_at.is_none())
            .ok_or_else(not_found)?;
        let mut segs: Vec<&str> = e.group.split('/').filter(|s| !s.is_empty()).collect();
        segs.push(&e.file_name);
        let bytes = self.read_confined(&segs, MAX_NOTE_BYTES)?;
        let summary = if sha256(&bytes) == e.hash {
            summary_of(e)
        } else {
            let mut fresh = e.clone();
            fresh.hash = sha256(&bytes);
            fresh.rev = note_rev(&fresh.group, None, &bytes);
            fresh.size = bytes.len() as u64;
            fresh.facts = facts_of(&bytes);
            summary_of(&fresh)
        };
        Ok(NoteRecord {
            summary,
            text: String::from_utf8_lossy(&bytes).into_owned(),
        })
    }

    /// Reads `labels.json` or a file below `skills/` in `.postapad/`, at most `max_bytes`.
    /// `Ok(None)` when it does not exist. Every segment must be a plain file name; any other
    /// internal file (the lock, the scan index, the trash) is refused.
    pub fn read_internal(&self, rel: &str, max_bytes: usize) -> VResult<Option<Vec<u8>>> {
        let segs = internal_segments(rel)?;
        let allowed =
            segs.len() == 2 && segs[1] == "labels.json" || segs.len() == 3 && segs[1] == "skills";
        if !allowed {
            return Err(VaultError::new(
                ErrorCode::InvalidInput,
                "Not a readable internal file.",
            ));
        }
        match self.read_confined(&segs, max_bytes) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.code == ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Names of the regular files (not links) directly in a folder below `.postapad/`, sorted;
    /// empty when the folder does not exist.
    pub fn list_internal(&self, rel: &str) -> VResult<Vec<String>> {
        let segs = internal_segments(rel)?;
        let dir = match self.confined_path(&segs) {
            Ok(p) => p,
            Err(e) if e.code == ErrorCode::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let rd = match fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(map_io(&e)),
        };
        let mut out: Vec<String> = rd
            .flatten()
            .filter(|i| i.file_type().is_ok_and(|t| t.is_file()))
            .filter_map(|i| i.file_name().into_string().ok())
            .collect();
        out.sort_by(|a, b| utf16_cmp(a, b));
        Ok(out)
    }

    /// The path of `segs` below the root: no component may be a link, it must exist, and its
    /// canonical form must lie below the root.
    fn confined_path(&self, segs: &[&str]) -> VResult<PathBuf> {
        let p = safe_path(&self.root, segs)?;
        let canon = fs::canonicalize(&p).map_err(|e| map_io(&e))?;
        if !canon.starts_with(&self.root) {
            return Err(VaultError::new(
                ErrorCode::InvalidInput,
                "A link is not allowed inside a vault.",
            ));
        }
        Ok(canon)
    }

    fn read_confined(&self, segs: &[&str], max_bytes: usize) -> VResult<Vec<u8>> {
        let p = self.confined_path(segs)?;
        let f = fs::File::open(&p).map_err(|e| map_io(&e))?;
        if !f.metadata().map_err(|e| map_io(&e))?.is_file() {
            return Err(not_found());
        }
        let mut bytes = Vec::new();
        f.take(max_bytes as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| map_io(&e))?;
        if bytes.len() > max_bytes {
            return Err(VaultError::new(
                ErrorCode::QuotaExceeded,
                "The file is too large.",
            ));
        }
        Ok(bytes)
    }
}

/// `.postapad` plus the validated segments of `rel` (each a plain file name, no `..`, no links).
fn internal_segments(rel: &str) -> VResult<Vec<&str>> {
    let mut segs = vec![POSTAPAD_DIR];
    for seg in rel.split('/') {
        validate_file_name(seg)?;
        segs.push(seg);
    }
    Ok(segs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("postapad-ro-test-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    const ID: &str = "01JD0000000000000000000001";

    fn note(id: &str, body: &str) -> String {
        format!("---\nid: {id}\npostapad: 1\n---\n{body}")
    }

    #[test]
    fn lists_and_reads_without_writing() {
        let d = temp("plain");
        fs::write(d.join(r"ab.md"), note(ID, "# A\n")).unwrap();
        fs::write(d.join("loose.md"), "no frontmatter\n").unwrap();
        let mut v = ReadOnlyVault::open(&d).unwrap();
        assert!(v.list().is_empty(), "nothing is read before a refresh");
        v.refresh().unwrap();
        let list = v.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].summary.id, ID);
        assert_eq!(list[0].display_title, "A");
        assert!(v.contains(&ID.to_lowercase()));
        assert_eq!(v.read(ID).unwrap().text, note(ID, "# A\n"));
        assert_eq!(v.read("../a").unwrap_err().code, ErrorCode::NotFound);
        assert!(
            !d.join(POSTAPAD_DIR).exists(),
            "no .postapad folder created"
        );
        // A change after the refresh is read as it is on disk.
        fs::write(d.join(r"ab.md"), note(ID, "# B\n")).unwrap();
        assert!(v.read(ID).unwrap().text.ends_with("# B\n"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn internal_files_are_confined() {
        let d = temp("internal");
        fs::create_dir_all(d.join(".postapad/skills")).unwrap();
        fs::write(d.join(".postapad/skills/s.md"), "x").unwrap();
        let v = ReadOnlyVault::open(&d).unwrap();
        assert_eq!(v.list_internal("skills").unwrap(), vec!["s.md".to_string()]);
        assert_eq!(v.read_internal("skills/s.md", 10).unwrap().unwrap(), b"x");
        assert_eq!(v.read_internal("labels.json", 10).unwrap(), None);
        assert!(v.read_internal("skills/s.md", 0).is_err());
        assert!(v.read_internal("../x", 10).is_err());
        assert!(v.read_internal("skills/../../x", 10).is_err());
        assert!(v.list_internal("missing").unwrap().is_empty());
        assert!(v.read_internal("trash/x.md", 10).is_err());
        assert!(v.read_internal("lock", 10).is_err());
        assert!(v.read_internal("skills", 10).is_err());
        assert!(v.read_internal("skills/a/b.md", 10).is_err());
        let _ = fs::remove_dir_all(&d);
    }

    fn put_trash(d: &Path, id: &str, file_name: &str, trashed_at: i64) -> PathBuf {
        let t = d.join(".postapad/trash/notes").join(id);
        fs::create_dir_all(&t).unwrap();
        fs::write(
            t.join("trash.json"),
            serde_json::json!({"fileName": file_name, "trashedAt": trashed_at, "group": ""})
                .to_string(),
        )
        .unwrap();
        t
    }

    #[test]
    fn oversized_files_are_not_read_whole() {
        let d = temp("big");
        let mut big = note(
            ID, "# Big
",
        )
        .into_bytes();
        big.resize(MAX_NOTE_BYTES + 10, b'x');
        fs::write(d.join("big.md"), &big).unwrap();
        let tid = "01JD0000000000000000000002";
        let t = put_trash(&d, tid, "n.md", 5);
        fs::write(t.join("n.md"), &big).unwrap();
        let mut v = ReadOnlyVault::open(&d).unwrap();
        v.refresh().unwrap();
        assert!(v.list().is_empty());
        assert!(!v.contains(ID));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn trash_entries_are_cached_and_names_validated() {
        let d = temp("trash");
        let tid = "01JD0000000000000000000002";
        let t = put_trash(&d, tid, "n.md", 5);
        fs::write(
            t.join("n.md"),
            note(
                tid, "# T
",
            ),
        )
        .unwrap();
        let mut v = ReadOnlyVault::open(&d).unwrap();
        v.refresh().unwrap();
        assert_eq!(v.notes.get(tid).unwrap().trashed_at, Some(5));
        // Same size and mtime: the cached entry is kept even if the content differs.
        let md = fs::metadata(t.join("n.md")).unwrap();
        let mtime = md.modified().unwrap();
        let same_size = note(
            tid, "# U
",
        );
        fs::write(t.join("n.md"), &same_size).unwrap();
        fs::File::options()
            .write(true)
            .open(t.join("n.md"))
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        v.refresh().unwrap();
        assert_eq!(v.notes.get(tid).unwrap().facts.display_title, "T");
        // A changed modification time is read again.
        fs::File::options()
            .write(true)
            .open(t.join("n.md"))
            .unwrap()
            .set_modified(mtime + std::time::Duration::from_secs(10))
            .unwrap();
        v.refresh().unwrap();
        assert_eq!(v.notes.get(tid).unwrap().facts.display_title, "U");
        // Unsafe names in trash.json are refused.
        for (i, bad) in ["C:x.md", "n.md:s", "a/b.md", r"a\b.md", "..", "../n.md"]
            .iter()
            .enumerate()
        {
            let id = format!("01JD00000000000000000001{i:02}");
            let t = put_trash(&d, &id, bad, 1);
            let _ = fs::write(
                t.join("n.md"),
                note(
                    &id, "# Bad
",
                ),
            );
        }
        v.refresh().unwrap();
        assert_eq!(v.notes.len(), 1);
        let _ = fs::remove_dir_all(&d);
    }
}
