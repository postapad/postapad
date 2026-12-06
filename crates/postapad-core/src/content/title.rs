//! Derived title (FORMAT.md 3.5). The English fallback `Untitled` is fixed, never translated
//! (exports are UI-language independent).
//!
//! `strip_inline_markup` mirrors a chain of JavaScript regular expression replacements; each one
//! is written out by hand (no regex crate), keeping the leftmost-match, greedy/lazy and
//! backtracking behavior of the original patterns.

use std::collections::HashMap;

use super::date_marks::strip_marks;
use super::scan::{LineKind, ScannedLine, scan_body};
use crate::format::constants::UNTITLED;
use crate::format::lines::{is_js_space, js_trim};
use crate::format::parse::ParsedNote;
use crate::links::syntax::{
    CodeSpans, EmbedInside, autolink_at, note_link_end, parse_embed_kind, parse_note_link_inside,
};
use crate::links::{NoteLinkParts, NoteLinkTarget};

const PLACEHOLDER_OPEN: char = '\u{E000}';
const PLACEHOLDER_CLOSE: char = '\u{E001}';

/// Global replace: at each position `f` may return the end of a match and its replacement.
fn replace_all(s: &str, mut f: impl FnMut(&str, usize) -> Option<(usize, String)>) -> String {
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if let Some((end, rep)) = f(s, i) {
            out.push_str(&rep);
            // A match always consumes at least one character.
            i = end.max(i + 1);
        } else {
            let c = s[i..].chars().next().unwrap_or(' ');
            out.push(c);
            i += c.len_utf8();
        }
    }
    out
}

fn is_ascii_punct(c: char) -> bool {
    matches!(c, '!'..='/' | ':'..='@' | '['..='`' | '{'..='~')
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// `<(https?://[^<>\s]+|[^<>\s@]+@[^<>\s]+)>` -> inner text.
fn autolink(s: &str, i: usize) -> Option<(usize, String)> {
    let r = s[i..].strip_prefix('<')?;
    let run = |t: &str, stop_at: Option<char>| -> usize {
        t.chars()
            .take_while(|c| *c != '<' && *c != '>' && !is_js_space(*c) && Some(*c) != stop_at)
            .map(char::len_utf8)
            .sum()
    };
    let scheme = r
        .strip_prefix("https://")
        .map(|_| 8)
        .or_else(|| r.strip_prefix("http://").map(|_| 7));
    if let Some(p) = scheme {
        let n = run(&r[p..], None);
        if n >= 1 && r[p + n..].starts_with('>') {
            return Some((i + 1 + p + n + 1, r[..p + n].to_string()));
        }
    }
    let n1 = run(r, Some('@'));
    if n1 >= 1 && r[n1..].starts_with('@') {
        let n2 = run(&r[n1 + 1..], None);
        if n2 >= 1 && r[n1 + 1 + n2..].starts_with('>') {
            return Some((i + 1 + n1 + 1 + n2 + 1, r[..n1 + 1 + n2].to_string()));
        }
    }
    None
}

/// `<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>` -> removed.
fn inline_html(s: &str, i: usize) -> Option<(usize, String)> {
    let r = s[i..].strip_prefix('<')?;
    let r = r.strip_prefix('/').unwrap_or(r);
    let b = r.as_bytes();
    if !b.first().is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }
    let mut j = 1;
    while b
        .get(j)
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'-')
    {
        j += 1;
    }
    let after_name = &r[j..];
    let close = if after_name.chars().next().is_some_and(is_js_space) {
        let skip = after_name.chars().next().map_or(0, char::len_utf8);
        let n = after_name[skip..]
            .chars()
            .take_while(|c| *c != '<' && *c != '>')
            .map(char::len_utf8)
            .sum::<usize>();
        (after_name[skip + n..].starts_with('>')).then_some(skip + n)
    } else if let Some(r) = after_name.strip_prefix('/') {
        r.starts_with('>').then_some(1)
    } else {
        after_name.starts_with('>').then_some(0)
    }?;
    let consumed = (s.len() - r.len()) - i + j + close + 1;
    Some((i + consumed, String::new()))
}

/// First occurrence of one byte at or after a position, for queries that mostly move forward:
/// the last answer is reused while it is still ahead of the query.
struct NextByte<'a> {
    s: &'a [u8],
    c: u8,
    from: usize,
    // `None`: not searched yet; `Some(None)`: no further occurrence; `Some(Some(at))`: the last answer.
    #[allow(clippy::option_option)]
    found: Option<Option<usize>>,
}

impl<'a> NextByte<'a> {
    fn new(s: &'a str, c: u8) -> Self {
        Self {
            s: s.as_bytes(),
            c,
            from: 0,
            found: None,
        }
    }

