//! Block-level scan of a note body (docs/FORMAT.md 6): which lines are code, which lines carry a
//! task list marker, where inline text starts on each line. Never changes text.
//!
//! This mirrors the TS scanner line by line; its regular expressions are written out by hand
//! (no regex crate). All indexes are UTF-8 byte offsets.

use crate::format::lines::{has_js_line_terminator, js_trim, split_lines};

/// What a body line is, as far as labels, checkboxes and the title care.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    Blank,
    /// Fence delimiter line or a line inside a fenced code block.
    Fence,
    /// Line of an indented code block.
    IndentedCode,
    Heading,
    ThematicBreak,
    Html,
    Table,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedLine {
    /// Index in the body, 0-based.
    pub line: usize,
    /// Byte offset of the line start in the body.
    pub start: usize,
    /// Line content without the line ending.
    pub text: String,
    pub kind: LineKind,
    /// Byte index in `text` where the inline content starts (after quote, list and task markers).
    pub inline_from: usize,
    /// True when the line starts a list item.
    pub list_item: bool,
    /// Task marker `[ ]` / `[x]` of a list item: byte index of `[` in `text`.
    pub task_from: Option<usize>,
}

fn at(s: &str, i: usize) -> Option<u8> {
    s.as_bytes().get(i).copied()
}

fn is_st(c: Option<u8>) -> bool {
    matches!(c, Some(b' ' | b'\t'))
}

fn is_blank(s: &str) -> bool {
    s.bytes().all(|c| c == b' ' || c == b'\t')
}

fn skip_st(s: &str, mut i: usize) -> usize {
    while is_st(at(s, i)) {
        i += 1;
    }
    i
}

/// Column width of the leading whitespace of `s` (tab stops of 4) and its byte length.
fn leading_indent(s: &str) -> (usize, usize) {
    let mut width = 0;
    let mut i = 0;
    for c in s.bytes() {
        match c {
            b' ' => width += 1,
            b'\t' => width += 4 - (width % 4),
            _ => break,
        }
        i += 1;
    }
    (width, i)
}

/// Length of a list marker at the start of `s` (`-`, `+`, `*`, `1.`, `1)`), followed by space,
/// tab or the end.
fn list_marker_len(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let len = match b.first()? {
        b'-' | b'+' | b'*' => 1,
        c if c.is_ascii_digit() => {
            let n = b.iter().take_while(|c| c.is_ascii_digit()).count();
            if n <= 9 && matches!(b.get(n), Some(b'.' | b')')) {
                n + 1
            } else {
                return None;
            }
        }
        _ => return None,
    };
    (b.get(len).is_none() || is_st(b.get(len).copied())).then_some(len)
}

fn is_task_marker(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3
        && b[0] == b'['
        && matches!(b[1], b' ' | b'x' | b'X')
        && b[2] == b']'
        && (b.len() == 3 || matches!(b[3], b' ' | b'\t'))
}

/// `^ {0,3}` then the rest, or `None` when there are more than 3 leading spaces before it.
fn after_spaces_0_3(s: &str) -> Option<&str> {
    let n = s.bytes().take_while(|c| *c == b' ').count();
    if n > 3 {
        // More than three spaces: the next pattern element cannot start at a space.
        return None;
    }
    Some(&s[n..])
}

fn is_thematic(s: &str) -> bool {
    let Some(rest) = after_spaces_0_3(s) else {
        return false;
    };
    let b = rest.as_bytes();
    let Some(&c) = b.first() else { return false };
    if !matches!(c, b'-' | b'*' | b'_') {
        return false;
    }
    let mut count = 0;
    for &x in b {
        if x == c {
            count += 1;
        } else if x != b' ' && x != b'\t' {
            return false;
        }
    }
    count >= 3
}

/// Number of `#` of an ATX heading start and the total prefix length including spaces, or `None`.
fn atx_prefix(s: &str) -> Option<(usize, usize)> {
    let spaces = s.bytes().take_while(|c| *c == b' ').count();
    if spaces > 3 {
        return None;
    }
    let h = s[spaces..].bytes().take_while(|c| *c == b'#').count();
    if !(1..=6).contains(&h) {
        return None;
    }
    let after = spaces + h;
    if at(s, after).is_none() || is_st(at(s, after)) {
        Some((h, after))
    } else {
        None
    }
}

