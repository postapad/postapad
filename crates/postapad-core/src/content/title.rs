//! Derived title (FORMAT.md 3.5). The English fallback `Untitled` is fixed, never translated
//! (exports are UI-language independent).
//!
//! `strip_inline_markup` mirrors a chain of JavaScript regular expression replacements; each one
//! is written out by hand (no regex crate), keeping the leftmost-match, greedy/lazy and
//! backtracking behavior of the original patterns.

use super::scan::{LineKind, ScannedLine, scan_body};
use crate::format::constants::UNTITLED;
use crate::format::lines::{is_js_space, js_trim};
use crate::format::parse::{CodeMode, ParsedNote};
use crate::links::syntax::{CodeSpans, autolink_at, note_link_end, parse_note_link_inside};
use crate::links::{NoteLinkParts, NoteLinkTarget};

const PLACEHOLDER_OPEN: char = '\u{E000}';
const PLACEHOLDER_CLOSE: char = '\u{E001}';

/// Global replace: at each position `f` may return the end of a match and its replacement.
fn replace_all(s: &str, f: impl Fn(&str, usize) -> Option<(usize, String)>) -> String {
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

/// `!?\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])` -> text, for one of the four link/image forms.
fn bracket_form(s: &str, i: usize, image: bool, paren: bool) -> Option<(usize, String)> {
    let r = &s[i..];
    let r = if image {
        r.strip_prefix("![")?
    } else {
        r.strip_prefix('[')?
    };
    let close = r.find(']')?;
    let text = &r[..close];
    let tail = &r[close + 1..];
    let (open_c, close_c) = if paren { ('(', ')') } else { ('[', ']') };
    let tail = tail.strip_prefix(open_c)?;
    let end = tail.find(close_c)?;
    let consumed = r.len() - tail[end + 1..].len();
    Some((i + (s[i..].len() - r.len()) + consumed, text.to_string()))
}

/// ``(`+)([\s\S]*?[^`])\1(?!`)`` -> group 2 (a code span).
fn code_span(s: &str, i: usize) -> Option<(usize, String)> {
    let b = s.as_bytes();
    if b[i] != b'`' {
        return None;
    }
    let run = b[i..].iter().take_while(|c| **c == b'`').count();
    for n in (1..=run).rev() {
        let content_from = i + n;
        for (off, c) in s[content_from..].char_indices() {
            if c == '`' {
                continue;
            }
            let pos = content_from + off + c.len_utf8();
            let ticks = b[pos.min(b.len())..]
                .iter()
                .take_while(|x| **x == b'`')
                .count();
            if ticks == n {
                return Some((pos + n, s[content_from..pos].to_string()));
            }
        }
    }
    None
}

/// `~~([^~]+)~~` -> group 1.
fn strike(s: &str, i: usize) -> Option<(usize, String)> {
    let r = s[i..].strip_prefix("~~")?;
    let n = r.bytes().take_while(|c| *c != b'~').count();
    (n >= 1 && r[n..].starts_with("~~")).then(|| (i + 2 + n + 2, r[..n].to_string()))
}

/// `(\*\*|__)(?=\S)([\s\S]*?\S)\1` -> group 2.
fn bold(s: &str, i: usize) -> Option<(usize, String)> {
    let marker = if s[i..].starts_with("**") {
        "**"
    } else if s[i..].starts_with("__") {
        "__"
    } else {
        return None;
    };
    let a = i + 2;
    if s[a..].chars().next().is_none_or(is_js_space) {
        return None;
    }
    for (off, c) in s[a..].char_indices() {
        let end = a + off + c.len_utf8();
        if !is_js_space(c) && s[end..].starts_with(marker) {
            return Some((end + 2, s[a..end].to_string()));
        }
    }
    None
}

/// `(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])` (and the `_` twin) -> `$1$2`.
fn italic(s: &str, i: usize, m: u8) -> Option<(usize, String)> {
    let b = s.as_bytes();
    let mut candidates: Vec<(String, usize)> = Vec::new();
    if i == 0 {
        candidates.push((String::new(), 0));
    }
    let c = s[i..].chars().next()?;
    if !(c.is_ascii() && is_word(c as u8)) && c != char::from(m) {
        candidates.push((c.to_string(), i + c.len_utf8()));
    }
    for (g1, star) in candidates {
        if b.get(star) != Some(&m) {
            continue;
        }
        let a = star + 1;
        if s[a..].chars().next().is_none_or(is_js_space) {
            continue;
        }
        let mut j = a;
        while let Some(x) = s[j..].chars().next() {
            let after = j + x.len_utf8();
            if !is_js_space(x) && b.get(after) == Some(&m) {
                let next = b.get(after + 1).copied();
                if next.is_none_or(|n| !(is_word(n) || n == m)) {
                    return Some((after + 1, format!("{g1}{}", &s[a..after])));
                }
            }
            if x == char::from(m) {
                break;
            }
            j = after;
        }
    }
    None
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
    s = replace_all(&s, |t, i| bracket_form(t, i, true, true));
    s = replace_all(&s, |t, i| bracket_form(t, i, true, false));
    s = replace_all(&s, |t, i| bracket_form(t, i, false, true));
    s = replace_all(&s, |t, i| bracket_form(t, i, false, false));
    s = replace_all(&s, code_span);
    s = replace_all(&s, strike);
    s = replace_all(&s, bold);
    s = replace_all(&s, |t, i| italic(t, i, b'*'));
    s = replace_all(&s, |t, i| italic(t, i, b'_'));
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

fn line_title_text(l: &ScannedLine) -> String {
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
    strip_inline_markup(t)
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
    let code = !matches!(note.metadata.known.code, None | Some(CodeMode::Bool(false)));
    derive_title(&note.source.body, code)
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