    fn at(&mut self, pos: usize) -> Option<usize> {
        if pos >= self.from {
            match self.found {
                Some(None) => return None,
                Some(Some(t)) if t >= pos => return Some(t),
                _ => {}
            }
        }
        self.from = pos;
        let r = self
            .s
            .get(pos..)
            .and_then(|r| r.iter().position(|b| *b == self.c))
            .map(|n| pos + n);
        self.found = Some(r);
        r
    }
}

/// `!?\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])` -> text, for one of the four link/image forms.
fn bracket_form(s: &str, image: bool, paren: bool) -> String {
    if !s.contains('[') {
        return s.to_string();
    }
    let mut close_text = NextByte::new(s, b']');
    let mut close_tail = NextByte::new(s, if paren { b')' } else { b']' });
    let open = if image { "![" } else { "[" };
    let tail_open = if paren { b'(' } else { b'[' };
    replace_all(s, |t, i| {
        if !t[i..].starts_with(open) {
            return None;
        }
        let from = i + open.len();
        let close = close_text.at(from)?;
        if t.as_bytes().get(close + 1) != Some(&tail_open) {
            return None;
        }
        let end = close_tail.at(close + 2)?;
        Some((end + 1, t[from..close].to_string()))
    })
}

/// ``(`+)([\s\S]*?[^`])\1(?!`)`` -> group 2 (a code span). The closing run is the first backtick
/// run of exactly the opener's length after it; when no run of the full length follows, shorter
/// openers are tried (the extra backticks become part of the content).
fn code_spans(s: &str) -> String {
    if !s.contains('`') {
        return s.to_string();
    }
    let b = s.as_bytes();
    // Maximal backtick runs grouped by length: ascending starts and a cursor into them.
    let mut by_len: HashMap<usize, (Vec<usize>, usize)> = HashMap::new();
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
    let mut failed_until = 0;
    replace_all(s, |t, i| {
        if b[i] != b'`' || i < failed_until {
            return None;
        }
        let mut e = i + 1;
        while b.get(e) == Some(&b'`') {
            e += 1;
        }
        for n in (1..=e - i).rev() {
            let Some((starts, cur)) = by_len.get_mut(&n) else {
                continue;
            };
            while *cur < starts.len() && starts[*cur] <= e {
                *cur += 1;
            }
            if let Some(&p) = starts.get(*cur) {
                return Some((p + n, t[i + n..p].to_string()));
            }
        }
        // Shorter openers inside this run fail too.
        failed_until = e;
        None
    })
}

/// `~~([^~]+)~~` -> group 1.
fn strike(s: &str, i: usize) -> Option<(usize, String)> {
    let r = s[i..].strip_prefix("~~")?;
    let n = r.bytes().take_while(|c| *c != b'~').count();
    (n >= 1 && r[n..].starts_with("~~")).then(|| (i + 2 + n + 2, r[..n].to_string()))
}

/// `(\*\*|__)(?=\S)([\s\S]*?\S)\1` -> group 2.
fn bold_pass(s: &str) -> String {
    if !s.contains("**") && !s.contains("__") {
        return s.to_string();
    }
    let b = s.as_bytes();
    // For each marker: positions where it starts after a non-space character, ascending, and a cursor.
    let mut lists: HashMap<u8, (Vec<usize>, usize)> = HashMap::new();
    replace_all(s, |t, i| {
        let m = match b.get(i..i + 2)? {
            b"**" => b'*',
            b"__" => b'_',
            _ => return None,
        };
        let a = i + 2;
        if t[a..].chars().next().is_none_or(is_js_space) {
            return None;
        }
        let (at, cur) = lists.entry(m).or_insert_with(|| {
            let at = (1..b.len().saturating_sub(1))
                .filter(|&p| b[p] == m && b[p + 1] == m)
                .filter(|&p| t[..p].chars().next_back().is_some_and(|c| !is_js_space(c)))
                .collect();
            (at, 0)
        });
        while *cur < at.len() && at[*cur] <= a {
            *cur += 1;
        }
        let p = *at.get(*cur)?;
        Some((p + 2, t[a..p].to_string()))
    })
}