fn table_cell(b: &[u8], mut i: usize) -> Option<usize> {
    if b.get(i) == Some(&b':') {
        i += 1;
    }
    let dashes = b[i.min(b.len())..]
        .iter()
        .take_while(|c| **c == b'-')
        .count();
    if dashes == 0 {
        return None;
    }
    i += dashes;
    if b.get(i) == Some(&b':') {
        i += 1;
    }
    while matches!(b.get(i), Some(b' ' | b'\t')) {
        i += 1;
    }
    Some(i)
}

/// `^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$`; a tab before the row
/// reaches column four (indented code), so it is not a delimiter row.
fn is_table_delimiter(s: &str) -> bool {
    let Some(rest) = after_spaces_0_3(s) else {
        return false;
    };
    let b = rest.as_bytes();
    if b.first() == Some(&b'\t') {
        return false;
    }
    let mut i = 0;
    if b.first() == Some(&b'|') {
        i = 1;
    }
    while matches!(b.get(i), Some(b' ' | b'\t')) {
        i += 1;
    }
    let Some(mut i) = table_cell(b, i) else {
        return false;
    };
    loop {
        if b.get(i) != Some(&b'|') {
            return i == b.len();
        }
        i += 1;
        while matches!(b.get(i), Some(b' ' | b'\t')) {
            i += 1;
        }
        if i == b.len() {
            return true;
        }
        match table_cell(b, i) {
            Some(n) => i = n,
            None => return false,
        }
    }
}

const BLOCK_TAGS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "body",
    "center",
    "dd",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hr",
    "html",
    "iframe",
    "legend",
    "li",
    "link",
    "main",
    "menu",
    "nav",
    "ol",
    "optgroup",
    "option",
    "p",
    "section",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "title",
    "tr",
    "ul",
    "script",
    "pre",
    "style",
];

/// `^ {0,3}<\/?(?:block tags)(?:[ \t/>]|$)`, case-insensitive.
fn is_block_tag(s: &str) -> bool {
    let Some(rest) = after_spaces_0_3(s) else {
        return false;
    };
    let Some(mut r) = rest.strip_prefix('<') else {
        return false;
    };
    if let Some(x) = r.strip_prefix('/') {
        r = x;
    }
    let n = r.bytes().take_while(u8::is_ascii_alphanumeric).count();
    let name = r[..n].to_ascii_lowercase();
    if name.is_empty() || !BLOCK_TAGS.contains(&name.as_str()) {
        return false;
    }
    matches!(at(r, n), None | Some(b' ' | b'\t' | b'/' | b'>'))
}

/// `^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t][^<>]*)?\/?>[ \t]*$`
fn is_single_tag(s: &str) -> bool {
    let Some(rest) = after_spaces_0_3(s) else {
        return false;
    };
    let Some(mut r) = rest.strip_prefix('<') else {
        return false;
    };
    if let Some(x) = r.strip_prefix('/') {
        r = x;
    }
    let b = r.as_bytes();
    if !b.first().is_some_and(u8::is_ascii_alphabetic) {
        return false;
    }
    let mut i = 1;
    while b
        .get(i)
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'-')
    {
        i += 1;
    }
    if matches!(b.get(i), Some(b' ' | b'\t')) {
        i += 1;
        while b.get(i).is_some_and(|c| *c != b'<' && *c != b'>') {
            i += 1;
        }
    } else if b.get(i) == Some(&b'/') {
        i += 1;
    }
    if b.get(i) != Some(&b'>') {
        return false;
    }
    is_blank(&r[i + 1..])
}

/// Opening fence of `s` (no indentation): the fence byte, its run length and the info string
/// check of `CommonMark` (a backtick fence may not have a backtick in its info string).
fn fence_open(s: &str) -> Option<(u8, usize)> {
    let c = *s.as_bytes().first()?;
    if c != b'`' && c != b'~' {
        return None;
    }
    let n = s.bytes().take_while(|x| *x == c).count();
    if n < 3 {
        return None;
    }
    let info = &s[n..];
    // `.` does not match U+2028 / U+2029: the TS pattern then does not match at all.
    if has_js_line_terminator(info) || (c == b'`' && info.contains('`')) {
        return None;
    }
    Some((c, n))
}

/// Closing fence ``^(`{3,}|~{3,})[ \t]*$``: fence byte and run length.
fn fence_close(s: &str) -> Option<(u8, usize)> {
    let c = *s.as_bytes().first()?;
    if c != b'`' && c != b'~' {
        return None;
    }
    let n = s.bytes().take_while(|x| *x == c).count();
    (n >= 3 && is_blank(&s[n..])).then_some((c, n))
}

