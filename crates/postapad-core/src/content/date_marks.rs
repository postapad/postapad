//! Date mark syntax (FORMAT.md 6.7): ` 📅 <time>` (due) and ` 🛫 <time>` (start) at the end of a
//! line. Syntax only; which line a mark belongs to is decided by `dates`. Offsets are UTF-8 byte
//! offsets.

use super::stamps::{STAMP_MARK, match_stamp_time, stamp_from};
use crate::links::syntax::CodeSpans;

/// The due sign, U+1F4C5.
pub const DUE_MARK: &str = "\u{1F4C5}";
/// The start sign, U+1F6EB.
pub const START_MARK: &str = "\u{1F6EB}";
const VARIATION_SELECTOR: &str = "\u{FE0F}";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DateKind {
    Due,
    Start,
}

/// Both signs with the kind each gives.
pub const SIGNS: [(&str, DateKind); 2] = [(DUE_MARK, DateKind::Due), (START_MARK, DateKind::Start)];

/// A date mark of a text: `from` = its first space or tab, `to` = end of its time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DateMarkSpan {
    pub kind: DateKind,
    pub from: usize,
    pub time_from: usize,
    pub to: usize,
    /// The time as written.
    pub time: String,
}

pub(crate) fn is_blank(c: Option<u8>) -> bool {
    matches!(c, Some(b' ' | b'\t'))
}

/// The date mark whose first space or tab is at `from` in `s` (spaces and tabs, a sign with an
/// optional U+FE0F, spaces and tabs, a time, then the end of the text or a character that is not
/// an ASCII letter or digit). Whether the text lies in a code span is for the caller to decide.
#[must_use]
pub fn date_mark_from(s: &str, from: usize) -> Option<DateMarkSpan> {
    let b = s.as_bytes();
    let mut i = from;
    while is_blank(b.get(i).copied()) {
        i += 1;
    }
    if i == from {
        return None;
    }
    let (sign, kind) = SIGNS.iter().find(|(m, _)| s[i..].starts_with(m))?;
    i += sign.len();
    if s[i..].starts_with(VARIATION_SELECTOR) {
        i += VARIATION_SELECTOR.len();
    }
    let gap = i;
    while is_blank(b.get(i).copied()) {
        i += 1;
    }
    if i == gap {
        return None;
    }
    let end = match_stamp_time(s, i)?;
    if b.get(end).is_some_and(u8::is_ascii_alphanumeric) {
        return None;
    }
    Some(DateMarkSpan {
        kind: *kind,
        from,
        time_from: i,
        to: end,
        time: s[i..end].to_string(),
    })
}

/// `text` without the stamps (6.4) and date marks (6.7) outside code spans, each with its leading
/// spaces and tabs (derived title, 3.5). Backslash escapes and code spans are copied unchanged.
#[must_use]
pub fn strip_marks(text: &str) -> String {
    if !text.contains(STAMP_MARK) && !text.contains(DUE_MARK) && !text.contains(START_MARK) {
        return text.to_string();
    }
    let b = text.as_bytes();
    let mut code_spans = CodeSpans::new(text);
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let c = b[i];
        if c == 0x5C && b.get(i + 1).is_some_and(u8::is_ascii_punctuation) {
            out.push_str(&text[i..i + 2]);
            i += 2;
        } else if c == b'`' {
            let end = code_spans.end(i);
            out.push_str(&text[i..end]);
            i = end;
        } else if c == b' ' || c == b'\t' {
            let mut j = i;
            while is_blank(b.get(j).copied()) {
                j += 1;
            }
            let end = stamp_from(text, i)
                .map(|st| st.to)
                .or_else(|| date_mark_from(text, i).map(|m| m.to));
            if let Some(end) = end {
                i = end;
            } else {
                out.push_str(&text[i..j]);
                i = j;
            }
        } else {
            let n = text[i..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&text[i..i + n]);
            i += n;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mark_syntax() {
        let m = date_mark_from("a 📅 2026-12-10 b", 1).unwrap();
        assert_eq!((m.kind, m.time.as_str()), (DateKind::Due, "2026-12-10"));
        let m = date_mark_from("a\t🛫\u{FE0F}\t2026-12-01T09:00:00Z", 1).unwrap();
        assert_eq!(m.kind, DateKind::Start);
        assert!(date_mark_from("a 📅 2026-12-10T17:00", 1).is_none());
        assert!(date_mark_from("a📅 2026-12-10", 1).is_none());
        assert_eq!(strip_marks("Mid 📅 2026-12-10 text"), "Mid text");
        assert_eq!(strip_marks("`x 📅 2026-12-10`"), "`x 📅 2026-12-10`");
    }
}
