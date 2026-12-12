//! In-place, line-level frontmatter edits (FORMAT.md 3.4, 4). Existing frontmatter is never
//! regenerated: a change rewrites only the lines of the key it is about. Output never depends
//! on the UI language.

use std::collections::BTreeMap;
use std::fmt::{self, Write as _};

use super::constants::{
    DEFAULT_LINE_ENDING, DEFAULT_NOTE_COLOR, DEFAULT_NOTE_SHAPE, FORMAT_VERSION,
    FRONTMATTER_DELIMITER, NoteKey, is_date_or_date_time, is_date_time,
};
use super::parse::{
    CodeMode, FrontmatterEntry, ParsedNote, ReadOnlyReason, normalize_topics, parse_note,
};
use super::ulid::{is_ulid, same_ulid};
use super::yaml::{YamlScalarValue, format_yaml_string, resolve_scalar, trailing_comment_start};

/// A value of a known key, as given to an edit.
#[derive(Debug, Clone, PartialEq)]
pub enum MetaValue {
    Str(String),
    Bool(bool),
    Int(i64),
    List(Vec<String>),
}

impl MetaValue {
    #[must_use]
    pub fn str(s: &str) -> Self {
        MetaValue::Str(s.to_string())
    }
}

/// Keys to set. `None` (or a default value, see `format_metadata_value`) removes the key.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Patch {
    entries: Vec<(NoteKey, Option<MetaValue>)>,
}

impl Patch {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets `key` (replaces an earlier entry for the same key).
    #[must_use]
    pub fn set(mut self, key: NoteKey, value: MetaValue) -> Self {
        self.put(key, Some(value));
        self
    }

    /// Removes `key`.
    #[must_use]
    pub fn remove(mut self, key: NoteKey) -> Self {
        self.put(key, None);
        self
    }

    /// Sets or removes (`None`) `key`.
    pub fn put(&mut self, key: NoteKey, value: Option<MetaValue>) {
        if let Some(e) = self.entries.iter_mut().find(|e| e.0 == key) {
            e.1 = value;
        } else {
            self.entries.push((key, value));
        }
    }

    fn get(&self, key: NoteKey) -> Option<&Option<MetaValue>> {
        self.entries.iter().find(|e| e.0 == key).map(|e| &e.1)
    }

    /// Keys of the patch in canonical order.
    fn keys(&self) -> Vec<NoteKey> {
        NoteKey::ALL
            .into_iter()
            .filter(|k| self.get(*k).is_some())
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditErrorReason {
    /// The file must never be rewritten (7).
    ReadOnly(ReadOnlyReason),
    /// The YAML is invalid; no key may be added until the user fixes it (3.2).
    InvalidFrontmatter,
    /// The `id` value is invalid; nothing may change without confirmation (4).
    InvalidId,
    /// The patch would change or remove an existing id without `allow_id_change`.
    IdChange,
    /// A patch value has the wrong type or format.
    InvalidValue,
    /// Safety net: the in-place edit would not read back as intended. Nothing is written.
    UnsafeEdit,
}

impl EditErrorReason {
    /// The reason as the corpus and the TS twin spell it.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            EditErrorReason::ReadOnly(r) => r.as_str(),
            EditErrorReason::InvalidFrontmatter => "invalid-frontmatter",
            EditErrorReason::InvalidId => "invalid-id",
            EditErrorReason::IdChange => "id-change",
            EditErrorReason::InvalidValue => "invalid-value",
            EditErrorReason::UnsafeEdit => "unsafe-edit",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditError {
    pub reason: EditErrorReason,
    pub message: String,
}

impl EditError {
    pub(crate) fn new(reason: EditErrorReason, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }
}

impl fmt::Display for EditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.reason.as_str(), self.message)
    }
}

impl std::error::Error for EditError {}

#[derive(Debug, Clone, Copy, Default)]
pub struct EditOptions {
    /// The user confirmed giving this note a new id (invalid id or duplicate id, 4). Without it,
    /// an existing `id` line is never changed or removed, and nothing is changed in a note whose
    /// `id` value is invalid.
    pub allow_id_change: bool,
}

