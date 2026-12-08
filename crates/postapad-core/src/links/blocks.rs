//! Top-level block structure of a note body that note embeds need (docs/FORMAT.md 6.6): which
//! lines are paragraph text outside any list item or block quote, and the top-level headings
//! (ATX and setext) with their level. Mirrors `packages/core/src/links/blocks.ts`.

use crate::content::scan::{LineKind, ScannedLine};

/// A heading at the top level of a body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TopHeading {
    /// Index of its first line.
    pub line: usize,
    /// Index of its last line (the underline of a setext heading).
    pub last: usize,
    /// 1 to 6.
    pub level: usize,
    pub setext: bool,
}

/// `^ {0,3}>`
fn is_quote_line(s: &str) -> bool {
    let b = s.as_bytes();
    let spaces = b.iter().take_while(|c| **c == b' ').count();
    spaces <= 3 && b.get(spaces) == Some(&b'>')
}

/// `^ {0,3}(?:=+|-+)[ \t]*$`
fn is_setext_underline(s: &str) -> bool {
    let b = s.as_bytes();
    let spaces = b.iter().take_while(|c| **c == b' ').count();
    if spaces > 3 {
        return false;
    }
    let Some(&c) = b.get(spaces) else {
        return false;
    };
    if c != b'=' && c != b'-' {
        return false;
    }
    let run = b[spaces..].iter().take_while(|x| **x == c).count();
    b[spaces + run..].iter().all(|x| matches!(x, b' ' | b'\t'))
}

/// The level of an ATX heading line (`^ {0,3}#{1,6}(?:[ \t]|$)`).
fn atx_level(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let spaces = b.iter().take_while(|c| **c == b' ').count();
    if spaces > 3 {
        return None;
    }
    let hashes = b[spaces..].iter().take_while(|c| **c == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    matches!(b.get(spaces + hashes), None | Some(b' ' | b'\t')).then_some(hashes)
}

/// Column width of the leading spaces and tabs of `s` (tab stops of 4).
fn indent_width(s: &str) -> usize {
    let mut w = 0;
    for c in s.bytes() {
        match c {
            b' ' => w += 1,
            b'\t' => w += 4 - (w % 4),
            _ => break,
        }
    }
    w
}

/// Content offset (in columns) of the list item that starts a line: the indentation, the marker
/// and the spaces after it (one to four; else one).
fn list_content_offset(text: &str) -> usize {
    let indent = indent_width(text);
    let b = text.as_bytes();
    let mut p = b.iter().take_while(|c| matches!(c, b' ' | b'\t')).count();
    let digits = b[p..]
        .iter()
        .take(9)
        .take_while(|c| c.is_ascii_digit())
        .count();
    let marker = if matches!(b.get(p), Some(b'-' | b'+' | b'*')) {
        1
    } else if digits > 0 && matches!(b.get(p + digits), Some(b'.' | b')')) {
        digits + 1
    } else {
        return indent + 2;
    };
    p += marker;
    let gap = b[p..].iter().take_while(|c| **c == b' ').count();
    indent + marker + if (1..=4).contains(&gap) { gap } else { 1 }
}

/// Classifies the lines of a scanned body. The first result is true for line `n` when it is
/// paragraph text at the top level: not a heading (ATX or setext), table row, list item, block
/// quote line, a line inside a list item or a lazy continuation line of a list item or block
/// quote. The second is the top-level headings in body order.
#[must_use]
pub fn top_level_blocks(lines: &[ScannedLine]) -> (Vec<bool>, Vec<TopHeading>) {
    let (paragraph, headings, _) = classify(lines);
    (paragraph, headings)
}

/// The lines an attachment block embed may stand on (FORMAT.md 6.5): every line except a lazy
/// continuation line of a list item or block quote and a line of a top-level setext heading (its
/// text lines and its underline).
#[must_use]
pub fn embed_block_lines(lines: &[ScannedLine]) -> Vec<bool> {
    let (_, headings, lazy) = classify(lines);
    let mut ok: Vec<bool> = lazy.iter().map(|l| !l).collect();
    for h in headings.iter().filter(|h| h.setext) {
        for o in &mut ok[h.line..=h.last] {
            *o = false;
        }
    }
    ok
}

/// `top_level_blocks`, plus the lazy continuation lines of a list item or block quote paragraph.
fn classify(lines: &[ScannedLine]) -> (Vec<bool>, Vec<TopHeading>, Vec<bool>) {
    let mut plain = vec![false; lines.len()];
    let mut lazy_line = vec![false; lines.len()];
    let mut heading = vec![false; lines.len()];
    let mut lazy = false;
    let mut list_offset: Option<usize> = None;
    for (n, l) in lines.iter().enumerate() {
        if l.kind == LineKind::Blank {
            lazy = false;
            continue;
        }
        let w = indent_width(&l.text);
        if l.kind != LineKind::Text {
            lazy = false;
            if list_offset.is_some_and(|o| w < o) {
                list_offset = None;
            }
            // A heading is at the top level unless it is quoted or inside a list item.
            if l.kind == LineKind::Heading && list_offset.is_none() && !is_quote_line(&l.text) {
                heading[n] = true;
            }
            continue;
        }
        let content = l.inline_from < l.text.len();
        if is_quote_line(&l.text) {
            if list_offset.is_some_and(|o| w < o) {
                list_offset = None;
            }
            lazy = content;
        } else if l.list_item {
            if list_offset.is_none_or(|o| w < o) {
                list_offset = Some(list_content_offset(&l.text));
            }
            lazy = content;
        } else if lazy {
            // A lazy continuation line of a list item or block quote paragraph.
            lazy_line[n] = true;
        } else if list_offset.is_some_and(|o| w >= o) {
            lazy = true;
        } else {
            list_offset = None;
            plain[n] = true;
        }
    }
    let mut paragraph = plain.clone();
    let mut headings = Vec::new();
    let mut n = 0;
    while n < lines.len() {
        if heading[n] {
            if let Some(level) = atx_level(&lines[n].text) {
                headings.push(TopHeading {
                    line: n,
                    last: n,
                    level,
                    setext: false,
                });
            }
            n += 1;
            continue;
        }
        if !plain[n] {
            n += 1;
            continue;
        }
        // A run of paragraph lines followed by a setext underline is one heading.
        let mut k = n;
        while k + 1 < lines.len() && plain[k + 1] && !is_setext_underline(&lines[k + 1].text) {
            k += 1;
        }
        match lines.get(k + 1) {
            Some(under) if under.kind != LineKind::Blank && is_setext_underline(&under.text) => {
                for p in &mut paragraph[n..=k + 1] {
                    *p = false;
                }
                headings.push(TopHeading {
                    line: n,
                    last: k + 1,
                    level: if under.text.trim_start().starts_with('=') {
                        1
                    } else {
                        2
                    },
                    setext: true,
                });
                n = k + 2;
            }
            _ => n = k + 1,
        }
    }
    (paragraph, headings, lazy_line)
}
