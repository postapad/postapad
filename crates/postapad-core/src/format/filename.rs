//! File names (FORMAT.md 5.3): sanitizing, the 100-byte cut, naming strategies and collision
//! keys/suffixes.
//!
//! Dependencies: `unicode-normalization` (NFC) and `unicode-segmentation` (extended grapheme
//! clusters for the byte cut).

use std::collections::HashSet;

use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

use super::constants::{
    FILENAME_MAX_STEM_BYTES, ID8_LENGTH, NOTE_EXTENSION, RESERVED_NAME_SUFFIX, TITLE_ID_SEPARATOR,
    UNTITLED, WINDOWS_RESERVED_NAMES, collision_suffix, is_date_time,
};
use super::lines::is_whitespace;

/// File naming strategies (5.3). `as_str` is what the vault setting stores.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilenameStrategy {
    Title,
    TitleId,
    DateTitle,
    Id,
}

impl FilenameStrategy {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            FilenameStrategy::Title => "title",
            FilenameStrategy::TitleId => "title-id",
            FilenameStrategy::DateTitle => "date-title",
            FilenameStrategy::Id => "id",
        }
    }

    #[must_use]
    pub fn from_name(s: &str) -> Option<Self> {
        [Self::Title, Self::TitleId, Self::DateTitle, Self::Id]
            .into_iter()
            .find(|v| v.as_str() == s)
    }
}

/// NFC form of `s`.
fn nfc(s: &str) -> String {
    s.nfc().collect()
}

/// Forbidden characters plus the control characters that are not whitespace (5.3 step 3).
fn is_forbidden(c: char) -> bool {
    matches!(
        c,
        '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            | '\u{0}'..='\u{8}'
            | '\u{E}'..='\u{1F}'
            | '\u{7F}'..='\u{84}'
            | '\u{86}'..='\u{9F}'
    )
}

/// Replaces every run of whitespace by one space, then every run of forbidden characters by `-`.
fn replace_runs(s: &str) -> String {
    let mut spaced = String::with_capacity(s.len());
    let mut in_ws = false;
    for c in s.chars() {
        if is_whitespace(c) {
            if !in_ws {
                spaced.push(' ');
            }
            in_ws = true;
        } else {
            spaced.push(c);
            in_ws = false;
        }
    }
    let mut out = String::with_capacity(spaced.len());
    let mut in_forbidden = false;
    for c in spaced.chars() {
        if is_forbidden(c) {
            if !in_forbidden {
                out.push('-');
            }
            in_forbidden = true;
        } else {
            out.push(c);
            in_forbidden = false;
        }
    }
    out
}

fn trim_spaces_dots(s: &str) -> &str {
    s.trim_matches(|c| c == ' ' || c == '.')
}

/// The longest prefix of `text` that is at most `max_bytes` UTF-8 bytes and consists of whole
/// extended grapheme clusters. When even the first cluster is longer, the longest prefix of whole
/// code points that fits (5.3 step 5). Does not trim.
#[must_use]
pub fn cut_to_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = 0;
    for g in text.graphemes(true) {
        if end + g.len() > max_bytes {
            break;
        }
        end += g.len();
    }
    if end > 0 {
        return &text[..end];
    }
    for (i, c) in text.char_indices() {
        if i + c.len_utf8() > max_bytes {
            return &text[..i];
        }
    }
    text
}

/// Turns a title into a file name stem, exactly as FORMAT.md 5.3 "Sanitizing" (steps 1-7).
#[must_use]
pub fn sanitize_title(title: &str) -> String {
    let s = replace_runs(&nfc(title));
    let s = trim_spaces_dots(&s);
    let s = trim_spaces_dots(cut_to_bytes(s, FILENAME_MAX_STEM_BYTES));
    let (head, tail) = match s.find('.') {
        Some(d) => (&s[..d], &s[d..]),
        None => (s, ""),
    };
    let head_upper = head.to_uppercase();
    let out = if WINDOWS_RESERVED_NAMES.contains(&head_upper.as_str()) {
        format!("{head}{RESERVED_NAME_SUFFIX}{tail}")
    } else {
        s.to_string()
    };
    if out.is_empty() {
        UNTITLED.to_string()
    } else {
        out
    }
}

/// The last 8 characters of an id (the random part of a ULID).
#[must_use]
pub fn id8(id: &str) -> &str {
    let n = id.chars().count();
    let skip = n.saturating_sub(ID8_LENGTH);
    id.char_indices().nth(skip).map_or("", |(i, _)| &id[i..])
}

/// `YYYY-MM-DD` of a `created` value in its own written offset, or `None` when the value is not
/// a valid date-time (3.3).
#[must_use]
pub fn created_date(created: Option<&str>) -> Option<String> {
    let c = created?;
    if !is_date_time(c) {
        return None;
    }
    let num = |a: usize, b: usize| c[a..b].parse::<u32>().unwrap_or(0);
    let (y, m, d, hh, mm, ss) = (
        num(0, 4),
        num(5, 7),
        num(8, 10),
        num(11, 13),
        num(14, 16),
        num(17, 19),
    );
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if d < 1 || d > days || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    Some(c[..10].to_string())
}