fn bad<T>(key: NoteKey, message: &str) -> Result<T, EditError> {
    Err(EditError::new(
        EditErrorReason::InvalidValue,
        format!("{}: {message}", key.as_str()),
    ))
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// The YAML text written after `key: ` for a value, or `None` when the key is to be removed:
/// `None`, empty topics or labels, default color/shape, `code: false`, `pinned: false`, `archived: false`, `overview: false`
/// (3.3).
///
/// # Errors
/// `InvalidValue` for a value of the wrong type or format.
pub fn format_metadata_value(
    key: NoteKey,
    value: Option<&MetaValue>,
) -> Result<Option<String>, EditError> {
    let Some(v) = value else {
        return Ok(None);
    };
    match key {
        NoteKey::Id | NoteKey::AiChat => match v {
            MetaValue::Str(s) if is_ulid(s) => Ok(Some(s.clone())),
            _ => bad(key, "not a ULID"),
        },
        NoteKey::Created | NoteKey::Updated => match v {
            MetaValue::Str(s) if is_date_time(s) => Ok(Some(s.clone())),
            _ => bad(key, "not an RFC 3339 date-time"),
        },
        NoteKey::Start | NoteKey::Due => match v {
            MetaValue::Str(s) if is_date_or_date_time(s) => Ok(Some(s.clone())),
            _ => bad(key, "not a date or an RFC 3339 date-time"),
        },
        NoteKey::Title | NoteKey::Source => match v {
            MetaValue::Str(s) => Ok(Some(format_yaml_string(s, false))),
            _ => bad(key, "not a string"),
        },
        NoteKey::Color | NoteKey::Shape => match v {
            MetaValue::Str(s) if !s.is_empty() => {
                let default = if key == NoteKey::Color {
                    DEFAULT_NOTE_COLOR
                } else {
                    DEFAULT_NOTE_SHAPE
                };
                if s == default {
                    Ok(None)
                } else {
                    Ok(Some(format_yaml_string(s, false)))
                }
            }
            _ => bad(key, "not a name"),
        },
        NoteKey::Topics => match v {
            MetaValue::List(items) => {
                let topics = normalize_topics(items);
                if topics.is_empty() {
                    return Ok(None);
                }
                let parts: Vec<String> =
                    topics.iter().map(|t| format_yaml_string(t, true)).collect();
                Ok(Some(format!("[{}]", parts.join(", "))))
            }
            _ => bad(key, "not a string list"),
        },
        NoteKey::Labels => match v {
            MetaValue::List(items) => {
                if items.is_empty() {
                    return Ok(None);
                }
                let parts: Vec<String> =
                    items.iter().map(|t| format_yaml_string(t, true)).collect();
                Ok(Some(format!("[{}]", parts.join(", "))))
            }
            _ => bad(key, "not a string list"),
        },
        NoteKey::Code => match v {
            MetaValue::Bool(false) => Ok(None),
            MetaValue::Bool(true) => Ok(Some("true".to_string())),
            MetaValue::Str(s) if !s.is_empty() => Ok(Some(format_yaml_string(s, false))),
            _ => bad(key, "not a boolean or language id"),
        },
        NoteKey::Pinned | NoteKey::Archived | NoteKey::Overview => match v {
            MetaValue::Bool(b) => Ok(b.then(|| "true".to_string())),
            _ => bad(key, "not a boolean"),
        },
        NoteKey::Postapad => match v {
            MetaValue::Int(n) if (1..=MAX_SAFE_INTEGER).contains(n) => Ok(Some(n.to_string())),
            _ => bad(key, "not a positive integer"),
        },
    }
}

fn check_editable(note: &ParsedNote, patch: &Patch, options: EditOptions) -> Result<(), EditError> {
    if let Some(r) = note.read_only {
        return Err(EditError::new(
            EditErrorReason::ReadOnly(r),
            "note is read-only",
        ));
    }
    if note.metadata.state == super::parse::FrontmatterState::Invalid {
        return Err(EditError::new(
            EditErrorReason::InvalidFrontmatter,
            "frontmatter is not a valid YAML mapping",
        ));
    }
    let id_entry = note.entries.iter().any(|e| e.key == "id");
    if id_entry && note.id.is_none() && !options.allow_id_change {
        return Err(EditError::new(
            EditErrorReason::InvalidId,
            "id value is invalid",
        ));
    }
    if id_entry
        && !options.allow_id_change
        && let Some(new_id) = patch.get(NoteKey::Id)
    {
        let same = match (&note.id, new_id) {
            (Some(cur), Some(MetaValue::Str(s))) => same_ulid(cur, s),
            _ => false,
        };
        if !same {
            return Err(EditError::new(
                EditErrorReason::IdChange,
                "id never changes without confirmation",
            ));
        }
    }
    if let (Some(Some(MetaValue::Int(n))), Some(current)) =
        (patch.get(NoteKey::Postapad), note.metadata.known.postapad)
        && *n < current
    {
        return bad(NoteKey::Postapad, "a format version is never lowered");
    }
    Ok(())
}

/// Applies `patch` to the frontmatter of `text` and returns the new text (3.4):
/// - an existing key: only its lines are replaced (a trailing `# comment` on a single-line value
///   is kept) or removed;
/// - a new key: one line inserted after the closest preceding present key in canonical order,
///   else as the first YAML line, ending with the file's first line ending;
/// - no frontmatter: a block in canonical order is inserted at the top (after a BOM).
///
/// Everything else (body, unknown keys, comments, quoting, order) stays byte-exact.
///
/// # Errors
/// An `EditError` when the note may not be edited or a value is bad.
pub fn update_metadata(
    text: &str,
    patch: &Patch,
    options: EditOptions,
) -> Result<String, EditError> {
    let note = parse_note(text);
    check_editable(&note, patch, options)?;
    let keys = patch.keys();
    let mut formatted: Vec<(NoteKey, Option<String>)> = Vec::new();
    for k in &keys {
        let v = patch.get(*k).and_then(Option::as_ref);
        formatted.push((*k, format_metadata_value(*k, v)?));
    }

    if note.metadata.state == super::parse::FrontmatterState::None {
        let lines: Vec<&(NoteKey, Option<String>)> =
            formatted.iter().filter(|(_, v)| v.is_some()).collect();
        if lines.is_empty() {
            return Ok(text.to_string());
        }
        let eol = note.line_ending;
        let mut block = format!("{FRONTMATTER_DELIMITER}{eol}");
        for (k, v) in lines {
            let _ = write!(block, "{}: {}{eol}", k.as_str(), v.as_deref().unwrap_or(""));
        }
        block.push_str(FRONTMATTER_DELIMITER);
        block.push_str(eol);
        return Ok(format!("{}{}{}", note.source.bom, block, note.source.body));
    }

    let mut out = text.to_string();
    for (key, value) in &formatted {
        let cur = parse_note(&out);
        let entry = cur.entries.iter().find(|e| e.key == key.as_str());
        if let Some(entry) = entry {
            match value {
                None => out = format!("{}{}", &out[..entry.from], &out[entry.to..]),
                Some(v) => {
                    let line = replaced_line(&out, entry, v);
                    out = format!("{}{}{}", &out[..entry.from], line, &out[entry.to..]);
                }
            }
            continue;
        }
        let Some(v) = value else { continue };
        let mut at =
            cur.source.bom.len() + cur.source.frontmatter.as_ref().map_or(0, |f| f.open.len());
        for i in (0..key.index()).rev() {
            if let Some(prev) = cur
                .entries
                .iter()
                .find(|e| e.key == NoteKey::ALL[i].as_str())
            {
                at = prev.to;
                break;
            }
        }
        out = format!(
            "{}{}: {}{}{}",
            &out[..at],
            key.as_str(),
            v,
            cur.line_ending,
            &out[at..]
        );
    }
    verify_edit(&note, &parse_note(&out), &keys, &formatted)?;
    Ok(out)
}

/// The new line(s) for an existing key (3.4). For a single-line value only the value text
/// changes: the key as written, `:`, the separating whitespace, the whitespace before a
/// trailing comment, the comment and the line ending are kept. An empty old value gets one
/// space before the new value. A multi-line value is replaced by one line; it keeps the key
/// line up to `:` and its last line ending.
fn replaced_line(text: &str, entry: &FrontmatterEntry, value: &str) -> String {
    let b = text.as_bytes();
    let mut line_end = entry.from;
    while line_end < entry.to && b[line_end] != b'\n' && b[line_end] != b'\r' {
        line_end += 1;
    }
    // The key line up to and including `:` (`rest` is the text after it).
    let head = &text[entry.from..line_end - entry.rest.len()];
    if entry.line_count != 1 {
        return format!("{head} {value}{}", entry.eol);
    }
    let rest = entry.rest.as_str();
    let value_part = trailing_comment_start(rest).map_or(rest, |at| &rest[..at]);
    let is_st = |c: u8| c == b' ' || c == b'\t';
    let vb = value_part.as_bytes();
    let mut start = 0;
    while start < vb.len() && is_st(vb[start]) {
        start += 1;
    }
    if start == vb.len() {
        return format!("{head} {value}{rest}{}", entry.eol);
    }
    let mut end = vb.len();
    while end > start && is_st(vb[end - 1]) {
        end -= 1;
    }
    format!(
        "{head}{}{value}{}{}",
        &rest[..start],
        &rest[end..],
        entry.eol
    )
}

/// The value a known key reads as, for comparisons.
fn known_value(note: &ParsedNote, key: NoteKey) -> Option<MetaValue> {
    let k = &note.metadata.known;
    match key {
        NoteKey::Id => k.id.clone().map(MetaValue::Str),
        NoteKey::Created => k.created.clone().map(MetaValue::Str),
        NoteKey::Updated => k.updated.clone().map(MetaValue::Str),
        NoteKey::Title => k.title.clone().map(MetaValue::Str),
        NoteKey::Topics => k.topics.clone().map(MetaValue::List),
        NoteKey::Labels => k.labels.clone().map(MetaValue::List),
        NoteKey::Start => k.start.clone().map(MetaValue::Str),
        NoteKey::Due => k.due.clone().map(MetaValue::Str),
        NoteKey::Color => k.color.clone().map(MetaValue::Str),
        NoteKey::Shape => k.shape.clone().map(MetaValue::Str),
        NoteKey::Code => k.code.clone().map(|c| match c {
            CodeMode::Bool(b) => MetaValue::Bool(b),
            CodeMode::Language(s) => MetaValue::Str(s),
        }),
        NoteKey::Pinned => k.pinned.map(MetaValue::Bool),
        NoteKey::Archived => k.archived.map(MetaValue::Bool),
        NoteKey::Overview => k.overview.map(MetaValue::Bool),
        NoteKey::Source => k.source.clone().map(MetaValue::Str),
        NoteKey::AiChat => k.ai_chat.clone().map(MetaValue::Str),
        NoteKey::Postapad => k.postapad.map(MetaValue::Int),
    }
}

/// Safety net: errors with `UnsafeEdit` unless the edited text reads back with exactly the patch
/// applied: same BOM and body, every patched key with the value it reads as on its own, every
/// other key with its old value, the same unknown keys.
fn verify_edit(
    before: &ParsedNote,
    after: &ParsedNote,
    keys: &[NoteKey],
    formatted: &[(NoteKey, Option<String>)],
) -> Result<(), EditError> {
    let unsafe_edit = |why: String| {
        Err(EditError::new(
            EditErrorReason::UnsafeEdit,
            format!("edit cannot be done in place: {why}"),
        ))
    };
    if after.metadata.state != super::parse::FrontmatterState::Valid {
        return unsafe_edit("frontmatter would become invalid".into());
    }
    if after.source.bom != before.source.bom || after.source.body != before.source.body {
        return unsafe_edit("body would change".into());
    }
    for (k, v) in formatted {
        let present = after.entries.iter().any(|e| e.key == k.as_str());
        if present != v.is_some() {
            return unsafe_edit(format!("{} would not read back", k.as_str()));
        }
        let Some(v) = v else { continue };
        let alone = parse_note(&format!("---\n{}: {v}\n---\n", k.as_str()));
        let got = known_value(after, *k);
        if got.is_none() || got != known_value(&alone, *k) {
            return unsafe_edit(format!("{} would not read back", k.as_str()));
        }
    }
    for k in NoteKey::ALL {
        if keys.contains(&k) {
            continue;
        }
        if known_value(after, k) != known_value(before, k)
            || after.metadata.invalid_keys.contains(&k) != before.metadata.invalid_keys.contains(&k)
        {
            return unsafe_edit(format!("{} would change", k.as_str()));
        }
    }
    // Unknown keys: the same keys in the same order with the same parsed values.
    let unknown = |n: &ParsedNote| {
        n.entries
            .iter()
            .filter(|e| NoteKey::from_name(&e.key).is_none())
            .map(|e| (e.key.clone(), e.value.clone(), e.trailing_blank))
            .collect::<Vec<_>>()
    };
    if unknown(after) != unknown(before) {
        return unsafe_edit("unknown keys would change".into());
    }
    Ok(())
}

/// Sets one key (`None` / default removes it). See `update_metadata`.
///
/// # Errors
/// See `update_metadata`.
pub fn set_metadata_value(
    text: &str,
    key: NoteKey,
    value: Option<MetaValue>,
    options: EditOptions,
) -> Result<String, EditError> {
    let mut patch = Patch::new();
    patch.put(key, value);
    update_metadata(text, &patch, options)
}

/// Removes one key's lines, if present. See `update_metadata`.
///
/// # Errors
/// See `update_metadata`.
pub fn remove_metadata_key(
    text: &str,
    key: NoteKey,
    options: EditOptions,
) -> Result<String, EditError> {
    set_metadata_value(text, key, None, options)
}

/// A value of a frontmatter key unknown to the format, as `update_unknown_keys` writes it.
#[derive(Debug, Clone, PartialEq)]
pub enum UnknownValue {
    Str(String),
    Bool(bool),
    Num(f64),
}

/// Names `update_unknown_keys` may write: plain YAML keys that never need quoting
/// (`^[A-Za-z][A-Za-z0-9_-]{0,63}$`).
fn is_unknown_key_name(key: &str) -> bool {
    let b = key.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphabetic()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

/// The YAML text of a number, written only where every implementation prints it the same way
/// (no exponent): safe integers, and other finite numbers with a magnitude from 1e-6 up to (not
/// including) 1e15.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    reason = "the value is checked to be a safe integer before the cast"
)]
fn format_unknown_number(v: f64) -> Option<String> {
    if !v.is_finite() {
        return None;
    }
    if v.fract() == 0.0 && v.abs() <= MAX_SAFE_INTEGER as f64 {
        return Some(format!("{}", v as i64));
    }
    let a = v.abs();
    (1e-6..1e15).contains(&a).then(|| format!("{v}"))
}

