//! Dates: due and start (FORMAT.md 6.7). A date mark ` 📅 <time>` (due) or ` 🛫 <time>` (start) at
//! the end of a line belongs to that line. Line analysis, the item model and the pure edit
//! helpers; the frontmatter keys `due` and `start` are handled by the format module. Offsets are
//! UTF-8 byte offsets.

use std::collections::HashMap;

use super::checkboxes::find_checkboxes;
use super::date_marks::{
    DUE_MARK, DateKind, DateMarkSpan, SIGNS, START_MARK, date_mark_from, is_blank,
};
use super::edit::{TextChange, apply_changes};
use super::inline::{build_runs, tokenize_run};
use super::labels::{find_label_matches, note_label_set};
use super::scan::{LineKind, ScannedLine, scan_body};
use super::stamps::{STAMP_MARK, stamps_in};
use super::title::line_title_text;
use crate::format::constants::is_date_or_date_time;
use crate::format::edit::{EditError, EditErrorReason};
use crate::format::parse::{KnownMetadata, parse_note};

/// A date mark of a body (byte offsets into the body).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DateMark {
    pub kind: DateKind,
    /// Its first space or tab.
    pub from: usize,
    pub time_from: usize,
    /// End of its time.
    pub to: usize,
    /// The time as written.
    pub time: String,
    /// False when the time is not a real date or date-time: the mark is still the line's, but
    /// gives no date.
    pub valid: bool,
}

/// A line with a due or a start (6.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatedLine {
    /// 0-based line number in the body.
    pub line: usize,
    /// Offset of the line start.
    pub from: usize,
    /// Offset of the end of the line (before its line ending).
    pub to: usize,
    pub start: Option<DateMark>,
    pub due: Option<DateMark>,
}

/// What owns the dates of a line: a task (its checkbox), a plain or labelled line, or a heading
/// (its section).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatedItemKind {
    Task,
    Line,
    Heading,
}

/// Whether an item is open or done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemStatus {
    Open,
    Done,
}

/// A dated line as an item of a view (index, search, calendar).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatedItem {
    pub kind: DatedItemKind,
    /// 0-based line number in the body.
    pub line: usize,
    pub from: usize,
    pub to: usize,
    /// The line's text as the derived title has it (marks and stamps removed, markup removed).
    pub text: String,
    pub start: Option<DateMark>,
    pub due: Option<DateMark>,
    /// Index into `find_checkboxes(body)` for a task.
    pub checkbox: Option<usize>,
    /// Number of labels on the line.
    pub labels: usize,
    /// `Done` for a checked task, or a labelled line whose labels are all resolved; `Open` for an
    /// unchecked task, or a labelled line with an open label; `None` for a plain dated line or a
    /// heading (an event or a milestone: never overdue, only past).
    pub status: Option<ItemStatus>,
    /// The resolve time as written of a done task.
    pub done_at: Option<String>,
}

type Ranges = Vec<(usize, usize)>;

/// Sorted code span ranges of a body as `[from, to)` offsets (a span can cross lines).
fn code_ranges(lines: &[ScannedLine]) -> Ranges {
    let mut out = Ranges::new();
    for run in build_runs(lines) {
        for c in tokenize_run(&run.text).codes {
            out.push((run.offsets[c.open], run.offsets[c.end - 1] + 1));
        }
    }
    out.sort_unstable();
    out
}

fn in_ranges(ranges: &[(usize, usize)], pos: usize) -> bool {
    ranges.iter().any(|&(a, b)| pos >= a && pos < b)
}

/// The marks of one line and where a new mark goes. Offsets are body offsets.
struct LineMarks {
    start: Option<DateMark>,
    due: Option<DateMark>,
    /// The mark position (6.7).
    at: usize,
}

fn as_mark(m: &DateMarkSpan, base: usize) -> DateMark {
    DateMark {
        kind: m.kind,
        from: base + m.from,
        time_from: base + m.time_from,
        to: base + m.to,
        time: m.time.clone(),
        valid: is_date_or_date_time(&m.time),
    }
}

