//! Note link grammar and URL rules of docs/FORMAT.md 6.3 that work on one run of inline text:
//! `[[target#anchor|text]]`, embeds `![[name]]` (6.5), autolinks, inline link destinations, bare
//! URLs, writing a link or an embed.
//!
//! Mirrors `packages/core/src/links/syntax.ts`. Its regular expressions are written out by hand
//! (no regex crate). All indexes are UTF-8 byte offsets.

use super::{NoteLinkParts, NoteLinkTarget};
use crate::format::lines::{is_whitespace, trim_whitespace};
use crate::format::ulid::is_ulid;

/// Deepest nesting of parentheses inside an unbracketed link destination (as `CommonMark`).
const MAX_DESTINATION_DEPTH: usize = 32;
/// An autolink must lie within this many UTF-16 code units.
const AUTOLINK_MAX_UNITS: usize = 4096;

/// ASCII punctuation: the characters a backslash escapes (`CommonMark`).
#[must_use]
pub fn is_ascii_punctuation(c: u8) -> bool {
    matches!(c, b'!'..=b'/' | b':'..=b'@' | b'['..=b'`' | b'{'..=b'~')
}

/// True when `s[i]` is a backslash that escapes the next byte.
fn escapes_next(s: &[u8], i: usize) -> bool {
    s.get(i) == Some(&b'\\') && s.get(i + 1).is_some_and(|c| is_ascii_punctuation(*c))
}

/// Removes backslash escapes (a backslash before ASCII punctuation). Other backslashes stay.
#[must_use]
pub fn unescape_markdown(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\'
            && let Some(&n) = it.peek()
            && n.is_ascii()
            && is_ascii_punctuation(n as u8)
        {
            out.push(n);
            it.next();
            continue;
        }
        out.push(c);
    }
    out
}

/// Index of the first `ch` in `s` not escaped by a backslash.
fn unescaped_index(s: &str, ch: u8) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if escapes_next(b, i) {
            i += 1;
        } else if b[i] == ch {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Splits and classifies the inside of `[[...]]`; `None` when the target is empty (not a link).
#[must_use]
pub fn parse_note_link_inside(inside: &str) -> Option<NoteLinkParts> {
    let bar = unescaped_index(inside, b'|');
    let target_part = bar.map_or(inside, |i| &inside[..i]);
    let text_part = bar.map(|i| &inside[i + 1..]);
    let hash = unescaped_index(target_part, b'#');
    let name = trim_whitespace(&unescape_markdown(
        hash.map_or(target_part, |i| &target_part[..i]),
    ))
    .to_string();
    if name.is_empty() {
        return None;
    }
    let anchor = hash.map_or(String::new(), |i| {
        trim_whitespace(&unescape_markdown(&target_part[i + 1..])).to_string()
    });
    let text = text_part.map_or(String::new(), |t| {
        trim_whitespace(&unescape_markdown(t)).to_string()
    });
    let target = if is_ulid(&name) {
        NoteLinkTarget::Id(name.to_ascii_uppercase())
    } else {
        NoteLinkTarget::Title(name)
    };
    Some(NoteLinkParts {
        target,
        anchor: (!anchor.is_empty()).then_some(anchor),
        text: (!text.is_empty()).then_some(text),
    })
}

/// Index just after the closing `]]` of a note link whose `[[` starts at `i`. The inside may not
/// contain a line break or an unescaped `[` or `]`.
#[must_use]
pub fn note_link_end(s: &str, i: usize) -> Option<usize> {
    let b = s.as_bytes();
    if b.get(i) != Some(&b'[') || b.get(i + 1) != Some(&b'[') {
        return None;
    }
    let mut j = i + 2;
    while j < b.len() {
        match b[j] {
            b'\\' if escapes_next(b, j) => j += 1,
            b'\n' | b'\r' | b'[' => return None,
            b']' => return (b.get(j + 1) == Some(&b']')).then_some(j + 2),
            _ => {}
        }
        j += 1;
    }
    None
}

/// Code span ends in one string. The backtick runs are indexed on first use, so a line of many
/// unclosed runs stays linear.
pub struct CodeSpans<'a> {
    s: &'a str,
    /// Start of every run of backticks, by run length.
    runs: Option<std::collections::HashMap<usize, Vec<usize>>>,
}

