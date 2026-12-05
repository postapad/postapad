//! A strict JSON (RFC 8259) reader that keeps source positions (Rust twin of
//! `packages/core/src/vault/json.ts`). Duplicate member names are an error. Positions are UTF-8
//! byte offsets into the text. Strings are kept as UTF-16 code units so that lone surrogates
//! written as escapes compare like in the TS twin.

use std::collections::HashSet;

/// A parsed JSON value with its span.
#[derive(Debug, Clone)]
pub struct JsonNode {
    pub kind: JsonKind,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone)]
pub enum JsonKind {
    Object(Vec<JsonMember>),
    Array(Vec<JsonNode>),
    String(Vec<u16>),
    Number(f64),
    Bool,
    Null,
}

#[derive(Debug, Clone)]
pub struct JsonMember {
    pub key: Vec<u16>,
    pub key_start: usize,
    pub key_end: usize,
    pub value: JsonNode,
}

impl JsonMember {
    /// Whether the key is exactly `name`.
    #[must_use]
    pub fn is(&self, name: &str) -> bool {
        self.key.iter().copied().eq(name.encode_utf16())
    }
}

/// A syntax error; `duplicate` is set for a repeated member name.
#[derive(Debug, Clone)]
pub struct JsonSyntaxError {
    pub message: String,
    pub offset: usize,
    pub duplicate: bool,
}

const MAX_DEPTH: usize = 256;

struct Reader<'a> {
    text: &'a str,
    b: &'a [u8],
    i: usize,
}

type R<T> = Result<T, JsonSyntaxError>;

