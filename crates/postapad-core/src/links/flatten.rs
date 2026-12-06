//! Note embeds (docs/FORMAT.md 6.6): which embeds expand, the content they show, and flattening
//! a body into one text. Pure functions over note texts the caller passes in: nothing is read,
//! written or fetched, so showing, printing and exporting all use the same rules. Mirrors
//! `packages/core/src/links/flatten.ts`.

use std::collections::HashMap;

use super::blocks::top_level_blocks;
use super::find::find_links;
use crate::content::scan::scan_body;
use crate::content::title::line_title_text;
use crate::format::lines::{first_line_ending, split_lines, trim_whitespace};
use crate::format::topic_key;

/// Deepest level of embeds that is expanded: an embed in the note itself has depth 1.
pub const MAX_EMBED_DEPTH: usize = 5;
/// Most embeds expanded for one note, in text order.
pub const MAX_EXPANDED_EMBEDS: usize = 500;

/// A note as flattening sees it.
#[derive(Debug, Clone)]
pub struct FlattenNote {
    /// Stable key in the vault (its id, or its vault path when unadopted).
    pub key: String,
    /// Valid `id`, or `None`: an unadopted note cannot be embedded.
    pub id: Option<String>,
    pub trashed: bool,
    /// The note is a code note: `code` is `true` or a non-empty language id (3.3).
    pub code: bool,
    /// The language id of a code note, when `code` is a string.
    pub language: Option<String>,
    /// The text after the frontmatter (3.1).
    pub body: String,
}

/// The notes flattening may read.
#[derive(Debug, Default)]
pub struct FlattenVault {
    notes: Vec<FlattenNote>,
    by_key: HashMap<String, usize>,
    by_id: HashMap<String, Vec<usize>>,
}

impl FlattenVault {
    /// Builds a vault from notes (cost proportional to their number).
    #[must_use]
    pub fn new(notes: impl IntoIterator<Item = FlattenNote>) -> Self {
        let mut v = Self::default();
        for n in notes {
            let i = v.notes.len();
            v.by_key.insert(n.key.clone(), i);
            if let Some(id) = &n.id {
                v.by_id.entry(id.to_uppercase()).or_default().push(i);
            }
            v.notes.push(n);
        }
        v
    }

    #[must_use]
    pub fn note(&self, key: &str) -> Option<&FlattenNote> {
        self.by_key.get(key).map(|&i| &self.notes[i])
    }

    /// Every note (also in the trash) with this id, upper case.
    #[must_use]
    pub fn by_id(&self, id: &str) -> Vec<&FlattenNote> {
        self.by_id
            .get(id)
            .map(|v| v.iter().map(|&i| &self.notes[i]).collect())
            .unwrap_or_default()
    }
}

/// Why a block note embed is shown as a link instead of its content (6.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbedSkipReason {
    Missing,
    Trashed,
    Ambiguous,
    NoHeading,
    Loop,
    TooDeep,
    TooMany,
}

impl EmbedSkipReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Trashed => "trashed",
            Self::Ambiguous => "ambiguous",
            Self::NoHeading => "no-heading",
            Self::Loop => "loop",
            Self::TooDeep => "too-deep",
            Self::TooMany => "too-many",
        }
    }
}

/// A block note embed that was not expanded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedEmbed {
    /// Key of the note whose text holds the embed.
    pub note: String,
    /// Byte offsets of the embed in the text that was flattened: the note's body, or the section
    /// an anchored embed took.
    pub from: usize,
    pub to: usize,
    pub reason: EmbedSkipReason,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlattenResult {
    pub text: String,
    /// Number of embeds expanded, at any depth.
    pub expanded: usize,
    /// Block note embeds shown as links, in the order they were met (pre-order).
    pub skipped: Vec<SkippedEmbed>,
}

fn is_blank(s: &str) -> bool {
    trim_whitespace(s).is_empty()
}

/// The longest run of backticks in `s`.
fn longest_backtick_run(s: &str) -> usize {
    let (mut best, mut run) = (0, 0);
    for c in s.chars() {
        run = if c == '`' { run + 1 } else { 0 };
        best = best.max(run);
    }
    best
}

