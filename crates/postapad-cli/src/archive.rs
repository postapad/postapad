//! Read-only access to an exported folder or `.zip` (the layout of `docs/FORMAT.md` 5.1).
//!
//! The ZIP reader understands what the web app's exporter writes: stored (uncompressed) entries
//! without ZIP64 or encryption. Anything else is reported, never guessed at.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// One file of the archive: its path (`/` separators, no leading slash) and size in bytes.
#[derive(Debug, Clone)]
pub struct FileInfo {
    pub path: String,
    pub size: u64,
    index: usize,
}

struct ZipEntry {
    method: u16,
    crc: u32,
    compressed: u64,
    start: usize,
}

enum Backing {
    Dir(Vec<PathBuf>),
    Zip {
        bytes: Vec<u8>,
        entries: Vec<ZipEntry>,
    },
}

pub struct Archive {
    pub files: Vec<FileInfo>,
    /// Problems found while opening (duplicate entry names, unsupported entries).
    pub problems: Vec<String>,
    backing: Backing,
}

const SIG_END: u32 = 0x0605_4b50;
const SIG_CENTRAL: u32 = 0x0201_4b50;
const SIG_LOCAL: u32 = 0x0403_4b50;

fn le16(b: &[u8], at: usize) -> Result<u16, String> {
    b.get(at..at + 2)
        .map(|s| u16::from_le_bytes([s[0], s[1]]))
        .ok_or_else(|| "truncated ZIP archive".to_string())
}

fn le32(b: &[u8], at: usize) -> Result<u32, String> {
    b.get(at..at + 4)
        .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| "truncated ZIP archive".to_string())
}

/// CRC-32 (IEEE) of `data`.
#[must_use]
pub fn crc32(data: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for (n, slot) in table.iter_mut().enumerate() {
        let mut c = n as u32;
        for _ in 0..8 {
            c = if c & 1 == 1 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *slot = c;
    }
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c = table[((c ^ u32::from(b)) & 0xff) as usize] ^ (c >> 8);
    }
    c ^ 0xffff_ffff
}

