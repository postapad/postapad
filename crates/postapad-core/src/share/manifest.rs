//! Share bundle manifest `postapad-share.json`, version 1 (`docs/SHARE.md` section 4; Rust twin
//! of `packages/core/src/share/manifest.ts`): types, path rules, strict parsing and canonical
//! serialization.
//!
//! Unknown keys are ignored when reading, as the spec requires of readers. Unlike the TypeScript
//! twin this crate does not carry them for a rewrite: nothing in Rust rewrites a manifest.

use std::fmt::Write as _;

use crate::format::is_ulid;
use crate::vault::json::{JsonKind, JsonMember, JsonNode, parse_json_with_spans};

pub const SHARE_FORMAT: &str = "postapad-share";
pub const SHARE_VERSION: u32 = 1;
pub const SHARE_MANIFEST_PATH: &str = "postapad-share.json";
pub const SHARE_README_PATH: &str = "README.txt";
pub const SHARE_ATTACHMENTS_DIR: &str = "attachments";
/// Folder of the vault files (`.postapad/labels.json`).
pub const SHARE_VAULT_DIR: &str = ".postapad";
/// A manifest larger than this is refused before it is parsed (8 MiB).
pub const SHARE_MANIFEST_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Whole-bundle refusal reasons (`docs/SHARE.md` sections 2 and 6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareBundleError {
    NotAZip,
    UnsupportedZip,
    CorruptZip,
    ManifestTooLarge,
    InvalidManifest,
    NotAShareBundle,
    NewerVersion,
}

impl ShareBundleError {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ShareBundleError::NotAZip => "not-a-zip",
            ShareBundleError::UnsupportedZip => "unsupported-zip",
            ShareBundleError::CorruptZip => "corrupt-zip",
            ShareBundleError::ManifestTooLarge => "manifest-too-large",
            ShareBundleError::InvalidManifest => "invalid-manifest",
            ShareBundleError::NotAShareBundle => "not-a-share-bundle",
            ShareBundleError::NewerVersion => "newer-version",
        }
    }
}

/// Per-item verdicts, in the order the reader checks them; the first failing check wins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareItemVerdict {
    Ok,
    InvalidEntry,
    UnsafePath,
    InvalidPath,
    DuplicatePath,
    DuplicateId,
    OrphanAttachment,
    Missing,
    SizeMismatch,
    Sha256Mismatch,
    IdMismatch,
}