/// Consumes block quote markers, list markers and a task marker at the start of `s`.
/// Returns `(inline_from, list_item, task_from)`.
fn consume_prefix(s: &str) -> (usize, bool, Option<usize>) {
    let mut i = 0;
    let mut list_item = false;
    let mut task_from = None;
    loop {
        let (_, len) = leading_indent(&s[i..]);
        let j = i + len;
        if at(s, j) == Some(b'>') {
            i = j + 1;
            if at(s, i) == Some(b' ') {
                i += 1;
            }
            continue;
        }
        if let Some(m) = list_marker_len(&s[j..]) {
            i = skip_st(s, j + m);
            list_item = true;
            continue;
        }
        i = j;
        break;
    }
    if list_item && is_task_marker(&s[i..]) {
        task_from = Some(i);
        i = skip_st(s, i + 3);
    }
    (i, list_item, task_from)
}

/// Number of cells of a table row (GFM): pipes not escaped with a backslash separate cells, and a
/// leading or trailing pipe adds none.
#[must_use]
pub fn table_cell_count(s: &str) -> usize {
    let b = s.as_bytes();
    let mut count = 0;
    let mut first = true;
    let mut content = false;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'|' => {
                if !first || content {
                    count += 1;
                }
                first = false;
                content = false;
            }
            b' ' | b'\t' => {}
            c => {
                content = true;
                if c == b'\\' {
                    i += 1;
                }
            }
        }
        i += 1;
    }
    if content { count + 1 } else { count }
}

/// A setext heading underline of `-` (it wins over a one-column delimiter row such as `---`).
fn is_setext_dashes(s: &str) -> bool {
    after_spaces_0_3(s).is_some_and(|r| {
        let dashes = r.bytes().take_while(|c| *c == b'-').count();
        dashes > 0 && r[dashes..].bytes().all(|c| c == b' ' || c == b'\t')
    })
}

/// Whether `header` followed by `delimiter` opens a GFM table (both without their block quote
/// markers; `header` also without its indentation): the header has a pipe, the delimiter row is one
/// (not a setext underline), has a pipe or follows a header that starts with one, and both have the
/// same number of cells.
fn is_table_start(header: &str, delimiter: &str) -> bool {
    header.contains('|')
        && is_table_delimiter(delimiter)
        && delimiter.contains('-')
        && !is_setext_dashes(delimiter)
        && (delimiter.contains('|') || js_trim(header).starts_with('|'))
        && table_cell_count(delimiter) == table_cell_count(header)
}

/// `s` without the list markers at its start (each with the spaces and tabs after it).
fn strip_list_markers(s: &str) -> &str {
    let mut rest = s;
    loop {
        let (_, len) = leading_indent(rest);
        let Some(marker) = list_marker_len(&rest[len..]) else {
            return rest;
        };
        rest = rest[len + marker..].trim_start_matches([' ', '\t']);
    }
}

/// Number of block quote markers at the start of `s` (as `strip_quote` removes them).
fn quote_depth(s: &str) -> usize {
    let mut rest = s;
    let mut depth = 0;
    loop {
        let (width, len) = leading_indent(rest);
        if width <= 3 && at(rest, len) == Some(b'>') {
            rest = &rest[len + 1..];
            if rest.starts_with(' ') {
                rest = &rest[1..];
            }
            depth += 1;
        } else {
            return depth;
        }
    }
}

