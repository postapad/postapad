//! The vault's label definitions file `.postapad/labels.json` (docs/FORMAT.md 5.4); Rust twin of
//! `packages/core/src/vault/labels-file.ts`. Reading never changes the file. Writing edits the
//! previous text in place: unchanged entries, unknown members, spacing, key order and line
//! endings keep their exact bytes. Offsets are UTF-8 byte offsets.

use std::fmt;

use unicode_normalization::UnicodeNormalization;

use super::json::{JsonKind, JsonMember, JsonNode, parse_json_with_spans};
use crate::format::NOTE_COLORS;
use crate::format::lines::is_whitespace;

/// File name inside `.postapad/`.
pub const LABELS_FILE_NAME: &str = "labels.json";
/// Vault-relative path of the file.
pub const LABELS_FILE_PATH: &str = ".postapad/labels.json";
/// The `version` this implementation reads and writes.
pub const LABELS_FILE_VERSION: u32 = 1;
/// Hotkey slots 1..9.
pub const LABEL_SLOT_COUNT: u8 = 9;
/// Color shown for a label without a known color name.
pub const DEFAULT_LABEL_COLOR: &str = "gray";

/// One element of `labels`, as written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelsFileEntry {
    /// `name` exactly as written (not normalized; a lone surrogate shows as U+FFFD).
    pub name: String,
    /// `color` when it is a string (also an unknown name); `None` when absent or not a string.
    pub color: Option<String>,
    /// `slot` when it is an integer 1..9 written without fraction or exponent.
    pub slot: Option<u8>,
    /// `false` when the entry defines no label.
    pub usable: bool,
    name_units: Vec<u16>,
    color_units: Option<Vec<u16>>,
}

/// Why a file is invalid.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LabelsFileError {
    InvalidJson,
    DuplicateKey,
    NotAnObject,
    InvalidVersion,
    InvalidLabels,
}

impl LabelsFileError {
    /// The code used in the corpus manifest.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidJson => "invalid-json",
            Self::DuplicateKey => "duplicate-key",
            Self::NotAnObject => "not-an-object",
            Self::InvalidVersion => "invalid-version",
            Self::InvalidLabels => "invalid-labels",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LabelsFileStatus {
    /// This version.
    Valid,
    /// A higher version: use read-only.
    UnsupportedVersion,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LabelsFileParse {
    Ok {
        status: LabelsFileStatus,
        version: f64,
        entries: Vec<LabelsFileEntry>,
    },
    Invalid {
        error: LabelsFileError,
        message: String,
    },
}

/// A label as the app uses it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLabel {
    /// NFC-normalized name.
    pub name: String,
    /// A known color name, or `gray`.
    pub color: &'static str,
    /// Hotkey slot 1..9.
    pub slot: Option<u8>,
    /// Index of the entry in the file's `labels` array.
    pub index: usize,
}

/// What a write should make the `labels` array say, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelsFileLabel {
    pub name: String,
    /// `None` writes no `color` member (an existing non-string value is kept).
    pub color: Option<String>,
    /// `None` writes no `slot` member (an existing invalid value is kept).
    pub slot: Option<u8>,
    /// Index of the entry of the previous text this label continues; `None` for a new label.
    pub from: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LabelsFileWriteError {
    /// The previous text is invalid or a newer version: it is never rewritten.
    ReadOnly,
    /// The labels to write are malformed (bad slot or `from`).
    InvalidInput,
}

impl LabelsFileWriteError {
    /// The code used in the corpus manifest.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::InvalidInput => "invalid-input",
        }
    }
}

impl fmt::Display for LabelsFileWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ReadOnly => {
                f.write_str("The labels file is invalid or newer; it is not rewritten.")
            }
            Self::InvalidInput => f.write_str("Bad slot or `from` index."),
        }
    }
}

impl std::error::Error for LabelsFileWriteError {}

