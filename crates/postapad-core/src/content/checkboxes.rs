//! Checkbox extraction (FORMAT.md 6.1, stamps 6.4): GFM task list items, code excluded.

use std::collections::HashMap;

use super::inline::{CodeSpanRange, build_runs, tokenize_run};
use super::scan::scan_body;
use super::stamps::{STAMP_MARK, StampSpan, stamps_in};
use crate::format::lines::js_trim;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckboxItem {
    /// 0-based line number in the body.
    pub line: usize,
    /// Byte offset in the body of the `[` of the marker.
    pub from: usize,
    /// Byte offset in the body of the character inside the brackets (the one a toggle rewrites).
    pub offset: usize,
    pub checked: bool,
    /// Text after the marker, trimmed (inline markup kept).
    pub text: String,
    /// Byte offset in the body of the end of the line (before its line ending).
    pub line_end: usize,
    /// The resolve time as written (FORMAT.md 6.4); `None` when open or without a stamp.
    pub resolved_at: Option<String>,
    /// The item's stamp when checked, body offsets.
    pub stamp: Option<StampSpan>,
    /// The stamp that would be the item's if it were checked (a left-over stamp when open).
    pub leftover: Option<StampSpan>,
}

/// What may follow a checkbox stamp: spaces and tabs, then at most one `\` (a hard line break).
fn is_tail(rest: &str) -> bool {
    let rest = rest.strip_suffix('\\').unwrap_or(rest);
    rest.bytes().all(|c| c == b' ' || c == b'\t')
}

fn in_ranges(codes: &[CodeSpanRange], pos: usize) -> bool {
    codes.iter().any(|c| pos >= c.open && pos < c.end)
}

/// Task list items of `body` in order (`- [ ]`, `* [x]`, `1. [X]`, nested, quoted).
#[must_use]
pub fn find_checkboxes(body: &str) -> Vec<CheckboxItem> {
    let mut items = Vec::new();
    let lines = scan_body(body);
    let mut runs: Option<HashMap<usize, usize>> = None;
    let mut run_list = Vec::new();
    let mut tokens: HashMap<usize, Vec<CodeSpanRange>> = HashMap::new();
    for l in &lines {
        let Some(task) = l.task_from else { continue };
        let c = l.text.as_bytes()[task + 1];
        let checked = c != b' ';
        let mut leftover = None;
        if l.text.contains(STAMP_MARK) {
            let by_start = runs.get_or_insert_with(|| {
                run_list = build_runs(&lines);
                run_list
                    .iter()
                    .enumerate()
                    .map(|(k, r)| (r.offsets[0], k))
                    .collect()
            });
            let codes: &[CodeSpanRange] = match by_start.get(&(l.start + l.inline_from)) {
                Some(&k) => tokens
                    .entry(k)
                    .or_insert_with(|| tokenize_run(&run_list[k].text).codes),
                None => &[],
            };
            let found = stamps_in(&l.text, task + 3, |m| {
                m >= l.inline_from && in_ranges(codes, m - l.inline_from)
            });
            if let Some(last) = found.last()
                && !(last.from >= 2 && l.text[..last.from].ends_with("~~"))
                && is_tail(&l.text[last.to..])
            {
                leftover = Some(StampSpan {
                    from: l.start + last.from,
                    time_from: l.start + last.time_from,
                    to: l.start + last.to,
                    time: last.time.clone(),
                });
            }
        }
        let stamp = if checked { leftover.clone() } else { None };
        items.push(CheckboxItem {
            line: l.line,
            from: l.start + task,
            offset: l.start + task + 1,
            checked,
            text: js_trim(&l.text[task + 3..]).to_string(),
            line_end: l.start + l.text.len(),
            resolved_at: stamp.as_ref().map(|s| s.time.clone()),
            stamp,
            leftover,
        });
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_items() {
        let items = find_checkboxes("- [ ] a\n  - [X] b  \n```\n- [ ] c\n```\n");
        assert_eq!(items.len(), 2);
        assert!(!items[0].checked && items[1].checked);
        assert_eq!(items[1].text, "b");
        assert_eq!(items[0].offset, 3);
    }

    #[test]
    fn reads_stamps() {
        let items = find_checkboxes(
            "- [x] a ✅ 2026-12-05T14:02:11+09:00\n- [x] b\n- [ ] c ✅ 2026-12-01\n",
        );
        assert_eq!(
            items[0].resolved_at.as_deref(),
            Some("2026-12-05T14:02:11+09:00")
        );
        assert_eq!(items[1].resolved_at, None);
        assert_eq!(items[2].resolved_at, None);
        assert!(items[2].leftover.is_some());
    }
}
