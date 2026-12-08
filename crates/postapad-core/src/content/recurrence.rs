//! Recurring tasks (FORMAT.md 6.8): ` 🔁 every [N] day|week|month|year[s] [when done]` on a task
//! line. Checking such a task that has a due writes the next occurrence as a new open task line
//! above it. Mirrors `packages/core/src/content/recurrence.ts` (one shared corpus). Pure string and
//! calendar arithmetic, no time zones: a date-time keeps its clock time and offset as written.

use super::checkboxes::CheckboxItem;
use super::date_marks::{DUE_MARK, START_MARK};
use super::dates::find_dated_lines;
use super::edit::TextChange;
use super::stamps::STAMP_MARK;
use crate::format::constants::is_date_or_date_time;

/// The recurrence sign, U+1F501.
pub const RECUR_MARK: &str = "🔁";
const VARIATION_SELECTOR: char = '\u{FE0F}';

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecurUnit {
    Day,
    Week,
    Month,
    Year,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Recurrence {
    pub every: u32,
    pub unit: RecurUnit,
    /// Count from the day the task is done instead of from its due.
    pub when_done: bool,
}

/// The rule `every [N] unit[s] [when done]` (lower case), or `None`.
#[must_use]
pub fn parse_recurrence(rule: &str) -> Option<Recurrence> {
    let toks: Vec<&str> = rule.split([' ', '\t']).filter(|t| !t.is_empty()).collect();
    let mut it = toks.iter().copied().peekable();
    if it.next()? != "every" {
        return None;
    }
    let mut every = 1;
    if let Some(n) = it.peek().copied()
        && n.as_bytes()[0].is_ascii_digit()
    {
        let ok = n.len() <= 4 && n.bytes().all(|b| b.is_ascii_digit()) && !n.starts_with('0');
        if !ok {
            return None;
        }
        every = n.parse().ok()?;
        it.next();
    }
    let unit = it.next()?;
    let unit = unit.strip_suffix('s').unwrap_or(unit);
    let unit = match unit {
        "day" => RecurUnit::Day,
        "week" => RecurUnit::Week,
        "month" => RecurUnit::Month,
        "year" => RecurUnit::Year,
        _ => return None,
    };
    let mut when_done = false;
    if let Some(w) = it.next() {
        if w != "when" || it.next() != Some("done") {
            return None;
        }
        when_done = true;
    }
    if it.next().is_some() {
        return None;
    }
    Some(Recurrence {
        every,
        unit,
        when_done,
    })
}

/// The recurrence of a line's text (the first `🔁` preceded by a space or tab), or `None`.
#[must_use]
pub fn recurrence_in_line(line: &str) -> Option<Recurrence> {
    let mut from = 0;
    while let Some(rel) = line[from..].find(RECUR_MARK) {
        let at = from + rel;
        from = at + RECUR_MARK.len();
        if !matches!(line[..at].bytes().next_back(), Some(b' ' | b'\t')) {
            continue;
        }
        let mut i = from;
        if line[i..].starts_with(VARIATION_SELECTOR) {
            i += VARIATION_SELECTOR.len_utf8();
        }
        let mut end = i;
        while end < line.len()
            && ![DUE_MARK, START_MARK, STAMP_MARK]
                .iter()
                .any(|s| line[end..].starts_with(s))
        {
            end += line[end..].chars().next().map_or(1, char::len_utf8);
        }
        let rule = line[i..end].trim_end_matches([' ', '\t']);
        let rule = rule.strip_suffix('\\').unwrap_or(rule);
        if let Some(r) = parse_recurrence(rule) {
            return Some(r);
        }
    }
    None
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let yy = if m <= 2 { y - 1 } else { y };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z0: i64) -> (i64, i64, i64) {
    let z = z0 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn fmt(y: i64, m: i64, d: i64) -> String {
    format!("{y:04}-{m:02}-{d:02}")
}

fn month_length(y: i64, m: i64) -> i64 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn parse_day(s: &str) -> (i64, i64, i64) {
    let n = |r: std::ops::Range<usize>| s[r].parse().unwrap_or(0);
    (n(0..4), n(5..7), n(8..10))
}

/// `day` (YYYY-MM-DD) plus `n` days.
#[must_use]
pub fn add_days(day: &str, n: i64) -> String {
    let (y, m, d) = parse_day(day);
    let (y, m, d) = civil_from_days(days_from_civil(y, m, d) + n);
    fmt(y, m, d)
}

/// Whole days from `a` to `b` (YYYY-MM-DD each).
#[must_use]
pub fn days_between(a: &str, b: &str) -> i64 {
    let (ay, am, ad) = parse_day(a);
    let (by, bm, bd) = parse_day(b);
    days_from_civil(by, bm, bd) - days_from_civil(ay, am, ad)
}

/// `day` plus one step of `rule`; a month or year step clamps to the end of a shorter month.
#[must_use]
pub fn step_day(day: &str, rule: &Recurrence) -> String {
    let every = i64::from(rule.every);
    match rule.unit {
        RecurUnit::Day => add_days(day, every),
        RecurUnit::Week => add_days(day, 7 * every),
        RecurUnit::Month | RecurUnit::Year => {
            let (y, m, d) = parse_day(day);
            let months = if rule.unit == RecurUnit::Month {
                every
            } else {
                12 * every
            };
            let total = y * 12 + (m - 1) + months;
            let (ny, nm) = (total.div_euclid(12), total.rem_euclid(12) + 1);
            fmt(ny, nm, d.min(month_length(ny, nm)))
        }
    }
}

/// The due of the next occurrence: the due (or, `when done`, the day of `done_at`) plus one step; a
/// date-time keeps its clock time and offset. `None` when a time is not a real date or date-time.
#[must_use]
pub fn next_due(due: &str, rule: &Recurrence, done_at: Option<&str>) -> Option<String> {
    if !is_date_or_date_time(due) {
        return None;
    }
    let base = match done_at {
        Some(d) if rule.when_done && d.len() >= 10 && d.is_char_boundary(10) => &d[..10],
        _ => &due[..10],
    };
    let next = format!("{}{}", step_day(base, rule), &due[10..]);
    is_date_or_date_time(&next).then_some(next)
}

/// The change that writes the next occurrence of the recurring open task `item` of `body` as a new
/// line above it (same prefix and text, the due moved to the next one, a start moved by the same
/// days, no stamp), or `None` when the item is not an open task with a `🔁` rule and a real due.
#[must_use]
pub fn recurrence_insert(
    body: &str,
    item: &CheckboxItem,
    done_at: Option<&str>,
) -> Option<TextChange> {
    if item.checked {
        return None;
    }
    let dated = find_dated_lines(body)
        .into_iter()
        .find(|d| d.line == item.line)?;
    let due = dated.due.as_ref().filter(|d| d.valid)?;
    let rule = recurrence_in_line(&body[dated.from..dated.to])?;
    let next = next_due(&due.time, &rule, done_at)?;
    let mut edits = vec![(due.time_from, due.to, next.clone())];
    if let Some(start) = dated.start.as_ref().filter(|s| s.valid) {
        let shift = days_between(&due.time[..10], &next[..10]);
        let moved = format!(
            "{}{}",
            add_days(&start.time[..10], shift),
            &start.time[10..]
        );
        if is_date_or_date_time(&moved) {
            edits.push((start.time_from, start.to, moved));
        }
    }
    if let Some(left) = &item.leftover {
        edits.push((left.from, left.to, String::new()));
    }
    edits.sort_by_key(|e| e.0);
    let mut line = String::new();
    let mut at = dated.from;
    for (from, to, insert) in &edits {
        line.push_str(&body[at..*from]);
        line.push_str(insert);
        at = *to;
    }
    line.push_str(&body[at..dated.to]);
    let eol = if body[dated.to..].starts_with("\r\n")
        || (!body[dated.to..].starts_with('\n') && body.contains("\r\n"))
    {
        "\r\n"
    } else {
        "\n"
    };
    Some(TextChange {
        from: dated.from,
        to: dated.from,
        insert: format!("{line}{eol}"),
    })
}
