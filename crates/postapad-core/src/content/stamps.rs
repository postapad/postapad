//! Resolve stamps (FORMAT.md 6.4): ` ✅ <time>` next to a checked task or a resolved label. Syntax
//! only; which item a stamp belongs to is decided by `checkboxes` and `labels`. Offsets are UTF-8
//! byte offsets.

use crate::links::syntax::CodeSpans;

/// The stamp mark, U+2705.
pub const STAMP_MARK: &str = "\u{2705}";
const VARIATION_SELECTOR: &str = "\u{FE0F}";

/// A stamp in a text: `from` = its first space or tab, `to` = end of its time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StampSpan {
    pub from: usize,
    pub time_from: usize,
    pub to: usize,
    /// The time as written.
    pub time: String,
}

fn is_blank(c: Option<u8>) -> bool {
    matches!(c, Some(b' ' | b'\t'))
}

fn digits(b: &[u8], i: usize, n: usize) -> bool {
    (0..n).all(|k| b.get(i + k).is_some_and(u8::is_ascii_digit))
}

/// End index of the longest time at `i`: `YYYY-MM-DD` optionally followed by
/// `THH:MM:SS[.fff](Z|+HH:MM)` (ASCII digits only).
#[must_use]
pub fn match_stamp_time(s: &str, i: usize) -> Option<usize> {
    let b = s.as_bytes();
    if !digits(b, i, 4) || b.get(i + 4) != Some(&b'-') || !digits(b, i + 5, 2) {
        return None;
    }
    if b.get(i + 7) != Some(&b'-') || !digits(b, i + 8, 2) {
        return None;
    }
    let date = i + 10;
    if b.get(date) == Some(&b'T')
        && digits(b, date + 1, 2)
        && b.get(date + 3) == Some(&b':')
        && digits(b, date + 4, 2)
        && b.get(date + 6) == Some(&b':')
        && digits(b, date + 7, 2)
    {
        let mut k = date + 9;
        if b.get(k) == Some(&b'.') && b.get(k + 1).is_some_and(u8::is_ascii_digit) {
            k += 1;
            while b.get(k).is_some_and(u8::is_ascii_digit) {
                k += 1;
            }
        }
        if b.get(k) == Some(&b'Z') {
            return Some(k + 1);
        }
        if matches!(b.get(k), Some(b'+' | b'-'))
            && digits(b, k + 1, 2)
            && b.get(k + 3) == Some(&b':')
            && digits(b, k + 4, 2)
        {
            return Some(k + 6);
        }
    }
    Some(date)
}

/// True when `t` is exactly a stamp time (a date or a date-time with an offset).
#[must_use]
pub fn is_stamp_time(t: &str) -> bool {
    match_stamp_time(t, 0) == Some(t.len())
}

/// The stamp whose first space or tab is at `from` in `s` (spaces and tabs, the mark, spaces and
/// tabs, a time, then the end of the text or a character that is not an ASCII letter or digit).
/// Whether the text lies in a code span is for the caller to decide.
#[must_use]
pub fn stamp_from(s: &str, from: usize) -> Option<StampSpan> {
    let b = s.as_bytes();
    let mut i = from;
    while is_blank(b.get(i).copied()) {
        i += 1;
    }
    if i == from || !s[i..].starts_with(STAMP_MARK) {
        return None;
    }
    i += STAMP_MARK.len();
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
    Some(StampSpan {
        from,
        time_from: i,
        to: end,
        time: s[i..end].to_string(),
    })
}

/// Every stamp of `s` that starts at or after `min` and whose mark `in_code` does not reject.
pub fn stamps_in(s: &str, min: usize, mut in_code: impl FnMut(usize) -> bool) -> Vec<StampSpan> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut search = min;
    while let Some(off) = s[search..].find(STAMP_MARK) {
        let m = search + off;
        search = m + STAMP_MARK.len();
        let mut from = m;
        while from > min && is_blank(b.get(from - 1).copied()) {
            from -= 1;
        }
        if from == m || in_code(m) {
            continue;
        }
        if let Some(st) = stamp_from(s, from) {
            out.push(st);
        }
    }
    out
}

/// `text` without the stamps outside code spans, each with its leading spaces and tabs (derived
/// title, FORMAT.md 3.5). Backslash escapes and code spans are copied unchanged.
#[must_use]
pub fn strip_stamps(text: &str) -> String {
    if !text.contains(STAMP_MARK) {
        return text.to_string();
    }
    let b = text.as_bytes();
    let mut code_spans = CodeSpans::new(text);
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let c = b[i];
        if c == b'\\' {
            let n = text[i + 1..].chars().next().map_or(0, char::len_utf8);
            out.push_str(&text[i..i + 1 + n]);
            i += 1 + n;
        } else if c == b'`' {
            let end = code_spans.end(i);
            out.push_str(&text[i..end]);
            i = end;
        } else if c == b' ' || c == b'\t' {
            let mut j = i;
            while is_blank(b.get(j).copied()) {
                j += 1;
            }
            if let Some(st) = stamp_from(text, i) {
                i = st.to;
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
    fn times() {
        assert!(is_stamp_time("2026-12-05"));
        assert!(is_stamp_time("2026-12-05T14:02:11+09:00"));
        assert!(is_stamp_time("2026-12-05T14:02:11.5Z"));
        assert!(!is_stamp_time("2026-12-05T14:02"));
    }

    #[test]
    fn stamp_syntax() {
        let s = "a ✅ 2026-12-05T14:02:11+09:00 b";
        let st = stamp_from(s, 1).unwrap();
        assert_eq!(st.time, "2026-12-05T14:02:11+09:00");
        assert!(stamp_from("a ✅ 2026-12-05T14:02", 1).is_none());
        assert_eq!(strip_stamps("Report ✅ 2026-12-04 draft"), "Report draft");
        assert_eq!(strip_stamps("`x ✅ 2026-12-04`"), "`x ✅ 2026-12-04`");
    }
}