/// `(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])` (and the `_` twin) -> `$1$2`.
fn italic_pass(s: &str, m: u8) -> String {
    if !s.as_bytes().contains(&m) {
        return s.to_string();
    }
    let b = s.as_bytes();
    let mut next = NextByte::new(s, m);
    let ok_after = |c: Option<&u8>| c.is_none_or(|n| !(is_word(*n) || *n == m));
    replace_all(s, |t, i| {
        let mut try_at = |g1: &str, star: usize| -> Option<(usize, String)> {
            if b.get(star) != Some(&m) {
                return None;
            }
            let a = star + 1;
            if t[a..].chars().next().is_none_or(is_js_space) {
                return None;
            }
            let t1 = next.at(a)?;
            // The content is `[^m]*?` then one non-space character, then the closing `m`: that
            // character is the one before the first `m` after `a`, or that `m` itself.
            if t1 > a
                && t[..t1].chars().next_back().is_some_and(|c| !is_js_space(c))
                && ok_after(b.get(t1 + 1))
            {
                return Some((t1 + 1, format!("{g1}{}", &t[a..t1])));
            }
            if b.get(t1 + 1) == Some(&m) && ok_after(b.get(t1 + 2)) {
                return Some((t1 + 2, format!("{g1}{}", &t[a..=t1])));
            }
            None
        };
        if i == 0
            && let Some(r) = try_at("", 0)
        {
            return Some(r);
        }
        let c = t[i..].chars().next()?;
        if (c.is_ascii() && is_word(c as u8)) || c == char::from(m) {
            return None;
        }
        try_at(&c.to_string(), i + c.len_utf8())
    })
}

/// What a note link shows: its text, else its target (the title, or the id).
fn link_display_text(p: NoteLinkParts) -> String {
    match (p.text, p.target) {
        (Some(text), _) => text,
        (None, NoteLinkTarget::Id(s) | NoteLinkTarget::Title(s)) => s,
    }
}

/// Replaces each note link `[[target#anchor|text]]` (FORMAT.md 6.3) by its display text, kept in
/// `esc` so the markup rules below leave it alone. Backslash escapes, code spans and autolinks are
/// copied unchanged.
fn replace_note_links(input: &str, esc: &mut Vec<String>) -> String {
    if !input.contains("[[") {
        return input.to_string();
    }
    let b = input.as_bytes();
    let mut code_spans = CodeSpans::new(input);
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let c = b[i];
        if c == b'\\' {
            // The backslash and the character after it.
            let n = input[i + 1..].chars().next().map_or(0, char::len_utf8);
            out.push_str(&input[i..i + 1 + n]);
            i += 1 + n;
        } else if c == b'`' {
            let end = code_spans.end(i);
            out.push_str(&input[i..end]);
            i = end;
        } else if c == b'<' {
            let end = autolink_at(input, i).map_or(i + 1, |a| a.end);
            out.push_str(&input[i..end]);
            i = end;
        } else if c == b'!' && b.get(i + 1) == Some(&b'[') && b.get(i + 2) == Some(&b'[') {
            // An embed `![[name]]` (6.5) counts as its name, a note embed `![[ID|text]]` (6.6)
            // like a note link: its text, else its id.
            let end = note_link_end(input, i + 1);
            let kind = end.and_then(|e| parse_embed_kind(&input[i + 3..e - 2]));
            if let (Some(kind), Some(end)) = (kind, end) {
                esc.push(match kind {
                    EmbedInside::Attachment(name) => name,
                    EmbedInside::Note { id, text, .. } => text.unwrap_or(id),
                });
                out.push(PLACEHOLDER_OPEN);
                out.push_str(&(esc.len() - 1).to_string());
                out.push(PLACEHOLDER_CLOSE);
                i = end;
            } else {
                out.push('!');
                i += 1;
            }
        } else if c == b'[' && b.get(i + 1) == Some(&b'[') {
            let end = note_link_end(input, i);
            let parts = end.and_then(|e| parse_note_link_inside(&input[i + 2..e - 2]));
            if let (Some(parts), Some(end)) = (parts, end) {
                esc.push(link_display_text(parts));
                out.push(PLACEHOLDER_OPEN);
                out.push_str(&(esc.len() - 1).to_string());
                out.push(PLACEHOLDER_CLOSE);
                i = end;
            } else {
                out.push('[');
                i += 1;
            }
        } else {
            let n = input[i..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&input[i..i + n]);
            i += n;
        }
    }
    out
}

/// Removes inline Markdown markup; a note link becomes its display text; label brackets stay
/// (they are text).
#[must_use]
pub fn strip_inline_markup(input: &str) -> String {
    // Protect backslash escapes from the rules below; restored at the end.
    let mut esc: Vec<String> = Vec::new();
    let linked = replace_note_links(input, &mut esc);
    let mut s = String::with_capacity(linked.len());
    let mut it = linked.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\'
            && let Some(&n) = it.peek()
            && is_ascii_punct(n)
        {
            it.next();
            esc.push(n.to_string());
            s.push(PLACEHOLDER_OPEN);
            s.push_str(&(esc.len() - 1).to_string());
            s.push(PLACEHOLDER_CLOSE);
            continue;
        }
        s.push(c);
    }
    s = replace_all(&s, autolink);
    s = replace_all(&s, inline_html);
    s = bracket_form(&s, true, true);
    s = bracket_form(&s, true, false);
    s = bracket_form(&s, false, true);
    s = bracket_form(&s, false, false);
    s = code_spans(&s);
    s = replace_all(&s, strike);
    s = bold_pass(&s);
    s = italic_pass(&s, b'*');
    s = italic_pass(&s, b'_');
    s = restore_escapes(&s, &esc);
    let words: Vec<&str> = s.split(is_js_space).filter(|w| !w.is_empty()).collect();
    words.join(" ")
}

