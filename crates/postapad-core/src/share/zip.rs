//! Minimal ZIP writer and strict reader for share bundles (Rust twin of
//! `packages/core/src/share/zip.ts`): STORE only, UTF-8 names, CRC-32, no ZIP64, no encryption.
//! The reader follows `docs/SHARE.md` section 2: it refuses anything it cannot read safely instead
//! of guessing, checks every range before copying, and never allocates more than the archive size.

use std::collections::HashSet;
use std::fmt;

/// One archive entry: a path with `/` separators (no leading slash) and its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipEntry {
    pub name: String,
    pub data: Vec<u8>,
}

/// MS-DOS date and time words of an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DosDateTime {
    pub date: u16,
    pub time: u16,
}

/// Why an archive cannot be read (`docs/SHARE.md` section 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZipErrorCode {
    /// No end-of-central-directory record.
    NotAZip,
    /// Compression, encryption, ZIP64 or several disks.
    UnsupportedZip,
    /// A damaged or unsafe archive.
    CorruptZip,
}

impl ZipErrorCode {
    /// The code as written in the spec and the corpus.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ZipErrorCode::NotAZip => "not-a-zip",
            ZipErrorCode::UnsupportedZip => "unsupported-zip",
            ZipErrorCode::CorruptZip => "corrupt-zip",
        }
    }
}

/// A refused archive: the code plus an English explanation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipError {
    pub code: ZipErrorCode,
    pub message: String,
}

impl fmt::Display for ZipError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.message, self.code.as_str())
    }
}

impl std::error::Error for ZipError {}

/// The archive cannot be written: too many entries, or larger than 4 GiB.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipWriteError(pub String);

impl fmt::Display for ZipWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ZipWriteError {}

const SIG_LOCAL: u32 = 0x0403_4b50;
const SIG_CENTRAL: u32 = 0x0201_4b50;
const SIG_END: u32 = 0x0605_4b50;
const FLAG_ENCRYPTED: u16 = 0x0001;
const FLAG_UTF8: u16 = 0x0800;
const MAX_ENTRIES: usize = 0xffff;
const MAX_SIZE: u32 = 0xffff_ffff;

const fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut n = 0;
    while n < 256 {
        let mut c = n as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 == 1 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        t[n] = c;
        n += 1;
    }
    t
}

static CRC_TABLE: [u32; 256] = crc_table();

/// CRC-32 (IEEE) of `data`.
#[must_use]
pub fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c = CRC_TABLE[((c ^ u32::from(b)) & 0xff) as usize] ^ (c >> 8);
    }
    c ^ 0xffff_ffff
}

fn put16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

/// Builds a ZIP archive holding `entries` in order, stored uncompressed, every entry stamped with
/// `modified`. The same input always gives the same bytes.
///
/// # Errors
/// [`ZipWriteError`] for more than 65,535 entries or an archive larger than 4 GiB.
pub fn write_zip(entries: &[ZipEntry], modified: DosDateTime) -> Result<Vec<u8>, ZipWriteError> {
    if entries.len() > MAX_ENTRIES {
        return Err(ZipWriteError("too many files for a ZIP archive".into()));
    }
    let total: u64 = 22
        + entries
            .iter()
            .map(|e| 76 + 2 * e.name.len() as u64 + e.data.len() as u64)
            .sum::<u64>();
    if total > u64::from(MAX_SIZE) {
        return Err(ZipWriteError("archive too large for a ZIP archive".into()));
    }
    let DosDateTime { date, time } = modified;
    let mut out = Vec::with_capacity(total as usize);
    let mut offsets = Vec::with_capacity(entries.len());
    let mut crcs = Vec::with_capacity(entries.len());
    for e in entries {
        let crc = crc32(&e.data);
        crcs.push(crc);
        offsets.push(out.len() as u32);
        put32(&mut out, SIG_LOCAL);
        put16(&mut out, 20); // version needed
        put16(&mut out, FLAG_UTF8);
        put16(&mut out, 0); // method: store
        put16(&mut out, time);
        put16(&mut out, date);
        put32(&mut out, crc);
        put32(&mut out, e.data.len() as u32);
        put32(&mut out, e.data.len() as u32);
        put16(&mut out, e.name.len() as u16);
        put16(&mut out, 0); // extra length
        out.extend_from_slice(e.name.as_bytes());
        out.extend_from_slice(&e.data);
    }
    let central_start = out.len() as u32;
    for (i, e) in entries.iter().enumerate() {
        put32(&mut out, SIG_CENTRAL);
        put16(&mut out, 20); // version made by
        put16(&mut out, 20); // version needed
        put16(&mut out, FLAG_UTF8);
        put16(&mut out, 0); // method: store
        put16(&mut out, time);
        put16(&mut out, date);
        put32(&mut out, crcs[i]);
        put32(&mut out, e.data.len() as u32);
        put32(&mut out, e.data.len() as u32);
        put16(&mut out, e.name.len() as u16);
        // extra, comment, disk, internal attributes, external attributes stay 0
        out.extend_from_slice(&[0; 12]);
        put32(&mut out, offsets[i]);
        out.extend_from_slice(e.name.as_bytes());
    }
    let central_size = out.len() as u32 - central_start;
    put32(&mut out, SIG_END);
    put16(&mut out, 0); // this disk
    put16(&mut out, 0); // disk of the central directory
    put16(&mut out, entries.len() as u16);
    put16(&mut out, entries.len() as u16);
    put32(&mut out, central_size);
    put32(&mut out, central_start);
    put16(&mut out, 0); // comment length
    Ok(out)
}

