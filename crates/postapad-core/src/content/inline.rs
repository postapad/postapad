//! Inline tokenizer shared by label detection (FORMAT.md 6.2): brackets, GFM strikethrough pairs
//! and code spans/escapes inside one paragraph-like run. Indexes are UTF-8 byte offsets.

use super::scan::{LineKind, ScannedLine};
use crate::format::lines::is_js_space;

/// Marks a run byte that has no body offset (the `\n` joining two lines).
pub const NO_OFFSET: usize = usize::MAX;

/// Consecutive text lines whose inline content is scanned as one unit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineRun {
    /// Inline content of the lines, joined by `\n`.
    pub text: String,
    /// `offsets[i]` = body offset of byte `i` of `text` (`NO_OFFSET` for a joining `\n`).
    pub offsets: Vec<usize>,
}

/// Groups the inline content of text and heading lines into runs.
#[must_use]
pub fn build_runs(lines: &[ScannedLine]) -> Vec<InlineRun> {
    let mut runs = Vec::new();
    let mut text = String::new();
    let mut offsets: Vec<usize> = Vec::new();
    let flush = |text: &mut String, offsets: &mut Vec<usize>, runs: &mut Vec<InlineRun>| {
        if !text.is_empty() {
            runs.push(InlineRun {
                text: std::mem::take(text),
                offsets: std::mem::take(offsets),
            });
        }
        text.clear();
        offsets.clear();
    };
    for l in lines {
        if l.kind != LineKind::Text && l.kind != LineKind::Heading {
            flush(&mut text, &mut offsets, &mut runs);
            continue;
        }
        if l.kind == LineKind::Heading || l.list_item {
            flush(&mut text, &mut offsets, &mut runs);
        } else if !text.is_empty() {
            text.push('\n');
            offsets.push(NO_OFFSET);
        }
        for i in l.inline_from..l.text.len() {
            offsets.push(l.start + i);
        }
        text.push_str(&l.text[l.inline_from..]);
        if l.kind == LineKind::Heading {
            flush(&mut text, &mut offsets, &mut runs);
        }
    }
    flush(&mut text, &mut offsets, &mut runs);
    runs
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BracketPair {
    /// Index of `[` in the run text.
    pub open: usize,
    /// Index of `]` in the run text.
    pub close: usize,
    /// `!` directly before `[` (image).
    pub image: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StrikePair {
    /// Index of the first `~` of the opening `~~`.
    pub open: usize,
    /// Index of the first `~` of the closing `~~`.
    pub close: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RunTokens {
    pub brackets: Vec<BracketPair>,
    pub strikes: Vec<StrikePair>,
}

/// JS `isSpace(s[i])`: a missing character counts as a space.
fn is_space_before(s: &str, i: usize) -> bool {
    s[..i].chars().next_back().is_none_or(is_js_space)
}

fn is_space_at(s: &str, i: usize) -> bool {
    s.get(i..)
        .and_then(|r| r.chars().next())
        .is_none_or(is_js_space)
}

/// Tokenizes a run: code spans and backslash escapes are skipped entirely.
#[must_use]
pub fn tokenize_run(s: &str) -> RunTokens {
    let b = s.as_bytes();
    let mut brackets = Vec::new();
    let mut strikes = Vec::new();
    let mut stack: Vec<(usize, bool)> = Vec::new();
    let mut pending: Option<usize> = None;
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'\\' && i + 1 < b.len() {
            i += 2;
        } else if c == b'`' {
            let mut n = 1;
            while b.get(i + n) == Some(&b'`') {
                n += 1;
            }
            let mut j = i + n;
            let mut end = None;
            while j < b.len() {
                if b[j] == b'`' {
                    let mut m = 1;
                    while b.get(j + m) == Some(&b'`') {
                        m += 1;
                    }
                    if m == n {
                        end = Some(j + m);
                        break;
                    }
                    j += m;
                } else {
                    j += 1;
                }
            }
            i = end.unwrap_or(i + n);
        } else if c == b'[' {
            stack.push((i, i > 0 && b[i - 1] == b'!'));
            i += 1;
        } else if c == b']' {
            if let Some((pos, image)) = stack.pop() {
                brackets.push(BracketPair {
                    open: pos,
                    close: i,
                    image,
                });
            }
            i += 1;
        } else if c == b'~' {
            let mut n = 1;
            while b.get(i + n) == Some(&b'~') {
                n += 1;
            }
            if n == 2 {
                let can_close = !is_space_before(s, i);
                let can_open = !is_space_at(s, i + 2);
                match pending {
                    Some(p) if can_close => {
                        strikes.push(StrikePair { open: p, close: i });
                        pending = None;
                    }
                    _ if can_open => pending = Some(i),
                    _ => {}
                }
            }
            i += n;
        } else {
            i += 1;
        }
    }
    RunTokens { brackets, strikes }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brackets_and_strikes() {
        let t = tokenize_run("a [x] ~~[y]~~ `[z]`");
        assert_eq!(t.brackets.len(), 2);
        assert_eq!(t.strikes, vec![StrikePair { open: 6, close: 11 }]);
    }

    #[test]
    fn escapes_are_skipped() {
        assert!(tokenize_run(r"\[x]").brackets.is_empty());
    }
}
