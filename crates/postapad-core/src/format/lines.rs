//! Line splitting that keeps every byte (FORMAT.md 2.2). LF, CRLF and lone CR are line
//! endings; nothing is normalized.

/// One line of a text: `text` without its ending, `eol` empty only for a last line without one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceLine<'a> {
    /// Byte offset of the first character of the line.
    pub start: usize,
    /// Line content without the line ending.
    pub text: &'a str,
    /// `""`, `"\n"`, `"\r\n"` or `"\r"`.
    pub eol: &'static str,
}

/// Splits `text` into lines keeping their endings. Joining `text + eol` of every line gives
/// `text` back. An empty string gives no lines; a final line ending adds no empty line.
#[must_use]
pub fn split_lines(text: &str) -> Vec<SourceLine<'_>> {
    let b = text.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\n' => {
                lines.push(SourceLine {
                    start,
                    text: &text[start..i],
                    eol: "\n",
                });
                start = i + 1;
            }
            b'\r' => {
                if b.get(i + 1) == Some(&b'\n') {
                    lines.push(SourceLine {
                        start,
                        text: &text[start..i],
                        eol: "\r\n",
                    });
                    i += 1;
                } else {
                    lines.push(SourceLine {
                        start,
                        text: &text[start..i],
                        eol: "\r",
                    });
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    if start < b.len() {
        lines.push(SourceLine {
            start,
            text: &text[start..],
            eol: "",
        });
    }
    lines
}

/// The line that starts at byte `start` of `text` (`start < text.len()`), found without
/// looking past its ending. Same result as the matching entry of `split_lines`.
#[must_use]
pub fn line_at(text: &str, start: usize) -> SourceLine<'_> {
    let b = text.as_bytes();
    for i in start..b.len() {
        match b[i] {
            b'\n' => {
                return SourceLine {
                    start,
                    text: &text[start..i],
                    eol: "\n",
                };
            }
            b'\r' => {
                return SourceLine {
                    start,
                    text: &text[start..i],
                    eol: if b.get(i + 1) == Some(&b'\n') {
                        "\r\n"
                    } else {
                        "\r"
                    },
                };
            }
            _ => {}
        }
    }
    SourceLine {
        start,
        text: &text[start..],
        eol: "",
    }
}

/// The first line ending in `text`, or LF when it has none (2.2).
#[must_use]
pub fn first_line_ending(text: &str) -> &'static str {
    let b = text.as_bytes();
    for (i, c) in b.iter().enumerate() {
        match c {
            b'\n' => return "\n",
            b'\r' => {
                return if b.get(i + 1) == Some(&b'\n') {
                    "\r\n"
                } else {
                    "\r"
                };
            }
            _ => {}
        }
    }
    "\n"
}

/// True when `text` ends with a line ending.
#[must_use]
pub fn has_final_line_ending(text: &str) -> bool {
    matches!(text.as_bytes().last(), Some(b'\n' | b'\r'))
}

/// True for a line that is empty or only spaces/tabs.
#[must_use]
pub fn is_blank_line(text: &str) -> bool {
    text.bytes().all(|c| c == b' ' || c == b'\t')
}

/// The 25 Unicode `White_Space` characters (FORMAT.md Terms). Unlike JavaScript's `trim`,
/// this includes U+0085 and excludes U+FEFF.
#[must_use]
pub fn is_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t'..='\r'
            | ' '
            | '\u{85}'
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
    )
}

/// Removes whitespace (Terms) at both ends.
#[must_use]
pub fn trim_whitespace(text: &str) -> &str {
    text.trim_matches(is_whitespace)
}

/// JavaScript's `\s` / `String.prototype.trim` whitespace set (includes U+FEFF, not U+0085).
/// Used where the TS twin relies on `\s` or `trim()` in body scanning.
#[must_use]
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t'..='\r'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// JavaScript `trim()`.
#[must_use]
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// True when JavaScript's `.` (any character except line terminators) cannot match all of `s`:
/// `s` contains U+2028 or U+2029 (it never contains LF or CR in the places this is used).
#[must_use]
pub fn has_js_line_terminator(s: &str) -> bool {
    s.contains(['\u{2028}', '\u{2029}', '\n', '\r'])
}