impl<'a> CodeSpans<'a> {
    #[must_use]
    pub fn new(s: &'a str) -> Self {
        Self { s, runs: None }
    }

    /// End of a code span opened by the backticks at `i`, or `i + n` when it is never closed.
    pub fn end(&mut self, i: usize) -> usize {
        let b = self.s.as_bytes();
        let n = b[i..].iter().take_while(|c| **c == b'`').count();
        let runs = self.runs.get_or_insert_with(|| {
            let mut runs: std::collections::HashMap<usize, Vec<usize>> =
                std::collections::HashMap::new();
            let mut j = 0;
            while j < b.len() {
                if b[j] == b'`' {
                    let m = b[j..].iter().take_while(|c| **c == b'`').count();
                    runs.entry(m).or_default().push(j);
                    j += m;
                } else {
                    j += 1;
                }
            }
            runs
        });
        // The first run of exactly `n` backticks that starts after the opening run.
        let starts = runs.get(&n).map_or(&[][..], Vec::as_slice);
        let k = starts.partition_point(|p| *p < i + n);
        starts.get(k).map_or(i + n, |p| p + n)
    }
}

/// An autolink found by [`autolink_at`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Autolink<'a> {
    /// Index just after the closing `>`.
    pub end: usize,
    /// The text between `<` and `>`.
    pub href: &'a str,
    /// `<user@host>`: the URL to open gets `mailto:`.
    pub email: bool,
}

fn is_label_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'-'
}

fn is_email_local(c: u8) -> bool {
    c.is_ascii_alphanumeric() || b".!#$%&'*+/=?^_`{|}~-".contains(&c)
}

/// `<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20\x7F<>]*>` starting at `i`: index after `>`.
fn autolink_uri_end(b: &[u8], i: usize) -> Option<usize> {
    if !b.get(i + 1)?.is_ascii_alphabetic() {
        return None;
    }
    let run = b[i + 2..]
        .iter()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(**c, b'+' | b'.' | b'-'))
        .count();
    if !(1..=31).contains(&run) || b.get(i + 2 + run) != Some(&b':') {
        return None;
    }
    let from = i + 3 + run;
    let n = b[from..]
        .iter()
        .take_while(|c| **c > 0x20 && **c != 0x7F && **c != b'<' && **c != b'>')
        .count();
    (b.get(from + n) == Some(&b'>')).then_some(from + n + 1)
}

/// `<local@label(.label)*>` starting at `i`: index after `>`. A label is 1 to 63 letters, digits
/// and hyphens, not starting or ending with a hyphen.
fn autolink_email_end(b: &[u8], i: usize) -> Option<usize> {
    let local = b[i + 1..]
        .iter()
        .take_while(|c| is_email_local(**c))
        .count();
    if local == 0 || b.get(i + 1 + local) != Some(&b'@') {
        return None;
    }
    let mut p = i + 2 + local;
    loop {
        let n = b
            .get(p..)?
            .iter()
            .take_while(|c| is_label_char(**c))
            .count();
        if n == 0 || n > 63 || b[p] == b'-' || b[p + n - 1] == b'-' {
            return None;
        }
        p += n;
        match b.get(p) {
            Some(b'.') => p += 1,
            Some(b'>') => return Some(p + 1),
            _ => return None,
        }
    }
}

/// An autolink `<scheme:...>` or `<user@host>` starting at `i`.
#[must_use]
pub fn autolink_at(s: &str, i: usize) -> Option<Autolink<'_>> {
    let b = s.as_bytes();
    if b.get(i) != Some(&b'<') {
        return None;
    }
    let (end, email) = match autolink_uri_end(b, i) {
        Some(e) => (e, false),
        None => (autolink_email_end(b, i)?, true),
    };
    if s[i..end].encode_utf16().count() > AUTOLINK_MAX_UNITS {
        return None;
    }
    Some(Autolink {
        end,
        href: &s[i + 1..end - 1],
        email,
    })
}