fn format_unknown_value(key: &str, value: &UnknownValue) -> Result<String, EditError> {
    match value {
        UnknownValue::Bool(b) => Ok(if *b { "true" } else { "false" }.to_string()),
        UnknownValue::Str(s) => Ok(format_yaml_string(s, false)),
        UnknownValue::Num(n) => format_unknown_number(*n).ok_or_else(|| {
            EditError::new(
                EditErrorReason::InvalidValue,
                format!("{key}: not a writable scalar"),
            )
        }),
    }
}

/// True when an entry value reads back as `want`.
#[allow(clippy::float_cmp, reason = "exact read-back of the written number")]
fn reads_as(entry: &FrontmatterEntry, want: &UnknownValue) -> bool {
    match (resolve_scalar(&entry.value), want) {
        (Some(YamlScalarValue::Str(s)), UnknownValue::Str(w)) => s == *w,
        (Some(YamlScalarValue::Bool(b)), UnknownValue::Bool(w)) => b == *w,
        (Some(YamlScalarValue::Int(n) | YamlScalarValue::Float(n)), UnknownValue::Num(w)) => {
            n == *w
        }
        _ => false,
    }
}

/// Sets (or with `None` removes) frontmatter keys the format does not know, as scalars (FORMAT.md
/// 3.4), in ascending key order: an existing key's lines are replaced in place (a trailing
/// `# comment` on a single-line value is kept) or removed; a new key is appended as the last YAML
/// line, ending with the file's first line ending; with no frontmatter, a block is inserted at the
/// top (after a BOM). Everything else stays byte-exact.
///
/// # Errors
/// `InvalidValue` for a known key, a name that is not a plain key or an unwritable value;
/// `UnsafeEdit` when the edit would not read back; the errors of `update_metadata` for a note that
/// may not be edited.
pub fn update_unknown_keys(
    text: &str,
    patch: &BTreeMap<String, Option<UnknownValue>>,
) -> Result<String, EditError> {
    let note = parse_note(text);
    check_editable(&note, &Patch::new(), EditOptions::default())?;
    let mut formatted: Vec<(&str, Option<String>)> = Vec::new();
    for (key, value) in patch {
        if NoteKey::from_name(key).is_some() || !is_unknown_key_name(key) {
            return Err(EditError::new(
                EditErrorReason::InvalidValue,
                format!("{key}: not an unknown key name"),
            ));
        }
        let v = match value {
            None => None,
            Some(v) => Some(format_unknown_value(key, v)?),
        };
        formatted.push((key.as_str(), v));
    }
    let mut out = text.to_string();
    if note.metadata.state == super::parse::FrontmatterState::None {
        let lines: Vec<(&str, &String)> = formatted
            .iter()
            .filter_map(|(k, v)| v.as_ref().map(|v| (*k, v)))
            .collect();
        if lines.is_empty() {
            return Ok(out);
        }
        let eol = note.line_ending;
        let mut block = format!("{FRONTMATTER_DELIMITER}{eol}");
        for (k, v) in lines {
            let _ = write!(block, "{k}: {v}{eol}");
        }
        block.push_str(FRONTMATTER_DELIMITER);
        block.push_str(eol);
        out = format!("{}{}{}", note.source.bom, block, note.source.body);
    } else {
        for (key, value) in &formatted {
            let cur = parse_note(&out);
            if let Some(entry) = cur.entries.iter().find(|e| e.key == *key) {
                let next = value
                    .as_ref()
                    .map_or_else(String::new, |v| replaced_line(&out, entry, v));
                out = format!("{}{}{}", &out[..entry.from], next, &out[entry.to..]);
            } else if let Some(v) = value {
                let at = cur.source.bom.len()
                    + cur
                        .source
                        .frontmatter
                        .as_ref()
                        .map_or(0, |f| f.open.len() + f.yaml.len());
                out = format!("{}{key}: {v}{}{}", &out[..at], cur.line_ending, &out[at..]);
            }
        }
    }
    verify_unknown_edit(&note, &parse_note(&out), patch)?;
    Ok(out)
}

