//! Items and guarded item operations for plugins (docs/PLUGINS.md section 6). An item is a body
//! line with a checkbox, a label or a date mark, named by an opaque fingerprint of its note, line
//! index and line text. Operations address items by fingerprint and refuse to act when one no
//! longer matches (`Stale`). Every operation reuses the body and frontmatter edits of this crate,
//! so only the touched line or frontmatter key changes, and a label is resolved by strikethrough,
//! never removed.
//!
//! Twin of `packages/core/src/content/item-ops.ts`; shared corpus `fixtures/plugin-ops/`. Line
//! indices are body lines (after the frontmatter), the same in both implementations.
//!
//! Live co-editing seam: `apply_item_ops` is a pure text transform. A host that co-edits a note
//! live applies the same op list to the text its sync document holds instead of the stored text.

use std::collections::BTreeMap;

use unicode_normalization::UnicodeNormalization;

use crate::format::constants::{NoteKey, is_date_or_date_time};
use crate::format::edit::{
    EditError, EditErrorReason, EditOptions, MetaValue, Patch, UnknownValue, update_metadata,
    update_unknown_keys,
};
use crate::format::parse::{ParsedNote, parse_note};
use crate::format::yaml::{YamlNode, YamlScalarStyle, YamlScalarValue, resolve_plain};
use crate::sha256::{hex, sha256};

use super::checkboxes::find_checkboxes;
use super::date_marks::{DateKind, strip_marks};
use super::dates::{find_dated_lines, set_line_date};
use super::edit::{rename_label_in, resolve_label, toggle_checkbox, unresolve_label};
use super::labels::{find_label_matches, note_label_set};
use super::scan::{LineKind, ScannedLine, scan_body};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    Checkbox,
    Label,
    Dated,
}

impl ItemKind {
    /// The kind as the plugin API and the TS twin spell it.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ItemKind::Checkbox => "checkbox",
            ItemKind::Label => "label",
            ItemKind::Dated => "dated",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ItemLabelState {
    pub name: String,
    pub resolved: bool,
}

/// One item of a note, as a plugin snapshot lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteItem {
    /// Opaque fingerprint: compare for equality only.
    pub fp: String,
    pub note_id: String,
    /// 0-based line index in the note body.
    pub line: usize,
    /// `Checkbox` when the line is a task, else `Label` when it has labels, else `Dated`.
    pub kind: ItemKind,
    /// Inline text of the line (markers, stamps and date marks removed, labels' brackets kept).
    pub text: String,
    /// Checkbox state; only on `Checkbox` items.
    pub checked: Option<bool>,
    pub labels: Vec<ItemLabelState>,
    /// Valid start and due of the line as written.
    pub start: Option<String>,
    pub due: Option<String>,
}

/// Frontmatter keys known to the format that `SetNoteKeys` may set.
pub const PLUGIN_NOTE_KEYS: [&str; 7] = [
    "topics", "color", "shape", "pinned", "archived", "start", "due",
];

/// A value of `SetNoteKeys`; `Null` removes the key.
#[derive(Debug, Clone, PartialEq)]
pub enum NoteKeyValue {
    Null,
    Str(String),
    Num(f64),
    Bool(bool),
    List(Vec<String>),
}

/// One guarded operation (the `ItemOp` of `@postapad/plugin-api`).
#[derive(Debug, Clone, PartialEq)]
pub enum ItemOp {
    Toggle {
        fp: String,
    },
    Resolve {
        fp: String,
        label: String,
    },
    Unresolve {
        fp: String,
        label: String,
    },
    ReplaceLabel {
        fp: String,
        from: String,
        to: String,
    },
    /// `target` is a fingerprint or `"note"`. Outer `None`: keep; `Some(None)`: clear.
    SetDates {
        target: String,
        start: Option<Option<String>>,
        due: Option<Option<String>>,
    },
    SetNoteKeys {
        keys: BTreeMap<String, NoteKeyValue>,
    },
    AppendItem {
        text: String,
    },
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ApplyItemOpsOptions<'a> {
    /// Id the note's fingerprints were made with.
    pub note_id: &'a str,
    /// The vault's label set; the note's own local labels are added.
    pub label_set: &'a [String],
    /// Resolve time to stamp when checking a box or resolving a label.
    pub at: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyStatus {
    Stale,
    ReadOnly,
    Failed,
}

impl ApplyStatus {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ApplyStatus::Stale => "stale",
            ApplyStatus::ReadOnly => "read-only",
            ApplyStatus::Failed => "failed",
        }
    }
}