/// Strips block quote markers; returns the rest of the line.
fn strip_quote(s: &str) -> &str {
    let mut rest = s;
    loop {
        let (width, len) = leading_indent(rest);
        if width <= 3 && at(rest, len) == Some(b'>') {
            rest = &rest[len + 1..];
            if rest.starts_with(' ') {
                rest = &rest[1..];
            }
        } else {
            return rest;
        }
    }
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum HtmlUntil {
    Blank,
    Comment,
}

/// Classifies every line of `body`. Fenced code runs to the end of the body when unclosed.
/// Indented code is recognised only after a blank line outside a list, so list continuations are
/// not mistaken for code.
#[must_use]
pub fn scan_body(body: &str) -> Vec<ScannedLine> {
    let raw = split_lines(body);
    let mut out: Vec<ScannedLine> = Vec::with_capacity(raw.len());
    let mut fence: Option<(u8, usize)> = None;
    let mut list_open = false;
    let mut prev_blank = true;
    let mut in_indented_code = false;
    let mut html_until: Option<HtmlUntil> = None;
    // Quote depth of the open table, or `None` when no table is open.
    let mut table_depth: Option<usize> = None;

    for (n, line) in raw.iter().enumerate() {
        let (start, text) = (line.start, line.text);
        let mut push =
            |kind: LineKind, inline_from: usize, list_item: bool, task_from: Option<usize>| {
                out.push(ScannedLine {
                    line: n,
                    start,
                    text: text.to_string(),
                    kind,
                    inline_from,
                    list_item,
                    task_from,
                });
            };

        if let Some((fc, fl)) = fence {
            push(LineKind::Fence, 0, false, None);
            let rest = strip_quote(text);
            let (_, len) = leading_indent(rest);
            if let Some((c, l)) = fence_close(&rest[len..])
                && c == fc
                && l >= fl
            {
                fence = None;
            }
            prev_blank = false;
            continue;
        }

        if is_blank(text) {
            push(LineKind::Blank, 0, false, None);
            if html_until == Some(HtmlUntil::Blank) {
                html_until = None;
            }
            table_depth = None;
            prev_blank = true;
            continue;
        }

        if html_until == Some(HtmlUntil::Comment) {
            push(LineKind::Html, 0, false, None);
            if text.contains("-->") {
                html_until = None;
            }
            prev_blank = false;
            continue;
        }
        if html_until == Some(HtmlUntil::Blank) {
            push(LineKind::Html, 0, false, None);
            prev_blank = false;
            continue;
        }

        // An open table takes the next line as a row unless that line starts another block (GFM):
        // every block start below ends it, a row continues it.
        let open_table = table_depth.take();

        let (ind_width, ind_len) = leading_indent(text);
        if in_indented_code && ind_width >= 4 {
            push(LineKind::IndentedCode, 0, false, None);
            prev_blank = false;
            continue;
        }
        in_indented_code = false;
        if ind_width >= 4 && prev_blank && !list_open {
            in_indented_code = true;
            push(LineKind::IndentedCode, 0, false, None);
            prev_blank = false;
            continue;
        }
        let is_list_marker = list_marker_len(&text[ind_len..]).is_some();
        if ind_width < 2 && !is_list_marker {
            list_open = false;
        }

        let quoted = strip_quote(text);
        let (q_width, q_len) = leading_indent(quoted);
        let inner = &quoted[q_len..];
        // After a table (not a paragraph), four columns of indentation start indented code.
        if open_table.is_some() && q_width >= 4 && !list_open {
            if quoted.len() == text.len() {
                in_indented_code = true;
            }
            push(LineKind::IndentedCode, 0, false, None);
            prev_blank = false;
            continue;
        }

        // Fence opening (inside a list any indentation is allowed).
        if let Some((c, l)) = fence_open(inner)
            && (q_width <= 3 || list_open)
        {
            fence = Some((c, l));
            push(LineKind::Fence, 0, false, None);
            prev_blank = false;
            continue;
        }
        // A fence can also open after a list marker (`- ```).
        let (pre_from, pre_list, _) = consume_prefix(text);
        if pre_list && let Some((c, l)) = fence_open(&text[pre_from..]) {
            fence = Some((c, l));
            list_open = true;
            push(LineKind::Fence, 0, false, None);
            prev_blank = false;
            continue;
        }

        if is_thematic(inner) {
            // `- - -` / `* * *` are thematic breaks, not list items.
            push(LineKind::ThematicBreak, 0, false, None);
            prev_blank = false;
            continue;
        }

        // HTML block (types 1-2 and 6-7 of CommonMark, simplified).
        let html_open = after_spaces_0_3(inner);
        if html_open.is_some_and(|r| r.starts_with("<!--")) {
            push(LineKind::Html, 0, false, None);
            html_until = if inner.contains("-->") {
                None
            } else {
                Some(HtmlUntil::Comment)
            };
            prev_blank = false;
            continue;
        }
        if html_open.is_some_and(|r| r.starts_with("<?") || r.starts_with("<!"))
            || is_block_tag(inner)
            || ((prev_blank || open_table.is_some()) && is_single_tag(inner))
        {
            push(LineKind::Html, 0, false, None);
            html_until = Some(HtmlUntil::Blank);
            prev_blank = false;
            continue;
        }

        if let Some((_, prefix_end)) = atx_prefix(inner) {
            let after_hashes = skip_st(inner, prefix_end);
            push(
                LineKind::Heading,
                text.len() - inner.len() + after_hashes,
                false,
                None,
            );
            prev_blank = false;
            continue;
        }

        // Tables (GFM): a header line followed by a delimiter row with as many cells, then rows
        // until a blank line, a line of another quote depth or the start of another block (a list
        // item here; headings, fences, HTML and thematic breaks above).
        let depth = quote_depth(text);
        if open_table == Some(depth) && list_marker_len(inner).is_none() {
            table_depth = Some(depth);
            push(LineKind::Table, 0, false, None);
            prev_blank = false;
            continue;
        }
        // The delimiter row is in the same block quote (a table has no lazy lines). A table can
        // start a list item: its cells are counted without the list markers.
        let header = strip_list_markers(inner);
        if let Some(next) = raw.get(n + 1).map(|l| l.text)
            && quote_depth(next) == depth
            && is_table_start(header, strip_quote(next))
        {
            if header.len() != inner.len() {
                list_open = true;
            }
            table_depth = Some(depth);
            push(LineKind::Table, 0, false, None);
            prev_blank = false;
            continue;
        }

        let (p_from, p_list, p_task) = consume_prefix(text);
        if p_list {
            list_open = true;
        }
        push(LineKind::Text, p_from, p_list, p_task);
        prev_blank = false;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(body: &str) -> Vec<LineKind> {
        scan_body(body).iter().map(|l| l.kind).collect()
    }

    #[test]
    fn fences_and_text() {
        use LineKind::*;
        assert_eq!(
            kinds("a\n```\nb\n```\nc\n"),
            vec![Text, Fence, Fence, Fence, Text]
        );
        assert_eq!(kinds("```\nunclosed\n"), vec![Fence, Fence]);
    }

    #[test]
    fn task_markers() {
        let l = scan_body("- [x] done\n* [ ] todo\n[ ] not\n");
        assert_eq!(l[0].task_from, Some(2));
        assert_eq!(l[1].task_from, Some(2));
        assert_eq!(l[2].task_from, None);
        assert_eq!(l[0].inline_from, 6);
    }

    #[test]
    fn headings_tables_html() {
        use LineKind::*;
        assert_eq!(kinds("# T\n\n---\n"), vec![Heading, Blank, ThematicBreak]);
        assert_eq!(
            kinds("| a | b |\n|---|---|\n| 1 | 2 |\n"),
            vec![Table, Table, Table]
        );
        assert_eq!(kinds("<div>\nx\n\ny\n"), vec![Html, Html, Blank, Text]);
        assert_eq!(kinds("\n    code\n"), vec![Blank, IndentedCode]);
    }

    #[test]
    fn table_extent_follows_gfm() {
        use LineKind::*;
        let t = "| a | b |\n| - | - |\n";
        assert_eq!(table_cell_count("| a | b |"), 2);
        assert_eq!(table_cell_count("a | b"), 2);
        assert_eq!(table_cell_count("| a | |"), 2);
        assert_eq!(table_cell_count(r"| a \| b |"), 1);
        assert_eq!(table_cell_count("|"), 0);
        assert_eq!(kinds("| a | b | c |\n| - | - |\n"), vec![Text, Text]);
        assert_eq!(kinds("| a |\n| :- |\n"), vec![Table, Table]);
        assert_ne!(kinds("| a |\n---\n")[0], Table);
        assert_eq!(kinds("| [a] | b |\n\t| --- | --- |\n"), vec![Text, Text]);
        assert!(!is_table_delimiter("  \t---|---"));
        assert_eq!(
            kinds(&format!("{t}text\n\nafter\n")),
            vec![Table, Table, Table, Blank, Text]
        );
        assert_eq!(
            kinds(&format!("{t}- item\nmore\n")),
            vec![Table, Table, Text, Text]
        );
        assert_eq!(kinds(&format!("{t}2. item\n")), vec![Table, Table, Text]);
        assert_eq!(kinds(&format!("{t}-\n")), vec![Table, Table, Text]);
        assert_eq!(kinds(&format!("{t}> q\n")), vec![Table, Table, Text]);
        assert_eq!(
            kinds(&format!("{t}# h\nx\n")),
            vec![Table, Table, Heading, Text]
        );
        assert_eq!(
            kinds(&format!("{t}    code\n")),
            vec![Table, Table, IndentedCode]
        );
        assert_eq!(kinds(&format!("{t}<span>\n")), vec![Table, Table, Html]);
        assert_eq!(kinds(&format!("{t}===\n")), vec![Table, Table, Table]);
        let q = "> | a | b |\n> | - | - |\n";
        assert_eq!(kinds(&format!("{q}> row\n")), vec![Table, Table, Table]);
        assert_eq!(kinds(&format!("{q}row\n")), vec![Table, Table, Text]);
        assert_eq!(kinds(&format!("{q}> > deeper\n")), vec![Table, Table, Text]);
        assert_eq!(kinds("> | a | b |\n| - | - |\n"), vec![Text, Text]);
    }
}
