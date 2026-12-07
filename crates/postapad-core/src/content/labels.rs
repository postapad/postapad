//! Label detection (FORMAT.md 6.2). A label is `[name]` where `name` is in the vault's defined
//! label set; resolved = inside GFM strikethrough. Offsets are UTF-8 byte offsets into `body`.

use std::collections::{HashMap, HashSet};

use unicode_normalization::UnicodeNormalization;

use super::inline::{BracketPair, build_runs, tokenize_run};
use super::scan::{LineKind, ScannedLine, scan_body};
use super::stamps::{StampSpan, stamp_from};
use crate::format::parse::KnownMetadata;
use crate::vault::labels_file::label_name_problem;

/// The note-local labels of a note (FORMAT.md 3.3 `labels`, 6.2): the entries of its `labels`
/// key that define a label, NFC, the first of equal names, in file order. An entry defines no
/// label when it is empty, has whitespace at either end or holds `[`, `]`, CR or LF (the name
/// rules of 5.4); such entries stay in the file.
#[must_use]
pub fn note_local_labels(known: &KnownMetadata) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in known.labels.iter().flatten() {
        let nfc: String = raw.nfc().collect();
        if label_name_problem(&nfc).is_some() || !seen.insert(nfc.clone()) {
            continue;
        }
        out.push(nfc);
    }
    out
}

/// The label set of one note (FORMAT.md 6.2): the vault's `label_set` plus the note's local
/// labels whose names are not already in it (a local name equal to a vault label is that vault
/// label).
#[must_use]
pub fn note_label_set<S: AsRef<str>>(known: &KnownMetadata, label_set: &[S]) -> Vec<String> {
    let mut out: Vec<String> = label_set.iter().map(|s| s.as_ref().to_string()).collect();
    let local = note_local_labels(known);
    if local.is_empty() {
        return out;
    }
    let vault: HashSet<String> = out.iter().map(|n| n.nfc().collect()).collect();
    out.extend(local.into_iter().filter(|n| !vault.contains(n)));
    out
}

/// One label occurrence in a body (6.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelOccurrence {
    pub name: String,
    pub resolved: bool,
    /// Start of `[` (byte offset in the body).
    pub from: usize,
    /// End after `]`.
    pub to: usize,
}

/// A label occurrence plus the exact `~~` wrap around it, if there is one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelMatch {
    pub name: String,
    pub resolved: bool,
    pub from: usize,
    pub to: usize,
    /// Body offsets of `~~[name]~~` when a strikethrough pair wraps exactly the label.
    pub wrap: Option<(usize, usize)>,
    /// The resolve time as written (FORMAT.md 6.4); `None` when open, not exactly wrapped, or
    /// without a stamp.
    pub resolved_at: Option<String>,
    /// The label's stamp (right after the closing `~~`).
    pub stamp: Option<StampSpan>,
    /// A stamp right after the label's closing `]` or `~~`, whether or not it is resolved.
    pub after: Option<StampSpan>,
}

fn nfc(s: &str) -> String {
    s.nfc().collect()
}

fn ref_key(s: &str) -> String {
    nfc(s).to_lowercase()
}

/// `^ {0,3}\[([^\]\\]+)\]:` on a line: the label of a link reference definition.
fn definition_label(text: &str) -> Option<&str> {
    let spaces = text.bytes().take_while(|c| *c == b' ').count();
    if spaces > 3 {
        return None;
    }
    let rest = text[spaces..].strip_prefix('[')?;
    let n = rest
        .bytes()
        .take_while(|c| *c != b']' && *c != b'\\')
        .count();
    if n == 0 || !rest[n..].starts_with("]:") {
        return None;
    }
    Some(&rest[..n])
}

/// Link reference definitions `[label]: ...` of the body (not in code).
fn reference_definitions(lines: &[ScannedLine]) -> HashSet<String> {
    lines
        .iter()
        .filter(|l| l.kind == LineKind::Text)
        .filter_map(|l| definition_label(&l.text).map(ref_key))
        .collect()
}

