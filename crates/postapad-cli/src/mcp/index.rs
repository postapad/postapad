//! The lazy, read-only index behind the MCP tools: the folder scan (shared with the folder vault),
//! the label list, and per-note derived facts (title, labels, links, text) computed on first use
//! and kept while the note's revision is unchanged.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use postapad_core::content::{display_title, find_labels, markdown_body};
use postapad_core::format::parse_note;
use postapad_core::links::{BacklinkIndex, LinkSource, NoteEmbed, NoteLink, find_links};
use postapad_core::vault::{LABELS_FILE_NAME, LabelsFileParse, parse_labels_file, resolve_labels};
use postapad_vault::api::NoteRecord;
use postapad_vault::{ListedNote, ReadOnlyVault};

/// Note texts kept in memory for search, in total; beyond this, search reads files again.
const TEXT_CACHE_BYTES: usize = 128 * 1024 * 1024;
/// Largest label definitions file read.
const MAX_LABELS_FILE_BYTES: usize = 1024 * 1024;

/// A label definition.
#[derive(Debug, Clone)]
pub struct Label {
    pub name: String,
    pub color: &'static str,
}

/// What a note's text says, for the tools.
pub struct Derived {
    rev: String,
    labels_gen: u64,
    pub title: String,
    /// `(name, resolved)` per label occurrence, in body order.
    pub labels: Vec<(String, bool)>,
    pub links: Vec<NoteLink>,
    pub embeds: Vec<NoteEmbed>,
    /// Byte offset of the Markdown body in the text (links and labels are body offsets).
    pub body_offset: usize,
    /// The text, while the cache has room.
    text: Option<String>,
}

pub struct Index {
    vault: ReadOnlyVault,
    refresh_after: Duration,
    last_refresh: Option<Instant>,
    notes: Vec<ListedNote>,
    by_id: HashMap<String, usize>,
    labels: Vec<Label>,
    labels_raw: Option<Vec<u8>>,
    labels_gen: u64,
    derived: HashMap<String, Derived>,
    cached_bytes: usize,
}

/// What the body of one note text says.
struct BodyFacts {
    title: String,
    body_offset: usize,
    labels: Vec<(String, bool)>,
    links: Vec<NoteLink>,
    embeds: Vec<NoteEmbed>,
}

fn body_facts(text: &str, labels: &[String]) -> BodyFacts {
    let parsed = parse_note(text);
    let body = markdown_body(&parsed);
    let found = find_labels(body, labels)
        .into_iter()
        .map(|l| (l.name, l.resolved))
        .collect();
    let scan = find_links(body);
    BodyFacts {
        title: display_title(&parsed),
        body_offset: text.len() - parsed.source.body.len(),
        labels: found,
        links: scan.notes,
        embeds: scan.note_embeds,
    }
}

impl Index {
    #[must_use]
    pub fn new(vault: ReadOnlyVault, refresh_after: Duration) -> Self {
        Index {
            vault,
            refresh_after,
            last_refresh: None,
            notes: Vec::new(),
            by_id: HashMap::new(),
            labels: Vec::new(),
            labels_raw: None,
            labels_gen: 0,
            derived: HashMap::new(),
            cached_bytes: 0,
        }
    }

    /// Rescans the folder now, whatever the age of the last scan.
    pub fn refresh_now(&mut self) -> Result<(), String> {
        self.last_refresh = None;
        self.fresh()
    }

    /// Rescans the folder when the last scan is older than the refresh interval.
    pub fn fresh(&mut self) -> Result<(), String> {
        if self
            .last_refresh
            .is_some_and(|t| t.elapsed() < self.refresh_after)
        {
            return Ok(());
        }
        self.vault
            .refresh()
            .map_err(|e| format!("The vault folder cannot be read: {}", e.message))?;
        self.notes = self.vault.list();
        self.by_id = self
            .notes
            .iter()
            .enumerate()
            .map(|(i, n)| (n.summary.id.clone(), i))
            .collect();
        let by_id = &self.by_id;
        let mut freed = 0;
        self.derived.retain(|id, d| {
            let keep = by_id.contains_key(id);
            if !keep {
                freed += d.text.as_ref().map_or(0, String::len);
            }
            keep
        });
        self.cached_bytes -= freed;
        self.load_labels();
        self.last_refresh = Some(Instant::now());
        Ok(())
    }

    fn load_labels(&mut self) {
        let raw = self
            .vault
            .read_internal(LABELS_FILE_NAME, MAX_LABELS_FILE_BYTES)
            .ok()
            .flatten();
        if raw == self.labels_raw && self.labels_gen > 0 {
            return;
        }
        self.labels = raw
            .as_deref()
            .and_then(|b| std::str::from_utf8(b).ok())
            .map(|text| match parse_labels_file(text) {
                LabelsFileParse::Ok { entries, .. } => resolve_labels(&entries)
                    .into_iter()
                    .map(|l| Label {
                        name: l.name,
                        color: l.color,
                    })
                    .collect(),
                LabelsFileParse::Invalid { .. } => Vec::new(),
            })
            .unwrap_or_default();
        self.labels_raw = raw;
        self.labels_gen += 1;
    }