/// The date run and the mark position of a text or heading line (6.7).
fn analyze_line(l: &ScannedLine, codes: &[(usize, usize)]) -> LineMarks {
    let s = l.text.as_str();
    let b = s.as_bytes();
    let in_code = |m: usize| in_ranges(codes, l.start + m);
    // The tail: trailing spaces and tabs, or else an odd run of backslashes and the blanks
    // before it.
    let mut tail = s.len();
    while tail > 0 && is_blank(b.get(tail - 1).copied()) {
        tail -= 1;
    }
    if tail == s.len() {
        let mut n = 0;
        while tail - n > 0 && b[tail - n - 1] == b'\\' {
            n += 1;
        }
        if n % 2 == 1 {
            tail -= 1;
            while tail > 0 && is_blank(b.get(tail - 1).copied()) {
                tail -= 1;
            }
        }
    }
    // An end stamp ends where the tail starts and does not start right after `~~`.
    let mut pos = tail;
    if s.contains(STAMP_MARK)
        && let Some(end) = stamps_in(s, 0, in_code)
            .into_iter()
            .find(|st| st.to == tail && !(st.from >= 2 && s[..st.from].ends_with("~~")))
    {
        pos = end.from;
    }
    let mut by_end: HashMap<usize, DateMarkSpan> = HashMap::new();
    for (sign, _) in SIGNS {
        for (m, _) in s.match_indices(sign) {
            let mut from = m;
            while from > 0 && is_blank(b.get(from - 1).copied()) {
                from -= 1;
            }
            if from == m || in_code(m) {
                continue;
            }
            if let Some(mark) = date_mark_from(s, from) {
                by_end.insert(mark.to, mark);
            }
        }
    }
    // The date run: marks ending exactly at the mark position, then where the previous one
    // starts.
    let mut start = None;
    let mut due = None;
    let mut at = pos;
    while let Some(m) = by_end.get(&at) {
        let slot = if m.kind == DateKind::Due {
            &mut due
        } else {
            &mut start
        };
        if slot.is_some() {
            break;
        }
        *slot = Some(as_mark(m, l.start));
        at = m.from;
    }
    LineMarks {
        start,
        due,
        at: l.start + pos,
    }
}

fn has_sign(s: &str) -> bool {
    s.contains(DUE_MARK) || s.contains(START_MARK)
}

fn counts(l: &ScannedLine) -> bool {
    matches!(l.kind, LineKind::Text | LineKind::Heading)
}

/// Every line of `body` with a due or a start, in order (6.7).
#[must_use]
pub fn find_dated_lines(body: &str) -> Vec<DatedLine> {
    if !has_sign(body) {
        return Vec::new();
    }
    let lines = scan_body(body);
    let mut codes: Option<Ranges> = None;
    let mut out = Vec::new();
    for l in &lines {
        if !counts(l) || !has_sign(&l.text) {
            continue;
        }
        let codes = codes.get_or_insert_with(|| code_ranges(&lines));
        let m = analyze_line(l, codes);
        if m.due.is_some() || m.start.is_some() {
            out.push(DatedLine {
                line: l.line,
                from: l.start,
                to: l.start + l.text.len(),
                start: m.start,
                due: m.due,
            });
        }
    }
    out
}