/// Skips spaces and tabs and at most one line break.
fn skip_space(b: &[u8], mut p: usize) -> usize {
    while matches!(b.get(p), Some(b' ' | b'\t')) {
        p += 1;
    }
    if b.get(p) == Some(&b'\n') {
        p += 1;
        while matches!(b.get(p), Some(b' ' | b'\t')) {
            p += 1;
        }
    }
    p
}

/// The destination of an inline link: its raw text and the index after `)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Destination<'a> {
    pub raw: &'a str,
    pub end: usize,
}

/// The destination of an inline link whose `(` is at `open`: `(dest)`, `(<dest>)`,
/// `(dest "title")`.
#[must_use]
pub fn inline_destination(s: &str, open: usize) -> Option<Destination<'_>> {
    let b = s.as_bytes();
    if b.get(open) != Some(&b'(') {
        return None;
    }
    let mut p = skip_space(b, open + 1);
    let raw;
    if b.get(p) == Some(&b'<') {
        let start = p + 1;
        p = start;
        loop {
            match b.get(p)? {
                b'\n' | b'<' => return None,
                b'\\' if escapes_next(b, p) => p += 1,
                b'>' => break,
                _ => {}
            }
            p += 1;
        }
        raw = &s[start..p];
        p += 1;
    } else {
        let start = p;
        let mut depth = 0usize;
        while p < b.len() {
            let c = b[p];
            if c == b'\\' && escapes_next(b, p) {
                p += 2;
                continue;
            }
            if c == b' ' || c == b'\t' || c == b'\n' || c < 0x20 || c == 0x7F {
                break;
            }
            if c == b'(' {
                depth += 1;
                if depth > MAX_DESTINATION_DEPTH {
                    return None;
                }
            } else if c == b')' {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            p += 1;
        }
        if depth != 0 {
            return None;
        }
        raw = &s[start..p];
    }
    let before_title = p;
    p = skip_space(b, p);
    if let Some(&q) = b.get(p)
        && matches!(q, b'"' | b'\'' | b'(')
        && p > before_title
    {
        let close = if q == b'(' { b')' } else { q };
        p += 1;
        loop {
            let c = *b.get(p)?;
            if c == b'\\' && escapes_next(b, p) {
                p += 1;
            } else if c == close {
                break;
            } else if q == b'(' && c == b'(' {
                return None;
            }
            p += 1;
        }
        p = skip_space(b, p + 1);
    }
    (b.get(p) == Some(&b')')).then_some(Destination { raw, end: p + 1 })
}

/// Characters before a bare URL that allow it (GFM): none (run start), whitespace, `*`, `_`,
/// `~`, `(`.
#[must_use]
pub fn bare_url_boundary(prev: Option<char>) -> bool {
    prev.is_none_or(|c| is_whitespace(c) || matches!(c, '*' | '_' | '~' | '('))
}

fn valid_domain(domain: &str) -> bool {
    let parts: Vec<&str> = domain.split('.').collect();
    if parts.len() < 2 {
        return false;
    }
    parts[parts.len() - 2..]
        .iter()
        .all(|p| !p.is_empty() && !p.contains('_'))
}

fn is_host_char(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(c, '.' | '-' | '_')
        || (!c.is_ascii() && !is_whitespace(c))
}

/// Characters GFM removes from the end of a bare URL (besides `)` and an entity).
fn is_trailing_punctuation(c: u8) -> bool {
    matches!(
        c,
        b'?' | b'!' | b'.' | b',' | b':' | b'*' | b'_' | b'~' | b'\'' | b'"'
    )
}

/// What [`bare_url_end`] learned about the current host run and URL token of one run of text,
/// so that the many bare URL starts a long run can have are each examined in constant time.
#[derive(Debug, Clone, Default)]
pub struct BareUrlMemo {
    /// Host run `[run_from, run_to)` found with `run_limit`.
    run: Option<HostRun>,
    /// URL token `[from, to)` (up to whitespace, `<`, a backtick or `limit`).
    token: Option<UrlToken>,
}

#[derive(Debug, Clone)]
struct HostRun {
    from: usize,
    to: usize,
    limit: usize,
    /// `to` without the trailing `.` and `_` of the run.
    trimmed: usize,
    /// The last and the second last `.` in `[from, trimmed)`.
    dot1: Option<usize>,
    dot2: Option<usize>,
    /// The parts between `dot2`, `dot1` and `trimmed` are non-empty and without `_`.
    tail_ok: bool,
}