/// Replaces `\u{E000}<n>\u{E001}` by the n-th protected character.
fn restore_escapes(s: &str, esc: &[String]) -> String {
    replace_all(s, |t, i| {
        let r = t[i..].strip_prefix(PLACEHOLDER_OPEN)?;
        let n = r.bytes().take_while(u8::is_ascii_digit).count();
        if n == 0 || !r[n..].starts_with(PLACEHOLDER_CLOSE) {
            return None;
        }
        let idx: usize = r[..n].parse().ok()?;
        let rep = esc
            .get(idx)
            .map_or_else(|| "undefined".to_string(), Clone::clone);
        Some((
            i + PLACEHOLDER_OPEN.len_utf8() + n + PLACEHOLDER_CLOSE.len_utf8(),
            rep,
        ))
    })
}

pub(crate) fn line_title_text(l: &ScannedLine) -> String {
    if let Some(task) = l.task_from {
        // The space after a task marker can be a stamp's leading space (`- [x] ✅ <time>`).
        let stripped = strip_marks(&l.text[task + 3..]);
        return strip_inline_markup(stripped.trim_start_matches([' ', '\t']));
    }
    let mut t = &l.text[l.inline_from..];
    if l.kind == LineKind::Heading {
        // `[ \t]+#+[ \t]*$` removed, then `^#+[ \t]*$` removed.
        let trimmed = t.trim_end_matches([' ', '\t']);
        let no_hash = trimmed.trim_end_matches('#');
        if no_hash.len() < trimmed.len() && no_hash.ends_with([' ', '\t']) {
            t = no_hash.trim_end_matches([' ', '\t']);
        }
        let hashes = t.bytes().take_while(|c| *c == b'#').count();
        if hashes >= 1 && t[hashes..].bytes().all(|c| c == b' ' || c == b'\t') {
            t = "";
        }
    }
    strip_inline_markup(&strip_marks(t))
}

/// The display title taken from a body: the first line of the first heading or paragraph (also
/// inside lists and block quotes), markup removed; code blocks, thematic breaks, HTML blocks and
/// tables are skipped. `Untitled` when none. In code mode: the first non-blank line, trimmed.
#[must_use]
pub fn derive_title(body: &str, code: bool) -> String {
    let lines = scan_body(body);
    if code {
        return lines
            .iter()
            .find(|l| l.kind != LineKind::Blank)
            .map_or_else(|| UNTITLED.to_string(), |l| js_trim(&l.text).to_string());
    }
    for l in &lines {
        if l.kind != LineKind::Text && l.kind != LineKind::Heading {
            continue;
        }
        let t = line_title_text(l);
        if !t.is_empty() {
            return t;
        }
    }
    UNTITLED.to_string()
}

/// The title to show: `title` from the frontmatter unless absent/blank, else derived from the body.
#[must_use]
pub fn display_title(note: &ParsedNote) -> String {
    if let Some(title) = &note.metadata.known.title
        && !js_trim(title).is_empty()
    {
        return title.clone();
    }
    derive_title(&note.source.body, note.metadata.known.is_code_note())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_markup() {
        assert_eq!(
            strip_inline_markup("**bold** and *it* and _it_ `code`"),
            "bold and it and it code"
        );
        assert_eq!(
            strip_inline_markup("[text](http://x) ![alt](y) ~~gone~~"),
            "text alt gone"
        );
        assert_eq!(
            strip_inline_markup(r"\*not\* <b>x</b> <http://a.b>"),
            "*not* x http://a.b"
        );
        assert_eq!(strip_inline_markup("a  \t b"), "a b");
        assert_eq!(strip_inline_markup("*a**"), "a*");
        assert_eq!(strip_inline_markup("2024 [중요] list"), "2024 [중요] list");
    }

    #[test]
    fn derives() {
        assert_eq!(derive_title("\n# Hello ##\ntext", false), "Hello");
        assert_eq!(
            derive_title("```\ncode\n```\n- [ ] task *one*\n", false),
            "task one"
        );
        assert_eq!(derive_title("", false), "Untitled");
        assert_eq!(derive_title("\n  fn main()  \n", true), "fn main()");
    }
}
