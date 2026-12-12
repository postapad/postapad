//! Note file parse / serialize (FORMAT.md 2, 3, 7). Parsing never changes text:
//! `serialize_note(&parse_note(f).source) == f` for every string `f` (2.3).

use std::collections::HashSet;

use unicode_normalization::UnicodeNormalization;

use super::constants::{BOM, FORMAT_VERSION, NoteKey, is_date_or_date_time, is_date_time};
use super::lines::{
    first_line_ending, has_final_line_ending, line_at, split_lines, trim_whitespace,
};
use super::ulid::is_ulid;
use super::yaml::{YamlDocument, YamlNode, YamlScalarValue, parse_yaml_document, resolve_scalar};

/// Exact text segments of a note file. Invariant: `bom + open + yaml + close + body` equals the
/// decoded file text (the frontmatter parts are empty when there is no block).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteSource {
    /// `""` or the BOM.
    pub bom: String,
    /// Present iff a frontmatter block was recognized (3.1), valid or not.
    pub frontmatter: Option<FrontmatterSource>,
    /// Everything after the frontmatter block (or after the BOM when there is none).
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontmatterSource {
    /// Opening delimiter line including its line ending, e.g. `"---\r\n"`.
    pub open: String,
    /// Raw YAML text between the delimiter lines, including its line endings.
    pub yaml: String,
    /// Closing delimiter line including its line ending (may lack one at end of file).
    pub close: String,
}

/// 3.2: `None` = no block; `Invalid` = block kept verbatim, metadata treated as absent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrontmatterState {
    None,
    Valid,
    Invalid,
}

impl FrontmatterState {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            FrontmatterState::None => "none",
            FrontmatterState::Valid => "valid",
            FrontmatterState::Invalid => "invalid",
        }
    }
}

/// Why a note may not be written back (2.1, 3.2, 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadOnlyReason {
    InvalidUtf8,
    UnsupportedVersion,
}

impl ReadOnlyReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ReadOnlyReason::InvalidUtf8 => "invalid-utf8",
            ReadOnlyReason::UnsupportedVersion => "unsupported-version",
        }
    }
}

/// `false`: normal note; `true`: monospace, no highlighting; text: language id (3.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeMode {
    Bool(bool),
    Language(String),
}

/// Typed view of the known keys (3.3). A key is present only when its value is valid; keys with
/// invalid values are listed in `NoteMetadata::invalid_keys`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct KnownMetadata {
    pub id: Option<String>,
    pub created: Option<String>,
    pub updated: Option<String>,
    pub title: Option<String>,
    pub topics: Option<Vec<String>>,
    /// Note-local label names as written, in file order (3.3, 6.2), including entries that
    /// define no label; `note_local_labels` gives the usable names.
    pub labels: Option<Vec<String>>,
    /// A date or a date-time as written (3.3, 6.7).
    pub start: Option<String>,
    /// A date or a date-time as written (3.3, 6.7).
    pub due: Option<String>,
    pub color: Option<String>,
    pub shape: Option<String>,
    pub code: Option<CodeMode>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub overview: Option<bool>,
    pub source: Option<String>,
    /// The AI chat the note was saved from (3.3), as written; see `ai_chat_id`.
    pub ai_chat: Option<String>,
    pub postapad: Option<i64>,
}

impl KnownMetadata {
    /// Whether the note is a code note (3.3): `code` is `true` or a non-empty language id. Its
    /// body is code, so the Markdown body conventions of section 6 (checkboxes, labels, links)
    /// do not apply to it.
    #[must_use]
    pub fn is_code_note(&self) -> bool {
        match &self.code {
            Some(CodeMode::Bool(b)) => *b,
            Some(CodeMode::Language(s)) => !s.is_empty(),
            None => false,
        }
    }

