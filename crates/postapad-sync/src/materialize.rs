//! Materialization of a live note (docs/SYNC.md section 4): the stored prefix the lineage started
//! from, the frontmatter key map (key → raw entry) and the body text joined back into the exact
//! file text. Pure string functions, the twin of `packages/sync/src/materialize.ts`: every hub
//! (TypeScript and Rust) must produce the same bytes.
//!
//! Offsets inside this module are UTF-8 byte offsets of the text they refer to; nothing here
//! depends on the unit, only on equal strings.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use postapad_core::format::{FrontmatterState, NoteKey, parse_note, split_note_source};

/// Frontmatter key → raw entry (key line through its last value line, line ending included).
pub type FmMap = BTreeMap<String, String>;

/// Splits stored text into the prefix (BOM + frontmatter block) and the body after it (4.1).
#[must_use]
pub fn split_prefix(text: &str) -> (String, String) {
    let body = split_note_source(text).body;
    (text[..text.len() - body.len()].to_string(), body)
}

/// First line ending in `text` (`\r\n`, `\r` or `\n`), or `None` when it has none.
fn first_eol(text: &str) -> Option<&'static str> {
    let b = text.as_bytes();
    let i = b.iter().position(|&c| c == b'\n' || c == b'\r')?;
    Some(if b[i] == b'\n' {
        "\n"
    } else if b.get(i + 1) == Some(&b'\n') {
        "\r\n"
    } else {
        "\r"
    })
}

fn ends_with_eol(text: &str) -> bool {
    text.ends_with('\n') || text.ends_with('\r')
}

/// The prefix as an editor shows it above a non-empty body: a closing `---` written without a
/// line break gets the prefix's first line ending, so the body starts on its own line.
#[must_use]
pub fn editor_prefix(prefix: &str) -> String {
    if prefix.is_empty() || ends_with_eol(prefix) {
        return prefix.to_string();
    }
    match first_eol(prefix) {
        Some(eol) => format!("{prefix}{eol}"),
        None => prefix.to_string(),
    }
}

/// Stored prefix + body: an empty body adds nothing, a non-empty body never joins a closing `---`.
#[must_use]
pub fn join_note(prefix: &str, body: &str) -> String {
    if body.is_empty() {
        prefix.to_string()
    } else {
        editor_prefix(prefix) + body
    }
}

/// One frontmatter entry of a prefix: its decoded key and exact extent.
struct PrefixEntry {
    key: String,
    from: usize,
    to: usize,
}

/// A parsed prefix. `Invalid` covers a block the format reader rejects, including duplicate keys.
enum PrefixShape {
    None,
    Invalid,
    Valid {
        yaml_start: usize,
        entries: Vec<PrefixEntry>,
    },
}

fn shape_of(prefix: &str) -> PrefixShape {
    let note = parse_note(prefix);
    match note.metadata.state {
        FrontmatterState::None => return PrefixShape::None,
        FrontmatterState::Invalid => return PrefixShape::Invalid,
        FrontmatterState::Valid => {}
    }
    let mut entries: Vec<PrefixEntry> = Vec::with_capacity(note.entries.len());
    for e in &note.entries {
        if entries.iter().any(|x| x.key == e.key) {
            return PrefixShape::Invalid;
        }
        entries.push(PrefixEntry {
            key: e.key.clone(),
            from: e.from,
            to: e.to,
        });
    }
    let open = note.source.frontmatter.as_ref().map_or(0, |f| f.open.len());
    PrefixShape::Valid {
        yaml_start: note.source.bom.len() + open,
        entries,
    }
}

/// The raw entries of a prefix in file order, or `None` when the prefix has an invalid frontmatter
/// block. A prefix without a block has no entries.
#[must_use]
pub fn fm_of_prefix(prefix: &str) -> Option<Vec<(String, String)>> {
    match shape_of(prefix) {
        PrefixShape::Invalid => None,
        PrefixShape::None => Some(Vec::new()),
        PrefixShape::Valid { entries, .. } => Some(
            entries
                .into_iter()
                .map(|e| (e.key, prefix[e.from..e.to].to_string()))
                .collect(),
        ),
    }
}