impl ShareItemVerdict {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ShareItemVerdict::Ok => "ok",
            ShareItemVerdict::InvalidEntry => "invalid-entry",
            ShareItemVerdict::UnsafePath => "unsafe-path",
            ShareItemVerdict::InvalidPath => "invalid-path",
            ShareItemVerdict::DuplicatePath => "duplicate-path",
            ShareItemVerdict::DuplicateId => "duplicate-id",
            ShareItemVerdict::OrphanAttachment => "orphan-attachment",
            ShareItemVerdict::Missing => "missing",
            ShareItemVerdict::SizeMismatch => "size-mismatch",
            ShareItemVerdict::Sha256Mismatch => "sha256-mismatch",
            ShareItemVerdict::IdMismatch => "id-mismatch",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareNoteEntry {
    pub id: String,
    pub path: String,
    pub size: u32,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareAttachmentEntry {
    pub note_id: String,
    pub path: String,
    pub size: u32,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareVaultFileEntry {
    pub path: String,
    pub size: u32,
    pub sha256: String,
}

/// The known part of a manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareManifest {
    pub version: u32,
    pub created: String,
    pub generator: String,
    pub notes: Vec<ShareNoteEntry>,
    pub attachments: Vec<ShareAttachmentEntry>,
    pub vault_files: Vec<ShareVaultFileEntry>,
}

/// True when `created` looks like `YYYY-MM-DDTHH:MM:SSZ` (ASCII digits, UTC, seconds).
#[must_use]
pub fn is_share_created(created: &str) -> bool {
    let b = created.as_bytes();
    b.len() == 20
        && b.iter().enumerate().all(|(i, &c)| match i {
            4 | 7 => c == b'-',
            10 => c == b'T',
            13 | 16 => c == b':',
            19 => c == b'Z',
            _ => c.is_ascii_digit(),
        })
}

fn is_unsafe_char(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

/// True when `path` could escape or confuse an extraction folder: empty, absolute (`/x`, `C:x`),
/// a backslash, a control character, or an empty, `.` or `..` segment. (An unpaired surrogate
/// cannot occur in a Rust string; the reader treats such a manifest path as unsafe on its own.)
#[must_use]
pub fn is_unsafe_share_path(path: &str) -> bool {
    let b = path.as_bytes();
    if path.is_empty()
        || path.starts_with('/')
        || path.contains('\\')
        || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
    {
        return true;
    }
    if path.chars().any(is_unsafe_char) {
        return true;
    }
    path.split('/')
        .any(|s| s.is_empty() || s == "." || s == "..")
}

/// A note path: ends in `.md` (any case) and no folder or file name starts with `.`.
#[must_use]
pub fn is_note_share_path(path: &str) -> bool {
    let b = path.as_bytes();
    b.len() >= 3
        && b[b.len() - 3..].eq_ignore_ascii_case(b".md")
        && !path.split('/').any(|s| s.starts_with('.'))
}

/// An attachment path: exactly `attachments/<noteId>/<name>`.
#[must_use]
pub fn is_attachment_share_path(path: &str, note_id: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.len() == 3 && parts[0] == SHARE_ATTACHMENTS_DIR && parts[1] == note_id
}

/// A vault file path: exactly `.postapad/<name>`.
#[must_use]
pub fn is_vault_file_share_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.len() == 2 && parts[0] == SHARE_VAULT_DIR
}

/// A manifest string, kept exactly: `Err` holds the lossy text of a string with an unpaired
/// surrogate (written as an escape), which no archive entry name can equal.
pub type ShareString = Result<String, String>;

/// The text of a [`ShareString`] (lossy for one with an unpaired surrogate).
#[must_use]
pub fn text_of(s: ShareString) -> String {
    s.unwrap_or_else(|lossy| lossy)
}

fn decode(units: &[u16]) -> ShareString {
    String::from_utf16(units).map_err(|_| String::from_utf16_lossy(units))
}

/// One manifest list element: the entry, or `None` when it is not an object with the required,
/// well-typed fields.
#[derive(Debug, Clone)]
pub struct ShareRawItem<T> {
    pub entry: Option<T>,
    /// The `path` string when present, even for an invalid entry. The entry's own `path` is the
    /// lossy text; this one tells an unpaired surrogate apart (such a path is unsafe).
    pub path: Option<ShareString>,
}

/// A parsed manifest plus every list element (also the malformed ones).
#[derive(Debug, Clone)]
pub struct ShareManifestParse {
    pub manifest: ShareManifest,
    pub notes: Vec<ShareRawItem<ShareNoteEntry>>,
    pub attachments: Vec<ShareRawItem<ShareAttachmentEntry>>,
    pub vault_files: Vec<ShareRawItem<ShareVaultFileEntry>>,
}

/// A manifest the reader refuses as a whole.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareManifestError {
    /// `InvalidManifest`, `NotAShareBundle` or `NewerVersion`.
    pub error: ShareBundleError,
    pub message: String,
}

fn member<'a>(members: &'a [JsonMember], key: &str) -> Option<&'a JsonNode> {
    members.iter().find(|m| m.is(key)).map(|m| &m.value)
}

fn string_of(n: Option<&JsonNode>) -> Option<ShareString> {
    match n.map(|n| &n.kind) {
        Some(JsonKind::String(units)) => Some(decode(units)),
        _ => None,
    }
}

/// A string member that is valid Unicode (ids, hashes and the top-level strings).
fn plain_string(n: Option<&JsonNode>) -> Option<String> {
    string_of(n).and_then(Result::ok)
}

fn plain_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())
}