/// The dated lines of `body` as items; `label_set` decides which `[name]` are labels (6.2).
#[must_use]
pub fn find_dated_items<S: AsRef<str>>(body: &str, label_set: &[S]) -> Vec<DatedItem> {
    let dated = find_dated_lines(body);
    if dated.is_empty() {
        return Vec::new();
    }
    let lines = scan_body(body);
    let boxes = find_checkboxes(body);
    let box_of_line: HashMap<usize, usize> =
        boxes.iter().enumerate().map(|(i, c)| (c.line, i)).collect();
    let labels = find_label_matches(body, label_set);
    dated
        .into_iter()
        .map(|d| {
            let l = &lines[d.line];
            let in_line: Vec<_> = labels
                .iter()
                .filter(|m| m.from >= d.from && m.from < d.to)
                .collect();
            let index = if l.task_from.is_some() {
                box_of_line.get(&d.line).copied()
            } else {
                None
            };
            let bx = index.map(|i| &boxes[i]);
            let mut kind = DatedItemKind::Line;
            let mut status = None;
            if let Some(c) = bx {
                kind = DatedItemKind::Task;
                status = Some(if c.checked {
                    ItemStatus::Done
                } else {
                    ItemStatus::Open
                });
            } else if l.kind == LineKind::Heading {
                kind = DatedItemKind::Heading;
            } else if !in_line.is_empty() {
                status = Some(if in_line.iter().all(|m| m.resolved) {
                    ItemStatus::Done
                } else {
                    ItemStatus::Open
                });
            }
            DatedItem {
                kind,
                line: d.line,
                from: d.from,
                to: d.to,
                text: line_title_text(l),
                start: d.start,
                due: d.due,
                checkbox: index,
                labels: in_line.len(),
                status,
                done_at: bx.filter(|c| c.checked).and_then(|c| c.resolved_at.clone()),
            }
        })
        .collect()
}

/// The valid `start` and `due` of a note's frontmatter, as written; `None` when absent or
/// invalid (3.3).
#[must_use]
pub fn note_dates(known: &KnownMetadata) -> (Option<&str>, Option<&str>) {
    (known.start.as_deref(), known.due.as_deref())
}

type DateRow = (usize, Option<String>, Option<String>);
type ItemRows = Vec<(bool, Option<String>)>;

/// The dated lines as rows, and the state and stamp of every checkbox and label (6.4, 6.7).
fn read_back<S: AsRef<str>>(body: &str, label_set: &[S]) -> (Vec<DateRow>, ItemRows, ItemRows) {
    (
        find_dated_lines(body)
            .into_iter()
            .map(|d| (d.line, d.start.map(|m| m.time), d.due.map(|m| m.time)))
            .collect(),
        find_checkboxes(body)
            .into_iter()
            .map(|c| (c.checked, c.resolved_at))
            .collect(),
        find_label_matches(body, label_set)
            .into_iter()
            .map(|m| (m.resolved, m.resolved_at))
            .collect(),
    )
}

/// Changes that set (`time` is a real date or date-time), replace or clear (`None`) the due or
/// start of the line `line` of `body` (6.7). A new due goes at the mark position (before an end
/// stamp, else before the tail), a new start right before the line's due mark; replacing writes
/// only the time text; clearing removes the mark from its first space or tab to the end of its
/// time. A line that takes no date mark (code, table, HTML, blank), a time that is not a real
/// date or date-time, and an edit that would not read back as intended (the line's other date and
/// every other line's dates, checkboxes and labels unchanged) give no changes. `label_set` is
/// only used to verify that no label changes.
#[must_use]
pub fn set_line_date_changes<S: AsRef<str>>(
    body: &str,
    line: usize,
    kind: DateKind,
    time: Option<&str>,
    label_set: &[S],
) -> Vec<TextChange> {
    if time.is_some_and(|t| !is_date_or_date_time(t)) {
        return Vec::new();
    }
    let lines = scan_body(body);
    let Some(l) = lines.get(line) else {
        return Vec::new();
    };
    if !counts(l) {
        return Vec::new();
    }
    let codes = if has_sign(body) {
        code_ranges(&lines)
    } else {
        Ranges::new()
    };
    let m = analyze_line(l, &codes);
    let mark = if kind == DateKind::Due {
        m.due.as_ref()
    } else {
        m.start.as_ref()
    };
    let change = match (mark, time) {
        (Some(mk), None) => TextChange {
            from: mk.from,
            to: mk.to,
            insert: String::new(),
        },
        (Some(mk), Some(t)) => {
            if t == mk.time {
                return Vec::new();
            }
            TextChange {
                from: mk.time_from,
                to: mk.to,
                insert: t.to_string(),
            }
        }
        (None, None) => return Vec::new(),
        (None, Some(t)) => {
            let sign = if kind == DateKind::Due {
                DUE_MARK
            } else {
                START_MARK
            };
            let at = match (&m.due, kind) {
                (Some(d), DateKind::Start) => d.from,
                _ => m.at,
            };
            TextChange {
                from: at,
                to: at,
                insert: format!(" {sign} {t}"),
            }
        }
    };
    // Read back: the same dates but the target, and no checkbox or label changed.
    let before = read_back(body, label_set);
    let next = apply_changes(body, std::slice::from_ref(&change));
    let after = read_back(&next, label_set);
    let mut want: Vec<DateRow> = before.0.iter().filter(|r| r.0 != line).cloned().collect();
    let start = if kind == DateKind::Start {
        time.map(str::to_string)
    } else {
        m.start.as_ref().map(|x| x.time.clone())
    };
    let due = if kind == DateKind::Due {
        time.map(str::to_string)
    } else {
        m.due.as_ref().map(|x| x.time.clone())
    };
    if start.is_some() || due.is_some() {
        want.push((line, start, due));
    }
    want.sort_by_key(|r| r.0);
    if want == after.0 && before.1 == after.1 && before.2 == after.2 {
        vec![change]
    } else {
        Vec::new()
    }
}