fn le16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}

fn le32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

struct Found {
    name: String,
    local: usize,
    start: usize,
    size: usize,
    crc: u32,
}

fn err(code: ZipErrorCode, message: impl Into<String>) -> ZipError {
    ZipError {
        code,
        message: message.into(),
    }
}

fn corrupt(message: impl Into<String>) -> ZipError {
    err(ZipErrorCode::CorruptZip, message)
}

/// Reads a STORE-only archive (as [`write_zip`] makes) and verifies every CRC. The checks and
/// their order match the TypeScript reader, so both give the same error code for any input.
///
/// # Errors
/// [`ZipErrorCode::NotAZip`] without an end-of-central-directory record;
/// [`ZipErrorCode::UnsupportedZip`] for compression, encryption, ZIP64 or several disks;
/// [`ZipErrorCode::CorruptZip`] for bad signatures, out-of-range or overlapping data, a local name
/// that differs from the central one, a name that is not UTF-8, a duplicate name, sizes that
/// disagree or a CRC mismatch.
pub fn read_zip(bytes: &[u8]) -> Result<Vec<ZipEntry>, ZipError> {
    let len = bytes.len();
    let end = (len >= 22)
        .then(|| {
            let last = len - 22;
            let first = last.saturating_sub(0xffff);
            (first..=last).rev().find(|&i| le32(bytes, i) == SIG_END)
        })
        .flatten()
        .ok_or_else(|| err(ZipErrorCode::NotAZip, "not a ZIP archive"))?;
    if le16(bytes, end + 4) != 0 || le16(bytes, end + 6) != 0 {
        return Err(err(
            ZipErrorCode::UnsupportedZip,
            "multi-disk archives are not supported",
        ));
    }
    let count = le16(bytes, end + 10);
    let cd_size = le32(bytes, end + 12);
    let cd_start = le32(bytes, end + 16);
    if cd_size == MAX_SIZE || cd_start == MAX_SIZE {
        return Err(err(
            ZipErrorCode::UnsupportedZip,
            "ZIP64 archives are not supported",
        ));
    }
    if le16(bytes, end + 8) != count {
        return Err(corrupt("entry counts disagree"));
    }
    let cd_start = cd_start as usize;
    // Saturating: header values are untrusted and `usize` may be 32 bits wide (wasm).
    let cd_end = cd_start.saturating_add(cd_size as usize);
    if cd_end > end {
        return Err(corrupt("central directory out of range"));
    }
    let mut names = HashSet::new();
    let mut found: Vec<Found> = Vec::with_capacity(usize::from(count));
    let mut p = cd_start;
    for _ in 0..count {
        if p + 46 > cd_end || le32(bytes, p) != SIG_CENTRAL {
            return Err(corrupt("bad central directory"));
        }
        let flags = le16(bytes, p + 8);
        let method = le16(bytes, p + 10);
        let crc = le32(bytes, p + 16);
        let packed = le32(bytes, p + 20);
        let size = le32(bytes, p + 24);
        let name_len = usize::from(le16(bytes, p + 28));
        let extra_len = usize::from(le16(bytes, p + 30));
        let comment_len = usize::from(le16(bytes, p + 32));
        let local = le32(bytes, p + 42);
        let next = p + 46 + name_len + extra_len + comment_len;
        if next > cd_end {
            return Err(corrupt("bad central directory"));
        }
        if flags & FLAG_ENCRYPTED != 0 {
            return Err(err(
                ZipErrorCode::UnsupportedZip,
                "encrypted entries are not supported",
            ));
        }
        if method != 0 {
            return Err(err(
                ZipErrorCode::UnsupportedZip,
                "compressed entries are not supported",
            ));
        }
        if packed == MAX_SIZE || size == MAX_SIZE || local == MAX_SIZE {
            return Err(err(
                ZipErrorCode::UnsupportedZip,
                "ZIP64 entries are not supported",
            ));
        }
        if packed != size {
            return Err(corrupt("stored entry sizes disagree"));
        }
        let raw_name = &bytes[p + 46..p + 46 + name_len];
        let name = std::str::from_utf8(raw_name)
            .map_err(|_| corrupt("entry name is not UTF-8"))?
            .to_string();
        if !names.insert(name.clone()) {
            return Err(corrupt(format!("duplicate entry {name}")));
        }
        let local = local as usize;
        let size = size as usize;
        if local.saturating_add(30) > cd_start || le32(bytes, local) != SIG_LOCAL {
            return Err(corrupt("bad local header"));
        }
        let local_name_len = usize::from(le16(bytes, local + 26));
        let start = local + 30 + local_name_len + usize::from(le16(bytes, local + 28));
        if start.saturating_add(size) > cd_start {
            return Err(corrupt(format!("data of {name} out of range")));
        }
        if &bytes[local + 30..local + 30 + local_name_len] != raw_name {
            return Err(corrupt(format!("local name of {name} differs")));
        }
        found.push(Found {
            name,
            local,
            start,
            size,
            crc,
        });
        p = next;
    }
    // Checked before any data is copied: overlapping entries could otherwise make a small archive
    // expand.
    let mut by_offset: Vec<&Found> = found.iter().collect();
    by_offset.sort_by_key(|f| f.local);
    for pair in by_offset.windows(2) {
        if pair[1].local < pair[0].start + pair[0].size {
            return Err(corrupt("entries overlap"));
        }
    }
    found
        .into_iter()
        .map(|f| {
            let data = &bytes[f.start..f.start + f.size];
            if crc32(data) != f.crc {
                return Err(corrupt(format!("CRC mismatch in {}", f.name)));
            }
            Ok(ZipEntry {
                name: f.name,
                data: data.to_vec(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const STAMP: DosDateTime = DosDateTime {
        date: 0x5b88,
        time: 0x5000,
    };

    fn one(name: &str, data: &[u8]) -> Vec<ZipEntry> {
        vec![ZipEntry {
            name: name.into(),
            data: data.to_vec(),
        }]
    }

    #[test]
    fn crc_check_value() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
    }

    #[test]
    fn writes_the_given_dos_words() {
        let z = write_zip(&one("a", b"x"), STAMP).unwrap();
        assert_eq!((le16(&z, 10), le16(&z, 12)), (0x5000, 0x5b88));
    }

    #[test]
    fn round_trip_and_error_codes() {
        let code = |b: &[u8]| read_zip(b).map_or_else(|e| e.code.as_str(), |_| "ok");
        assert_eq!(code(&[0; 10]), "not-a-zip");
        let z = write_zip(&one("a.md", b"hello"), STAMP).unwrap();
        assert_eq!(read_zip(&z).unwrap(), one("a.md", b"hello"));
        let mut c = z.clone();
        c[30 + 4] ^= 1;
        assert_eq!(code(&c), "corrupt-zip");
        let mut m = z.clone();
        m[30 + 4 + 5 + 10] = 8; // central method -> deflate
        assert_eq!(code(&m), "unsupported-zip");
        assert_eq!(code(&z[..z.len() - 1]), "not-a-zip");
    }
}