#[derive(Debug, Clone)]
struct UrlToken {
    from: usize,
    to: usize,
    limit: usize,
    /// Where removing trailing punctuation from `to` stops when every `)` is removed.
    soft_end: Option<usize>,
}

/// Index of the `&` of an entity-like `&name;` whose `;` is at `semi`, with `&` after `from`.
fn entity_start(b: &[u8], semi: usize, from: usize) -> Option<usize> {
    let mut k = semi;
    while k > from && b[k - 1].is_ascii_alphanumeric() {
        k -= 1;
    }
    (k < semi && k > from && b[k - 1] == b'&').then(|| k - 1)
}

/// A bare URL starting at `i` (the boundary is checked by the caller): `http://`, `https://`
/// (scheme in any case) or `www.`, a valid domain, up to whitespace, `<`, a backtick or `limit`,
/// then trailing punctuation removed as GFM does. Returns the end index. `memo` is shared by the
/// calls for one run of text, which must come with increasing `i`.
///
/// The domain is the host run (`.`, `-`, `_` and host characters) up to the end of the URL. It is
/// valid only if the run without its trailing `.` and `_` is valid and the URL does not extend
/// past those (they can be removed only as trailing punctuation). Inside that part there is no
/// parenthesis, so every `)` after the run is then removed too: whether the URL reaches back to
/// the run depends on the token alone, not on where the URL starts.
pub fn bare_url_end(s: &str, i: usize, limit: usize, memo: &mut BareUrlMemo) -> Option<usize> {
    let b = s.as_bytes();
    let rest = &b[i..];
    let host_start = if rest.len() >= 8 && rest[..8].eq_ignore_ascii_case(b"https://") {
        i + 8
    } else if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case(b"http://") {
        i + 7
    } else if rest.starts_with(b"www.") {
        i
    } else {
        return None;
    };
    if host_start >= limit {
        return None;
    }
    let cached = memo
        .run
        .as_ref()
        .is_some_and(|r| r.limit == limit && r.from <= host_start && host_start < r.to);
    if !cached {
        let len = s[host_start..limit]
            .chars()
            .take_while(|c| is_host_char(*c))
            .map(char::len_utf8)
            .sum::<usize>();
        let to = host_start + len;
        let mut trimmed = to;
        while trimmed > host_start && matches!(b[trimmed - 1], b'.' | b'_') {
            trimmed -= 1;
        }
        let dot1 = b[host_start..trimmed]
            .iter()
            .rposition(|c| *c == b'.')
            .map(|k| host_start + k);
        let dot2 = dot1.and_then(|d| {
            b[host_start..d]
                .iter()
                .rposition(|c| *c == b'.')
                .map(|k| host_start + k)
        });
        let tail_ok = dot2.is_some_and(|d| valid_domain(&s[d + 1..trimmed]));
        memo.run = Some(HostRun {
            from: host_start,
            to,
            limit,
            trimmed,
            dot1,
            dot2,
            tail_ok,
        });
    }
    let run = memo.run.as_ref()?;
    let trimmed = run.trimmed.max(host_start);
    // Valid host run: at least two parts, the last two non-empty and without `_`.
    let valid = match (run.dot1, run.dot2) {
        (Some(d1), _) if d1 < host_start => false,
        (None, _) => false,
        (Some(_), Some(d2)) if d2 >= host_start => run.tail_ok,
        _ => valid_domain(&s[host_start..trimmed]),
    };
    if !valid {
        return None;
    }
    let run_to = run.to;

    let cached = memo
        .token
        .as_ref()
        .is_some_and(|t| t.limit == limit && t.from <= i && i < t.to);
    if !cached {
        let mut to = i;
        for c in s[i..limit].chars() {
            if is_whitespace(c) || c == '<' || c == '`' {
                break;
            }
            to += c.len_utf8();
        }
        memo.token = Some(UrlToken {
            from: i,
            to,
            limit,
            soft_end: None,
        });
    }
    let token = memo.token.as_mut()?;

    if trimmed < run_to {
        // The run ends with `.` or `_`: the URL must end exactly at `trimmed`.
        let soft_end = *token.soft_end.get_or_insert_with(|| {
            let mut end = token.to;
            while end > token.from {
                match b[end - 1] {
                    c if is_trailing_punctuation(c) || c == b')' => end -= 1,
                    b';' => match entity_start(b, end - 1, token.from) {
                        Some(amp) => end = amp,
                        None => break,
                    },
                    _ => break,
                }
            }
            end
        });
        return (soft_end == trimmed).then_some(trimmed);
    }

    let mut end = token.to;
    let opens = s[i..end].bytes().filter(|c| *c == b'(').count();
    let mut closes = s[i..end].bytes().filter(|c| *c == b')').count();
    while end > i {
        match b[end - 1] {
            c if is_trailing_punctuation(c) => end -= 1,
            b')' => {
                if closes > opens {
                    end -= 1;
                    closes -= 1;
                } else {
                    break;
                }
            }
            b';' => match entity_start(b, end - 1, i) {
                Some(amp) => end = amp,
                None => break,
            },
            _ => break,
        }
        if end <= i {
            return None;
        }
    }
    let host_end = s[host_start.min(end)..end]
        .chars()
        .take_while(|c| is_host_char(*c))
        .map(char::len_utf8)
        .sum::<usize>();
    let host = &s[host_start.min(end)..host_start.min(end) + host_end];
    valid_domain(host).then_some(end)
}