/// Sets, replaces or clears a line's due or start (see `set_line_date_changes`).
#[must_use]
pub fn set_line_date<S: AsRef<str>>(
    body: &str,
    line: usize,
    kind: DateKind,
    time: Option<&str>,
    label_set: &[S],
) -> String {
    apply_changes(
        body,
        &set_line_date_changes(body, line, kind, time, label_set),
    )
}

/// `set_line_date` on a whole note text; the frontmatter and BOM are never touched. A code note
/// has no date marks (6), so it is returned unchanged.
///
/// # Errors
/// A read-only note.
pub fn set_note_line_date<S: AsRef<str>>(
    text: &str,
    line: usize,
    kind: DateKind,
    time: Option<&str>,
    label_set: &[S],
) -> Result<String, EditError> {
    let note = parse_note(text);
    if let Some(r) = note.read_only {
        return Err(EditError::new(
            EditErrorReason::ReadOnly(r),
            format!("The note is read-only ({}).", r.as_str()),
        ));
    }
    if note.metadata.known.is_code_note() {
        return Ok(text.to_string());
    }
    let body = note.source.body.as_str();
    // The note's label set: the vault's plus its own local labels (FORMAT.md 6.2).
    let set = note_label_set(&note.metadata.known, label_set);
    let next = set_line_date(body, line, kind, time, &set);
    if next == body {
        return Ok(text.to_string());
    }
    Ok(format!("{}{}", &text[..text.len() - body.len()], next))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: [&str; 0] = [];

    #[test]
    fn reads_and_sets() {
        let body = "- [ ] a 📅 2026-12-10\n- [x] b ✅ 2026-12-04T18:20:11+09:00\n";
        let d = find_dated_lines(body);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].due.as_ref().unwrap().time, "2026-12-10");
        assert_eq!(
            set_line_date(body, 1, DateKind::Due, Some("2026-12-11"), &NONE),
            "- [ ] a 📅 2026-12-10\n- [x] b 📅 2026-12-11 ✅ 2026-12-04T18:20:11+09:00\n"
        );
        assert_eq!(
            set_line_date(body, 0, DateKind::Due, None, &NONE),
            "- [ ] a\n- [x] b ✅ 2026-12-04T18:20:11+09:00\n"
        );
        assert_eq!(
            set_line_date(body, 0, DateKind::Due, Some("2026-02-30"), &NONE),
            body
        );
    }

    #[test]
    fn items() {
        let body = "- [x] a 📅 2026-12-10 ✅ 2026-12-11\n## H 📅 2026-12-12\nplain 📅 2026-12-13\n";
        let items = find_dated_items(body, &NONE);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].kind, DatedItemKind::Task);
        assert_eq!(items[0].status, Some(ItemStatus::Done));
        assert_eq!(items[0].text, "a");
        assert_eq!(items[0].done_at.as_deref(), Some("2026-12-11"));
        assert_eq!(items[1].kind, DatedItemKind::Heading);
        assert_eq!(items[2].status, None);
    }
}