/// The text of the first top-level heading titled `anchor` and its section, or `None` (6.6).
#[must_use]
pub fn note_section(body: &str, anchor: &str) -> Option<String> {
    let lines = scan_body(body);
    let (_, headings) = top_level_blocks(&lines);
    let want = topic_key(anchor);
    for (i, h) in headings.iter().enumerate() {
        let last = if h.setext { h.last - 1 } else { h.last };
        let title = lines[h.line..=last]
            .iter()
            .map(line_title_text)
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if topic_key(&title) != want {
            continue;
        }
        let end = headings[i + 1..]
            .iter()
            .find(|n| n.level <= h.level)
            .map_or(body.len(), |n| lines[n.line].start);
        return Some(body[lines[h.line].start..end].to_string());
    }
    None
}

/// The content of a note for an embed, before its own embeds are expanded: its body, or its
/// section for `anchor`; `None` when `anchor` finds no heading. A code note has no sections.
#[must_use]
pub fn embed_content(note: &FlattenNote, anchor: Option<&str>) -> Option<String> {
    match anchor {
        None => Some(note.body.clone()),
        Some(_) if note.code => None,
        Some(a) => note_section(&note.body, a),
    }
}

struct Run<'a> {
    vault: &'a FlattenVault,
    eol: &'static str,
    expanded: usize,
    skipped: Vec<SkippedEmbed>,
}

/// A text's lines joined by `eol`, without leading and trailing blank lines.
fn trim_blank_lines(text: &str, eol: &str) -> String {
    let lines = split_lines(text);
    let mut a = 0;
    let mut b = lines.len();
    while a < b && is_blank(lines[a].text) {
        a += 1;
    }
    while b > a && is_blank(lines[b - 1].text) {
        b -= 1;
    }
    lines[a..b]
        .iter()
        .map(|l| l.text)
        .collect::<Vec<_>>()
        .join(eol)
}

/// A code note as one fenced block (6.6, flattening step 3).
fn fenced_code(note: &FlattenNote, eol: &str) -> String {
    let fence = "`".repeat(3.max(longest_backtick_run(&note.body) + 1));
    let lang = note.language.as_deref().unwrap_or("");
    let mut lines: Vec<&str> = split_lines(&note.body).iter().map(|l| l.text).collect();
    while lines.last().is_some_and(|l| is_blank(l)) {
        lines.pop();
    }
    format!("{fence}{lang}{eol}{}{eol}{fence}", lines.join(eol))
}

/// Flattens `text` (a body or a section of a note, held by `holder`) whose embeds have depth
/// `depth`.
fn flatten(
    run: &mut Run,
    holder: &str,
    text: &str,
    depth: usize,
    path: &mut Vec<String>,
) -> String {
    if !text.contains("![[") {
        return text.to_string();
    }
    let embeds: Vec<_> = find_links(text)
        .note_embeds
        .into_iter()
        .filter(|e| e.block)
        .collect();
    if embeds.is_empty() {
        return text.to_string();
    }
    let lines = split_lines(text);
    let mut out = String::new();
    let mut copied = 0;
    // Lines that held an expanded embed (also those removed because their content was empty).
    let mut expanded_lines: Vec<usize> = Vec::new();
    for e in embeds {
        let skip = |run: &mut Run, reason: EmbedSkipReason| {
            run.skipped.push(SkippedEmbed {
                note: holder.to_string(),
                from: e.from,
                to: e.to,
                reason,
            });
        };
        let all = run.vault.by_id(&e.id.to_uppercase());
        let live: Vec<&FlattenNote> = all.iter().copied().filter(|n| !n.trashed).collect();
        if live.len() != 1 {
            let reason = if live.len() > 1 {
                EmbedSkipReason::Ambiguous
            } else if all.is_empty() {
                EmbedSkipReason::Missing
            } else {
                EmbedSkipReason::Trashed
            };
            skip(run, reason);
            continue;
        }
        let note = live[0];
        let Some(raw) = embed_content(note, e.anchor.as_deref()) else {
            skip(run, EmbedSkipReason::NoHeading);
            continue;
        };
        if path.contains(&note.key) {
            skip(run, EmbedSkipReason::Loop);
            continue;
        }
        if depth > MAX_EMBED_DEPTH {
            skip(run, EmbedSkipReason::TooDeep);
            continue;
        }
        if run.expanded >= MAX_EXPANDED_EMBEDS {
            skip(run, EmbedSkipReason::TooMany);
            continue;
        }
        run.expanded += 1;
        let n = lines
            .partition_point(|l| l.start <= e.from)
            .saturating_sub(1);
        expanded_lines.push(n);
        let content = if note.code {
            fenced_code(note, run.eol)
        } else {
            path.push(note.key.clone());
            let inner = flatten(run, &note.key, &raw, depth + 1, path);
            path.pop();
            trim_blank_lines(&inner, run.eol)
        };
        let line = &lines[n];
        let line_end = line.start + line.text.len() + line.eol.len();
        let before = n.checked_sub(1).map(|b| &lines[b]);
        let after = lines.get(n + 1);
        let mut rep = String::new();
        if !content.is_empty() || note.code {
            if before.is_some_and(|b| !is_blank(b.text)) && !expanded_lines.contains(&(n - 1)) {
                rep.push_str(run.eol);
            }
            rep.push_str(&content);
            if !line.eol.is_empty() {
                rep.push_str(run.eol);
            }
            if after.is_some_and(|a| !is_blank(a.text)) {
                rep.push_str(run.eol);
            }
        }
        out.push_str(&text[copied..line.start]);
        out.push_str(&rep);
        copied = line_end;
    }
    out.push_str(&text[copied..]);
    out
}