/// A URL Postapad may open (outside the app window): `http://`, `https://` or `mailto:`, no
/// control characters.
#[must_use]
pub fn is_openable_url(url: &str) -> bool {
    let b = url.as_bytes();
    let scheme = (b.len() >= 8 && b[..8].eq_ignore_ascii_case(b"https://"))
        || (b.len() >= 7 && b[..7].eq_ignore_ascii_case(b"http://"))
        || (b.len() >= 7 && b[..7].eq_ignore_ascii_case(b"mailto:"));
    scheme
        && !url
            .chars()
            .any(|c| matches!(c, '\0'..='\u{1F}' | '\u{7F}'..='\u{9F}'))
}

/// Replaces each line break (CR LF, LF, CR, U+0085, U+2028, U+2029) by one space.
fn replace_line_breaks(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\r' => {
                if it.peek() == Some(&'\n') {
                    it.next();
                }
                out.push(' ');
            }
            '\n' | '\u{85}' | '\u{2028}' | '\u{2029}' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

/// Escapes text for use inside `[[...]]` (FORMAT.md 6.3.3). `target` decides which characters end
/// the part (the anchor also escapes `|` and `#`).
fn escape_link_part(s: &str, target: bool, table: bool) -> String {
    let flat = replace_line_breaks(s);
    let t = trim_whitespace(&flat);
    let mut out = String::with_capacity(t.len());
    for c in t.chars() {
        let special =
            matches!(c, '\\' | '[' | ']' | '`' | '<') || (target && matches!(c, '|' | '#'));
        if special {
            out.push('\\');
        }
        out.push(c);
        // GFM reads every `\|` of a table row as `|` before inline parsing, so each `|` gets one
        // more backslash.
        if table && c == '|' {
            out.insert(out.len() - 1, '\\');
        }
    }
    out
}

/// Options of [`format_note_link`].
#[derive(Debug, Clone, Copy, Default)]
pub struct FormatNoteLinkOptions<'a> {
    /// Display text; `None` or blank gives `[[ID]]`.
    pub text: Option<&'a str>,
    /// Heading anchor.
    pub anchor: Option<&'a str>,
    /// The link goes into a GFM table row: `|` is written `\|`.
    pub table: bool,
}

/// Writes an id link `[[ID#anchor|text]]` the way Postapad writes it (FORMAT.md 6.3.3). `None`
/// when `id` is not a ULID.
#[must_use]
pub fn format_note_link(id: &str, options: &FormatNoteLinkOptions<'_>) -> Option<String> {
    if !is_ulid(id) {
        return None;
    }
    let anchor = options
        .anchor
        .map_or(String::new(), |a| escape_link_part(a, true, options.table));
    let text = options
        .text
        .map_or(String::new(), |t| escape_link_part(t, false, options.table));
    let sep = if options.table { "\\|" } else { "|" };
    let mut out = format!("[[{}", id.to_ascii_uppercase());
    if !anchor.is_empty() {
        out.push('#');
        out.push_str(&anchor);
    }
    if !text.is_empty() {
        out.push_str(sep);
        out.push_str(&text);
    }
    out.push_str("]]");
    Some(out)
}