fn is_lone_surrogate_free(units: &[u16]) -> bool {
    char::decode_utf16(units.iter().copied()).all(|r| r.is_ok())
}

/// Why `name` (NFC) cannot be a label name: `Some("empty")`, `Some("invalid")` or `None`.
#[must_use]
pub fn label_name_problem(name: &str) -> Option<&'static str> {
    let mut chars = name.chars();
    let (Some(first), Some(last)) = (chars.next(), name.chars().next_back()) else {
        return Some("empty");
    };
    if is_whitespace(first) || is_whitespace(last) {
        return Some(if name.chars().all(is_whitespace) {
            "empty"
        } else {
            "invalid"
        });
    }
    if name.contains(['[', ']', '\r', '\n']) {
        return Some("invalid");
    }
    None
}

struct Parsed<'a> {
    text: &'a str,
    root: &'a [JsonMember],
    array: &'a JsonNode,
    items: &'a [JsonNode],
    entries: Vec<LabelsFileEntry>,
    version: f64,
}

type Inner<'a> = Result<Parsed<'a>, (LabelsFileError, String)>;

fn member<'a>(members: &'a [JsonMember], key: &str) -> Option<&'a JsonMember> {
    members.iter().find(|m| m.is(key))
}

fn is_positive_integer_text(raw: &str) -> bool {
    let b = raw.as_bytes();
    !b.is_empty() && (b'1'..=b'9').contains(&b[0]) && b.iter().all(u8::is_ascii_digit)
}

fn parse_inner<'a>(text: &'a str, root_node: &'a JsonNode) -> Inner<'a> {
    let JsonKind::Object(root) = &root_node.kind else {
        return Err((
            LabelsFileError::NotAnObject,
            "The file is not a JSON object.".into(),
        ));
    };
    let version = match member(root, "version").map(|m| &m.value) {
        Some(JsonNode {
            kind: JsonKind::Number(n),
            start,
            end,
        }) if is_positive_integer_text(&text[*start..*end]) => *n,
        _ => {
            return Err((
                LabelsFileError::InvalidVersion,
                "`version` must be a positive integer.".into(),
            ));
        }
    };
    let Some(
        array @ JsonNode {
            kind: JsonKind::Array(items),
            ..
        },
    ) = member(root, "labels").map(|m| &m.value)
    else {
        return Err((
            LabelsFileError::InvalidLabels,
            "`labels` must be an array.".into(),
        ));
    };
    let mut entries = Vec::with_capacity(items.len());
    let mut seen: Vec<String> = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let name_units = match &item.kind {
            JsonKind::Object(m) => match member(m, "name").map(|x| &x.value.kind) {
                Some(JsonKind::String(s)) => Some((m, s)),
                _ => None,
            },
            _ => None,
        };
        let Some((m, name_units)) = name_units else {
            return Err((
                LabelsFileError::InvalidLabels,
                format!("labels[{i}] must be an object with a string `name`."),
            ));
        };
        let color_units = match member(m, "color").map(|x| &x.value.kind) {
            Some(JsonKind::String(s)) => Some(s.clone()),
            _ => None,
        };
        let slot = match member(m, "slot").map(|x| &x.value) {
            Some(JsonNode {
                kind: JsonKind::Number(_),
                start,
                end,
            }) => match &text.as_bytes()[*start..*end] {
                [d @ b'1'..=b'9'] => Some(d - b'0'),
                _ => None,
            },
            _ => None,
        };
        let usable = is_lone_surrogate_free(name_units) && {
            let key: String = String::from_utf16_lossy(name_units).nfc().collect();
            let ok = label_name_problem(&key).is_none() && !seen.contains(&key);
            if ok {
                seen.push(key);
            }
            ok
        };
        entries.push(LabelsFileEntry {
            name: String::from_utf16_lossy(name_units),
            color: color_units.as_deref().map(String::from_utf16_lossy),
            slot,
            usable,
            name_units: name_units.clone(),
            color_units,
        });
    }
    Ok(Parsed {
        text,
        root,
        array,
        items,
        entries,
        version,
    })
}

