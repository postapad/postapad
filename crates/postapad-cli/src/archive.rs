//! Read-only access to an exported folder or `.zip` (the layout of `docs/FORMAT.md` 5.1).
//!
//! The ZIP reader understands stored and deflated entries (what the web app writes and what OS tools write),
//! without ZIP64 or encryption. Anything else is reported, never guessed at. Inflating is bounded: one entry
//! and the whole archive may not claim more than the caps below (zip-bomb guard), and the CRC is always checked.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Largest uncompressed size of one ZIP entry.
const MAX_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
/// Largest total uncompressed size of all deflated entries of a ZIP.
const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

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
        let mut total = 0u64;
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
            // Only deflated entries can unpack to more than the archive itself holds; a stored entry
            // is its own bytes in the archive.
            if method == 8 {
                total = total.saturating_add(size);
            }
            if total > MAX_TOTAL_BYTES {
                return Err("ZIP archive is too large when unpacked".into());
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
                let truncated = || format!("{}: truncated ZIP entry", file.path);
                let compressed = usize::try_from(e.compressed).map_err(|_| truncated())?;
                let data = bytes
                    .get(e.start..e.start + compressed)
                    .ok_or_else(truncated)?;
                let out = match e.method {
                    0 => {
                        if e.compressed != file.size {
                            return Err(format!("{}: damaged ZIP entry (sizes differ)", file.path));
                        }
                        data.to_vec()
                    }
                    8 => {
                        if file.size > MAX_ENTRY_BYTES {
                            return Err(format!("{}: too large when unpacked", file.path));
                        }
                        let limit = usize::try_from(file.size).map_err(|_| truncated())?;
                        let out = miniz_oxide::inflate::decompress_to_vec_with_limit(data, limit)
                            .map_err(|_| {
                            format!("{}: damaged or oversized deflate data", file.path)
                        })?;
                        if out.len() != limit {
                            return Err(format!("{}: damaged ZIP entry (sizes differ)", file.path));
                        }
                        out
                    }
                    m => {
                        return Err(format!(
                            "{}: compression method {m} is not supported (only stored and deflated entries)",
                            file.path
                        ));
                    }
                };
                if crc32(&out) != e.crc {
                    return Err(format!("{}: ZIP checksum mismatch", file.path));
                }
                Ok(out)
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

    /// A ZIP of headers only (no data): each entry is (name, method, uncompressed size).
    fn headers_only(entries: &[(&str, u16, u32)]) -> Vec<u8> {
        let mut local = Vec::new();
        let mut central = Vec::new();
        for (name, method, size) in entries {
            let offset = u32::try_from(local.len()).unwrap();
            let name_len = u16::try_from(name.len()).unwrap();
            local.extend_from_slice(&SIG_LOCAL.to_le_bytes());
            local.extend_from_slice(&[0; 22]);
            local.extend_from_slice(&name_len.to_le_bytes());
            local.extend_from_slice(&0u16.to_le_bytes());
            local.extend_from_slice(name.as_bytes());
            central.extend_from_slice(&SIG_CENTRAL.to_le_bytes());
            central.extend_from_slice(&[0; 6]);
            central.extend_from_slice(&method.to_le_bytes());
            central.extend_from_slice(&[0; 8]);
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&name_len.to_le_bytes());
            central.extend_from_slice(&[0; 12]);
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name.as_bytes());
        }
        let count = u16::try_from(entries.len()).unwrap();
        let central_at = u32::try_from(local.len()).unwrap();
        let mut out = local;
        out.extend_from_slice(&central);
        out.extend_from_slice(&SIG_END.to_le_bytes());
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&u32::try_from(central.len()).unwrap().to_le_bytes());
        out.extend_from_slice(&central_at.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn only_deflated_entries_count_toward_the_total_unpacked_size() {
        let big = 600 * 1024 * 1024;
        let stored = headers_only(&[("a.md", 0, big), ("b.md", 0, big)]);
        assert_eq!(Archive::open_zip(stored).unwrap().files.len(), 2);
        let deflated = headers_only(&[("a.md", 8, big), ("b.md", 8, big)]);
        assert!(Archive::open_zip(deflated).is_err());
    }
}