/// Writes a quote of a note (FORMAT.md 6.3.2): `> [[ID|title]]`, then each line of `quoted` as
/// `> line` (`>` for an empty line), each followed by `line_ending`. `None` when `id` is not a
/// ULID.
#[must_use]
pub fn format_quote(
    id: &str,
    title: Option<&str>,
    quoted: &str,
    line_ending: &str,
) -> Option<String> {
    let link = format_note_link(
        id,
        &FormatNoteLinkOptions {
            text: title,
            ..FormatNoteLinkOptions::default()
        },
    )?;
    let mut out = format!("> {link}{line_ending}");
    if !quoted.is_empty() {
        let b = quoted.as_bytes();
        let mut start = 0;
        let mut i = 0;
        let mut push = |line: &str| {
            if line.is_empty() {
                out.push('>');
            } else {
                out.push_str("> ");
                out.push_str(line);
            }
            out.push_str(line_ending);
        };
        while i < b.len() {
            match b[i] {
                b'\n' => {
                    push(&quoted[start..i]);
                    start = i + 1;
                }
                b'\r' => {
                    push(&quoted[start..i]);
                    if b.get(i + 1) == Some(&b'\n') {
                        i += 1;
                    }
                    start = i + 1;
                }
                _ => {}
            }
            i += 1;
        }
        push(&quoted[start..]);
    }
    Some(out)
}

/// The attachment name of an embed's inside (the text between `![[` and `]]`, FORMAT.md 6.5):
/// escapes removed, trimmed; `None` when empty (then the text is not an embed). `|` and `#` are
/// part of the name.
#[must_use]
pub fn parse_embed_inside(inside: &str) -> Option<String> {
    let name = trim_whitespace(&unescape_markdown(inside)).to_string();
    (!name.is_empty()).then_some(name)
}

/// What the inside of `![[...]]` is: a note embed (FORMAT.md 6.6) or an attachment embed (6.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmbedInside {
    Note {
        /// Upper-case ULID.
        id: String,
        anchor: Option<String>,
        text: Option<String>,
    },
    Attachment(String),
}

/// Classifies the inside of an embed (FORMAT.md 6.5): read as the inside of a note link, a ULID
/// target makes a note embed; anything else is the name of an attachment. `None` when empty.
#[must_use]
pub fn parse_embed_kind(inside: &str) -> Option<EmbedInside> {
    if let Some(NoteLinkParts {
        target: NoteLinkTarget::Id(id),
        anchor,
        text,
    }) = parse_note_link_inside(inside)
    {
        return Some(EmbedInside::Note { id, anchor, text });
    }
    parse_embed_inside(inside).map(EmbedInside::Attachment)
}

/// Writes the embed of attachment `name` (FORMAT.md 6.5): `![[name]]` with `\`, `[`, `]`,
/// backtick and `<` escaped by a backslash, and the first `#` too when a ULID precedes it (so the
/// embed is not a note embed, 6.6). `None` when the name would not read back as itself:
/// empty, with whitespace at either end, or with a CR or LF.
#[must_use]
pub fn format_embed(name: &str) -> Option<String> {
    if name.is_empty() || trim_whitespace(name) != name || name.contains(['\r', '\n']) {
        return None;
    }
    // A ULID before the first `#` would read as a note embed: that `#` is escaped.
    let hash = name
        .find('#')
        .filter(|&h| is_ulid(trim_whitespace(&name[..h])));
    let mut out = String::with_capacity(name.len() + 7);
    out.push_str("![[");
    for (i, c) in name.char_indices() {
        if matches!(c, '\\' | '[' | ']' | '`' | '<') || hash == Some(i) {
            out.push('\\');
        }
        out.push(c);
    }
    out.push_str("]]");
    Some(out)
}
