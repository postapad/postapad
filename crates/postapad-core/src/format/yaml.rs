//! Minimal YAML 1.2 (core schema) reader for frontmatter, plus the string quoting rules of
//! FORMAT.md 3.4. Only what the note format needs; anything outside the subset is a parse
//! error, which makes the frontmatter invalid (3.2). Anchors, tags and aliases are accepted
//! but not interpreted.
//!
//! All structural characters are ASCII, so the reader works on byte positions of `&str`.

use std::cell::Cell;
use std::collections::HashSet;
use std::fmt::Write as _;

use super::lines::{has_js_line_terminator, is_whitespace};

/// Deepest nesting of collections inside a top-level value (3.2). Deeper YAML is outside the
/// subset: invalid frontmatter. Also bounds the recursion of this reader on untrusted text.
pub const MAX_YAML_DEPTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum YamlScalarStyle {
    Plain,
    Single,
    Double,
    Literal,
    Folded,
}

/// A parsed YAML value (structure only).
#[derive(Debug, Clone, PartialEq)]
pub enum YamlNode {
    /// `text` is the decoded scalar text; resolve plain scalars with `resolve_plain`.
    Scalar {
        style: YamlScalarStyle,
        text: String,
    },
    Seq(Vec<YamlNode>),
    /// Nested mappings list their keys only.
    Map(Vec<String>),
    /// A value with an anchor, tag or alias: valid YAML, type not interpreted.
    Opaque,
}

/// A scalar resolved with the YAML 1.2 core schema.
#[derive(Debug, Clone, PartialEq)]
pub enum YamlScalarValue {
    Null,
    Bool(bool),
    /// Integers are kept as `f64` like the TS reader (safe-integer checks apply).
    Int(f64),
    Float(f64),
    Str(String),
}

/// One top-level key of the frontmatter mapping with its line extent (3.4).
#[derive(Debug, Clone, PartialEq)]
pub struct YamlEntry {
    pub key: String,
    /// Key exactly as written (quotes included), without the `:`.
    pub key_raw: String,
    /// Text after the `:` on the key line (value and comment, without line ending).
    pub rest: String,
    /// Index of the key line in the YAML lines.
    pub line: usize,
    /// Number of lines of the extent: key line + its value lines.
    pub line_count: usize,
    /// Blank lines right after the extent that the value owns: YAML reads them as trailing line
    /// breaks of a keep-chomping block scalar (`|+`, `>+`) that ends the value, at any depth. They
    /// stay outside the extent (3.4), so an edit that moved them would change the value.
    pub trailing_blank: usize,
    pub value: YamlNode,
}

#[derive(Debug, Clone, PartialEq)]
pub enum YamlDocument {
    Ok(Vec<YamlEntry>),
    Err(String),
}