    /// The id of the AI chat the note was saved from (`ai-chat`, 3.3), upper-cased, or `None`
    /// when the key is absent or its value is not a ULID.
    #[must_use]
    pub fn ai_chat_id(&self) -> Option<String> {
        self.ai_chat.as_ref().map(|s| s.to_uppercase())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoteMetadata {
    pub state: FrontmatterState,
    pub known: KnownMetadata,
    /// Known keys whose value has the wrong type; kept byte-exact, behave as absent.
    pub invalid_keys: Vec<NoteKey>,
    /// Keys Postapad does not know, in file order; kept byte-exact.
    pub unknown_keys: Vec<String>,
}

/// One top-level frontmatter key with its line extent (3.4). Offsets are byte offsets into the
/// note text.
#[derive(Debug, Clone, PartialEq)]
pub struct FrontmatterEntry {
    /// Decoded key.
    pub key: String,
    /// Key exactly as written, without the `:`.
    pub key_raw: String,
    /// Text after `:` on the key line, without line ending.
    pub rest: String,
    /// Number of lines of the extent (key line + value lines).
    pub line_count: usize,
    /// Offset of the key line start.
    pub from: usize,
    /// Offset after the last extent line's line ending.
    pub to: usize,
    /// Line ending of the last extent line.
    pub eol: &'static str,
    /// Blank lines after the extent that the value owns (keep-chomping block scalar at its end).
    pub trailing_blank: usize,
    /// Parsed value (structure only).
    pub value: YamlNode,
}

/// Result of `parse_note`.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedNote {
    pub source: NoteSource,
    pub metadata: NoteMetadata,
    /// Top-level keys in file order; empty unless the frontmatter is valid.
    pub entries: Vec<FrontmatterEntry>,
    /// Valid `id`, or `None` for an unadopted note (4).
    pub id: Option<String>,
    /// First line ending of the file, LF if none: used for inserted lines (2.2).
    pub line_ending: &'static str,
    /// Whether the file ends with a line ending.
    pub final_newline: bool,
    /// Set when the note must never be rewritten (7).
    pub read_only: Option<ReadOnlyReason>,
}

fn is_delimiter_line(text: &str) -> bool {
    text.strip_prefix("---")
        .is_some_and(|r| r.bytes().all(|c| c == b' ' || c == b'\t'))
}

/// Splits a note text into BOM, frontmatter block and body (2, 3.1).
#[must_use]
pub fn split_note_source(text: &str) -> NoteSource {
    let bom = if text.starts_with(BOM) { BOM } else { "" };
    let rest = &text[bom.len()..];
    if !rest.is_empty() {
        let first = line_at(rest, 0);
        if !first.eol.is_empty() && is_delimiter_line(first.text) {
            let open_len = first.text.len() + first.eol.len();
            let mut start = open_len;
            while start < rest.len() {
                let line = line_at(rest, start);
                let close_len = line.text.len() + line.eol.len();
                if is_delimiter_line(line.text) {
                    return NoteSource {
                        bom: bom.to_string(),
                        frontmatter: Some(FrontmatterSource {
                            open: rest[..open_len].to_string(),
                            yaml: rest[open_len..start].to_string(),
                            close: rest[start..start + close_len].to_string(),
                        }),
                        body: rest[start + close_len..].to_string(),
                    };
                }
                start += close_len;
            }
        }
    }
    NoteSource {
        bom: bom.to_string(),
        frontmatter: None,
        body: rest.to_string(),
    }
}

/// Joins the segments back into the note text (2.3).
#[must_use]
pub fn serialize_note(source: &NoteSource) -> String {
    let mut out = String::with_capacity(
        source.bom.len()
            + source.body.len()
            + source.frontmatter.as_ref().map_or(0, |f| f.yaml.len() + 16),
    );
    out.push_str(&source.bom);
    if let Some(fm) = &source.frontmatter {
        out.push_str(&fm.open);
        out.push_str(&fm.yaml);
        out.push_str(&fm.close);
    }
    out.push_str(&source.body);
    out
}

/// Note text with the body replaced; BOM and frontmatter bytes are kept.
#[must_use]
pub fn replace_body(source: &NoteSource, body: &str) -> String {
    serialize_note(&NoteSource {
        body: body.to_string(),
        ..source.clone()
    })
}

/// Topic comparison key (3.3): trimmed (whitespace per Terms), NFC, case-folded
/// (upper case, then lower case, locale-independent).
#[must_use]
pub fn topic_key(topic: &str) -> String {
    let nfc: String = trim_whitespace(topic).nfc().collect();
    nfc.to_uppercase().to_lowercase()
}

/// Trimmed topics without empty strings and duplicates; the first spelling wins (3.3).
#[must_use]
pub fn normalize_topics<S: AsRef<str>>(topics: &[S]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for t in topics {
        let t = t.as_ref();
        let k = topic_key(t);
        if k.is_empty() || !seen.insert(k) {
            continue;
        }
        out.push(trim_whitespace(t).to_string());
    }
    out
}

fn str_of(node: &YamlNode) -> Option<String> {
    match resolve_scalar(node)? {
        YamlScalarValue::Str(s) => Some(s),
        _ => None,
    }
}

enum Validated {
    Ok,
    Invalid,
}

fn validate_known(key: NoteKey, node: &YamlNode, known: &mut KnownMetadata) -> Validated {
    use Validated::{Invalid, Ok};
    match key {
        NoteKey::Id | NoteKey::AiChat => match node {
            // Any scalar whose text is a ULID: a plain all-digit ULID would resolve to a number.
            YamlNode::Scalar { text, .. } if is_ulid(text) => {
                if key == NoteKey::Id {
                    known.id = Some(text.clone());
                } else {
                    known.ai_chat = Some(text.clone());
                }
                Ok
            }
            _ => Invalid,
        },
        NoteKey::Created | NoteKey::Updated => match str_of(node) {
            Some(s) if is_date_time(&s) => {
                if key == NoteKey::Created {
                    known.created = Some(s);
                } else {
                    known.updated = Some(s);
                }
                Ok
            }
            _ => Invalid,
        },
        NoteKey::Start | NoteKey::Due => match str_of(node) {
            Some(s) if is_date_or_date_time(&s) => {
                if key == NoteKey::Start {
                    known.start = Some(s);
                } else {
                    known.due = Some(s);
                }
                Ok
            }
            _ => Invalid,
        },
        NoteKey::Title | NoteKey::Color | NoteKey::Shape | NoteKey::Source => match str_of(node) {
            Some(s) => {
                match key {
                    NoteKey::Title => known.title = Some(s),
                    NoteKey::Color => known.color = Some(s),
                    NoteKey::Shape => known.shape = Some(s),
                    _ => known.source = Some(s),
                }
                Ok
            }
            None => Invalid,
        },
        NoteKey::Topics => {
            let YamlNode::Seq(items) = node else {
                return Invalid;
            };
            let mut strings = Vec::new();
            for item in items {
                match str_of(item) {
                    Some(s) => strings.push(s),
                    None => return Invalid,
                }
            }
            known.topics = Some(normalize_topics(&strings));
            Ok
        }
        NoteKey::Labels => {
            // Kept as written: entries that define no label stay in the list (3.3, 6.2).
            let YamlNode::Seq(items) = node else {
                return Invalid;
            };
            let mut strings = Vec::new();
            for item in items {
                match str_of(item) {
                    Some(s) => strings.push(s),
                    None => return Invalid,
                }
            }
            known.labels = Some(strings);
            Ok
        }
        NoteKey::Code => match resolve_scalar(node) {
            Some(YamlScalarValue::Bool(b)) => {
                known.code = Some(CodeMode::Bool(b));
                Ok
            }
            Some(YamlScalarValue::Str(s)) => {
                known.code = Some(CodeMode::Language(s));
                Ok
            }
            _ => Invalid,
        },
        NoteKey::Pinned | NoteKey::Archived | NoteKey::Overview => match resolve_scalar(node) {
            Some(YamlScalarValue::Bool(b)) => {
                if key == NoteKey::Pinned {
                    known.pinned = Some(b);
                } else if key == NoteKey::Overview {
                    known.overview = Some(b);
                } else {
                    known.archived = Some(b);
                }
                Ok
            }
            _ => Invalid,
        },
        NoteKey::Postapad => match resolve_scalar(node) {
            Some(YamlScalarValue::Int(v)) if (1.0..=9_007_199_254_740_991.0).contains(&v) => {
                known.postapad = Some(v as i64);
                Ok
            }
            _ => Invalid,
        },
    }
}

/// Parses a decoded note text. Never fails; never changes the text.
#[must_use]
pub fn parse_note(text: &str) -> ParsedNote {
    let source = split_note_source(text);
    let line_ending = first_line_ending(text);
    let final_newline = has_final_line_ending(text);
    let absent = |state| NoteMetadata {
        state,
        known: KnownMetadata::default(),
        invalid_keys: Vec::new(),
        unknown_keys: Vec::new(),
    };
    let base = |source: NoteSource, metadata: NoteMetadata| ParsedNote {
        source,
        metadata,
        entries: Vec::new(),
        id: None,
        line_ending,
        final_newline,
        read_only: None,
    };
    let Some(fm) = source.frontmatter.clone() else {
        return base(source, absent(FrontmatterState::None));
    };

    let yaml_lines = split_lines(&fm.yaml);
    let line_texts: Vec<String> = yaml_lines.iter().map(|l| l.text.to_string()).collect();
    let YamlDocument::Ok(doc) = parse_yaml_document(&line_texts) else {
        return base(source, absent(FrontmatterState::Invalid));
    };

    let yaml_start = source.bom.len() + fm.open.len();
    let entries: Vec<FrontmatterEntry> = doc
        .iter()
        .map(|e| {
            let last = &yaml_lines[e.line + e.line_count - 1];
            FrontmatterEntry {
                key: e.key.clone(),
                key_raw: e.key_raw.clone(),
                rest: e.rest.clone(),
                line_count: e.line_count,
                from: yaml_start + yaml_lines[e.line].start,
                to: yaml_start + last.start + last.text.len() + last.eol.len(),
                eol: if last.eol.is_empty() {
                    line_ending
                } else {
                    last.eol
                },
                trailing_blank: e.trailing_blank,
                value: e.value.clone(),
            }
        })
        .collect();

    let mut known = KnownMetadata::default();
    let mut invalid_keys = Vec::new();
    let mut unknown_keys = Vec::new();
    let mut version_ok = true;
    for e in &doc {
        let Some(key) = NoteKey::from_name(&e.key) else {
            unknown_keys.push(e.key.clone());
            continue;
        };
        let ok = matches!(validate_known(key, &e.value, &mut known), Validated::Ok);
        if !ok {
            invalid_keys.push(key);
        }
        if key == NoteKey::Postapad && (!ok || known.postapad.is_some_and(|v| v > FORMAT_VERSION)) {
            version_ok = false;
        }
    }

    let id = known.id.clone();
    ParsedNote {
        source,
        metadata: NoteMetadata {
            state: FrontmatterState::Valid,
            known,
            invalid_keys,
            unknown_keys,
        },
        entries,
        id,
        line_ending,
        final_newline,
        read_only: if version_ok {
            None
        } else {
            Some(ReadOnlyReason::UnsupportedVersion)
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_reads() {
        let text = "\u{FEFF}---\r\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\r\ntitle: Hi\r\n---\r\nbody\r\n";
        let n = parse_note(text);
        assert_eq!(serialize_note(&n.source), text);
        assert_eq!(n.metadata.state, FrontmatterState::Valid);
        assert_eq!(n.metadata.known.title.as_deref(), Some("Hi"));
        assert_eq!(n.line_ending, "\r\n");
        assert!(n.id.is_some());
    }

    #[test]
    fn unclosed_block_is_body() {
        let n = parse_note("---\nid: x\n");
        assert_eq!(n.metadata.state, FrontmatterState::None);
        assert_eq!(n.source.body, "---\nid: x\n");
    }

    #[test]
    fn future_version_is_read_only() {
        let n = parse_note("---\npostapad: 2\n---\n");
        assert_eq!(n.read_only, Some(ReadOnlyReason::UnsupportedVersion));
    }

    #[test]
    fn topics_dedupe() {
        assert_eq!(normalize_topics(&["a", " A ", "", "b"]), vec!["a", "b"]);
    }
}