/// Safety net of `update_unknown_keys`: same BOM, body and known metadata; every patched key
/// present iff set, reading back as its value; every other unknown key the same, in order.
fn verify_unknown_edit(
    before: &ParsedNote,
    after: &ParsedNote,
    patch: &BTreeMap<String, Option<UnknownValue>>,
) -> Result<(), EditError> {
    let unsafe_edit = |why: &str| {
        Err(EditError::new(
            EditErrorReason::UnsafeEdit,
            format!("edit cannot be done in place: {why}"),
        ))
    };
    if after.metadata.state != super::parse::FrontmatterState::Valid {
        return unsafe_edit("frontmatter would become invalid");
    }
    if after.source.bom != before.source.bom || after.source.body != before.source.body {
        return unsafe_edit("body would change");
    }
    let known_order = |n: &ParsedNote| -> Vec<String> {
        n.entries
            .iter()
            .filter(|e| NoteKey::from_name(&e.key).is_some())
            .map(|e| e.key.clone())
            .collect()
    };
    if after.metadata.known != before.metadata.known
        || after.metadata.invalid_keys != before.metadata.invalid_keys
        || known_order(after) != known_order(before)
    {
        return unsafe_edit("known keys would change");
    }
    for (key, value) in patch {
        let entries: Vec<&FrontmatterEntry> =
            after.entries.iter().filter(|e| e.key == *key).collect();
        match value {
            None if !entries.is_empty() => return unsafe_edit("a key would not be removed"),
            Some(v) if entries.len() != 1 || !reads_as(entries[0], v) => {
                return unsafe_edit("a key would not read back");
            }
            _ => {}
        }
    }
    let others = |n: &ParsedNote| {
        n.entries
            .iter()
            .filter(|e| NoteKey::from_name(&e.key).is_none() && !patch.contains_key(&e.key))
            .map(|e| (e.key.clone(), e.value.clone(), e.trailing_blank))
            .collect::<Vec<_>>()
    };
    if others(after) != others(before) {
        return unsafe_edit("other unknown keys would change");
    }
    Ok(())
}

