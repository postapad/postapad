//! Constants of the note file format v1 (docs/FORMAT.md). Keep in sync with the TS twin.

/// Format version written in the `postapad` frontmatter key (section 7).
pub const FORMAT_VERSION: i64 = 1;
/// Version of the note parser (`parse_note`) and of the facts derived from it. Bump it in the same
/// change as any change to parsing, to the parsed fields, or to the facts the vault caches from them
/// (`postapad-vault` `facts_of`): the sidecar's scan index is discarded when this value differs, so a
/// changed parser never trusts facts cached by an older one. Not the crate version, which is not
/// bumped on every parser change.
pub const PARSER_VERSION: u32 = 4;
/// Frontmatter delimiter line content.
pub const FRONTMATTER_DELIMITER: &str = "---";
/// UTF-8 byte order mark as text; kept if present, never added.
pub const BOM: &str = "\u{FEFF}";
/// Line ending used for new files.
pub const DEFAULT_LINE_ENDING: &str = "\n";

/// A known frontmatter key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NoteKey {
    Id,
    Created,
    Updated,
    Title,
    Topics,
    Labels,
    Start,
    Due,
    Color,
    Shape,
    Code,
    Pinned,
    Archived,
    Overview,
    Source,
    AiChat,
    Postapad,
}

impl NoteKey {
    /// Known keys in canonical write order (section 3.4).
    pub const ALL: [NoteKey; 17] = [
        NoteKey::Id,
        NoteKey::Created,
        NoteKey::Updated,
        NoteKey::Title,
        NoteKey::Topics,
        NoteKey::Labels,
        NoteKey::Start,
        NoteKey::Due,
        NoteKey::Color,
        NoteKey::Shape,
        NoteKey::Code,
        NoteKey::Pinned,
        NoteKey::Archived,
        NoteKey::Overview,
        NoteKey::Source,
        NoteKey::AiChat,
        NoteKey::Postapad,
    ];

    /// The key as written in a file.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            NoteKey::Id => "id",
            NoteKey::Created => "created",
            NoteKey::Updated => "updated",
            NoteKey::Title => "title",
            NoteKey::Topics => "topics",
            NoteKey::Labels => "labels",
            NoteKey::Start => "start",
            NoteKey::Due => "due",
            NoteKey::Color => "color",
            NoteKey::Shape => "shape",
            NoteKey::Code => "code",
            NoteKey::Pinned => "pinned",
            NoteKey::Archived => "archived",
            NoteKey::Overview => "overview",
            NoteKey::Source => "source",
            NoteKey::AiChat => "ai-chat",
            NoteKey::Postapad => "postapad",
        }
    }

    /// The known key named `s`, if any.
    #[must_use]
    pub fn from_name(s: &str) -> Option<NoteKey> {
        NoteKey::ALL.into_iter().find(|k| k.as_str() == s)
    }

    /// Position in the canonical order.
    #[must_use]
    pub fn index(self) -> usize {
        NoteKey::ALL.iter().position(|k| *k == self).unwrap_or(0)
    }
}

/// Note colors defined in v1; the first is the default.
pub const NOTE_COLORS: [&str; 9] = [
    "yellow", "orange", "red", "pink", "purple", "blue", "teal", "green", "gray",
];
pub const DEFAULT_NOTE_COLOR: &str = "yellow";
/// Note shapes defined in v1; the first is the default.
pub const NOTE_SHAPES: [&str; 3] = ["square", "rounded", "circle"];
pub const DEFAULT_NOTE_SHAPE: &str = "square";

pub const ULID_LENGTH: usize = 26;
/// Note file extension (matched case-insensitively on read).
pub const NOTE_EXTENSION: &str = ".md";
pub const TITLE_ID_SEPARATOR: &str = "--";
pub const ID8_LENGTH: usize = 8;
/// Fallback title and file name stem; never localized.
pub const UNTITLED: &str = "Untitled";
/// Maximum file name stem length in UTF-8 bytes, before a collision suffix.
pub const FILENAME_MAX_STEM_BYTES: usize = 100;
pub const FILENAME_REPLACEMENT: &str = "-";
/// Windows reserved device names, compared case-insensitively.
pub const WINDOWS_RESERVED_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];
pub const RESERVED_NAME_SUFFIX: &str = "_";