impl Reader<'_> {
    // Kept as a method so every error site reads `self.fail(..)`.
    #[allow(clippy::unused_self)]
    fn fail<T>(&self, message: &str, at: usize) -> R<T> {
        Err(JsonSyntaxError {
            message: format!("{message} at offset {at}"),
            offset: at,
            duplicate: false,
        })
    }

    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn string(&mut self) -> R<Vec<u16>> {
        self.i += 1; // opening quote
        let mut out: Vec<u16> = Vec::new();
        loop {
            let Some(c) = self.peek() else {
                return self.fail("unterminated string", self.i);
            };
            match c {
                b'"' => {
                    self.i += 1;
                    return Ok(out);
                }
                0..=0x1f => return self.fail("control character in string", self.i),
                b'\\' => {
                    let e = self.b.get(self.i + 1).copied();
                    let unit = match e {
                        Some(b'"') => u16::from(b'"'),
                        Some(b'\\') => u16::from(b'\\'),
                        Some(b'/') => u16::from(b'/'),
                        Some(b'b') => 8,
                        Some(b'f') => 12,
                        Some(b'n') => 10,
                        Some(b'r') => 13,
                        Some(b't') => 9,
                        Some(b'u') => {
                            let hex = self.b.get(self.i + 2..self.i + 6);
                            let v = hex
                                .filter(|h| h.iter().all(u8::is_ascii_hexdigit))
                                .and_then(|h| std::str::from_utf8(h).ok())
                                .and_then(|h| u16::from_str_radix(h, 16).ok());
                            let Some(v) = v else {
                                return self.fail("bad \\u escape", self.i);
                            };
                            self.i += 4;
                            v
                        }
                        _ => return self.fail("bad escape", self.i),
                    };
                    out.push(unit);
                    self.i += 2;
                }
                _ => {
                    // `i` is on a char boundary: strings are copied whole chars at a time.
                    let ch = self.text[self.i..].chars().next().unwrap_or('\u{FFFD}');
                    let mut buf = [0u16; 2];
                    out.extend_from_slice(ch.encode_utf16(&mut buf));
                    self.i += ch.len_utf8();
                }
            }
        }
    }

    fn value(&mut self, depth: usize) -> R<JsonNode> {
        if depth > MAX_DEPTH {
            return self.fail("nesting too deep", self.i);
        }
        self.skip_ws();
        let start = self.i;
        match self.peek() {
            Some(b'{') => {
                self.i += 1;
                let mut members: Vec<JsonMember> = Vec::new();
                let mut names: HashSet<Vec<u16>> = HashSet::new();
                self.skip_ws();
                if self.peek() == Some(b'}') {
                    self.i += 1;
                    return Ok(self.node(JsonKind::Object(members), start));
                }
                loop {
                    self.skip_ws();
                    if self.peek() != Some(b'"') {
                        return self.fail("expected a member name", self.i);
                    }
                    let key_start = self.i;
                    let key = self.string()?;
                    let key_end = self.i;
                    if !names.insert(key.clone()) {
                        return Err(JsonSyntaxError {
                            message: format!("duplicate member name at offset {key_start}"),
                            offset: key_start,
                            duplicate: true,
                        });
                    }
                    self.skip_ws();
                    if self.peek() != Some(b':') {
                        return self.fail("expected ':'", self.i);
                    }
                    self.i += 1;
                    let value = self.value(depth + 1)?;
                    members.push(JsonMember {
                        key,
                        key_start,
                        key_end,
                        value,
                    });
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(self.node(JsonKind::Object(members), start));
                        }
                        _ => return self.fail("expected ',' or '}'", self.i),
                    }
                }
            }
            Some(b'[') => {
                self.i += 1;
                let mut items = Vec::new();
                self.skip_ws();
                if self.peek() == Some(b']') {
                    self.i += 1;
                    return Ok(self.node(JsonKind::Array(items), start));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(self.node(JsonKind::Array(items), start));
                        }
                        _ => return self.fail("expected ',' or ']'", self.i),
                    }
                }
            }
            Some(b'"') => {
                let s = self.string()?;
                Ok(self.node(JsonKind::String(s), start))
            }
            _ => {
                let rest = &self.b[self.i..];
                for (lit, kind) in [
                    (&b"true"[..], JsonKind::Bool),
                    (&b"false"[..], JsonKind::Bool),
                    (&b"null"[..], JsonKind::Null),
                ] {
                    if rest.starts_with(lit) {
                        self.i += lit.len();
                        return Ok(self.node(kind, start));
                    }
                }
                if let Some(len) = number_len(rest) {
                    let n = self.text[self.i..self.i + len]
                        .parse::<f64>()
                        .unwrap_or(f64::NAN);
                    self.i += len;
                    return Ok(self.node(JsonKind::Number(n), start));
                }
                if self.i >= self.b.len() {
                    self.fail("unexpected end of text", self.i)
                } else {
                    self.fail("unexpected character", self.i)
                }
            }
        }
    }

    fn node(&self, kind: JsonKind, start: usize) -> JsonNode {
        JsonNode {
            kind,
            start,
            end: self.i,
        }
    }
}

/// Length of the JSON number at the start of `s`: `-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?`.
fn number_len(s: &[u8]) -> Option<usize> {
    let digits = |from: usize| {
        s[from.min(s.len())..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count()
    };
    let mut i = usize::from(s.first() == Some(&b'-'));
    match s.get(i) {
        Some(b'0') => i += 1,
        Some(b'1'..=b'9') => i += digits(i),
        _ => return None,
    }
    if s.get(i) == Some(&b'.') {
        let d = digits(i + 1);
        if d > 0 {
            i += 1 + d;
        }
    }
    if matches!(s.get(i), Some(b'e' | b'E')) {
        let mut j = i + 1;
        if matches!(s.get(j), Some(b'+' | b'-')) {
            j += 1;
        }
        let d = digits(j);
        if d > 0 {
            i = j + d;
        }
    }
    Some(i)
}

/// Parses `text` as one JSON value. A leading U+FEFF is skipped; offsets still refer to `text`.
///
/// # Errors
/// Returns a [`JsonSyntaxError`] for anything that is not exactly one JSON value.
pub fn parse_json_with_spans(text: &str) -> Result<JsonNode, JsonSyntaxError> {
    let mut r = Reader {
        text,
        b: text.as_bytes(),
        i: if text.starts_with('\u{FEFF}') { 3 } else { 0 },
    };
    let root = r.value(0)?;
    r.skip_ws();
    if r.i < r.b.len() {
        return r.fail("text after the JSON value", r.i);
    }
    Ok(root)
}