/// Finds the labels of `body` in order. Names are compared after NFC normalization; `name` is the
/// defined label as given in `label_set`.
#[must_use]
pub fn find_label_matches<S: AsRef<str>>(body: &str, label_set: &[S]) -> Vec<LabelMatch> {
    if label_set.is_empty() || !body.contains('[') {
        return Vec::new();
    }
    let mut by_nfc: HashMap<String, &str> = HashMap::new();
    for n in label_set {
        let n = n.as_ref();
        if !n.is_empty() {
            by_nfc.insert(nfc(n), n);
        }
    }
    let lines = scan_body(body);
    let defs = reference_definitions(&lines);
    let mut found: Vec<LabelMatch> = Vec::new();

    for run in build_runs(&lines) {
        let s = run.text.as_str();
        let tokens = tokenize_run(s);
        let brackets = &tokens.brackets;
        if brackets.is_empty() {
            continue;
        }
        let sb = s.as_bytes();
        // Prefix counts: `[` bytes, and `]` or backslash bytes (neither can be in a link reference
        // definition label), before each index of the run text.
        let mut opens = vec![0u32; sb.len() + 1];
        let mut stops = vec![0u32; sb.len() + 1];
        for (k, c) in sb.iter().enumerate() {
            opens[k + 1] = opens[k] + u32::from(*c == b'[');
            stops[k + 1] = stops[k] + u32::from(*c == b']' || *c == b'\\');
        }
        let close_of: HashMap<usize, usize> = brackets.iter().map(|b| (b.open, b.close)).collect();
        // The reference key of `s[from..to]`; `None` when it cannot name a definition.
        let key_of = |from: usize, to: usize| -> Option<String> {
            (stops[to] == stops[from]).then(|| ref_key(&s[from..to]))
        };
        // A bracket pair is link text when `(` follows its `]`, when it is followed by `[ref]` /
        // `[]` naming a link reference definition, or when it names one itself.
        let is_link = |b: &BracketPair| -> bool {
            let own_key = key_of(b.open + 1, b.close);
            if sb.get(b.close + 1) == Some(&b'(')
                || own_key.as_ref().is_some_and(|k| defs.contains(k))
            {
                return true;
            }
            if sb.get(b.close + 1) != Some(&b'[') {
                return false;
            }
            let Some(&ref_close) = close_of.get(&(b.close + 1)) else {
                return false;
            };
            let key = if ref_close == b.close + 2 {
                own_key
            } else {
                key_of(b.close + 2, ref_close)
            };
            key.is_some_and(|k| defs.contains(&k))
        };
        // Bracket pairs nest or are disjoint, so a pair lies inside a link pair exactly when its
        // `[` does. Built on first use.
        let mut in_link: Option<Vec<i32>> = None;
        let strikes = &tokens.strikes;
        for b in brackets {
            // `[name]` directly wrapped by another pair, as in `[[name]]`, is a note link, not a label.
            if b.image
                || opens[b.close] > opens[b.open + 1]
                || (b.open > 0 && close_of.get(&(b.open - 1)) == Some(&(b.close + 1)))
            {
                continue;
            }
            let Some(name) = by_nfc.get(&nfc(&s[b.open + 1..b.close])) else {
                continue;
            };
            let cover = in_link.get_or_insert_with(|| {
                let mut diff = vec![0i32; sb.len() + 2];
                for l in brackets.iter().filter(|l| is_link(l)) {
                    diff[l.open] += 1;
                    diff[l.close + 1] -= 1;
                }
                for k in 1..diff.len() {
                    diff[k] += diff[k - 1];
                }
                diff
            });
            if cover[b.open] > 0 {
                continue;
            }
            // The strikethrough pair with the last opener at or before `b.open - 2` (pairs are
            // disjoint and in order).
            let st = (b.open >= 2)
                .then(|| strikes.partition_point(|p| p.open + 2 <= b.open))
                .and_then(|n| n.checked_sub(1))
                .map(|n| strikes[n]);
            let resolved = st.is_some_and(|p| p.close > b.close);
            let exact = st.filter(|p| p.open + 2 == b.open && p.close == b.close + 1);
            let to = run.offsets[b.close] + 1;
            let wrap = exact.map(|p| (run.offsets[p.open], run.offsets[p.close] + 2));
            let after = stamp_from(body, wrap.map_or(to, |w| w.1));
            let stamp = if wrap.is_some() { after.clone() } else { None };
            found.push(LabelMatch {
                name: (*name).to_string(),
                resolved,
                from: run.offsets[b.open],
                to,
                wrap,
                resolved_at: stamp.as_ref().map(|s| s.time.clone()),
                stamp,
                after,
            });
        }
    }
    found.sort_by_key(|m| m.from);
    found
}

/// Labels of `body` in order (see `find_label_matches`).
#[must_use]
pub fn find_labels<S: AsRef<str>>(body: &str, label_set: &[S]) -> Vec<LabelOccurrence> {
    find_label_matches(body, label_set)
        .into_iter()
        .map(|m| LabelOccurrence {
            name: m.name,
            resolved: m.resolved,
            from: m.from,
            to: m.to,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SET: [&str; 2] = ["중요", "idea"];

    #[test]
    fn finds_and_resolves() {
        let l = find_labels("a [중요] b ~~[idea]~~\n", &SET);
        assert_eq!(l.len(), 2);
        assert!(!l[0].resolved && l[1].resolved);
        assert_eq!(&"a [중요] b ~~[idea]~~\n"[l[0].from..l[0].to], "[중요]");
    }

    #[test]
    fn skips_code_links_images() {
        let body = "`[idea]` [idea](x) ![idea](y) \\[idea]\n\n```\n[idea]\n```\n";
        assert!(find_labels(body, &SET).is_empty());
    }

    #[test]
    fn note_links_are_not_labels() {
        let body = "[[중요]] [중요] [x [중요]] \\[[중요]]";
        let from: Vec<usize> = find_labels(body, &SET).iter().map(|l| l.from).collect();
        assert_eq!(from, vec![11, 23, 35]);
    }

    #[test]
    fn reference_definitions_make_links() {
        assert!(find_labels("[idea]\n\n[idea]: http://x\n", &SET).is_empty());
    }
}