impl Archive {
    /// Opens a folder or a `.zip` file.
    pub fn open(path: &Path) -> Result<Self, String> {
        let meta =
            std::fs::metadata(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        if meta.is_dir() {
            Self::open_dir(path)
        } else {
            let bytes =
                std::fs::read(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
            Self::open_zip(bytes)
        }
    }

    fn open_dir(root: &Path) -> Result<Self, String> {
        let mut files = Vec::new();
        let mut paths = Vec::new();
        walk(root, "", &mut files, &mut paths)?;
        files.sort_by(|a: &FileInfo, b| a.path.cmp(&b.path));
        // Re-point indexes after sorting.
        let mut sorted_paths = Vec::with_capacity(paths.len());
        for (i, f) in files.iter_mut().enumerate() {
            sorted_paths.push(paths[f.index].clone());
            f.index = i;
        }
        Ok(Archive {
            files,
            problems: Vec::new(),
            backing: Backing::Dir(sorted_paths),
        })
    }

    fn open_zip(bytes: Vec<u8>) -> Result<Self, String> {
        let end = (0..=bytes.len().saturating_sub(22))
            .rev()
            .take(65_557)
            .find(|&i| le32(&bytes, i) == Ok(SIG_END))
            .ok_or("not a ZIP archive (no end-of-archive record)")?;
        let count = usize::from(le16(&bytes, end + 10)?);
        let mut at = le32(&bytes, end + 16)? as usize;
        let mut files = Vec::new();
        let mut entries = Vec::new();
        let mut problems = Vec::new();
        let mut seen = HashSet::new();
        for _ in 0..count {
            if le32(&bytes, at)? != SIG_CENTRAL {
                return Err("damaged ZIP central directory".into());
            }
            let method = le16(&bytes, at + 10)?;
            let crc = le32(&bytes, at + 16)?;
            let compressed = u64::from(le32(&bytes, at + 20)?);
            let size = u64::from(le32(&bytes, at + 24)?);
            let name_len = usize::from(le16(&bytes, at + 28)?);
            let extra_len = usize::from(le16(&bytes, at + 30)?);
            let comment_len = usize::from(le16(&bytes, at + 32)?);
            let local = le32(&bytes, at + 42)? as usize;
            let name = bytes
                .get(at + 46..at + 46 + name_len)
                .ok_or("truncated ZIP archive")?;
            let name = String::from_utf8_lossy(name).replace('\\', "/");
            at += 46 + name_len + extra_len + comment_len;
            if name.ends_with('/') {
                continue;
            }
            if le32(&bytes, local)? != SIG_LOCAL {
                return Err(format!("damaged ZIP local header for {name}"));
            }
            let start = local
                + 30
                + usize::from(le16(&bytes, local + 26)?)
                + usize::from(le16(&bytes, local + 28)?);
            let path = name.trim_start_matches('/').to_string();
            if !seen.insert(path.clone()) {
                problems.push(format!("{path}: duplicate ZIP entry"));
            }
            files.push(FileInfo {
                path,
                size,
                index: entries.len(),
            });
            entries.push(ZipEntry {
                method,
                crc,
                compressed,
                start,
            });
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(Archive {
            files,
            problems,
            backing: Backing::Zip { bytes, entries },
        })
    }

    /// Checks one file without returning its bytes (a ZIP entry's size, method and checksum).
    pub fn check(&self, file: &FileInfo) -> Result<(), String> {
        match &self.backing {
            Backing::Dir(_) => Ok(()),
            Backing::Zip { .. } => self.read(file).map(|_| ()),
        }
    }

    /// The bytes of one file. For a ZIP the size, compression method and CRC are checked.
    pub fn read(&self, file: &FileInfo) -> Result<Vec<u8>, String> {
        match &self.backing {
            Backing::Dir(paths) => std::fs::read(&paths[file.index])
                .map_err(|e| format!("{}: cannot read: {e}", file.path)),
            Backing::Zip { bytes, entries } => {
                let e = &entries[file.index];
                if e.method != 0 {
                    return Err(format!(
                        "{}: compression method {} is not supported (only stored entries, as the app exports)",
                        file.path, e.method
                    ));
                }
                if e.compressed != file.size {
                    return Err(format!("{}: damaged ZIP entry (sizes differ)", file.path));
                }
                let truncated = || format!("{}: truncated ZIP entry", file.path);
                let compressed = usize::try_from(e.compressed).map_err(|_| truncated())?;
                let data = bytes
                    .get(e.start..e.start + compressed)
                    .ok_or_else(truncated)?;
                if crc32(data) != e.crc {
                    return Err(format!("{}: ZIP checksum mismatch", file.path));
                }
                Ok(data.to_vec())
            }
        }
    }
}

fn walk(
    dir: &Path,
    prefix: &str,
    files: &mut Vec<FileInfo>,
    paths: &mut Vec<PathBuf>,
) -> Result<(), String> {
    let read = std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    for entry in read {
        let entry = entry.map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let kind = entry
            .file_type()
            .map_err(|e| format!("cannot read {rel}: {e}"))?;
        if kind.is_dir() {
            if name.starts_with('.') && !name.eq_ignore_ascii_case(".postapad") {
                continue;
            }
            walk(&entry.path(), &rel, files, paths)?;
        } else if kind.is_file() {
            let size = entry
                .metadata()
                .map_err(|e| format!("cannot read {rel}: {e}"))?
                .len();
            files.push(FileInfo {
                path: rel,
                size,
                index: paths.len(),
            });
            paths.push(entry.path());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_of_known_text() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
    }

    #[test]
    fn rejects_non_zip() {
        assert!(Archive::open_zip(b"hello".to_vec()).is_err());
    }
}