    /// Notes outside the trash, in path order.
    #[must_use]
    pub fn notes(&self) -> &[ListedNote] {
        &self.notes
    }

    #[must_use]
    pub fn labels(&self) -> &[Label] {
        &self.labels
    }

    /// The listed note with this id (any case).
    #[must_use]
    pub fn note(&self, id: &str) -> Option<&ListedNote> {
        self.by_id
            .get(&id.to_ascii_uppercase())
            .map(|i| &self.notes[*i])
    }

    /// Reads a listed note from disk.
    pub fn read(&self, id: &str) -> Option<NoteRecord> {
        let n = self.note(id)?;
        self.vault.read(&n.summary.id).ok()
    }

    /// The text of a note: from the cache when it has it, else from disk.
    pub fn text(&self, id: &str) -> Option<String> {
        if let Some(t) = self.derived.get(id).and_then(|d| d.text.clone()) {
            return Some(t);
        }
        self.read(id).map(|r| r.text)
    }

    fn is_stale(&self, id: &str, rev: &str) -> bool {
        self.derived
            .get(id)
            .is_none_or(|d| d.rev != rev || d.labels_gen != self.labels_gen)
    }

    fn label_names(&self) -> Vec<String> {
        self.labels.iter().map(|l| l.name.clone()).collect()
    }

    fn store(&mut self, id: String, rev: String, text: String, f: BodyFacts) {
        if let Some(old) = self.derived.remove(&id) {
            self.cached_bytes -= old.text.as_ref().map_or(0, String::len);
        }
        let keep = self.cached_bytes + text.len() <= TEXT_CACHE_BYTES;
        if keep {
            self.cached_bytes += text.len();
        }
        self.derived.insert(
            id,
            Derived {
                rev,
                labels_gen: self.labels_gen,
                title: f.title,
                labels: f.labels,
                links: f.links,
                embeds: f.embeds,
                body_offset: f.body_offset,
                text: keep.then_some(text),
            },
        );
    }

    /// Derived facts of a listed note, computed when missing or stale.
    pub fn derived(&mut self, id: &str) -> Option<&Derived> {
        let n = self.note(id)?;
        let id = n.summary.id.clone();
        let rev = n.summary.rev.clone();
        if self.is_stale(&id, &rev) {
            let text = self.vault.read(&id).ok()?.text;
            let f = body_facts(&text, &self.label_names());
            self.store(id.clone(), rev, text, f);
        }
        self.derived.get(&id)
    }

    /// Computes the derived facts of every listed note, reading the files not seen yet on a few
    /// threads.
    pub fn derive_all(&mut self) {
        const THREADS: usize = 8;
        let stale: Vec<(String, String)> = self
            .notes
            .iter()
            .filter(|n| self.is_stale(&n.summary.id, &n.summary.rev))
            .map(|n| (n.summary.id.clone(), n.summary.rev.clone()))
            .collect();
        if stale.is_empty() {
            return;
        }
        let names = self.label_names();
        let vault = &self.vault;
        let work = |part: &[(String, String)]| -> Vec<(String, String, String, BodyFacts)> {
            part.iter()
                .filter_map(|(id, rev)| {
                    let text = vault.read(id).ok()?.text;
                    let f = body_facts(&text, &names);
                    Some((id.clone(), rev.clone(), text, f))
                })
                .collect()
        };
        let done: Vec<(String, String, String, BodyFacts)> = if stale.len() < 64 {
            work(&stale)
        } else {
            let chunk = stale.len().div_ceil(THREADS);
            std::thread::scope(|s| {
                let handles: Vec<_> = stale
                    .chunks(chunk)
                    .map(|c| s.spawn(move || work(c)))
                    .collect();
                handles
                    .into_iter()
                    .flat_map(|h| h.join().unwrap_or_default())
                    .collect()
            })
        };
        for (id, rev, text, f) in done {
            self.store(id, rev, text, f);
        }
    }

    /// The backlink index over every listed note (call [`Index::derive_all`] first).
    #[must_use]
    pub fn backlink_index(&self) -> BacklinkIndex {
        let mut ix = BacklinkIndex::new();
        for n in &self.notes {
            let Some(d) = self.derived.get(&n.summary.id) else {
                continue;
            };
            ix.update(LinkSource {
                key: n.summary.id.clone(),
                id: Some(n.summary.id.clone()),
                title: d.title.clone(),
                trashed: false,
                links: d.links.clone(),
                embeds: d.embeds.clone(),
            });
        }
        ix
    }

    /// Already-computed derived facts, without reading.
    #[must_use]
    pub fn cached(&self, id: &str) -> Option<&Derived> {
        self.derived.get(id)
    }

    /// The canonical vault folder name (for logs and the resource list).
    #[must_use]
    pub fn vault(&self) -> &ReadOnlyVault {
        &self.vault
    }
}