/// A `size`: a JSON number written as plain digits without a leading zero, at most 2^32 - 1.
fn size_of(n: Option<&JsonNode>, text: &str) -> Option<u32> {
    let n = n?;
    if !matches!(n.kind, JsonKind::Number(_)) {
        return None;
    }
    let s = &text[n.start..n.end];
    if !plain_digits(s) || (s.len() > 1 && s.starts_with('0')) || s.len() > 10 {
        return None;
    }
    s.parse::<u64>().ok().and_then(|v| u32::try_from(v).ok())
}

fn sha_of(n: Option<&JsonNode>) -> Option<String> {
    plain_string(n)
        .filter(|s| s.len() == 64 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')))
}

fn ulid_of(n: Option<&JsonNode>) -> Option<String> {
    plain_string(n).filter(|s| is_ulid(s))
}

/// Parses manifest text (strict JSON, duplicate member names refused). Checks, in order: JSON
/// object, `format`, `version`, then the other top-level fields. List elements with a wrong shape
/// do not fail the manifest: they come back with `entry: None` so the reader can refuse just that
/// item.
///
/// # Errors
/// [`ShareManifestError`] with `invalid-manifest`, `not-a-share-bundle` or `newer-version`.
pub fn parse_share_manifest(text: &str) -> Result<ShareManifestParse, ShareManifestError> {
    let fail = |error: ShareBundleError, message: &str| ShareManifestError {
        error,
        message: message.to_string(),
    };
    let root = parse_json_with_spans(text)
        .map_err(|e| fail(ShareBundleError::InvalidManifest, &e.message))?;
    let JsonKind::Object(top) = &root.kind else {
        return Err(fail(
            ShareBundleError::InvalidManifest,
            "The manifest is not a JSON object.",
        ));
    };
    if plain_string(member(top, "format")).as_deref() != Some(SHARE_FORMAT) {
        return Err(fail(
            ShareBundleError::NotAShareBundle,
            "`format` is not \"postapad-share\".",
        ));
    }
    let version = member(top, "version")
        .filter(|v| matches!(v.kind, JsonKind::Number(_)))
        .map(|v| &text[v.start..v.end])
        .filter(|s| plain_digits(s) && !s.starts_with('0'))
        .ok_or_else(|| {
            fail(
                ShareBundleError::InvalidManifest,
                "`version` must be a positive integer.",
            )
        })?;
    if version != "1" {
        return Err(fail(
            ShareBundleError::NewerVersion,
            &format!("Version {version} is newer than this reader."),
        ));
    }
    let created = string_of(member(top, "created")).map(text_of);
    let generator = string_of(member(top, "generator")).map(text_of);
    let (Some(created), Some(generator)) = (created, generator) else {
        return Err(fail(
            ShareBundleError::InvalidManifest,
            "`created` and `generator` must be strings.",
        ));
    };
    let mut lists: [&[JsonNode]; 3] = [&[], &[], &[]];
    for (slot, key) in lists.iter_mut().zip(["notes", "attachments", "vaultFiles"]) {
        match member(top, key).map(|n| &n.kind) {
            None => {}
            Some(JsonKind::Array(items)) => *slot = items,
            Some(_) => {
                return Err(fail(
                    ShareBundleError::InvalidManifest,
                    &format!("`{key}` must be an array."),
                ));
            }
        }
    }
    let notes: Vec<ShareRawItem<ShareNoteEntry>> = lists[0]
        .iter()
        .map(|n| {
            let JsonKind::Object(m) = &n.kind else {
                return ShareRawItem {
                    entry: None,
                    path: None,
                };
            };
            let path = string_of(member(m, "path"));
            let entry = match (
                ulid_of(member(m, "id")),
                path.clone(),
                size_of(member(m, "size"), text),
                sha_of(member(m, "sha256")),
            ) {
                (Some(id), Some(p), Some(size), Some(sha256)) => Some(ShareNoteEntry {
                    id,
                    path: text_of(p),
                    size,
                    sha256,
                }),
                _ => None,
            };
            ShareRawItem { entry, path }
        })
        .collect();
    let attachments: Vec<ShareRawItem<ShareAttachmentEntry>> = lists[1]
        .iter()
        .map(|n| {
            let JsonKind::Object(m) = &n.kind else {
                return ShareRawItem {
                    entry: None,
                    path: None,
                };
            };
            let path = string_of(member(m, "path"));
            let entry = match (
                ulid_of(member(m, "noteId")),
                path.clone(),
                size_of(member(m, "size"), text),
                sha_of(member(m, "sha256")),
            ) {
                (Some(note_id), Some(p), Some(size), Some(sha256)) => Some(ShareAttachmentEntry {
                    note_id,
                    path: text_of(p),
                    size,
                    sha256,
                }),
                _ => None,
            };
            ShareRawItem { entry, path }
        })
        .collect();
    let vault_files: Vec<ShareRawItem<ShareVaultFileEntry>> = lists[2]
        .iter()
        .map(|n| {
            let JsonKind::Object(m) = &n.kind else {
                return ShareRawItem {
                    entry: None,
                    path: None,
                };
            };
            let path = string_of(member(m, "path"));
            let entry = match (
                path.clone(),
                size_of(member(m, "size"), text),
                sha_of(member(m, "sha256")),
            ) {
                (Some(p), Some(size), Some(sha256)) => Some(ShareVaultFileEntry {
                    path: text_of(p),
                    size,
                    sha256,
                }),
                _ => None,
            };
            ShareRawItem { entry, path }
        })
        .collect();
    Ok(ShareManifestParse {
        manifest: ShareManifest {
            version: SHARE_VERSION,
            created,
            generator,
            notes: notes.iter().filter_map(|i| i.entry.clone()).collect(),
            attachments: attachments.iter().filter_map(|i| i.entry.clone()).collect(),
            vault_files: vault_files.iter().filter_map(|i| i.entry.clone()).collect(),
        },
        notes,
        attachments,
        vault_files,
    })
}

/// A JSON string literal with the shortest escapes, as `JSON.stringify` writes it.
fn push_json_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < '\u{20}' => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// One list element on its own lines: `fields` are (key, rendered value) pairs.
fn push_object(out: &mut String, fields: &[(&str, String)]) {
    out.push_str("    {\n");
    for (i, (k, v)) in fields.iter().enumerate() {
        out.push_str("      ");
        push_json_string(out, k);
        out.push_str(": ");
        out.push_str(v);
        out.push_str(if i + 1 < fields.len() { ",\n" } else { "\n" });
    }
    out.push_str("    }");
}

fn push_list(out: &mut String, key: &str, items: &[Vec<(&str, String)>], last: bool) {
    out.push_str("  ");
    push_json_string(out, key);
    if items.is_empty() {
        out.push_str(": []");
    } else {
        out.push_str(": [\n");
        for (i, fields) in items.iter().enumerate() {
            push_object(out, fields);
            out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
        }
        out.push_str("  ]");
    }
    out.push_str(if last { "\n" } else { ",\n" });
}

fn json_str(s: &str) -> String {
    let mut out = String::new();
    push_json_string(&mut out, s);
    out
}

/// Canonical manifest text: UTF-8 JSON, keys in spec order, 2-space indent, LF, final newline
/// (byte for byte what `JSON.stringify(m, null, 2) + "\n"` gives in the TypeScript twin).
#[must_use]
pub fn serialize_share_manifest(m: &ShareManifest) -> String {
    let mut out = String::from("{\n");
    let _ = writeln!(out, "  \"format\": {},", json_str(SHARE_FORMAT));
    let _ = writeln!(out, "  \"version\": {},", m.version);
    let _ = writeln!(out, "  \"created\": {},", json_str(&m.created));
    let _ = writeln!(out, "  \"generator\": {},", json_str(&m.generator));
    let notes: Vec<Vec<(&str, String)>> = m
        .notes
        .iter()
        .map(|e| {
            vec![
                ("id", json_str(&e.id)),
                ("path", json_str(&e.path)),
                ("size", e.size.to_string()),
                ("sha256", json_str(&e.sha256)),
            ]
        })
        .collect();
    let attachments: Vec<Vec<(&str, String)>> = m
        .attachments
        .iter()
        .map(|e| {
            vec![
                ("noteId", json_str(&e.note_id)),
                ("path", json_str(&e.path)),
                ("size", e.size.to_string()),
                ("sha256", json_str(&e.sha256)),
            ]
        })
        .collect();
    let vault_files: Vec<Vec<(&str, String)>> = m
        .vault_files
        .iter()
        .map(|e| {
            vec![
                ("path", json_str(&e.path)),
                ("size", e.size.to_string()),
                ("sha256", json_str(&e.sha256)),
            ]
        })
        .collect();
    push_list(&mut out, "notes", &notes, false);
    push_list(&mut out, "attachments", &attachments, false);
    push_list(&mut out, "vaultFiles", &vault_files, true);
    out.push_str("}\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsafe_paths() {
        for p in [
            "",
            "/a.md",
            "C:/a.md",
            "c:a.md",
            "a\\b.md",
            "./a.md",
            "a//b.md",
            "a/",
            "../a.md",
            "a\u{0}.md",
            "a\u{85}.md",
            "a\u{7f}.md",
        ] {
            assert!(is_unsafe_share_path(p), "{p:?}");
        }
        for p in [
            "a.md",
            "work/주간 회의.md",
            "1:a.md",
            "a..b.md",
            ".postapad/x",
        ] {
            assert!(!is_unsafe_share_path(p), "{p:?}");
        }
    }

    #[test]
    fn place_rules() {
        assert!(is_note_share_path("a/B.MD"));
        assert!(!is_note_share_path(".hidden/a.md"));
        assert!(!is_note_share_path("notes.txt"));
        assert!(is_attachment_share_path("attachments/X/y.png", "X"));
        assert!(!is_attachment_share_path("attachments/x/y.png", "X"));
        assert!(is_vault_file_share_path(".postapad/labels.json"));
        assert!(!is_vault_file_share_path("labels.json"));
    }

    #[test]
    fn escapes_like_json_stringify() {
        assert_eq!(
            json_str("a\"\\\u{8}\u{c}\n\r\t\u{1}\u{1f}\u{7f}/한"),
            "\"a\\\"\\\\\\b\\f\\n\\r\\t\\u0001\\u001f\u{7f}/한\""
        );
    }

    #[test]
    fn manifest_checks_in_order() {
        let code = |t: &str| parse_share_manifest(t).map_or_else(|e| e.error.as_str(), |_| "ok");
        assert_eq!(code("[]"), "invalid-manifest");
        assert_eq!(
            code("{\"format\":\"x\",\"version\":1}"),
            "not-a-share-bundle"
        );
        assert_eq!(
            code("{\"format\":\"postapad-share\",\"version\":1.0}"),
            "invalid-manifest"
        );
        assert_eq!(
            code("{\"format\":\"postapad-share\",\"version\":2}"),
            "newer-version"
        );
        assert_eq!(
            code("{\"format\":\"postapad-share\",\"version\":1,\"created\":\"c\"}"),
            "invalid-manifest"
        );
        assert_eq!(
            code(
                "\u{feff}{\"format\":\"postapad-share\",\"version\":1,\"created\":\"c\",\"generator\":\"g\",\"later\":{}}"
            ),
            "ok"
        );
    }

    #[test]
    fn lone_surrogate_path_is_kept_apart() {
        let t = "{\"format\":\"postapad-share\",\"version\":1,\"created\":\"c\",\"generator\":\"g\",\"notes\":[{\"id\":\"01JFD3R0000000000000000001\",\"path\":\"\\ud800.md\",\"size\":1,\"sha256\":\"0000000000000000000000000000000000000000000000000000000000000000\"}]}";
        let p = parse_share_manifest(t).unwrap();
        assert!(p.notes[0].entry.is_some());
        assert!(matches!(p.notes[0].path, Some(Err(_))));
    }
}