#[derive(Debug)]
struct YamlError(&'static str);

type R<T> = Result<T, YamlError>;

fn fail<T>(msg: &'static str) -> R<T> {
    Err(YamlError(msg))
}

thread_local! {
    /// Whether the value parsed last ends in a keep-chomping block scalar. Every `parse_value`
    /// resets it and `parse_block_scalar` sets it, so after parsing a value it describes that
    /// value's last node.
    static ENDS_IN_KEEP: Cell<bool> = const { Cell::new(false) };
}

/// Nesting level of a collection inside `depth` enclosing ones, or an error past the limit.
fn nested(depth: usize) -> R<usize> {
    if depth >= MAX_YAML_DEPTH {
        return fail("nesting too deep");
    }
    Ok(depth + 1)
}

fn at(s: &str, i: usize) -> Option<u8> {
    s.as_bytes().get(i).copied()
}

fn is_ws(c: Option<u8>) -> bool {
    matches!(c, Some(b' ' | b'\t'))
}

fn all(s: &str, f: impl Fn(u8) -> bool) -> bool {
    s.bytes().all(f)
}

fn is_blank(s: &str) -> bool {
    all(s, |c| c == b' ' || c == b'\t')
}

/// `s` without trailing spaces and tabs (and line feeds when `lf`).
fn trim_end_spaces(s: &str, lf: bool) -> &str {
    s.trim_end_matches(|c| c == ' ' || c == '\t' || (lf && c == '\n'))
}

fn trim_start_ws(s: &str) -> &str {
    s.trim_start_matches([' ', '\t'])
}

// ---------------------------------------------------------------------------
// Scalar resolution (YAML 1.2 core schema) and YAML 1.1 look-alikes

fn strip_sign(s: &str) -> &str {
    s.strip_prefix(['-', '+']).unwrap_or(s)
}

fn is_float_core(text: &str) -> bool {
    let s = strip_sign(text).as_bytes();
    let mut i = 0;
    let digits = |i: &mut usize| {
        let st = *i;
        while s.get(*i).is_some_and(u8::is_ascii_digit) {
            *i += 1;
        }
        *i - st
    };
    if s.first() == Some(&b'.') {
        i = 1;
        if digits(&mut i) == 0 {
            return false;
        }
    } else {
        if digits(&mut i) == 0 {
            return false;
        }
        if s.get(i) == Some(&b'.') {
            i += 1;
            digits(&mut i);
        }
    }
    if matches!(s.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(s.get(i), Some(b'-' | b'+')) {
            i += 1;
        }
        if digits(&mut i) == 0 {
            return false;
        }
    }
    i == s.len()
}

/// Resolves a plain scalar with the YAML 1.2 core schema (3.2).
#[must_use]
pub fn resolve_plain(text: &str) -> YamlScalarValue {
    use YamlScalarValue as V;
    if matches!(text, "" | "~" | "null" | "Null" | "NULL") {
        return V::Null;
    }
    if matches!(text, "true" | "True" | "TRUE" | "false" | "False" | "FALSE") {
        return V::Bool(text.starts_with(['t', 'T']));
    }
    let unsigned = strip_sign(text);
    if !unsigned.is_empty() && all(unsigned, |c| c.is_ascii_digit()) {
        return V::Int(text.parse::<f64>().unwrap_or(f64::NAN));
    }
    let radix = |digits: &str, r: u32| {
        digits.chars().fold(0.0f64, |acc, c| {
            acc * f64::from(r) + f64::from(c.to_digit(r).unwrap_or(0))
        })
    };
    if let Some(d) = text.strip_prefix("0o")
        && !d.is_empty()
        && all(d, |c| (b'0'..=b'7').contains(&c))
    {
        return V::Int(radix(d, 8));
    }
    if let Some(d) = text.strip_prefix("0x")
        && !d.is_empty()
        && all(d, |c| c.is_ascii_hexdigit())
    {
        return V::Int(radix(d, 16));
    }
    if is_float_core(text) {
        return V::Float(text.parse::<f64>().unwrap_or(f64::NAN));
    }
    if matches!(unsigned, ".inf" | ".Inf" | ".INF") {
        return V::Float(if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    if matches!(text, ".nan" | ".NaN" | ".NAN") {
        return V::Float(f64::NAN);
    }
    V::Str(text.to_string())
}

/// Resolves a scalar node; quoted and block scalars are always strings.
#[must_use]
pub fn resolve_scalar(node: &YamlNode) -> Option<YamlScalarValue> {
    match node {
        YamlNode::Scalar { style, text } => Some(if *style == YamlScalarStyle::Plain {
            resolve_plain(text)
        } else {
            YamlScalarValue::Str(text.clone())
        }),
        _ => None,
    }
}

/// `(:[0-5]?[0-9])+` sexagesimal tail; `rest` starts at the first `:`.
fn sexagesimal_groups(rest: &str) -> bool {
    let Some(tail) = rest.strip_prefix(':') else {
        return false;
    };
    tail.split(':').all(|g| {
        let b = g.as_bytes();
        match b.len() {
            1 => b[0].is_ascii_digit(),
            2 => (b'0'..=b'5').contains(&b[0]) && b[1].is_ascii_digit(),
            _ => false,
        }
    })
}

fn digit_or_us(c: u8) -> bool {
    c.is_ascii_digit() || c == b'_'
}

fn y11_int(text: &str) -> bool {
    let s = strip_sign(text);
    let b = s.as_bytes();
    if b.is_empty() {
        return false;
    }
    if s == "0" {
        return true;
    }
    if let Some(d) = s.strip_prefix("0b")
        && !d.is_empty()
        && all(d, |c| matches!(c, b'0' | b'1' | b'_'))
    {
        return true;
    }
    if let Some(d) = s.strip_prefix("0x")
        && !d.is_empty()
        && all(d, |c| c.is_ascii_hexdigit() || c == b'_')
    {
        return true;
    }
    if b[0] == b'0' && b.len() > 1 && all(&s[1..], |c| matches!(c, b'0'..=b'7' | b'_')) {
        return true;
    }
    if (b'1'..=b'9').contains(&b[0]) {
        if all(&s[1..], digit_or_us) {
            return true;
        }
        if let Some(colon) = s.find(':')
            && all(&s[1..colon], digit_or_us)
            && sexagesimal_groups(&s[colon..])
        {
            return true;
        }
    }
    false
}

fn y11_float(text: &str) -> bool {
    let s = strip_sign(text);
    if let Some(dot) = s.find('.') {
        let head = &s[..dot];
        let after = &s[dot + 1..];
        // [-+]? ([0-9][0-9_]*)? "." [0-9.]* ([eE][-+][0-9]+)?
        let head_ok = head.is_empty()
            || (head.as_bytes()[0].is_ascii_digit() && all(&head[1..], digit_or_us));
        if head_ok {
            let run = after
                .bytes()
                .position(|c| !(c.is_ascii_digit() || c == b'.'))
                .unwrap_or(after.len());
            let tail = &after.as_bytes()[run..];
            if tail.is_empty()
                || (matches!(tail[0], b'e' | b'E')
                    && matches!(tail.get(1), Some(b'-' | b'+'))
                    && tail.len() > 2
                    && tail[2..].iter().all(u8::is_ascii_digit))
            {
                return true;
            }
        }
        // [-+]? [0-9][0-9_]* (:[0-5]?[0-9])+ "." [0-9_]*
        if let Some(colon) = head.find(':') {
            let first = &head[..colon];
            if !first.is_empty()
                && first.as_bytes()[0].is_ascii_digit()
                && all(&first[1..], digit_or_us)
                && sexagesimal_groups(&head[colon..])
                && all(after, digit_or_us)
            {
                return true;
            }
        }
    }
    matches!(s, ".inf" | ".Inf" | ".INF") || matches!(text, ".nan" | ".NaN" | ".NAN")
}

fn y11_timestamp(text: &str) -> bool {
    let b = text.as_bytes();
    let mut i = 0;
    let num = |i: &mut usize, min: usize, max: usize| -> bool {
        let st = *i;
        while *i - st < max && b.get(*i).is_some_and(u8::is_ascii_digit) {
            *i += 1;
        }
        *i - st >= min
    };
    let lit = |i: &mut usize, c: u8| -> bool {
        if b.get(*i) == Some(&c) {
            *i += 1;
            true
        } else {
            false
        }
    };
    if !(num(&mut i, 4, 4)
        && lit(&mut i, b'-')
        && num(&mut i, 1, 2)
        && lit(&mut i, b'-')
        && num(&mut i, 1, 2))
    {
        return false;
    }
    if i == b.len() {
        return true;
    }
    if matches!(b[i], b'T' | b't') {
        i += 1;
    } else if matches!(b[i], b' ' | b'\t') {
        while matches!(b.get(i), Some(b' ' | b'\t')) {
            i += 1;
        }
    } else {
        return false;
    }
    if !(num(&mut i, 1, 2)
        && lit(&mut i, b':')
        && num(&mut i, 2, 2)
        && lit(&mut i, b':')
        && num(&mut i, 2, 2))
    {
        return false;
    }
    if lit(&mut i, b'.') {
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    if i == b.len() {
        return true;
    }
    while matches!(b.get(i), Some(b' ' | b'\t')) {
        i += 1;
    }
    if lit(&mut i, b'Z') {
        return i == b.len();
    }
    if matches!(b.get(i), Some(b'-' | b'+')) {
        i += 1;
        if !num(&mut i, 1, 2) {
            return false;
        }
        if b.get(i) == Some(&b':') {
            i += 1;
            if !num(&mut i, 2, 2) {
                return false;
            }
        }
        return i == b.len();
    }
    false
}

/// True when a plain scalar would read as something other than a string in YAML 1.1.
fn is_yaml11_non_string(text: &str) -> bool {
    matches!(
        text,
        "y" | "Y"
            | "yes"
            | "Yes"
            | "YES"
            | "n"
            | "N"
            | "no"
            | "No"
            | "NO"
            | "true"
            | "True"
            | "TRUE"
            | "false"
            | "False"
            | "FALSE"
            | "on"
            | "On"
            | "ON"
            | "off"
            | "Off"
            | "OFF"
            | "~"
            | "null"
            | "Null"
            | "NULL"
            | "<<"
            | "="
    ) || y11_int(text)
        || y11_float(text)
        || y11_timestamp(text)
}

// ---------------------------------------------------------------------------
// String writing (3.4)

fn is_escaped_char(c: char) -> bool {
    matches!(
        c,
        '\u{0}'..='\u{1F}'
            | '\u{7F}'..='\u{9F}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{FEFF}'
            | '\u{FFFE}'
            | '\u{FFFF}'
    )
}

/// Whether `value` must be double-quoted (3.4). `flow` adds the rule for items of a flow
/// sequence (topics).
#[must_use]
pub fn needs_quoting(value: &str, flow: bool) -> bool {
    let (Some(first), Some(last)) = (value.chars().next(), value.chars().next_back()) else {
        return true;
    };
    if is_whitespace(first) || is_whitespace(last) {
        return true;
    }
    if value.chars().any(is_escaped_char) {
        return true;
    }
    if "-?:,[]{}#&*!|>'\"%@`".contains(first) {
        return true;
    }
    if value.contains(": ") || value.contains(" #") || value.ends_with(':') {
        return true;
    }
    if !matches!(resolve_plain(value), YamlScalarValue::Str(_)) || is_yaml11_non_string(value) {
        return true;
    }
    flow && value.contains([',', '[', ']', '{', '}'])
}

/// Double-quoted YAML string (3.4): JSON string escaping plus lower-case `\u` escapes for DEL,
/// C1 controls, U+2028, U+2029, U+FEFF, U+FFFE and U+FFFF.
#[must_use]
pub fn quote_yaml_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\u{c}' => out.push_str("\\f"),
            '\r' => out.push_str("\\r"),
            c if is_escaped_char(c) => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Writes a string as a plain scalar when unambiguous, else double-quoted (3.4).
#[must_use]
pub fn format_yaml_string(value: &str, flow: bool) -> String {
    if needs_quoting(value, flow) {
        quote_yaml_string(value)
    } else {
        value.to_string()
    }
}

// ---------------------------------------------------------------------------
// Lines

#[derive(PartialEq, Eq)]
enum LineKind {
    Blank,
    Comment,
    Content,
}

struct Classified<'a> {
    kind: LineKind,
    indent: usize,
    content: &'a str,
}

fn classify(raw: &str) -> R<Classified<'_>> {
    let indent = raw.bytes().take_while(|c| *c == b' ').count();
    let rest = &raw[indent..];
    let trimmed = trim_start_ws(rest);
    if trimmed.is_empty() {
        return Ok(Classified {
            kind: LineKind::Blank,
            indent,
            content: "",
        });
    }
    if trimmed.starts_with('#') {
        return Ok(Classified {
            kind: LineKind::Comment,
            indent,
            content: trimmed,
        });
    }
    if rest.starts_with('\t') {
        return fail("tab used for indentation");
    }
    Ok(Classified {
        kind: LineKind::Content,
        indent,
        content: rest,
    })
}

fn is_seq_item(content: &str) -> bool {
    content == "-" || content.starts_with("- ") || content.starts_with("-\t")
}

// ---------------------------------------------------------------------------
// Quoted scalars

fn next_char(s: &str, i: usize) -> char {
    s[i..].chars().next().unwrap_or('\u{FFFD}')
}

fn simple_escape(e: u8) -> Option<char> {
    Some(match e {
        b'0' => '\0',
        b'a' => '\u{7}',
        b'b' => '\u{8}',
        b't' | b'\t' => '\t',
        b'n' => '\n',
        b'v' => '\u{b}',
        b'f' => '\u{c}',
        b'r' => '\r',
        b'e' => '\u{1b}',
        b' ' => ' ',
        b'"' => '"',
        b'/' => '/',
        b'\\' => '\\',
        b'N' => '\u{85}',
        b'_' => '\u{a0}',
        b'L' => '\u{2028}',
        b'P' => '\u{2029}',
        _ => return None,
    })
}

/// A `\uXXXX` or `\UXXXXXXXX` escape at `i` that is a low surrogate: its value and end.
fn low_surrogate_escape(s: &str, i: usize) -> Option<(u32, usize)> {
    if at(s, i) != Some(b'\\') {
        return None;
    }
    let len = match at(s, i + 1) {
        Some(b'u') => 4,
        Some(b'U') => 8,
        _ => return None,
    };
    let hex = s.get(i + 2..i + 2 + len)?;
    if !all(hex, |c| c.is_ascii_hexdigit()) {
        return None;
    }
    let v = u32::from_str_radix(hex, 16).ok()?;
    (0xdc00..0xe000).contains(&v).then_some((v, i + 2 + len))
}

/// Reads a double-quoted scalar starting at `pos` (the opening quote).
fn read_double_quoted(s: &str, pos: usize) -> R<(String, usize)> {
    let mut out = String::new();
    let mut i = pos + 1;
    while i < s.len() {
        let c = s.as_bytes()[i];
        if c == b'"' {
            return Ok((out, i + 1));
        }
        if c == b'\\' {
            let e = at(s, i + 1);
            if e == Some(b'\n') {
                i += 2;
                while is_ws(at(s, i)) {
                    i += 1;
                }
                continue;
            }
            if let Some(ch) = e.and_then(simple_escape) {
                out.push(ch);
                i += 2;
                continue;
            }
            let len = match e {
                Some(b'x') => 2,
                Some(b'u') => 4,
                Some(b'U') => 8,
                _ => return fail("unknown escape in double-quoted scalar"),
            };
            let hex = s.get(i + 2..i + 2 + len).unwrap_or("");
            if hex.len() != len || !all(hex, |c| c.is_ascii_hexdigit()) {
                return fail("bad escape in double-quoted scalar");
            }
            let cp = u32::from_str_radix(hex, 16).unwrap_or(u32::MAX);
            if cp > 0x0010_ffff {
                return fail("bad code point in double-quoted scalar");
            }
            i += 2 + len;
            // A high surrogate escape directly followed by a low one is one character (as JSON
            // writes it); any other surrogate escape is U+FFFD (3.4), as in the TS twin.
            if (0xd800..0xdc00).contains(&cp)
                && let Some((low, end)) = low_surrogate_escape(s, i)
            {
                let joined = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
                out.push(char::from_u32(joined).unwrap_or('\u{FFFD}'));
                i = end;
                continue;
            }
            out.push(char::from_u32(cp).unwrap_or('\u{FFFD}'));
            continue;
        }
        if c == b'\n' {
            i = fold_line_break(s, i, &mut out);
            continue;
        }
        let ch = next_char(s, i);
        out.push(ch);
        i += ch.len_utf8();
    }
    fail("unclosed double-quoted scalar")
}

/// Reads a single-quoted scalar starting at `pos` (the opening quote).
fn read_single_quoted(s: &str, pos: usize) -> R<(String, usize)> {
    let mut out = String::new();
    let mut i = pos + 1;
    while i < s.len() {
        let c = s.as_bytes()[i];
        if c == b'\'' {
            if at(s, i + 1) == Some(b'\'') {
                out.push('\'');
                i += 2;
                continue;
            }
            return Ok((out, i + 1));
        }
        if c == b'\n' {
            i = fold_line_break(s, i, &mut out);
            continue;
        }
        let ch = next_char(s, i);
        out.push(ch);
        i += ch.len_utf8();
    }
    fail("unclosed single-quoted scalar")
}

/// Line folding inside a flow scalar: one break becomes a space, n empty lines n breaks.
fn fold_line_break(s: &str, mut i: usize, out: &mut String) -> usize {
    let trimmed = trim_end_spaces(out, false).len();
    out.truncate(trimmed);
    i += 1;
    while is_ws(at(s, i)) {
        i += 1;
    }
    let mut empties = 0;
    while at(s, i) == Some(b'\n') {
        empties += 1;
        i += 1;
        while is_ws(at(s, i)) {
            i += 1;
        }
    }
    if empties > 0 {
        out.push_str(&"\n".repeat(empties));
    } else {
        out.push(' ');
    }
    i
}

/// After a flow value: only whitespace and comments may follow.
fn check_trailing(s: &str, end: usize) -> R<()> {
    let mut parts = s[end..].split('\n');
    let first = parts.next().unwrap_or("");
    let first_ok = is_blank(first)
        || (first.starts_with([' ', '\t']) && trim_start_ws(first).starts_with('#'));
    if !first_ok {
        return fail("text after value");
    }
    for p in parts {
        let t = trim_start_ws(p);
        let ok = t.is_empty() || (t.starts_with('#') && !has_js_line_terminator(t));
        if !ok {
            return fail("text after value");
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Flow collections

const FLOW_DELIMS: &[u8] = b" \t\n,[]{}";

struct FlowReader<'a> {
    s: &'a str,
    i: usize,
    /// Collections enclosing the current position.
    depth: usize,
}

impl FlowReader<'_> {
    fn skip(&mut self) {
        loop {
            match at(self.s, self.i) {
                Some(b' ' | b'\t' | b'\n') => self.i += 1,
                Some(b'#')
                    if self.i == 0
                        || matches!(at(self.s, self.i - 1), Some(b' ' | b'\t' | b'\n')) =>
                {
                    while self.i < self.s.len() && at(self.s, self.i) != Some(b'\n') {
                        self.i += 1;
                    }
                }
                _ => return,
            }
        }
    }

    fn node(&mut self) -> R<YamlNode> {
        self.skip();
        let s = self.s;
        match at(s, self.i) {
            Some(b'[') => self.seq(),
            Some(b'{') => self.map(),
            Some(b'"') => {
                let (text, end) = read_double_quoted(s, self.i)?;
                self.i = end;
                Ok(YamlNode::Scalar {
                    style: YamlScalarStyle::Double,
                    text,
                })
            }
            Some(b'\'') => {
                let (text, end) = read_single_quoted(s, self.i)?;
                self.i = end;
                Ok(YamlNode::Scalar {
                    style: YamlScalarStyle::Single,
                    text,
                })
            }
            Some(b'&' | b'!' | b'*') => {
                // Properties (anchor, tag) before a node, or an alias. Read in a loop: a run of
                // properties must not recurse once per property.
                loop {
                    let c = at(s, self.i);
                    while self.i < s.len() && !FLOW_DELIMS.contains(&s.as_bytes()[self.i]) {
                        self.i += 1;
                    }
                    if c == Some(b'*') {
                        return Ok(YamlNode::Opaque);
                    }
                    self.skip();
                    match at(s, self.i) {
                        Some(b',' | b']' | b'}') | None => return Ok(YamlNode::Opaque),
                        Some(b'&' | b'!' | b'*') => {}
                        Some(_) => {
                            self.node()?;
                            return Ok(YamlNode::Opaque);
                        }
                    }
                }
            }
            _ => self.plain(),
        }
    }

    fn plain(&mut self) -> R<YamlNode> {
        let s = self.s;
        match at(s, self.i) {
            None => return fail("unexpected character in flow"),
            Some(c) if b",[]{}#|>'\"%@`".contains(&c) => {
                return fail("unexpected character in flow");
            }
            Some(b'-' | b'?' | b':')
                if FLOW_DELIMS.contains(&at(s, self.i + 1).unwrap_or(b' ')) =>
            {
                return fail("unexpected indicator in flow");
            }
            _ => {}
        }
        let mut out = String::new();
        while let Some(ch) = at(s, self.i) {
            if matches!(ch, b',' | b'[' | b']' | b'{' | b'}') {
                break;
            }
            if ch == b':' && FLOW_DELIMS.contains(&at(s, self.i + 1).unwrap_or(b' ')) {
                break;
            }
            let prev = self.i.checked_sub(1).and_then(|p| at(s, p)).unwrap_or(b' ');
            if ch == b'#' && matches!(prev, b' ' | b'\t' | b'\n') {
                break;
            }
            if ch == b'\n' {
                let t = trim_end_spaces(&out, false).len();
                out.truncate(t);
                self.i += 1;
                let mut empties = 0;
                loop {
                    while is_ws(at(s, self.i)) {
                        self.i += 1;
                    }
                    if at(s, self.i) != Some(b'\n') {
                        break;
                    }
                    empties += 1;
                    self.i += 1;
                }
                if at(s, self.i) == Some(b'#') {
                    break;
                }
                if empties > 0 {
                    out.push_str(&"\n".repeat(empties));
                } else {
                    out.push(' ');
                }
                continue;
            }
            let chr = next_char(s, self.i);
            out.push(chr);
            self.i += chr.len_utf8();
        }
        Ok(YamlNode::Scalar {
            style: YamlScalarStyle::Plain,
            text: trim_end_spaces(&out, true).to_string(),
        })
    }

    fn seq(&mut self) -> R<YamlNode> {
        let outer = self.depth;
        self.depth = nested(outer)?;
        let node = self.seq_items();
        self.depth = outer;
        node
    }

    fn seq_items(&mut self) -> R<YamlNode> {
        self.i += 1;
        let mut items = Vec::new();
        loop {
            self.skip();
            if at(self.s, self.i) == Some(b']') {
                self.i += 1;
                return Ok(YamlNode::Seq(items));
            }
            let mut item = self.node()?;
            self.skip();
            if at(self.s, self.i) == Some(b':') {
                // Single-pair mapping inside a sequence: `[a: b]`.
                self.i += 1;
                self.skip();
                if !matches!(at(self.s, self.i), Some(b',' | b']')) {
                    self.node()?;
                }
                item = YamlNode::Map(Vec::new());
                self.skip();
            }
            items.push(item);
            match at(self.s, self.i) {
                Some(b',') => self.i += 1,
                Some(b']') => {
                    self.i += 1;
                    return Ok(YamlNode::Seq(items));
                }
                _ => return fail("expected , or ] in flow sequence"),
            }
        }
    }

    fn map(&mut self) -> R<YamlNode> {
        let outer = self.depth;
        self.depth = nested(outer)?;
        let node = self.map_items();
        self.depth = outer;
        node
    }

    fn map_items(&mut self) -> R<YamlNode> {
        self.i += 1;
        let mut keys: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        loop {
            self.skip();
            if at(self.s, self.i) == Some(b'}') {
                self.i += 1;
                return Ok(YamlNode::Map(keys));
            }
            let key = self.node()?;
            let key_text = match &key {
                YamlNode::Scalar { text, .. } => text.clone(),
                _ => format!("\u{0}{}", keys.len()),
            };
            if !seen.insert(key_text.clone()) {
                return fail("duplicate key");
            }
            keys.push(key_text);
            self.skip();
            if at(self.s, self.i) == Some(b':') {
                self.i += 1;
                self.skip();
                if !matches!(at(self.s, self.i), Some(b',' | b'}')) {
                    self.node()?;
                }
                self.skip();
            }
            match at(self.s, self.i) {
                Some(b',') => self.i += 1,
                Some(b'}') => {
                    self.i += 1;
                    return Ok(YamlNode::Map(keys));
                }
                _ => return fail("expected , or } in flow mapping"),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Block structure

struct KeyLine {
    key: String,
    key_raw: String,
    /// Text after the `:`.
    rest: String,
}

/// Parses `key: ...` at the start of `content` (no indentation), or `None`.
fn parse_key_line(content: &str) -> Option<KeyLine> {
    let c0 = *content.as_bytes().first()?;
    let key;
    let key_raw;
    let i;
    if c0 == b'"' || c0 == b'\'' {
        let (text, end) = if c0 == b'"' {
            read_double_quoted(content, 0).ok()?
        } else {
            read_single_quoted(content, 0).ok()?
        };
        key = text;
        key_raw = content[..end].to_string();
        let mut p = end;
        while is_ws(at(content, p)) {
            p += 1;
        }
        if at(content, p) != Some(b':') {
            return None;
        }
        i = p;
    } else {
        if b",[]{}#&*!|>%@`".contains(&c0) {
            return None;
        }
        if matches!(c0, b'-' | b'?' | b':') && (content.len() == 1 || is_ws(at(content, 1))) {
            return None;
        }
        let b = content.as_bytes();
        let mut found = None;
        for j in 0..b.len() {
            let ch = b[j];
            if ch == b'#' && j > 0 && is_ws(Some(b[j - 1])) {
                return None;
            }
            if ch == b':' && (j + 1 == b.len() || is_ws(Some(b[j + 1]))) {
                found = Some(j);
                break;
            }
        }
        let p = found?;
        if p == 0 {
            return None;
        }
        key_raw = trim_end_spaces(&content[..p], false).to_string();
        key = key_raw.clone();
        i = p;
    }
    if at(content, i + 1).is_some() && !is_ws(at(content, i + 1)) {
        return None;
    }
    Some(KeyLine {
        key,
        key_raw,
        rest: content[i + 1..].to_string(),
    })
}

fn indent_of(raw: &str) -> usize {
    raw.bytes().take_while(|c| *c == b' ').count()
}

/// Fails unless every non-blank line of `lines` is indented more than `parent_indent`.
fn require_deeper(lines: &[String], parent_indent: usize) -> R<()> {
    for raw in lines {
        if is_blank(raw) {
            continue;
        }
        if indent_of(raw) <= parent_indent {
            return fail("line not indented enough");
        }
    }
    Ok(())
}

/// Parses the value of a mapping entry or sequence item: `inline` is the text after `key:` /
/// `-` on the same line, `cont` the raw lines that belong to the value. `depth` is the number
/// of collections enclosing the value (the top-level mapping not counted).
fn parse_value(inline: &str, cont: &[String], parent_indent: usize, depth: usize) -> R<YamlNode> {
    ENDS_IN_KEEP.set(false);
    let s = trim_start_ws(inline);
    if s.is_empty() || s.starts_with('#') {
        if !s.is_empty() && inline.len() == s.len() {
            return fail("comment without preceding space");
        }
        return parse_block_node(cont, parent_indent, depth);
    }
    let c = s.as_bytes()[0];
    if c == b'|' || c == b'>' {
        return parse_block_scalar(s, cont, parent_indent);
    }
    if matches!(c, b'&' | b'!' | b'*') {
        return Ok(YamlNode::Opaque);
    }
    if matches!(c, b'"' | b'\'' | b'[' | b'{') {
        let mut joined = String::from(s);
        for l in cont {
            joined.push('\n');
            joined.push_str(l);
        }
        // Lines the value spans must be indented; lines after it may only be comments.
        let spanned = |end: usize| -> R<()> {
            let mut start = s.len() + 1;
            let mut n = 0;
            while n < cont.len() && start < end {
                start += cont[n].len() + 1;
                n += 1;
            }
            require_deeper(&cont[..n], parent_indent)
        };
        if c == b'"' || c == b'\'' {
            let (text, end) = if c == b'"' {
                read_double_quoted(&joined, 0)?
            } else {
                read_single_quoted(&joined, 0)?
            };
            spanned(end)?;
            check_trailing(&joined, end)?;
            let style = if c == b'"' {
                YamlScalarStyle::Double
            } else {
                YamlScalarStyle::Single
            };
            return Ok(YamlNode::Scalar { style, text });
        }
        let mut reader = FlowReader {
            s: &joined,
            i: 0,
            depth,
        };
        let node = reader.node()?;
        spanned(reader.i)?;
        check_trailing(&joined, reader.i)?;
        return Ok(node);
    }
    parse_plain(s, cont, parent_indent)
}

/// Index of the whitespace character that starts the first `[ \t]#` in `line`.
fn comment_start(line: &str) -> Option<usize> {
    let b = line.as_bytes();
    (1..b.len())
        .find(|&i| b[i] == b'#' && matches!(b[i - 1], b' ' | b'\t'))
        .map(|i| i - 1)
}

/// One line of a plain scalar: its text without a trailing comment, and whether a comment ended it.
fn plain_line(line: &str) -> R<(String, bool)> {
    let m = comment_start(line);
    let text = trim_end_spaces(m.map_or(line, |i| &line[..i]), false);
    if text.contains(": ") || text.contains(":\t") || text.ends_with(':') {
        return fail("mapping inside a plain scalar");
    }
    Ok((text.to_string(), m.is_some()))
}

fn parse_plain(first: &str, cont: &[String], parent_indent: usize) -> R<YamlNode> {
    let c = first.as_bytes()[0];
    if b",[]{}#|>'\"%@`".contains(&c) {
        return fail("plain scalar starts with an indicator");
    }
    if matches!(c, b'-' | b'?' | b':') && (first.len() == 1 || is_ws(at(first, 1))) {
        return fail("unexpected indicator");
    }
    let (mut out, mut ended) = plain_line(first)?;
    let mut empties = 0;
    for raw in cont {
        if is_blank(raw) {
            empties += 1;
            continue;
        }
        let n = indent_of(raw);
        let t = trim_start_ws(raw);
        if t.starts_with('#') {
            ended = true;
            empties = 0;
            continue;
        }
        if n <= parent_indent || ended {
            return fail("unexpected text after plain scalar");
        }
        let (part, e) = plain_line(t)?;
        if e {
            ended = true;
        }
        if empties > 0 {
            out.push_str(&"\n".repeat(empties));
        } else {
            out.push(' ');
        }
        out.push_str(&part);
        empties = 0;
    }
    Ok(YamlNode::Scalar {
        style: YamlScalarStyle::Plain,
        text: out,
    })
}

fn parse_block_scalar(header: &str, cont: &[String], parent_indent: usize) -> R<YamlNode> {
    // ^([|>])([1-9])?([+-])?([1-9])?(?:[ \t]+#.*)?[ \t]*$
    let hb = header.as_bytes();
    let mut i = 1;
    let digit = |i: usize| hb.get(i).filter(|c| (b'1'..=b'9').contains(c)).copied();
    let d1 = digit(i);
    if d1.is_some() {
        i += 1;
    }
    let chomp = hb.get(i).filter(|c| matches!(c, b'+' | b'-')).copied();
    if chomp.is_some() {
        i += 1;
    }
    let d2 = digit(i);
    if d2.is_some() {
        i += 1;
    }
    let tail = &header[i..];
    let t = trim_start_ws(tail);
    let tail_ok =
        t.is_empty() || (tail.len() > t.len() && t.starts_with('#') && !has_js_line_terminator(t));
    if !tail_ok || (d1.is_some() && d2.is_some()) {
        return fail("bad block scalar header");
    }
    let folded = hb[0] == b'>';
    let explicit = d1.or(d2);
    let mut indent: Option<usize> = explicit.map(|d| parent_indent + usize::from(d - b'0'));
    if indent.is_none() {
        for raw in cont {
            if all(raw, |c| c == b' ') {
                continue;
            }
            indent = Some(indent_of(raw));
            break;
        }
        if indent.is_some_and(|n| n <= parent_indent) {
            return fail("block scalar not indented");
        }
    }
    let nl = |n: usize| "\n".repeat(n);
    let mut result = String::new();
    let mut empties = 0usize;
    let mut did_read = false;
    let mut more_indented = false;
    for raw in cont {
        let line: &str = match indent {
            Some(n) if raw.len() >= n && raw.as_bytes()[..n].iter().all(|c| *c == b' ') => {
                &raw[n..]
            }
            _ if all(raw, |c| c == b' ') => "",
            _ => return fail("block scalar line not indented enough"),
        };
        if line.is_empty() {
            empties += 1;
            continue;
        }
        if folded {
            if is_ws(line.as_bytes().first().copied()) {
                more_indented = true;
                result.push_str(&nl(if did_read { 1 + empties } else { empties }));
            } else if more_indented {
                more_indented = false;
                result.push_str(&nl(empties + 1));
            } else if empties == 0 {
                if did_read {
                    result.push(' ');
                }
            } else {
                result.push_str(&nl(empties));
            }
        } else {
            result.push_str(&nl(if did_read { 1 + empties } else { empties }));
        }
        result.push_str(line);
        did_read = true;
        empties = 0;
    }
    match chomp {
        Some(b'+') => result.push_str(&nl(if did_read { 1 + empties } else { empties })),
        None if did_read => result.push('\n'),
        _ => {}
    }
    ENDS_IN_KEEP.set(chomp == Some(b'+'));
    Ok(YamlNode::Scalar {
        style: if folded {
            YamlScalarStyle::Folded
        } else {
            YamlScalarStyle::Literal
        },
        text: result,
    })
}

/// A value written on the lines after `key:` / `-`.
fn parse_block_node(cont: &[String], parent_indent: usize, depth: usize) -> R<YamlNode> {
    let mut cls = Vec::with_capacity(cont.len());
    for l in cont {
        cls.push(classify(l)?);
    }
    let Some(idx) = cls.iter().position(|l| l.kind == LineKind::Content) else {
        return Ok(YamlNode::Scalar {
            style: YamlScalarStyle::Plain,
            text: String::new(),
        });
    };
    let first = &cls[idx];
    if first.indent < parent_indent {
        return fail("line not indented enough");
    }
    if is_seq_item(first.content) {
        return parse_block_seq(&cont[idx..], first.indent, nested(depth)?);
    }
    if first.indent == parent_indent {
        return fail("line not indented enough");
    }
    if parse_key_line(first.content).is_some() {
        return parse_block_map(&cont[idx..], first.indent, nested(depth)?);
    }
    parse_value(first.content, &cont[idx + 1..], parent_indent, depth)
}

/// A block sequence at nesting level `level`.
fn parse_block_seq(lines: &[String], indent: usize, level: usize) -> R<YamlNode> {
    let mut items: Vec<(String, Vec<String>)> = Vec::new();
    for raw in lines {
        let cl = classify(raw)?;
        if cl.kind == LineKind::Content && cl.indent <= indent {
            if cl.indent < indent || !is_seq_item(cl.content) {
                return fail("bad block sequence");
            }
            items.push((raw[indent + 1..].to_string(), Vec::new()));
        } else if let Some(last) = items.last_mut() {
            last.1.push(raw.clone());
        }
    }
    let mut nodes = Vec::new();
    for (inline, ls) in &items {
        nodes.push(parse_item(inline, ls, indent, level)?);
    }
    Ok(YamlNode::Seq(nodes))
}

/// An item of a block sequence; `depth` counts the collections enclosing it.
fn parse_item(inline: &str, lines: &[String], indent: usize, depth: usize) -> R<YamlNode> {
    let s = trim_start_ws(inline);
    if s.is_empty() || s.starts_with('#') {
        return parse_value(inline, lines, indent, depth);
    }
    // Column of the item content (a tab after `-` counts as one column).
    let col = indent + 1 + (inline.len() - s.len());
    let mut synthetic = vec![format!("{}{}", " ".repeat(col), s)];
    synthetic.extend(lines.iter().cloned());
    if is_seq_item(s) {
        return parse_block_seq(&synthetic, col, nested(depth)?);
    }
    if parse_key_line(s).is_some() {
        return parse_block_map(&synthetic, col, nested(depth)?);
    }
    parse_value(s, lines, indent, depth)
}

/// A block mapping at nesting level `level`.
fn parse_block_map(lines: &[String], indent: usize, level: usize) -> R<YamlNode> {
    let mut entries: Vec<(KeyLine, Vec<String>)> = Vec::new();
    let mut keys: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in lines {
        let cl = classify(raw)?;
        if cl.kind == LineKind::Content && cl.indent <= indent {
            if cl.indent < indent {
                return fail("bad indentation in mapping");
            }
            if let Some(cur) = entries.last_mut()
                && is_seq_item(cl.content)
            {
                cur.1.push(raw.clone());
                continue;
            }
            let Some(kl) = parse_key_line(cl.content) else {
                return fail("expected a mapping key");
            };
            if !seen.insert(kl.key.clone()) {
                return fail("duplicate key");
            }
            keys.push(kl.key.clone());
            entries.push((kl, Vec::new()));
        } else if let Some(cur) = entries.last_mut() {
            cur.1.push(raw.clone());
        }
    }
    for (kl, ls) in &entries {
        parse_value(&kl.rest, ls, indent, level)?;
    }
    Ok(YamlNode::Map(keys))
}

// ---------------------------------------------------------------------------
// Document

fn is_blank_or_comment(s: &str) -> bool {
    let t = trim_start_ws(s);
    t.is_empty() || (t.starts_with('#') && !has_js_line_terminator(t))
}

/// Parses frontmatter YAML text given as lines (without line endings). Valid iff it is empty /
/// only comments, or a block mapping with unique keys (3.2). Extents follow 3.4: a key line
/// plus the following lines that are indented, blank or a block list item (`- x` in column 1),
/// up to the last such non-blank line; trailing blank and column-1 comment lines belong to no
/// key.
#[must_use]
pub fn parse_yaml_document(lines: &[String]) -> YamlDocument {
    match parse_yaml_document_inner(lines) {
        Ok(entries) => YamlDocument::Ok(entries),
        Err(e) => YamlDocument::Err(e.0.to_string()),
    }
}

fn parse_yaml_document_inner(lines: &[String]) -> R<Vec<YamlEntry>> {
    let mut entries = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut i = 0;
    while i < lines.len() {
        let t = &lines[i];
        let cl = classify(t)?;
        if cl.kind != LineKind::Content {
            i += 1;
            continue;
        }
        if cl.indent > 0 {
            return fail("indented top-level content is not supported");
        }
        if is_seq_item(t) {
            return fail("document is a sequence, not a mapping");
        }
        let Some(kl) = parse_key_line(t) else {
            return fail("document is not a mapping");
        };
        if !seen.insert(kl.key.clone()) {
            return fail("duplicate key");
        }
        let mut last = i;
        for (j, u) in lines.iter().enumerate().skip(i + 1) {
            if is_blank(u) || u.starts_with('#') {
                continue;
            }
            // "Starts with `-`" is read as a block list item (`-` + space/tab/end);
            // `-key: x` is a new top-level key.
            if u.starts_with([' ', '\t']) || is_seq_item(u) {
                last = j;
                continue;
            }
            break;
        }
        let mut value = parse_value(&kl.rest, &lines[i + 1..=last], 0, 0)?;
        let mut keep = ENDS_IN_KEEP.get();
        // Trailing comment-only lines belong to no key when the value reads the same without
        // them (they are content in a block scalar, so those keep them).
        let mut end = last;
        while end > i && is_blank_or_comment(&lines[end]) {
            end -= 1;
        }
        if end < last
            && let Ok(trimmed) = parse_value(&kl.rest, &lines[i + 1..=end], 0, 0)
            && trimmed == value
        {
            last = end;
            keep = ENDS_IN_KEEP.get();
        }
        // A keep-chomping block scalar (`|+`, `>+`) that ends the value, at any depth, also owns
        // the blank lines after its extent in its value (a scalar or sequence item shows them in
        // its text, a mapping in `trailing_blank`), not in its extent.
        let mut trailing_blank = 0;
        if keep {
            let mut k = last + 1;
            while k < lines.len() && is_blank(&lines[k]) {
                k += 1;
            }
            if k > last + 1
                && let Ok(v) = parse_value(&kl.rest, &lines[i + 1..k], 0, 0)
            {
                value = v;
                trailing_blank = k - last - 1;
            }
        }
        entries.push(YamlEntry {
            key: kl.key,
            key_raw: kl.key_raw,
            rest: kl.rest,
            line: i,
            line_count: last - i + 1,
            trailing_blank,
            value,
        });
        i = last + 1;
    }
    Ok(entries)
}

/// Start index in `rest` (the text after `key:`) of a trailing `# comment` including the
/// whitespace before it, or `None` (3.4). A quoted scalar ends at its closing quote (`''` and
/// backslash escapes do not close it); inside a flow collection a quote starts a scalar only at
/// the start of an item, key or value; in a plain scalar quotes are ordinary characters.
#[must_use]
pub fn trailing_comment_start(rest: &str) -> Option<usize> {
    let b = rest.as_bytes();
    let mut i = 0;
    while is_ws(b.get(i).copied()) {
        i += 1;
    }
    let flow = matches!(b.get(i), Some(b'[' | b'{'));
    let mut quote: Option<u8> = None;
    // Last character before `i` that is not whitespace (outside quotes); 0xFF for a non-ASCII one.
    let mut prev: Option<u8> = None;
    while i < b.len() {
        let c = b[i];
        match quote {
            Some(b'"') => {
                if c == b'\\' {
                    i += 1;
                } else if c == b'"' {
                    quote = None;
                    prev = Some(c);
                }
                i += 1;
                continue;
            }
            Some(_) => {
                if c == b'\'' && b.get(i + 1) == Some(&b'\'') {
                    i += 1;
                } else if c == b'\'' {
                    quote = None;
                    prev = Some(c);
                }
                i += 1;
                continue;
            }
            None => {}
        }
        if c == b'#' && i > 0 && is_ws(Some(b[i - 1])) {
            let mut s = i;
            while s > 0 && is_ws(Some(b[s - 1])) {
                s -= 1;
            }
            return Some(s);
        }
        if c == b'#' && i == 0 {
            return Some(0);
        }
        if (c == b'"' || c == b'\'')
            && (prev.is_none() || (flow && prev.is_some_and(|p| b"[{,:".contains(&p))))
        {
            quote = Some(c);
        }
        if !is_ws(Some(c)) {
            prev = Some(if c < 0x80 { c } else { 0xFF });
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surrogate_pair_escapes_join() {
        let (v, _) = read_double_quoted(r#""😀 x""#, 0).unwrap();
        assert_eq!(v, "\u{1F600} x");
        let (v, _) = read_double_quoted(r#""\U0000D83D\U0000DE00""#, 0).unwrap();
        assert_eq!(v, "\u{1F600}");
        let (v, _) = read_double_quoted(r#""\uD83D""#, 0).unwrap();
        assert_eq!(v, "\u{FFFD}");
        let (v, _) = read_double_quoted(r#""\ude00\ud83d x\ud83d\n""#, 0).unwrap();
        assert_eq!(v, "\u{FFFD}\u{FFFD} x\u{FFFD}\n");
    }

    #[test]
    fn core_schema() {
        assert_eq!(resolve_plain("true"), YamlScalarValue::Bool(true));
        assert_eq!(resolve_plain(""), YamlScalarValue::Null);
        assert_eq!(resolve_plain("0x1F"), YamlScalarValue::Int(31.0));
        assert_eq!(resolve_plain("1e3"), YamlScalarValue::Float(1000.0));
        assert_eq!(resolve_plain("1.5.2"), YamlScalarValue::Str("1.5.2".into()));
    }

    #[test]
    fn quoting() {
        assert_eq!(format_yaml_string("yes", false), "\"yes\"");
        assert_eq!(format_yaml_string("a: b", false), "\"a: b\"");
        assert_eq!(format_yaml_string("a,b", true), "\"a,b\"");
        assert_eq!(format_yaml_string("a,b", false), "a,b");
        assert_eq!(quote_yaml_string("\u{7f}\u{85}"), "\"\\u007f\\u0085\"");
        assert!(y11_timestamp("2001-12-14 21:59:43.10 -5"));
        assert!(y11_int("1:30"));
        assert!(y11_float("1:30.5"));
    }

    #[test]
    fn document() {
        let lines: Vec<String> = ["id: x", "topics:", "  - a", "  - b", "# c", "title: T"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        match parse_yaml_document(&lines) {
            YamlDocument::Ok(e) => {
                assert_eq!(e.len(), 3);
                assert_eq!(e[1].line_count, 3);
            }
            YamlDocument::Err(m) => panic!("{m}"),
        }
    }

    fn valid(yaml: &str) -> bool {
        let lines: Vec<String> = yaml.split('\n').map(str::to_string).collect();
        matches!(parse_yaml_document(&lines), YamlDocument::Ok(_))
    }

    #[test]
    fn nesting_limit() {
        let flow = |n: usize| format!("a: {}x{}", "[".repeat(n), "]".repeat(n));
        let map = |n: usize| format!("a: {}x{}", "{a: ".repeat(n), "}".repeat(n));
        let block_seq = |n: usize| format!("a:\n  {}x", "- ".repeat(n));
        let block_map = |n: usize| {
            let lines: Vec<String> = (0..n)
                .map(|i| format!("{}k{i}:", " ".repeat(i + 1)))
                .collect();
            format!("a:\n{} x", lines.join("\n"))
        };
        let makers: [&dyn Fn(usize) -> String; 4] = [&flow, &map, &block_seq, &block_map];
        for make in makers {
            assert!(valid(&make(MAX_YAML_DEPTH)));
            assert!(!valid(&make(MAX_YAML_DEPTH + 1)));
        }
        let mixed = |n: usize| format!("a:\n  - {}x{}", "[".repeat(n), "]".repeat(n));
        assert!(valid(&mixed(MAX_YAML_DEPTH - 1)));
        assert!(!valid(&mixed(MAX_YAML_DEPTH)));
    }

    #[test]
    fn deep_or_long_input_does_not_overflow() {
        assert!(!valid(&format!("a: {}", "[".repeat(100_000))));
        assert!(!valid(&format!("a:\n{}x", "- ".repeat(100_000))));
        assert!(valid(&format!("a: [{}y]", "&x ".repeat(100_000))));
        assert!(valid(&format!("a: [{}*y]", "!t ".repeat(50_000))));
    }

    #[test]
    fn many_keys_are_linear() {
        let yaml: Vec<String> = (0..50_000).map(|i| format!("key{i}: v")).collect();
        let started = std::time::Instant::now();
        assert!(matches!(parse_yaml_document(&yaml), YamlDocument::Ok(e) if e.len() == 50_000));
        // Quadratic duplicate detection took minutes here; linear takes well under a second.
        assert!(started.elapsed().as_secs() < 20);
    }

    #[test]
    fn comment_start() {
        assert_eq!(trailing_comment_start(" \"a # b\" # c"), Some(8));
        assert_eq!(trailing_comment_start(" a#b"), None);
    }
}