/// Result of `apply_item_ops`. Reasons as in the TS twin: `fingerprint` (stale); the read-only
/// reason; `code-note`, `not-a-checkbox`, `no-label`, `protected-key`, `invalid-value`,
/// `invalid-frontmatter`, `invalid-id`, `unsafe-edit` (failed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyItemOpsResult {
    Ok(String),
    Refused {
        status: ApplyStatus,
        reason: String,
        /// Index of the refused op; `None` when the note as a whole is refused.
        op: Option<usize>,
    },
}

/// The fingerprint of body line `line` of note `note_id` with text `line_text` (without its line
/// ending).
#[must_use]
pub fn item_fingerprint(note_id: &str, line: usize, line_text: &str) -> String {
    format!(
        "{note_id}:{line}:{}",
        hex(&sha256(line_text.as_bytes())[..8])
    )
}

fn trim_blank_end(s: &str) -> &str {
    s.trim_end_matches([' ', '\t'])
}

/// Index of the last line starting at or before `offset`.
fn line_at(lines: &[ScannedLine], offset: usize) -> usize {
    lines
        .partition_point(|l| l.start <= offset)
        .saturating_sub(1)
}

/// Items of a Markdown body; `label_set` is the note's full label set.
#[must_use]
pub fn body_items<S: AsRef<str>>(note_id: &str, body: &str, label_set: &[S]) -> Vec<NoteItem> {
    let lines = scan_body(body);
    if lines.is_empty() {
        return Vec::new();
    }
    let boxes: BTreeMap<usize, bool> = find_checkboxes(body)
        .into_iter()
        .map(|c| (c.line, c.checked))
        .collect();
    let dated: BTreeMap<usize, _> = find_dated_lines(body)
        .into_iter()
        .map(|d| (d.line, d))
        .collect();
    let mut labels: BTreeMap<usize, Vec<ItemLabelState>> = BTreeMap::new();
    for m in find_label_matches(body, label_set) {
        labels
            .entry(lines[line_at(&lines, m.from)].line)
            .or_default()
            .push(ItemLabelState {
                name: m.name,
                resolved: m.resolved,
            });
    }
    let mut items = Vec::new();
    for l in &lines {
        let checked = boxes.get(&l.line).copied();
        let ls = labels.remove(&l.line);
        let d = dated.get(&l.line);
        if checked.is_none() && ls.is_none() && d.is_none() {
            continue;
        }
        let kind = if checked.is_some() {
            ItemKind::Checkbox
        } else if ls.is_some() {
            ItemKind::Label
        } else {
            ItemKind::Dated
        };
        let valid =
            |m: Option<&super::dates::DateMark>| m.filter(|m| m.valid).map(|m| m.time.clone());
        items.push(NoteItem {
            fp: item_fingerprint(note_id, l.line, &l.text),
            note_id: note_id.to_string(),
            line: l.line,
            kind,
            text: trim_blank_end(&strip_marks(&l.text[l.inline_from..])).to_string(),
            checked,
            labels: ls.unwrap_or_default(),
            start: valid(d.and_then(|d| d.start.as_ref())),
            due: valid(d.and_then(|d| d.due.as_ref())),
        });
    }
    items
}

/// Most keys `note_key_values` returns for one note.
pub const NOTE_KEYS_MAX: usize = 64;
/// Longest string value `note_key_values` keeps, in code points.
pub const NOTE_KEY_STRING_MAX: usize = 1024;