/// What a file name is derived from.
#[derive(Debug, Clone, Copy)]
pub struct FileNameSource<'a> {
    /// Display title (3.5); sanitized here. Not used by the `id` strategy.
    pub title: &'a str,
    pub id: &'a str,
    /// `created` as written in the file; may be missing or invalid.
    pub created: Option<&'a str>,
    /// `YYYY-MM-DD` of the file's last-modified time in local time, used by `date-title` when
    /// `created` is invalid. The caller formats it (this crate has no clock or time zone).
    pub modified_date: Option<&'a str>,
}

/// The file name (with `.md`, before any collision suffix) for a strategy (5.3). `date-title`
/// without a valid `created` uses `modified_date`; with neither, the date part is left out.
#[must_use]
pub fn file_name_for(source: &FileNameSource<'_>, strategy: FilenameStrategy) -> String {
    let ext = NOTE_EXTENSION;
    match strategy {
        FilenameStrategy::Id => format!("{}{ext}", source.id),
        FilenameStrategy::TitleId => format!(
            "{}{TITLE_ID_SEPARATOR}{}{ext}",
            sanitize_title(source.title),
            id8(source.id)
        ),
        FilenameStrategy::DateTitle => {
            let date =
                created_date(source.created).or_else(|| source.modified_date.map(str::to_string));
            let stem = sanitize_title(source.title);
            match date {
                Some(d) => format!("{d} {stem}{ext}"),
                None => format!("{stem}{ext}"),
            }
        }
        FilenameStrategy::Title => format!("{}{ext}", sanitize_title(source.title)),
    }
}

/// Key for comparing names: NFC, then case folding (upper case, then lower case,
/// locale-independent), then NFC again (5.3 Collisions). Two names collide when their keys are
/// equal.
#[must_use]
pub fn collision_key(name: &str) -> String {
    nfc(&nfc(name).to_uppercase().to_lowercase())
}

/// Resolves a collision in one folder: `name` when no name in `existing` has its key, else the
/// lowest ` (2)`, ` (3)`, ... suffix (before the extension) that is free. `own` is the note's
/// own current file, which does not count (5.3).
#[must_use]
pub fn resolve_collision<S: AsRef<str>>(name: &str, existing: &[S], own: Option<&str>) -> String {
    let own_key = own.map(collision_key);
    let mut taken = HashSet::new();
    for e in existing {
        let k = collision_key(e.as_ref());
        if own_key.as_deref() != Some(k.as_str()) {
            taken.insert(k);
        }
    }
    if !taken.contains(&collision_key(name)) {
        return name.to_string();
    }
    let lower = name.to_lowercase();
    let cut = if lower.ends_with(NOTE_EXTENSION) {
        name.len() - NOTE_EXTENSION.len()
    } else {
        name.len()
    };
    let (stem, ext) = name.split_at(cut);
    let mut n = 2;
    loop {
        let candidate = format!("{stem}{}{ext}", collision_suffix(n));
        if !taken.contains(&collision_key(&candidate)) {
            return candidate;
        }
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes() {
        assert_eq!(sanitize_title("a/b:c"), "a-b-c");
        assert_eq!(sanitize_title("  ..x.. "), "x");
        assert_eq!(sanitize_title("con"), "con_");
        assert_eq!(sanitize_title("CON.txt"), "CON_.txt");
        assert_eq!(sanitize_title(""), "Untitled");
        assert_eq!(sanitize_title("a \u{3000}\t b"), "a b");
    }

    #[test]
    fn cuts_on_graphemes() {
        let s = "a".repeat(99) + "e\u{301}";
        assert_eq!(cut_to_bytes(&s, 100).len(), 99);
        assert_eq!(cut_to_bytes("한한한", 7), "한한");
    }

    #[test]
    fn collisions() {
        assert_eq!(
            resolve_collision("Plan.md", &["plan.md"], None),
            "Plan (2).md"
        );
        assert_eq!(
            resolve_collision("Plan.md", &["Plan.md"], Some("plan.MD")),
            "Plan.md"
        );
        assert_eq!(
            resolve_collision("Plan.md", &["Plan.md", "Plan (2).md"], None),
            "Plan (3).md"
        );
    }

    #[test]
    fn names() {
        let id = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
        let src = FileNameSource {
            title: "T",
            id,
            created: Some("2026-12-05T10:00:00+09:00"),
            modified_date: None,
        };
        assert_eq!(
            file_name_for(&src, FilenameStrategy::TitleId),
            "T--GMRT4B6C.md"
        );
        assert_eq!(
            file_name_for(&src, FilenameStrategy::DateTitle),
            "2026-12-05 T.md"
        );
    }
}
