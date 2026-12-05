//! Label detection (FORMAT.md 6.2). A label is `[name]` where `name` is in the vault's defined
//! label set; resolved = inside GFM strikethrough. Offsets are UTF-8 byte offsets into `body`.

use std::collections::{HashMap, HashSet};

use unicode_normalization::UnicodeNormalization;

use super::inline::{BracketPair, build_runs, tokenize_run};
use super::scan::{LineKind, ScannedLine, scan_body};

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
        // A bracket pair is link text when `(` follows its `]`, when it is followed by `[ref]` /
        // `[]` naming a link reference definition, or when it names one itself.
        let is_link = |b: &BracketPair| -> bool {
            let own = &s[b.open + 1..b.close];
            if s.as_bytes().get(b.close + 1) == Some(&b'(') || defs.contains(&ref_key(own)) {
                return true;
            }
            if s.as_bytes().get(b.close + 1) != Some(&b'[') {
                return false;
            }
            let Some(r) = brackets.iter().find(|r| r.open == b.close + 1) else {
                return false;
            };
            let ref_text = &s[r.open + 1..r.close];
            defs.contains(&ref_key(if ref_text.is_empty() { own } else { ref_text }))
        };
        let links: Vec<&BracketPair> = brackets.iter().filter(|b| is_link(b)).collect();
        // `[name]` directly wrapped by another pair, as in `[[name]]`, is a note link, not a label.
        let wrapped = |b: &BracketPair| -> bool {
            brackets
                .iter()
                .any(|o| o.open + 1 == b.open && o.close == b.close + 1)
        };
        for b in brackets {
            let inside = &s[b.open + 1..b.close];
            if b.image || inside.contains('[') || wrapped(b) {
                continue;
            }
            let Some(name) = by_nfc.get(&nfc(inside)) else {
                continue;
            };
            if links.iter().any(|l| l.open <= b.open && l.close >= b.close) {
                continue;
            }
            let resolved = tokens
                .strikes
                .iter()
                .any(|p| p.open + 2 <= b.open && p.close > b.close);
            let exact = tokens
                .strikes
                .iter()
                .find(|p| p.open + 2 == b.open && p.close == b.close + 1);
            found.push(LabelMatch {
                name: (*name).to_string(),
                resolved,
                from: run.offsets[b.open],
                to: run.offsets[b.close] + 1,
                wrap: exact.map(|p| (run.offsets[p.open], run.offsets[p.close] + 2)),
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