/// `fm_of_prefix` as a key map.
#[must_use]
pub fn fm_map_of_prefix(prefix: &str) -> Option<FmMap> {
    fm_of_prefix(prefix).map(|v| v.into_iter().collect())
}

fn known_rank(key: &str) -> Option<usize> {
    NoteKey::from_name(key).map(NoteKey::index)
}

/// Order of keys added by `fm` (4.3): known keys in canonical order, then the others by UTF-16
/// code unit order.
#[must_use]
pub fn compare_new_keys(a: &str, b: &str) -> Ordering {
    match (known_rank(a), known_rank(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

enum Item<'a> {
    Gap(&'a str),
    Entry { key: &'a str, raw: String },
}

fn with_eol(raw: &str, eol: &str) -> String {
    if raw.is_empty() || ends_with_eol(raw) {
        raw.to_string()
    } else {
        format!("{raw}{eol}")
    }
}

/// The prefix for key map `fm` over the lineage's start prefix `prefix0` (4.3). Keys equal to the
/// start prefix stay byte-exact; a changed key replaces its extent in place, a missing key removes
/// its extent, a new key is inserted after the closest preceding present known key (canonical
/// order), else at the top of the block; unknown new keys go after the last entry. An invalid
/// start block ignores `fm`.
#[must_use]
pub fn materialize_prefix(prefix0: &str, fm: &FmMap) -> String {
    let (yaml_start, entries) = match shape_of(prefix0) {
        PrefixShape::Invalid => return prefix0.to_string(),
        PrefixShape::None => (None, Vec::new()),
        PrefixShape::Valid {
            yaml_start,
            entries,
        } => (Some(yaml_start), entries),
    };
    let mut added: Vec<&str> = fm
        .keys()
        .map(String::as_str)
        .filter(|k| !entries.iter().any(|e| e.key == *k))
        .collect();
    added.sort_by(|a, b| compare_new_keys(a, b));
    let Some(yaml_start) = yaml_start else {
        let Some(first) = added.first() else {
            return prefix0.to_string();
        };
        let eol = first_eol(&fm[*first]).unwrap_or("\n");
        let raws: String = added.iter().map(|k| with_eol(&fm[*k], eol)).collect();
        return format!("{prefix0}---{eol}{raws}---{eol}");
    };
    let eol = first_eol(prefix0).unwrap_or("\n");
    let mut items: Vec<Item<'_>> = Vec::with_capacity(entries.len() * 2 + added.len());
    let mut pos = yaml_start;
    for e in &entries {
        items.push(Item::Gap(&prefix0[pos..e.from]));
        if let Some(raw) = fm.get(&e.key) {
            items.push(Item::Entry {
                key: &e.key,
                raw: with_eol(raw, eol),
            });
        }
        pos = e.to;
    }
    let tail = &prefix0[pos..];
    for key in added {
        let index_of = |items: &[Item<'_>], k: &str| {
            items
                .iter()
                .position(|it| matches!(it, Item::Entry { key, .. } if *key == k))
        };
        let at = if let Some(rank) = known_rank(key) {
            (0..rank)
                .rev()
                .find_map(|i| index_of(&items, NoteKey::ALL[i].as_str()))
                .map_or(0, |found| found + 1)
        } else {
            items
                .iter()
                .rposition(|it| matches!(it, Item::Entry { .. }))
                .map_or(0, |i| i + 1)
        };
        items.insert(
            at,
            Item::Entry {
                key,
                raw: with_eol(&fm[key], eol),
            },
        );
    }
    let mut out = String::with_capacity(prefix0.len() + 64);
    out.push_str(&prefix0[..yaml_start]);
    for it in &items {
        match it {
            Item::Gap(g) => out.push_str(g),
            Item::Entry { raw, .. } => out.push_str(raw),
        }
    }
    out.push_str(tail);
    out
}

/// The key map that materializes to exactly `prefix` over `prefix0`, or `None` when the change
/// cannot be expressed per key (different BOM, comments, key order, an invalid block, ...). 4.4.
#[must_use]
pub fn fm_for_prefix(prefix0: &str, prefix: &str) -> Option<FmMap> {
    if fm_of_prefix(prefix0).is_none() {
        return (prefix == prefix0).then(FmMap::new);
    }
    let candidate = fm_map_of_prefix(prefix)?;
    (materialize_prefix(prefix0, &candidate) == prefix).then_some(candidate)
}

/// Whether `raw` is a well-formed value for frontmatter key `key`: exactly one entry with that key
/// whose extent is all of `raw`, ending with a line ending (4.2).
#[must_use]
pub fn is_valid_fm_raw(key: &str, raw: &str) -> bool {
    if !ends_with_eol(raw) {
        return false;
    }
    let note = parse_note(&format!("---\n{raw}---\n"));
    if note.metadata.state != FrontmatterState::Valid || note.entries.len() != 1 {
        return false;
    }
    let e = &note.entries[0];
    e.key == key && e.from == 4 && e.to == 4 + raw.len()
}

/// The note text for a start prefix, key map and body (4.1).
#[must_use]
pub fn materialize_text(prefix0: &str, fm: &FmMap, body: &str) -> String {
    join_note(&materialize_prefix(prefix0, fm), body)
}

/// Number of U+FFFD in `text` (5.4). Rust strings never hold lone surrogates, so the lone count of
/// the TypeScript twin is always zero here; the explicit split check (`guard`) covers yrs.
#[must_use]
pub fn count_replacement_chars(text: &str) -> usize {
    text.chars().filter(|&c| c == '\u{FFFD}').count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fm(pairs: &[(&str, &str)]) -> FmMap {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    #[test]
    fn round_trip_keeps_bytes() {
        let file = "\u{feff}---\r\nid: X\r\n# c\r\ntitle: \"A\"  # c\r\n---\r\nbody\r\n";
        let (prefix, body) = split_prefix(file);
        assert_eq!(body, "body\r\n");
        let map = fm_map_of_prefix(&prefix).unwrap();
        assert_eq!(map["title"], "title: \"A\"  # c\r\n");
        assert_eq!(materialize_text(&prefix, &map, &body), file);
    }

    #[test]
    fn new_keys_follow_canonical_order() {
        let prefix0 = "---\nid: X\ntitle: T\nx-a: 1\n---\n";
        let mut m = fm_map_of_prefix(prefix0).unwrap();
        m.insert("updated".into(), "updated: U\n".into());
        m.insert("zz".into(), "zz: 1\n".into());
        assert_eq!(
            materialize_prefix(prefix0, &m),
            "---\nid: X\nupdated: U\ntitle: T\nx-a: 1\nzz: 1\n---\n"
        );
    }

    #[test]
    fn block_from_nothing_uses_the_first_raw_ending() {
        let m = fm(&[("title", "title: T\r\n"), ("id", "id: X\r\n")]);
        assert_eq!(
            materialize_text("\u{feff}", &m, "a\r\n"),
            "\u{feff}---\r\nid: X\r\ntitle: T\r\n---\r\na\r\n"
        );
    }

    #[test]
    fn raw_entries() {
        assert!(is_valid_fm_raw("title", "title: x\r"));
        assert!(is_valid_fm_raw("topics", "topics:\n  - a\n"));
        assert!(!is_valid_fm_raw("title", "title: a\ntopics: [b]\n"));
        assert!(!is_valid_fm_raw("title", "name: x\n"));
        assert!(!is_valid_fm_raw("title", ""));
    }

    #[test]
    fn duplicate_keys_are_invalid() {
        assert_eq!(fm_of_prefix("---\ntitle: a\ntitle: b\n---\n"), None);
        assert_eq!(
            fm_for_prefix("---\ntitle: a\ntitle: b\n---\n", "---\ntitle: a\n---\n"),
            None
        );
    }
}
