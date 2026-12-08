//! Inline tokenizer shared by label detection (FORMAT.md 6.2): brackets, GFM strikethrough pairs
//! and code spans/escapes inside one paragraph-like run. Indexes are UTF-8 byte offsets.

use std::collections::HashMap;

use super::punctuation::is_punctuation;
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

/// A closed code span of a run: from its first backtick to just after its last.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodeSpanRange {
    pub open: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RunTokens {
    pub brackets: Vec<BracketPair>,
    pub strikes: Vec<StrikePair>,
    /// Closed code spans in order.
    pub codes: Vec<CodeSpanRange>,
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

/// Maximal backtick runs grouped by length: ascending start offsets and a cursor into them.
type BacktickRuns = HashMap<usize, (Vec<usize>, usize)>;

fn backtick_runs(b: &[u8]) -> BacktickRuns {
    let mut by_len = BacktickRuns::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'`' {
            i += 1;
            continue;
        }
        let mut e = i + 1;
        while b.get(e) == Some(&b'`') {
            e += 1;
        }
        by_len.entry(e - i).or_default().0.push(i);
        i = e;
    }
    by_len
}

/// Tokenizes a run: code spans and backslash escapes are skipped entirely.
#[must_use]
pub fn tokenize_run(s: &str) -> RunTokens {
    let b = s.as_bytes();
    let mut brackets = Vec::new();
    let mut strikes = Vec::new();
    let mut codes = Vec::new();
    let mut stack: Vec<(usize, bool)> = Vec::new();
    let mut pending: Option<usize> = None;
    let mut runs: Option<BacktickRuns> = None;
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
            // A code span closes at the next backtick run of exactly the same length. Openers move
            // forward, so each length keeps a cursor into its list of run starts.
            let by_len = runs.get_or_insert_with(|| backtick_runs(b));
            let mut end = None;
            if let Some((starts, cur)) = by_len.get_mut(&n) {
                while *cur < starts.len() && starts[*cur] <= i + n {
                    *cur += 1;
                }
                end = starts.get(*cur).map(|p| p + n);
            }
            if let Some(end) = end {
                codes.push(CodeSpanRange { open: i, end });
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
                // CommonMark flanking rules, as GFM applies them to `~~`: a run opens when
                // left-flanking and closes when right-flanking (`~~[a]~~b` does not close).
                let before = s[..i].chars().next_back();
                let after = s.get(i + 2..).and_then(|r| r.chars().next());
                let space_before = is_space_before(s, i);
                let space_after = is_space_at(s, i + 2);
                let punct_before = before.is_some_and(is_punctuation);
                let punct_after = after.is_some_and(is_punctuation);
                let can_open = !space_after && (!punct_after || space_before || punct_before);
                let can_close = !space_before && (!punct_before || space_after || punct_after);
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
    RunTokens {
        brackets,
        strikes,
        codes,
    }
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
    fn strikes_follow_gfm_flanking() {
        // A closing run between `]` and a letter is not right-flanking; an opening run between a
        // letter and `[` is not left-flanking.
        assert!(tokenize_run("~~[긴급]~~한").strikes.is_empty());
        assert!(tokenize_run("가~~[긴급]~~").strikes.is_empty());
        assert_eq!(tokenize_run("~~[긴급]~~.").strikes.len(), 1);
        assert_eq!(tokenize_run("(~~[긴급]~~)").strikes.len(), 1);
        assert_eq!(tokenize_run("a~~b~~c").strikes.len(), 1);
        assert_eq!(tokenize_run("「~~[a]~~」").strikes.len(), 1);
    }

    #[test]
    fn escapes_are_skipped() {
        assert!(tokenize_run(r"\[x]").brackets.is_empty());
    }
}