/// The frontmatter keys the format does not know, as plugins read them: scalar values only (`Str`, `Bool`, or a
/// `Num` that is a safe integer or finite); nulls, lists, maps, anchored values, over-long strings and keys past the
/// first `NOTE_KEYS_MAX` are left out. File order. Twin of `noteKeyValues` in `item-ops.ts`.
#[must_use]
pub fn note_key_values(note: &ParsedNote) -> Vec<(String, NoteKeyValue)> {
    let mut out = Vec::new();
    for e in &note.entries {
        if out.len() >= NOTE_KEYS_MAX {
            break;
        }
        if !note.metadata.unknown_keys.contains(&e.key) {
            continue;
        }
        let YamlNode::Scalar { style, text } = &e.value else {
            continue;
        };
        let value = if *style == YamlScalarStyle::Plain {
            match resolve_plain(text) {
                YamlScalarValue::Null => continue,
                YamlScalarValue::Bool(b) => NoteKeyValue::Bool(b),
                YamlScalarValue::Int(v) => {
                    if !(v.is_finite() && v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0) {
                        continue;
                    }
                    NoteKeyValue::Num(v)
                }
                YamlScalarValue::Float(v) => {
                    if !v.is_finite() {
                        continue;
                    }
                    NoteKeyValue::Num(v)
                }
                YamlScalarValue::Str(v) => NoteKeyValue::Str(v),
            }
        } else {
            NoteKeyValue::Str(text.clone())
        };
        if let NoteKeyValue::Str(v) = &value
            && v.chars().count() > NOTE_KEY_STRING_MAX
        {
            continue;
        }
        out.push((e.key.clone(), value));
    }
    out
}

/// Items of a whole note text (none for a code note). `label_set` is the vault's; local labels
/// are added.
#[must_use]
pub fn note_items<S: AsRef<str>>(note_id: &str, text: &str, label_set: &[S]) -> Vec<NoteItem> {
    let note = parse_note(text);
    if note.metadata.known.is_code_note() {
        return Vec::new();
    }
    let set = note_label_set(&note.metadata.known, label_set);
    body_items(note_id, &note.source.body, &set)
}

fn op_fingerprint(op: &ItemOp) -> Option<&str> {
    match op {
        ItemOp::Toggle { fp }
        | ItemOp::Resolve { fp, .. }
        | ItemOp::Unresolve { fp, .. }
        | ItemOp::ReplaceLabel { fp, .. } => Some(fp),
        ItemOp::SetDates { target, .. } if target != "note" => Some(target),
        _ => None,
    }
}

/// Body line of every op's fingerprint in `text` (`None` for ops without one), or `Err` with the
/// index of the first op whose fingerprint matches no item (stale).
///
/// # Errors
/// The index of the first stale op.
pub fn resolve_item_lines(
    text: &str,
    ops: &[ItemOp],
    options: &ApplyItemOpsOptions<'_>,
) -> Result<Vec<Option<usize>>, usize> {
    let line_of: BTreeMap<String, usize> = note_items(options.note_id, text, options.label_set)
        .into_iter()
        .map(|i| (i.fp, i.line))
        .collect();
    let mut lines = Vec::with_capacity(ops.len());
    for (i, op) in ops.iter().enumerate() {
        match op_fingerprint(op) {
            None => lines.push(None),
            Some(fp) => match line_of.get(fp) {
                Some(line) => lines.push(Some(*line)),
                None => return Err(i),
            },
        }
    }
    Ok(lines)
}

