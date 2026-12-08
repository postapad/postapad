//! Share bundle v1 (`docs/SHARE.md`; Rust twin of `packages/core/src/share/bundle.ts`): write and
//! open a STORE zip with `postapad-share.json` and `README.txt`. Output never depends on the UI
//! language or the device's time zone.

use std::collections::{HashMap, HashSet};
use std::fmt;

use super::manifest::{
    SHARE_MANIFEST_MAX_BYTES, SHARE_MANIFEST_PATH, SHARE_README_PATH, SHARE_VERSION,
    ShareAttachmentEntry, ShareBundleError, ShareItemVerdict, ShareManifest, ShareNoteEntry,
    ShareString, ShareVaultFileEntry, is_attachment_share_path, is_note_share_path,
    is_share_created, is_unsafe_share_path, is_vault_file_share_path, parse_share_manifest,
    serialize_share_manifest, text_of,
};
use super::zip::{DosDateTime, ZipEntry, ZipErrorCode, read_zip, write_zip};
use crate::format::{is_ulid, parse_note, same_ulid};
use crate::sha256::{hex, sha256};

/// Fixed `README.txt` of every bundle (English only, never translated).
pub const SHARE_README_TEXT: &str = "Postapad share bundle
=====================

This ZIP file holds notes shared from Postapad (https://postapad.isaack.dev).

To import it, open Postapad and import this file. Nothing in an existing
note is overwritten: notes you already have are skipped, and a note that
differs from yours is added as a copy.

Without Postapad, unzip it: every note is a plain Markdown (.md) file that
any text editor can open. Folders are note groups.

Contents
- postapad-share.json: the list of files with their sizes and SHA-256 hashes.
- *.md: the notes, byte for byte as they were stored.
- attachments/<note id>/: files attached to a note.
- .postapad/labels.json: the labels the notes use.

For LLMs
- Each .md file is one note: optional YAML frontmatter between two \"---\"
  lines, then the Markdown body. The frontmatter \"id\" is the note's
  identity; the file name and the title are not.
- [label] in the body is a label; ~~[label]~~ is a resolved label.
- Note format: https://github.com/postapad/postapad/blob/main/docs/FORMAT.md
- Bundle format: https://github.com/postapad/postapad/blob/main/docs/SHARE.md
";

/// One note to share.
#[derive(Debug, Clone)]
pub struct ShareNoteInput {
    /// The note's frontmatter `id`.
    pub id: String,
    /// `<group path>/<file name>.md`, or just the file name for the root group.
    pub path: String,
    /// Exact stored bytes.
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ShareAttachmentInput {
    pub note_id: String,
    /// `attachments/<noteId>/<name>`.
    pub path: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ShareVaultFileInput {
    /// `.postapad/<name>`.
    pub path: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
pub struct ShareBundleInput {
    /// `YYYY-MM-DDTHH:MM:SSZ` (UTC); also the ZIP entries' timestamp.
    pub created: String,
    /// Informative, e.g. `postapad-cli 0.3.0`. No device name, author or secret.
    pub generator: String,
    /// Written in this order (callers pass them sorted by id).
    pub notes: Vec<ShareNoteInput>,
    pub attachments: Vec<ShareAttachmentInput>,
    pub vault_files: Vec<ShareVaultFileInput>,
}

/// Input a reader would refuse, so no bundle is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareWriteError(pub String);

impl fmt::Display for ShareWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ShareWriteError {}

fn digits(s: &str, from: usize, to: usize) -> u32 {
    s[from..to].parse().unwrap_or(0)
}

/// DOS date/time words of a `created` stamp, read field by field (UTC, no time zone conversion;
/// seconds halved rounding down; year clamped to 1980-2107; out-of-range fields are packed as
/// they are, like the TypeScript twin).
///
/// # Errors
/// [`ShareWriteError`] when `created` is not `YYYY-MM-DDTHH:MM:SSZ`.
pub fn share_dos_date_time(created: &str) -> Result<DosDateTime, ShareWriteError> {
    if !is_share_created(created) {
        return Err(ShareWriteError(format!(
            "created must look like 2026-12-08T10:00:00Z: {created}"
        )));
    }
    let n = |from, to| digits(created, from, to);
    let year = n(0, 4).clamp(1980, 2107);
    Ok(DosDateTime {
        date: (((year - 1980) << 9) | (n(5, 7) << 5) | n(8, 10)) as u16,
        time: ((n(11, 13) << 11) | (n(14, 16) << 5) | (n(17, 19) >> 1)) as u16,
    })
}

/// The frontmatter id of note bytes, or `None` when they are not UTF-8 or carry no valid id.
fn note_id_of(data: &[u8]) -> Option<String> {
    std::str::from_utf8(data)
        .ok()
        .and_then(|t| parse_note(t).id)
}

/// SHA-256 of `data` as 64 lower-case hex digits.
#[must_use]
pub fn sha256_hex(data: &[u8]) -> String {
    hex(&sha256(data))
}

fn size_of(data: &[u8]) -> Result<u32, ShareWriteError> {
    u32::try_from(data.len()).map_err(|_| ShareWriteError("file larger than 4 GiB".into()))
}

/// The manifest the bundle for `input` carries (also validates the input).
///
/// # Errors
/// [`ShareWriteError`] for input a reader would refuse: a bad `created`, an id that is not a
/// ULID or not the note's own, an unsafe or misplaced path, a duplicate path or id, or an
/// attachment of a note that is not shared.
pub fn build_share_manifest(input: &ShareBundleInput) -> Result<ShareManifest, ShareWriteError> {
    share_dos_date_time(&input.created)?;
    let mut paths: HashSet<String> = HashSet::new();
    let mut ids: HashSet<String> = HashSet::new();
    let mut check_path = |path: &str, shape_ok: bool| -> Result<(), ShareWriteError> {
        if is_unsafe_share_path(path) {
            return Err(ShareWriteError(format!("unsafe path: {path}")));
        }
        if !shape_ok {
            return Err(ShareWriteError(format!("path not allowed here: {path}")));
        }
        if !paths.insert(path.to_string()) {
            return Err(ShareWriteError(format!("duplicate path: {path}")));
        }
        Ok(())
    };
    let mut notes = Vec::with_capacity(input.notes.len());
    for n in &input.notes {
        if !is_ulid(&n.id) {
            return Err(ShareWriteError(format!("not a ULID: {}", n.id)));
        }
        check_path(&n.path, is_note_share_path(&n.path))?;
        if !ids.insert(n.id.to_ascii_uppercase()) {
            return Err(ShareWriteError(format!("duplicate note id: {}", n.id)));
        }
        if !note_id_of(&n.data).is_some_and(|own| same_ulid(&own, &n.id)) {
            return Err(ShareWriteError(format!(
                "the note at {} does not carry the id {}",
                n.path, n.id
            )));
        }
        notes.push(ShareNoteEntry {
            id: n.id.clone(),
            path: n.path.clone(),
            size: size_of(&n.data)?,
            sha256: sha256_hex(&n.data),
        });
    }
    let mut attachments = Vec::with_capacity(input.attachments.len());
    for a in &input.attachments {
        if !is_ulid(&a.note_id) || !ids.contains(&a.note_id.to_ascii_uppercase()) {
            return Err(ShareWriteError(format!(
                "attachment of a note that is not shared: {}",
                a.path
            )));
        }
        check_path(&a.path, is_attachment_share_path(&a.path, &a.note_id))?;
        attachments.push(ShareAttachmentEntry {
            note_id: a.note_id.clone(),
            path: a.path.clone(),
            size: size_of(&a.data)?,
            sha256: sha256_hex(&a.data),
        });
    }
    let mut vault_files = Vec::with_capacity(input.vault_files.len());
    for f in &input.vault_files {
        check_path(&f.path, is_vault_file_share_path(&f.path))?;
        vault_files.push(ShareVaultFileEntry {
            path: f.path.clone(),
            size: size_of(&f.data)?,
            sha256: sha256_hex(&f.data),
        });
    }
    Ok(ShareManifest {
        version: SHARE_VERSION,
        created: input.created.clone(),
        generator: input.generator.clone(),
        notes,
        attachments,
        vault_files,
    })
}

/// Writes a share bundle: `postapad-share.json`, `README.txt`, the notes, the attachments, then
/// the vault files, in input order, all stamped with `created`. The same input always gives the
/// same bytes, byte for byte those of the TypeScript writer.
///
/// # Errors
/// [`ShareWriteError`] as for [`build_share_manifest`], or when the archive would exceed the ZIP
/// limits (65,535 entries, 4 GiB).
pub fn write_share_bundle(input: &ShareBundleInput) -> Result<Vec<u8>, ShareWriteError> {
    let manifest = build_share_manifest(input)?;
    let mut entries = vec![
        ZipEntry {
            name: SHARE_MANIFEST_PATH.into(),
            data: serialize_share_manifest(&manifest).into_bytes(),
        },
        ZipEntry {
            name: SHARE_README_PATH.into(),
            data: SHARE_README_TEXT.as_bytes().to_vec(),
        },
    ];
    let entry = |name: &str, data: &[u8]| ZipEntry {
        name: name.to_string(),
        data: data.to_vec(),
    };
    entries.extend(input.notes.iter().map(|n| entry(&n.path, &n.data)));
    entries.extend(input.attachments.iter().map(|a| entry(&a.path, &a.data)));
    entries.extend(input.vault_files.iter().map(|f| entry(&f.path, &f.data)));
    write_zip(&entries, share_dos_date_time(&input.created)?).map_err(|e| ShareWriteError(e.0))
}

/// One manifest item after verification. `data` is set only for `ok` items.
#[derive(Debug, Clone)]
pub struct ShareItem {
    /// Position in its manifest list.
    pub index: usize,
    /// The `path` as written (lossy for an unpaired surrogate), `None` when absent.
    pub path: Option<String>,
    /// Notes: the `id`; attachments: the `noteId`; `None` for an `invalid-entry` and vault files.
    pub id: Option<String>,
    pub verdict: ShareItemVerdict,
    pub data: Option<Vec<u8>>,
}

/// An opened bundle with a valid manifest.
#[derive(Debug, Clone)]
pub struct ShareBundle {
    /// Every well-formed entry (refused ones included).
    pub manifest: ShareManifest,
    pub notes: Vec<ShareItem>,
    pub attachments: Vec<ShareItem>,
    pub vault_files: Vec<ShareItem>,
    /// ZIP entries no manifest item names (besides the manifest and README.txt); never imported.
    pub unlisted: Vec<String>,
}

/// The result of opening a file.
#[derive(Debug, Clone)]
pub enum ShareOpenResult {
    /// The whole file is refused.
    Invalid {
        error: ShareBundleError,
        message: String,
    },
    /// A ZIP without a manifest: its files go through the ordinary import.
    Plain {
        files: Vec<ZipEntry>,
    },
    Bundle(ShareBundle),
}

struct Checker<'a> {
    by_name: HashMap<&'a str, &'a [u8]>,
    seen_paths: HashSet<String>,
}

impl Checker<'_> {
    /// Checks shared by every list; `shape` is the list's own path rule, `more` the list's own
    /// checks between the duplicate-path check and the data checks.
    fn common(
        &mut self,
        raw_path: Option<&ShareString>,
        entry: Option<(&str, u32, &str)>,
        shape: impl FnOnce(&str) -> bool,
        more: impl FnOnce() -> Option<ShareItemVerdict>,
    ) -> ShareItemVerdict {
        let Some((path, size, sha)) = entry else {
            return ShareItemVerdict::InvalidEntry;
        };
        if matches!(raw_path, Some(Err(_))) || is_unsafe_share_path(path) {
            return ShareItemVerdict::UnsafePath;
        }
        if !shape(path) {
            return ShareItemVerdict::InvalidPath;
        }
        if !self.seen_paths.insert(path.to_string()) {
            return ShareItemVerdict::DuplicatePath;
        }
        if let Some(v) = more() {
            return v;
        }
        let Some(data) = self.by_name.get(path) else {
            return ShareItemVerdict::Missing;
        };
        if data.len() != size as usize {
            return ShareItemVerdict::SizeMismatch;
        }
        if sha256_hex(data) != sha {
            return ShareItemVerdict::Sha256Mismatch;
        }
        ShareItemVerdict::Ok
    }

    fn data_if(&self, verdict: ShareItemVerdict, path: &str) -> Option<Vec<u8>> {
        (verdict == ShareItemVerdict::Ok)
            .then(|| self.by_name.get(path).map(|d| d.to_vec()))
            .flatten()
    }
}

fn zip_error(code: ZipErrorCode) -> ShareBundleError {
    match code {
        ZipErrorCode::NotAZip => ShareBundleError::NotAZip,
        ZipErrorCode::UnsupportedZip => ShareBundleError::UnsupportedZip,
        ZipErrorCode::CorruptZip => ShareBundleError::CorruptZip,
    }
}

/// Opens a bundle. Container or manifest problems refuse the whole file; a bad item refuses only
/// that item (`docs/SHARE.md` section 6). Never panics for any input bytes.
#[must_use]
pub fn open_share_bundle(bytes: &[u8]) -> ShareOpenResult {
    let entries = match read_zip(bytes) {
        Ok(e) => e,
        Err(e) => {
            return ShareOpenResult::Invalid {
                error: zip_error(e.code),
                message: e.message,
            };
        }
    };
    let by_name: HashMap<&str, &[u8]> = entries
        .iter()
        .map(|e| (e.name.as_str(), e.data.as_slice()))
        .collect();
    let Some(raw) = by_name.get(SHARE_MANIFEST_PATH) else {
        return ShareOpenResult::Plain { files: entries };
    };
    if raw.len() > SHARE_MANIFEST_MAX_BYTES {
        return ShareOpenResult::Invalid {
            error: ShareBundleError::ManifestTooLarge,
            message: "The manifest is larger than 8 MiB.".into(),
        };
    }
    let Ok(text) = std::str::from_utf8(raw) else {
        return ShareOpenResult::Invalid {
            error: ShareBundleError::InvalidManifest,
            message: "The manifest is not UTF-8.".into(),
        };
    };
    let parsed = match parse_share_manifest(text) {
        Ok(p) => p,
        Err(e) => {
            return ShareOpenResult::Invalid {
                error: e.error,
                message: e.message,
            };
        }
    };
    let mut c = Checker {
        by_name,
        seen_paths: HashSet::new(),
    };
    let mut ids: HashSet<String> = HashSet::new();
    // Ids of every well-formed note entry, refused or not: an attachment of one of them is not an
    // orphan.
    let note_ids: HashSet<String> = parsed
        .manifest
        .notes
        .iter()
        .map(|n| n.id.to_ascii_uppercase())
        .collect();
    let notes: Vec<ShareItem> = parsed
        .notes
        .iter()
        .enumerate()
        .map(|(index, it)| {
            let e = it.entry.as_ref();
            let mut verdict = c.common(
                it.path.as_ref(),
                e.map(|e| (e.path.as_str(), e.size, e.sha256.as_str())),
                is_note_share_path,
                || {
                    let key = e?.id.to_ascii_uppercase();
                    (!ids.insert(key)).then_some(ShareItemVerdict::DuplicateId)
                },
            );
            if let (ShareItemVerdict::Ok, Some(e)) = (verdict, e) {
                let own = c.by_name.get(e.path.as_str()).and_then(|d| note_id_of(d));
                if !own.is_some_and(|own| same_ulid(&own, &e.id)) {
                    verdict = ShareItemVerdict::IdMismatch;
                }
            }
            ShareItem {
                index,
                path: it.path.clone().map(text_of),
                id: e.map(|e| e.id.clone()),
                verdict,
                data: e.and_then(|e| c.data_if(verdict, &e.path)),
            }
        })
        .collect();
    let attachments: Vec<ShareItem> = parsed
        .attachments
        .iter()
        .enumerate()
        .map(|(index, it)| {
            let e = it.entry.as_ref();
            let verdict = c.common(
                it.path.as_ref(),
                e.map(|e| (e.path.as_str(), e.size, e.sha256.as_str())),
                |p| e.is_some_and(|e| is_attachment_share_path(p, &e.note_id)),
                || {
                    let key = e?.note_id.to_ascii_uppercase();
                    (!note_ids.contains(&key)).then_some(ShareItemVerdict::OrphanAttachment)
                },
            );
            ShareItem {
                index,
                path: it.path.clone().map(text_of),
                id: e.map(|e| e.note_id.clone()),
                verdict,
                data: e.and_then(|e| c.data_if(verdict, &e.path)),
            }
        })
        .collect();
    let vault_files: Vec<ShareItem> = parsed
        .vault_files
        .iter()
        .enumerate()
        .map(|(index, it)| {
            let e = it.entry.as_ref();
            let verdict = c.common(
                it.path.as_ref(),
                e.map(|e| (e.path.as_str(), e.size, e.sha256.as_str())),
                is_vault_file_share_path,
                || None,
            );
            ShareItem {
                index,
                path: it.path.clone().map(text_of),
                id: None,
                verdict,
                data: e.and_then(|e| c.data_if(verdict, &e.path)),
            }
        })
        .collect();
    let mut listed: HashSet<&str> = HashSet::from([SHARE_MANIFEST_PATH, SHARE_README_PATH]);
    let raw_paths = parsed
        .notes
        .iter()
        .map(|i| &i.path)
        .chain(parsed.attachments.iter().map(|i| &i.path))
        .chain(parsed.vault_files.iter().map(|i| &i.path));
    for p in raw_paths {
        // A path with an unpaired surrogate can equal no entry name.
        if let Some(Ok(p)) = p {
            listed.insert(p.as_str());
        }
    }
    let unlisted = entries
        .iter()
        .map(|e| e.name.as_str())
        .filter(|n| !listed.contains(n))
        .map(str::to_string)
        .collect();
    ShareOpenResult::Bundle(ShareBundle {
        manifest: parsed.manifest,
        notes,
        attachments,
        vault_files,
        unlisted,
    })
}

/// File name of a bundle: `<stem>.zip` for one note (pass its export file name, e.g. `Plan.md`),
/// else `postapad-share-YYYYMMDD-HHmm.zip` from `created` (UTC).
///
/// # Errors
/// [`ShareWriteError`] when `created` is not `YYYY-MM-DDTHH:MM:SSZ` (and no note name is given).
pub fn share_bundle_file_name(
    created: &str,
    single_note_file_name: Option<&str>,
) -> Result<String, ShareWriteError> {
    if let Some(name) = single_note_file_name {
        let b = name.as_bytes();
        let stem = if b.len() >= 3 && b[b.len() - 3..].eq_ignore_ascii_case(b".md") {
            &name[..name.len() - 3]
        } else {
            name
        };
        return Ok(format!("{stem}.zip"));
    }
    share_dos_date_time(created)?;
    Ok(format!(
        "postapad-share-{}{}{}-{}{}.zip",
        &created[0..4],
        &created[5..7],
        &created[8..10],
        &created[11..13],
        &created[14..16]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dos_words_from_created() {
        assert_eq!(
            share_dos_date_time("2026-12-08T23:59:59Z").unwrap(),
            DosDateTime {
                date: ((2026 - 1980) << 9) | (12 << 5) | 8,
                time: (23 << 11) | (59 << 5) | 29,
            }
        );
        assert_eq!(
            share_dos_date_time("1970-01-01T00:00:00Z").unwrap().date >> 9,
            0
        );
        assert!(share_dos_date_time("2026-12-08T10:00:00+09:00").is_err());
    }

    #[test]
    fn file_names() {
        assert_eq!(
            share_bundle_file_name("2026-12-08T09:05:00Z", None).unwrap(),
            "postapad-share-20261208-0905.zip"
        );
        assert_eq!(
            share_bundle_file_name("x", Some("주간 회의.MD")).unwrap(),
            "주간 회의.zip"
        );
    }

    #[test]
    fn refuses_input_a_reader_would_refuse() {
        let note = |id: &str, path: &str| ShareNoteInput {
            id: id.into(),
            path: path.into(),
            data: format!("---\nid: {id}\n---\nx\n").into_bytes(),
        };
        let input = |notes| ShareBundleInput {
            created: "2026-12-08T10:00:00Z".into(),
            generator: "g".into(),
            notes,
            ..ShareBundleInput::default()
        };
        let id = "01JFD3R0000000000000000001";
        assert!(write_share_bundle(&input(vec![note(id, "a.md")])).is_ok());
        assert!(write_share_bundle(&input(vec![note(id, "../a.md")])).is_err());
        assert!(write_share_bundle(&input(vec![note(id, "a.txt")])).is_err());
        let mut other = note(id, "a.md");
        other.id = "01JFD3R0000000000000000002".into();
        assert!(write_share_bundle(&input(vec![other])).is_err());
        assert!(
            write_share_bundle(&input(vec![
                note(id, "a.md"),
                note(&id.to_lowercase(), "b.md")
            ]))
            .is_err()
        );
    }
}