/// First edit of an unadopted note (4): adds `id`, and `created`, `updated`, `postapad` when
/// those keys are missing; existing keys are kept. Returns the text unchanged when the note
/// already has a valid id.
///
/// # Errors
/// Like `update_metadata` (notably for invalid frontmatter or an invalid id).
pub fn adopt_note(text: &str, id: &str, created: &str, updated: &str) -> Result<String, EditError> {
    let note = parse_note(text);
    if note.id.is_some() {
        return Ok(text.to_string());
    }
    let has = |k: NoteKey| note.entries.iter().any(|e| e.key == k.as_str());
    let mut patch = Patch::new().set(NoteKey::Id, MetaValue::str(id));
    if !has(NoteKey::Created) {
        patch.put(NoteKey::Created, Some(MetaValue::str(created)));
    }
    if !has(NoteKey::Updated) {
        patch.put(NoteKey::Updated, Some(MetaValue::str(updated)));
    }
    if !has(NoteKey::Postapad) {
        patch.put(NoteKey::Postapad, Some(MetaValue::Int(FORMAT_VERSION)));
    }
    update_metadata(text, &patch, EditOptions::default())
}

/// Text of a new note file (3.4): frontmatter in canonical order with only the keys that have a
/// (non-default) value, `postapad` defaulting to the current version, LF line endings in the
/// frontmatter, the body directly after the closing line and written verbatim: no final newline
/// is added (2.2).
///
/// # Errors
/// `InvalidValue` for a value of the wrong type or format.
pub fn create_note_text(metadata: &Patch, body: &str) -> Result<String, EditError> {
    let mut patch = Patch::new().set(NoteKey::Postapad, MetaValue::Int(FORMAT_VERSION));
    for (k, v) in &metadata.entries {
        patch.put(*k, v.clone());
    }
    let mut out = format!("{FRONTMATTER_DELIMITER}{DEFAULT_LINE_ENDING}");
    for k in patch.keys() {
        let v = patch.get(k).and_then(Option::as_ref);
        if let Some(text) = format_metadata_value(k, v)? {
            let _ = write!(out, "{}: {text}{DEFAULT_LINE_ENDING}", k.as_str());
        }
    }
    out.push_str(FRONTMATTER_DELIMITER);
    out.push_str(DEFAULT_LINE_ENDING);
    out.push_str(body);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";

    fn set(text: &str, key: NoteKey, v: MetaValue) -> Result<String, EditError> {
        set_metadata_value(text, key, Some(v), EditOptions::default())
    }

    #[test]
    fn replaces_in_place_and_keeps_comment() {
        let t = format!("---\nid: {ID}\ntitle: Old  # note\n---\nbody");
        let out = set(&t, NoteKey::Title, MetaValue::str("New: x")).unwrap();
        assert_eq!(
            out,
            format!("---\nid: {ID}\ntitle: \"New: x\"  # note\n---\nbody")
        );
    }

    #[test]
    fn inserts_after_preceding_key() {
        let t = format!("---\nid: {ID}\nupdated: 2026-01-01T00:00:00Z\n---\n");
        let out = set(&t, NoteKey::Title, MetaValue::str("T")).unwrap();
        assert_eq!(
            out,
            format!("---\nid: {ID}\nupdated: 2026-01-01T00:00:00Z\ntitle: T\n---\n")
        );
        let back = remove_metadata_key(&out, NoteKey::Title, EditOptions::default()).unwrap();
        assert_eq!(back, t);
    }

    #[test]
    fn refusals() {
        let e = set(
            "---\npostapad: 2\n---\n",
            NoteKey::Title,
            MetaValue::str("x"),
        )
        .unwrap_err();
        assert_eq!(e.reason.as_str(), "unsupported-version");
        let e = set("---\n- a\n---\n", NoteKey::Title, MetaValue::str("x")).unwrap_err();
        assert_eq!(e.reason, EditErrorReason::InvalidFrontmatter);
        let e = set(
            &format!("---\nid: {ID}\n---\n"),
            NoteKey::Title,
            MetaValue::Bool(true),
        )
        .unwrap_err();
        assert_eq!(e.reason, EditErrorReason::InvalidValue);
    }

    #[test]
    fn creates_and_adopts() {
        let meta = Patch::new()
            .set(NoteKey::Id, MetaValue::str(ID))
            .set(
                NoteKey::Created,
                MetaValue::str("2026-12-05T10:00:00+09:00"),
            )
            .set(
                NoteKey::Updated,
                MetaValue::str("2026-12-05T10:00:00+09:00"),
            );
        let text = create_note_text(&meta, "hello").unwrap();
        assert!(text.ends_with("postapad: 1\n---\nhello"));
        let adopted = adopt_note(
            "plain\r\n",
            ID,
            "2026-12-05T10:00:00Z",
            "2026-12-05T10:00:00Z",
        )
        .unwrap();
        assert!(adopted.starts_with("---\r\nid: "));
        assert!(adopted.ends_with("---\r\nplain\r\n"));
    }
}