/// Flattens the body of the note `root_key` (6.6): each expanded block note embed is replaced by
/// its content. Also reports the embeds that were not expanded and why. A root that is unknown
/// or a code note gives its body unchanged. Never changes a stored text.
#[must_use]
pub fn flatten_note(root_key: &str, vault: &FlattenVault) -> FlattenResult {
    let Some(root) = vault.note(root_key) else {
        return FlattenResult {
            text: String::new(),
            expanded: 0,
            skipped: Vec::new(),
        };
    };
    if root.code {
        return FlattenResult {
            text: root.body.clone(),
            expanded: 0,
            skipped: Vec::new(),
        };
    }
    let mut run = Run {
        vault,
        eol: first_line_ending(&root.body),
        expanded: 0,
        skipped: Vec::new(),
    };
    let text = flatten(
        &mut run,
        &root.key,
        &root.body,
        1,
        &mut vec![root.key.clone()],
    );
    FlattenResult {
        text,
        expanded: run.expanded,
        skipped: run.skipped,
    }
}

/// `flatten_note(root_key, vault).text`.
#[must_use]
pub fn flatten_body(root_key: &str, vault: &FlattenVault) -> String {
    flatten_note(root_key, vault).text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::links::{BacklinkIndex, LinkSource};

    const A: &str = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
    const B: &str = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";

    fn note(key: &str, id: &str, body: &str) -> FlattenNote {
        FlattenNote {
            key: key.into(),
            id: Some(id.into()),
            trashed: false,
            code: false,
            language: None,
            body: body.into(),
        }
    }

    #[test]
    fn setext_and_indented_lines_are_not_block_embeds() {
        let s = find_links(&format!("![[{A}]]\n---\n\n![[{B}]]\n"));
        let blocks: Vec<bool> = s.note_embeds.iter().map(|e| e.block).collect();
        assert_eq!(blocks, [false, true]);
        let s = find_links(&format!("para\n    ![[{A}]]\n"));
        assert!(!s.note_embeds[0].block);
    }

    #[test]
    fn embeds_are_backlinks_not_broken_links() {
        let scan = find_links(&format!(
            "x\n\n![[{B}|b]]\n![[01JFD3Q8ZK7W2N5V9XGMRT4B6Z]]\n"
        ));
        let mut ix = BacklinkIndex::new();
        ix.update(LinkSource {
            key: "a".into(),
            id: Some(A.into()),
            title: "A".into(),
            trashed: false,
            links: vec![],
            embeds: scan.note_embeds,
        });
        ix.update(LinkSource {
            key: "b".into(),
            id: Some(B.into()),
            title: "B".into(),
            trashed: false,
            links: vec![],
            embeds: vec![],
        });
        let b = ix.backlinks("b");
        assert_eq!((b.len(), b[0].embed, b[0].link.from), (1, true, 3));
        assert!(ix.broken().is_empty());
    }

    #[test]
    fn reports_skipped_embeds_and_limits() {
        let vault = FlattenVault::new([
            note("a", A, &format!("![[{B}#Nope]]\n\n![[{A}]]\n")),
            note("b", B, "# Yes\n"),
        ]);
        let r = flatten_note("a", &vault);
        let reasons: Vec<_> = r.skipped.iter().map(|s| s.reason).collect();
        assert_eq!(reasons, [EmbedSkipReason::NoHeading, EmbedSkipReason::Loop]);
        let many = format!("![[{B}]]\n").repeat(502);
        let vault = FlattenVault::new([note("a", A, &many), note("b", B, "x\n")]);
        let r = flatten_note("a", &vault);
        assert_eq!(r.expanded, 500);
        assert_eq!(r.skipped.len(), 2);
    }
}
