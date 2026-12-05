//! Checkbox extraction (FORMAT.md 6.1): GFM task list items, code excluded.

use super::scan::scan_body;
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
}

/// Task list items of `body` in order (`- [ ]`, `* [x]`, `1. [X]`, nested, quoted).
#[must_use]
pub fn find_checkboxes(body: &str) -> Vec<CheckboxItem> {
    let mut items = Vec::new();
    for l in scan_body(body) {
        let Some(task) = l.task_from else { continue };
        let c = l.text.as_bytes()[task + 1];
        items.push(CheckboxItem {
            line: l.line,
            from: l.start + task,
            offset: l.start + task + 1,
            checked: c != b' ',
            text: js_trim(&l.text[task + 3..]).to_string(),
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
}