/// Collision suffix: ` (2)`, ` (3)`, ... before the extension.
#[must_use]
pub fn collision_suffix(n: u32) -> String {
    format!(" ({n})")
}

/// True for a valid date-time (section 3.3): RFC 3339 with seconds and an explicit offset, a real
/// calendar date (Gregorian leap years), hour 00-23, minute 00-59, second 00-60 and an offset of
/// at most 23:59. Fractional seconds are accepted.
#[must_use]
pub fn is_date_time(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |from: usize, n: usize| -> bool {
        b.len() >= from + n && b[from..from + n].iter().all(u8::is_ascii_digit)
    };
    if !(digits(0, 4)
        && b.get(4) == Some(&b'-')
        && digits(5, 2)
        && b.get(7) == Some(&b'-')
        && digits(8, 2)
        && b.get(10) == Some(&b'T')
        && digits(11, 2)
        && b.get(13) == Some(&b':')
        && digits(14, 2)
        && b.get(16) == Some(&b':')
        && digits(17, 2))
    {
        return false;
    }
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        let start = i + 1;
        let mut j = start;
        while b.get(j).is_some_and(u8::is_ascii_digit) {
            j += 1;
        }
        if j == start {
            return false;
        }
        i = j;
    }
    let syntax = match b.get(i) {
        Some(b'Z') => i + 1 == b.len(),
        Some(b'+' | b'-') => {
            digits(i + 1, 2) && b.get(i + 3) == Some(&b':') && digits(i + 4, 2) && i + 6 == b.len()
        }
        _ => false,
    };
    if !syntax {
        return false;
    }
    // All fields are ASCII digits here.
    let num = |from: usize, n: usize| {
        b[from..from + n]
            .iter()
            .fold(0u32, |acc, d| acc * 10 + u32::from(d - b'0'))
    };
    let (y, m, d) = (num(0, 4), num(5, 2), num(8, 2));
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    let offset_ok = b[i] == b'Z' || (num(i + 1, 2) <= 23 && num(i + 4, 2) <= 59);
    (1..=12).contains(&m)
        && (1..=days).contains(&d)
        && num(11, 2) <= 23
        && num(14, 2) <= 59
        && num(17, 2) <= 60
        && offset_ok
}

/// A date string `YYYY-MM-DD` naming a real Gregorian date (3.3).
#[must_use]
pub fn is_date_string(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || ![0, 1, 2, 3, 5, 6, 8, 9]
            .iter()
            .all(|&i| b[i].is_ascii_digit())
    {
        return false;
    }
    let num = |from: usize, n: usize| {
        b[from..from + n]
            .iter()
            .fold(0u32, |acc, d| acc * 10 + u32::from(d - b'0'))
    };
    let (y, m, d) = (num(0, 4), num(5, 2), num(8, 2));
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    (1..=12).contains(&m) && (1..=days).contains(&d)
}

/// A valid `start` / `due` value: a date string or a valid date-time (3.3).
#[must_use]
pub fn is_date_or_date_time(s: &str) -> bool {
    is_date_string(s) || is_date_time(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_strings_need_a_real_calendar_date() {
        assert!(is_date_string("2026-12-05"));
        assert!(is_date_string("2028-02-29"));
        for bad in [
            "2026-02-30",
            "2027-02-29",
            "2026-13-01",
            "2026-12-00",
            "2026-1-05",
            "20261205",
        ] {
            assert!(!is_date_string(bad), "{bad}");
        }
        assert!(is_date_or_date_time("2026-12-05T13:20:00Z"));
        assert!(!is_date_or_date_time("2026-12-05T13:20"));
    }

    #[test]
    fn date_time_needs_a_real_calendar_date() {
        assert!(is_date_time("2026-12-05T13:20:00+09:00"));
        assert!(is_date_time("2028-02-29T23:59:60-23:59"));
        assert!(is_date_time("2000-02-29T00:00:00.5Z"));
        for bad in [
            "2026-02-30T10:00:00+09:00",
            "2027-02-29T00:00:00Z",
            "1900-02-29T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-00-10T00:00:00Z",
            "2026-12-00T00:00:00Z",
            "2026-12-05T24:00:00Z",
            "2026-12-05T13:60:00Z",
            "2026-12-05T13:20:61Z",
            "2026-12-05T13:20:00+24:00",
            "2026-12-05T13:20:00+09:60",
        ] {
            assert!(!is_date_time(bad), "{bad}");
        }
    }
}