fn parse_all(text: &str) -> Result<JsonNode, (LabelsFileError, String)> {
    parse_json_with_spans(text).map_err(|e| {
        let kind = if e.duplicate {
            LabelsFileError::DuplicateKey
        } else {
            LabelsFileError::InvalidJson
        };
        (kind, e.message)
    })
}

/// Reads the text of `.postapad/labels.json`. Never fails.
#[must_use]
pub fn parse_labels_file(text: &str) -> LabelsFileParse {
    let result = parse_all(text).and_then(|root| {
        parse_inner(text, &root).map(|p| {
            let status = if p.version > f64::from(LABELS_FILE_VERSION) {
                LabelsFileStatus::UnsupportedVersion
            } else {
                LabelsFileStatus::Valid
            };
            (status, p.version, p.entries)
        })
    });
    match result {
        Ok((status, version, entries)) => LabelsFileParse::Ok {
            status,
            version,
            entries,
        },
        Err((error, message)) => LabelsFileParse::Invalid { error, message },
    }
}

/// The labels an app uses: usable entries in file order, NFC names, unknown colors as `gray`,
/// hotkey slots resolved (explicit slots first, the first claimant wins; the rest fill 1..9).
#[must_use]
pub fn resolve_labels(entries: &[LabelsFileEntry]) -> Vec<ResolvedLabel> {
    let usable: Vec<(usize, &LabelsFileEntry)> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e.usable)
        .collect();
    let mut taken = [false; LABEL_SLOT_COUNT as usize + 1];
    let mut slots: Vec<Option<u8>> = usable
        .iter()
        .map(|(_, e)| match e.slot {
            Some(s) if !taken[usize::from(s)] => {
                taken[usize::from(s)] = true;
                Some(s)
            }
            _ => None,
        })
        .collect();
    let mut next = 1u8;
    for slot in &mut slots {
        if slot.is_some() {
            continue;
        }
        while next <= LABEL_SLOT_COUNT && taken[usize::from(next)] {
            next += 1;
        }
        if next > LABEL_SLOT_COUNT {
            break;
        }
        *slot = Some(next);
        taken[usize::from(next)] = true;
    }
    usable
        .into_iter()
        .zip(slots)
        .map(|((index, e), slot)| ResolvedLabel {
            name: e.name.nfc().collect(),
            color: e
                .color
                .as_deref()
                .and_then(|c| NOTE_COLORS.iter().copied().find(|k| *k == c))
                .unwrap_or(DEFAULT_LABEL_COLOR),
            slot,
            index,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Writing

/// `JSON.stringify` of a string.
fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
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
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn canonical_entry(label: &LabelsFileLabel) -> String {
    let mut out = format!("{{ \"name\": {}", json_str(&label.name));
    if let Some(c) = &label.color {
        out.push_str(&format!(", \"color\": {}", json_str(c)));
    }
    if let Some(s) = label.slot {
        out.push_str(&format!(", \"slot\": {s}"));
    }
    out.push_str(" }");
    out
}

/// A new file in canonical form: LF line endings, two-space indent, final newline.
///
/// # Errors
/// [`LabelsFileWriteError::InvalidInput`] for a slot outside 1..9.
pub fn create_labels_file(labels: &[LabelsFileLabel]) -> Result<String, LabelsFileWriteError> {
    check_labels(labels, 0)?;
    let body = if labels.is_empty() {
        "[]".to_string()
    } else {
        let lines: Vec<String> = labels
            .iter()
            .map(|l| format!("    {}", canonical_entry(l)))
            .collect();
        format!("[\n{}\n  ]", lines.join(",\n"))
    };
    Ok(format!(
        "{{\n  \"version\": {LABELS_FILE_VERSION},\n  \"labels\": {body}\n}}\n"
    ))
}

fn check_labels(
    labels: &[LabelsFileLabel],
    previous_count: usize,
) -> Result<(), LabelsFileWriteError> {
    let mut used = vec![false; previous_count];
    for l in labels {
        if l.slot.is_some_and(|s| !(1..=LABEL_SLOT_COUNT).contains(&s)) {
            return Err(LabelsFileWriteError::InvalidInput);
        }
        if let Some(f) = l.from {
            if f >= previous_count || used[f] {
                return Err(LabelsFileWriteError::InvalidInput);
            }
            used[f] = true;
        }
    }
    Ok(())
}

struct Edit {
    start: usize,
    end: usize,
    text: String,
}

/// Applies edits in descending start order (stable for equal starts, like the TS twin).
fn apply_edits(text: &str, base: usize, mut edits: Vec<Edit>) -> String {
    edits.sort_by_key(|e| std::cmp::Reverse(e.start));
    let mut out = text.to_string();
    for e in edits {
        let s = e.start - base;
        let en = (e.end - base).min(out.len()).max(s.min(out.len()));
        let s = s.min(out.len());
        out.replace_range(s..en, &e.text);
    }
    out
}

const KNOWN: [&str; 3] = ["name", "color", "slot"];

fn edit_entry(text: &str, obj: &JsonNode, old: &LabelsFileEntry, next: &LabelsFileLabel) -> String {
    let JsonKind::Object(members) = &obj.kind else {
        return text[obj.start..obj.end].to_string();
    };
    let mut edits = Vec::new();
    let sep_between = if members.len() >= 2 {
        &text[members[0].value.end..members[1].key_start]
    } else {
        ", "
    };
    for (k, key) in KNOWN.iter().enumerate() {
        // Compare as UTF-16 so that a value this version cannot hold is treated like in TS.
        let (same, want): (bool, Option<String>) = match k {
            0 => (
                next.name.encode_utf16().eq(old.name_units.iter().copied()),
                Some(json_str(&next.name)),
            ),
            1 => (
                match (&next.color, &old.color_units) {
                    (None, None) => true,
                    (Some(a), Some(b)) => a.encode_utf16().eq(b.iter().copied()),
                    _ => false,
                },
                next.color.as_deref().map(json_str),
            ),
            _ => (next.slot == old.slot, next.slot.map(|s| s.to_string())),
        };
        if same {
            continue;
        }
        let at = members.iter().position(|m| m.is(key));
        let Some(want) = want else {
            let Some(at) = at else { continue };
            let m = &members[at];
            if at > 0 {
                edits.push(Edit {
                    start: members[at - 1].value.end,
                    end: m.value.end,
                    text: String::new(),
                });
            } else if members.len() > 1 {
                edits.push(Edit {
                    start: m.key_start,
                    end: members[1].key_start,
                    text: String::new(),
                });
            } else {
                edits.push(Edit {
                    start: obj.start + 1,
                    end: obj.end - 1,
                    text: String::new(),
                });
            }
            continue;
        };
        if let Some(at) = at {
            let m = &members[at];
            edits.push(Edit {
                start: m.value.start,
                end: m.value.end,
                text: want,
            });
            continue;
        }
        // Insert after the closest preceding known member (`name` always exists).
        let anchor = (0..k)
            .rev()
            .find_map(|j| members.iter().find(|m| m.is(KNOWN[j])))
            .unwrap_or(&members[0]);
        edits.push(Edit {
            start: anchor.value.end,
            end: anchor.value.end,
            text: format!(
                "{sep_between}{}{}{want}",
                json_str(key),
                &text[anchor.key_end..anchor.value.start]
            ),
        });
    }
    apply_edits(&text[obj.start..obj.end], obj.start, edits)
}

fn first_eol(text: &str) -> Option<&'static str> {
    let i = text.find(['\r', '\n'])?;
    Some(if text[i..].starts_with("\r\n") {
        "\r\n"
    } else if text[i..].starts_with('\n') {
        "\n"
    } else {
        "\r"
    })
}

struct Layout {
    lead: String,
    sep: String,
    trail: String,
}

fn array_layout(p: &Parsed<'_>) -> Layout {
    let (text, items) = (p.text, p.items);
    if let (Some(first), Some(last)) = (items.first(), items.last()) {
        let lead = &text[p.array.start + 1..first.start];
        let trail = &text[last.end..p.array.end - 1];
        let sep = if items.len() >= 2 {
            text[first.end..items[1].start].to_string()
        } else if lead.contains(['\r', '\n']) {
            format!(",{lead}")
        } else {
            ", ".to_string()
        };
        return Layout {
            lead: lead.to_string(),
            sep,
            trail: trail.to_string(),
        };
    }
    let Some(eol) = first_eol(text) else {
        return Layout {
            lead: String::new(),
            sep: ", ".into(),
            trail: String::new(),
        };
    };
    let key_start = member(p.root, "labels").map_or(0, |m| m.key_start);
    let line_start = text[..key_start].rfind(['\n', '\r']).map_or(0, |i| i + 1);
    let before = &text[line_start..key_start];
    let indent_len = before.len() - before.trim_start_matches([' ', '\t']).len();
    let indent = &before[..indent_len];
    let unit = if indent.contains('\t') { "\t" } else { "  " };
    Layout {
        lead: format!("{eol}{indent}{unit}"),
        sep: format!(",{eol}{indent}{unit}"),
        trail: format!("{eol}{indent}"),
    }
}

/// The new text of `.postapad/labels.json` so that its `labels` array holds `labels` in order.
/// `previous == None` (no file yet) creates a canonical file. Otherwise the previous text is
/// edited in place: entries with `from` keep their bytes except the members that changed; new
/// entries are written on one line; entries of `previous` that no label continues are removed.
///
/// # Errors
/// [`LabelsFileWriteError::ReadOnly`] when `previous` is invalid or a newer version.
pub fn write_labels_file(
    previous: Option<&str>,
    labels: &[LabelsFileLabel],
) -> Result<String, LabelsFileWriteError> {
    let Some(previous) = previous else {
        return create_labels_file(labels);
    };
    let root = parse_all(previous).map_err(|_| LabelsFileWriteError::ReadOnly)?;
    let p = parse_inner(previous, &root).map_err(|_| LabelsFileWriteError::ReadOnly)?;
    if p.version > f64::from(LABELS_FILE_VERSION) {
        return Err(LabelsFileWriteError::ReadOnly);
    }
    check_labels(labels, p.entries.len())?;
    let items = p.items;
    if labels.is_empty() {
        return Ok(if items.is_empty() {
            previous.to_string()
        } else {
            format!(
                "{}[]{}",
                &previous[..p.array.start],
                &previous[p.array.end..]
            )
        });
    }
    let layout = array_layout(&p);
    let mut out = String::from(&previous[..p.array.start + 1]);
    out.push_str(&layout.lead);
    let mut prev_from: Option<usize> = None;
    for (i, l) in labels.iter().enumerate() {
        if i > 0 {
            // Two neighbours that were neighbours before keep the separator they had.
            match (prev_from, l.from) {
                (Some(pf), Some(f)) if f == pf + 1 => {
                    out.push_str(&previous[items[pf].end..items[f].start]);
                }
                _ => out.push_str(&layout.sep),
            }
        }
        match l.from {
            None => out.push_str(&canonical_entry(l)),
            Some(f) => out.push_str(&edit_entry(previous, &items[f], &p.entries[f], l)),
        }
        prev_from = l.from;
    }
    out.push_str(&layout.trail);
    out.push_str(&previous[p.array.end - 1..]);
    Ok(out)
}