/// Why one op failed.
enum OpError {
    Failed(&'static str),
    Edit(EditError),
}

impl From<EditError> for OpError {
    fn from(e: EditError) -> Self {
        OpError::Edit(e)
    }
}

type OpResult = Result<String, OpError>;

fn nfc(s: &str) -> String {
    s.nfc().collect()
}

/// Replaces the body of `text` by `edit(body)`; the BOM and frontmatter are kept.
fn edit_body(text: &str, edit: impl FnOnce(&str) -> OpResult) -> OpResult {
    let note = parse_note(text);
    let body = note.source.body.as_str();
    let next = edit(body)?;
    if next == body {
        return Ok(text.to_string());
    }
    Ok(format!("{}{}", &text[..text.len() - body.len()], next))
}

fn line_range(body: &str, line: usize) -> Result<(usize, usize), OpError> {
    scan_body(body)
        .get(line)
        .map(|l| (l.start, l.start + l.text.len()))
        .ok_or(OpError::Failed("unsafe-edit"))
}

/// The note's labels named `label` (after NFC) on body line `line`: (index among all labels,
/// resolved).
fn labels_on_line(
    body: &str,
    set: &[String],
    line: usize,
    label: &str,
) -> Result<Vec<(usize, bool)>, OpError> {
    let (from, to) = line_range(body, line)?;
    let want = nfc(label);
    Ok(find_label_matches(body, set)
        .into_iter()
        .enumerate()
        .filter(|(_, m)| m.from >= from && m.from < to && nfc(&m.name) == want)
        .map(|(i, m)| (i, m.resolved))
        .collect())
}

fn check_date(value: Option<&String>) -> Result<(), OpError> {
    match value {
        Some(v) if !is_date_or_date_time(v) => Err(OpError::Failed("invalid-value")),
        _ => Ok(()),
    }
}

fn set_line_dates(
    text: &str,
    line: usize,
    start: Option<&Option<String>>,
    due: Option<&Option<String>>,
    set: &[String],
) -> OpResult {
    let mut out = text.to_string();
    // Due first, so that a new start goes right before the line's (new) due mark.
    for (kind, value) in [(DateKind::Due, due), (DateKind::Start, start)] {
        let Some(value) = value else { continue };
        check_date(value.as_ref())?;
        out = edit_body(&out, |body| {
            Ok(set_line_date(body, line, kind, value.as_deref(), set))
        })?;
        let note = parse_note(&out);
        let d = find_dated_lines(&note.source.body)
            .into_iter()
            .find(|d| d.line == line);
        let got = d.and_then(|d| match kind {
            DateKind::Due => d.due.map(|m| m.time),
            DateKind::Start => d.start.map(|m| m.time),
        });
        if got != *value {
            return Err(OpError::Failed("unsafe-edit"));
        }
    }
    Ok(out)
}

fn known_value(key: NoteKey, value: &NoteKeyValue) -> Result<Option<MetaValue>, OpError> {
    let bad = Err(OpError::Failed("invalid-value"));
    match (key, value) {
        (_, NoteKeyValue::Null) => Ok(None),
        (NoteKey::Topics, NoteKeyValue::List(l)) => Ok(Some(MetaValue::List(l.clone()))),
        (NoteKey::Pinned | NoteKey::Archived, NoteKeyValue::Bool(b)) => {
            Ok(Some(MetaValue::Bool(*b)))
        }
        (NoteKey::Start | NoteKey::Due, NoteKeyValue::Str(s)) => {
            if is_date_or_date_time(s) {
                Ok(Some(MetaValue::Str(s.clone())))
            } else {
                bad
            }
        }
        (NoteKey::Color | NoteKey::Shape, NoteKeyValue::Str(s)) => {
            Ok(Some(MetaValue::Str(s.clone())))
        }
        _ => bad,
    }
}

fn set_note_keys(text: &str, keys: &BTreeMap<String, NoteKeyValue>) -> OpResult {
    let mut patch = Patch::new();
    let mut has_known = false;
    let mut unknown: BTreeMap<String, Option<UnknownValue>> = BTreeMap::new();
    // Protection first, so that the reason does not depend on which keys come first.
    for key in keys.keys() {
        let lower = key.to_lowercase();
        if !PLUGIN_NOTE_KEYS.contains(&key.as_str())
            && (NoteKey::from_name(&lower).is_some() || lower == "ai-chat")
        {
            return Err(OpError::Failed("protected-key"));
        }
    }
    for (key, value) in keys {
        if PLUGIN_NOTE_KEYS.contains(&key.as_str()) {
            let k = NoteKey::from_name(key).ok_or(OpError::Failed("protected-key"))?;
            patch.put(k, known_value(k, value)?);
            has_known = true;
        } else {
            let v = match value {
                NoteKeyValue::Null => None,
                NoteKeyValue::Str(s) => Some(UnknownValue::Str(s.clone())),
                NoteKeyValue::Num(n) => Some(UnknownValue::Num(*n)),
                NoteKeyValue::Bool(b) => Some(UnknownValue::Bool(*b)),
                NoteKeyValue::List(_) => return Err(OpError::Failed("invalid-value")),
            };
            unknown.insert(key.clone(), v);
        }
    }
    let mut out = text.to_string();
    if has_known {
        out = update_metadata(&out, &patch, EditOptions::default())?;
    }
    if !unknown.is_empty() {
        out = update_unknown_keys(&out, &unknown)?;
    }
    Ok(out)
}

/// Kind and markers of every line, to check that appending a line changes no earlier line.
fn line_shapes(body: &str) -> Vec<(LineKind, Option<usize>, usize)> {
    scan_body(body)
        .into_iter()
        .map(|l| (l.kind, l.task_from, l.inline_from))
        .collect()
}

fn append_item(text: &str, item: &str, note_id: &str, set: &[String]) -> OpResult {
    if item.is_empty() || item.contains(['\r', '\n']) {
        return Err(OpError::Failed("invalid-value"));
    }
    let note = parse_note(text);
    let eol = note.line_ending;
    let next = if text.is_empty() {
        item.to_string()
    } else if text.ends_with(['\n', '\r']) {
        format!("{text}{item}{eol}")
    } else {
        format!("{text}{eol}{item}")
    };
    let after = parse_note(&next);
    if after.metadata != note.metadata {
        return Err(OpError::Failed("unsafe-edit"));
    }
    let old_body = note.source.body.as_str();
    let new_body = after.source.body.as_str();
    let old_shapes = line_shapes(old_body);
    let new_shapes = line_shapes(new_body);
    let last_kind = new_shapes.last().map(|s| s.0);
    let old_items = body_items(note_id, old_body, set);
    let kept: Vec<NoteItem> = body_items(note_id, new_body, set)
        .into_iter()
        .filter(|i| i.line < old_shapes.len())
        .collect();
    let ok = new_shapes.len() == old_shapes.len() + 1
        && new_shapes[..old_shapes.len()] == old_shapes[..]
        && !matches!(last_kind, Some(LineKind::Fence | LineKind::IndentedCode))
        && old_items == kept;
    if ok {
        Ok(next)
    } else {
        Err(OpError::Failed("unsafe-edit"))
    }
}

fn apply_one(
    text: &str,
    op: &ItemOp,
    line: Option<usize>,
    set: &[String],
    options: &ApplyItemOpsOptions<'_>,
) -> OpResult {
    let at = options.at;
    let line_or = || line.ok_or(OpError::Failed("unsafe-edit"));
    match op {
        ItemOp::Toggle { .. } => {
            let line = line_or()?;
            edit_body(text, |body| {
                let index = find_checkboxes(body)
                    .iter()
                    .position(|c| c.line == line)
                    .ok_or(OpError::Failed("not-a-checkbox"))?;
                let next = toggle_checkbox(body, index, at, set, None);
                if next == body {
                    return Err(OpError::Failed("unsafe-edit"));
                }
                Ok(next)
            })
        }
        ItemOp::Resolve { label, .. } => {
            let line = line_or()?;
            edit_body(text, |body| {
                let found = labels_on_line(body, set, line, label)?;
                if found.is_empty() {
                    return Err(OpError::Failed("no-label"));
                }
                let Some((index, _)) = found.iter().find(|(_, resolved)| !resolved) else {
                    return Ok(body.to_string());
                };
                let next = resolve_label(body, set, *index, at);
                if next == body {
                    return Err(OpError::Failed("unsafe-edit"));
                }
                Ok(next)
            })
        }
        ItemOp::Unresolve { label, .. } => {
            let line = line_or()?;
            edit_body(text, |body| {
                let found = labels_on_line(body, set, line, label)?;
                if found.is_empty() {
                    return Err(OpError::Failed("no-label"));
                }
                let Some((index, _)) = found.iter().find(|(_, resolved)| *resolved) else {
                    return Ok(body.to_string());
                };
                let next = unresolve_label(body, set, *index);
                if next == body {
                    return Err(OpError::Failed("unsafe-edit"));
                }
                Ok(next)
            })
        }
        ItemOp::ReplaceLabel { from, to, .. } => {
            let line = line_or()?;
            edit_body(text, |body| {
                if labels_on_line(body, set, line, from)?.is_empty() {
                    return Err(OpError::Failed("no-label"));
                }
                if nfc(from) == nfc(to) {
                    return Ok(body.to_string());
                }
                let (start, end) = line_range(body, line)?;
                let r = rename_label_in(body, from, to, start, end);
                if r.count == 0 {
                    return Err(OpError::Failed("unsafe-edit"));
                }
                Ok(r.text)
            })
        }
        ItemOp::SetDates {
            target, start, due, ..
        } => {
            if target == "note" {
                let mut patch = Patch::new();
                for (key, value) in [(NoteKey::Start, start), (NoteKey::Due, due)] {
                    let Some(value) = value else { continue };
                    check_date(value.as_ref())?;
                    patch.put(key, value.as_ref().map(|v| MetaValue::Str(v.clone())));
                }
                return Ok(update_metadata(text, &patch, EditOptions::default())?);
            }
            set_line_dates(text, line_or()?, start.as_ref(), due.as_ref(), set)
        }
        ItemOp::SetNoteKeys { keys } => set_note_keys(text, keys),
        ItemOp::AppendItem { text: item } => append_item(text, item, options.note_id, set),
    }
}

/// Applies `ops` to a whole note text, all or nothing (docs/PLUGINS.md 6.2). Every fingerprint
/// is checked against `text` before anything is done; the ops then run in order, each on the
/// result of the one before, addressing the lines the fingerprints named. Ops that have nothing
/// to do succeed without a change.
#[must_use]
pub fn apply_item_ops(
    text: &str,
    ops: &[ItemOp],
    options: &ApplyItemOpsOptions<'_>,
) -> ApplyItemOpsResult {
    let refused =
        |status: ApplyStatus, reason: &str, op: Option<usize>| ApplyItemOpsResult::Refused {
            status,
            reason: reason.to_string(),
            op,
        };
    let note = parse_note(text);
    if let Some(r) = note.read_only {
        return refused(ApplyStatus::ReadOnly, r.as_str(), None);
    }
    let code = note.metadata.known.is_code_note();
    let set = note_label_set(&note.metadata.known, options.label_set);
    let lines = match resolve_item_lines(text, ops, options) {
        Ok(lines) => lines,
        Err(i) => return refused(ApplyStatus::Stale, "fingerprint", Some(i)),
    };
    let mut out = text.to_string();
    for (i, op) in ops.iter().enumerate() {
        let result = if code && matches!(op, ItemOp::AppendItem { .. }) {
            Err(OpError::Failed("code-note"))
        } else {
            apply_one(&out, op, lines[i], &set, options)
        };
        match result {
            Ok(next) => out = next,
            Err(OpError::Failed(reason)) => return refused(ApplyStatus::Failed, reason, Some(i)),
            Err(OpError::Edit(e)) => {
                return match e.reason {
                    EditErrorReason::ReadOnly(r) => {
                        refused(ApplyStatus::ReadOnly, r.as_str(), Some(i))
                    }
                    EditErrorReason::IdChange => {
                        refused(ApplyStatus::Failed, "invalid-id", Some(i))
                    }
                    other => refused(ApplyStatus::Failed, other.as_str(), Some(i)),
                };
            }
        }
    }
    ApplyItemOpsResult::Ok(out)
}
