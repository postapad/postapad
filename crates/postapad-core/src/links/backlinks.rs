//! The backlink index (docs/FORMAT.md 6.3.4-6.3.5). Derived from note text in memory: never
//! stored, never writes, can be rebuilt at any time. Mirrors `packages/core/src/links/backlinks.ts`.
//!
//! Keys are ordered by UTF-16 code units, like the TypeScript index, so both give one order.

use std::cmp::Ordering;
use std::collections::HashMap;

use super::{NoteEmbed, NoteLink, NoteLinkTarget};
use crate::format::topic_key;

/// Resolution state of a note link (FORMAT.md 6.3.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    /// Exactly one note outside the trash matches.
    Ok,
    /// The only matches are in the trash.
    Trashed,
    /// No note matches.
    Missing,
    /// Several notes share the id or the title.
    Ambiguous,
}

impl LinkState {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Trashed => "trashed",
            Self::Missing => "missing",
            Self::Ambiguous => "ambiguous",
        }
    }
}

/// A note as the backlink index sees it.
#[derive(Debug, Clone)]
pub struct LinkSource {
    /// Stable key of the note in the vault: its id, or its vault path when unadopted.
    pub key: String,
    /// Valid `id`, or `None` for an unadopted note.
    pub id: Option<String>,
    /// Display title (FORMAT.md 3.5), used to resolve title links.
    pub title: String,
    /// In the trash: its own links are not indexed, links to it resolve as `Trashed`.
    pub trashed: bool,
    /// The note links of its body (`find_links(body).notes`).
    pub links: Vec<NoteLink>,
    /// The note embeds of its body (`find_links(body).note_embeds`); they count as backlinks and
    /// graph edges (6.6).
    pub embeds: Vec<NoteEmbed>,
}

/// A link from `source` that resolves to the note asked about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Backlink {
    /// `LinkSource::key` of the linking note.
    pub source: String,
    /// For a note embed, the equivalent id link (same offsets, `quote` false).
    pub link: NoteLink,
    /// True when the reference is a note embed `![[ID]]` (6.6), false for a note link.
    pub embed: bool,
}

/// A link whose state is not `Ok`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrokenLink {
    pub source: String,
    pub link: NoteLink,
    pub state: LinkState,
}

/// A link of one note whose state is not `Ok`, with the notes that match it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingProblem {
    pub link: NoteLink,
    pub state: LinkState,
    /// Same as `Resolution::keys` for the link's target.
    pub keys: Vec<String>,
}

/// Result of resolving a link target against the index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolution {
    pub state: LinkState,
    /// Keys of the matching live notes (trashed matches when `state` is `Trashed`), ascending
    /// UTF-16 order; empty when missing.
    pub keys: Vec<String>,
}

#[derive(Default)]
struct Space {
    /// Name -> keys of the notes that have it.
    holders: HashMap<String, Vec<String>>,
    /// Name -> links (of notes outside the trash) aimed at it.
    incoming: HashMap<String, Vec<Backlink>>,
}

struct Stored {
    trashed: bool,
    id_name: Option<String>,
    title_name: String,
    id_targets: Vec<String>,
    title_targets: Vec<String>,
    /// The note's own links (empty when it is in the trash), for `broken_from`.
    links: Vec<NoteLink>,
}

/// Compares by UTF-16 code units.
fn by_units(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn by_source_then_offset(a: (&str, usize), b: (&str, usize)) -> Ordering {
    by_units(a.0, b.0).then(a.1.cmp(&b.1))
}

fn drop_incoming(space: &mut Space, names: &[String], key: &str) {
    for name in names {
        if let Some(list) = space.incoming.get_mut(name) {
            list.retain(|b| b.source != key);
            if list.is_empty() {
                space.incoming.remove(name);
            }
        }
    }
}

fn drop_holder(space: &mut Space, name: &str, key: &str) {
    if let Some(list) = space.holders.get_mut(name) {
        list.retain(|k| k != key);
        if list.is_empty() {
            space.holders.remove(name);
        }
    }
}

/// In-memory backlink index. `update` costs the note's old and new links; `resolve` and
/// `backlinks` cost the matching notes and the links aimed at them, not the vault size.
#[derive(Default)]
pub struct BacklinkIndex {
    notes: HashMap<String, Stored>,
    ids: Space,
    titles: Space,
}

impl BacklinkIndex {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of indexed notes.
    #[must_use]
    pub fn len(&self) -> usize {
        self.notes.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.notes.is_empty()
    }

    /// Adds or replaces one note.
    pub fn update(&mut self, source: LinkSource) {
        self.remove(&source.key);
        let id_name = source.id.as_ref().map(|i| i.to_uppercase());
        let mut id_targets = Vec::new();
        let mut title_targets = Vec::new();
        if !source.trashed {
            // A note embed counts like an id link (6.6).
            let as_links = source.embeds.iter().map(|e| {
                (
                    NoteLink {
                        from: e.from,
                        to: e.to,
                        target: NoteLinkTarget::Id(e.id.clone()),
                        anchor: e.anchor.clone(),
                        text: e.text.clone(),
                        quote: false,
                    },
                    true,
                )
            });
            for (link, embed) in source
                .links
                .iter()
                .cloned()
                .map(|l| (l, false))
                .chain(as_links)
            {
                let (space, name, targets) = match &link.target {
                    NoteLinkTarget::Id(id) => (&mut self.ids, id.to_uppercase(), &mut id_targets),
                    NoteLinkTarget::Title(t) => {
                        (&mut self.titles, topic_key(t), &mut title_targets)
                    }
                };
                targets.push(name.clone());
                space.incoming.entry(name).or_default().push(Backlink {
                    source: source.key.clone(),
                    link,
                    embed,
                });
            }
        }
        let title_name = topic_key(&source.title);
        if let Some(n) = &id_name {
            self.ids
                .holders
                .entry(n.clone())
                .or_default()
                .push(source.key.clone());
        }
        self.titles
            .holders
            .entry(title_name.clone())
            .or_default()
            .push(source.key.clone());
        self.notes.insert(
            source.key,
            Stored {
                trashed: source.trashed,
                id_name,
                title_name,
                id_targets,
                title_targets,
                links: if source.trashed {
                    Vec::new()
                } else {
                    source.links
                },
            },
        );
    }

    /// Removes a note by key (unknown keys are ignored).
    pub fn remove(&mut self, key: &str) {
        let Some(old) = self.notes.remove(key) else {
            return;
        };
        if let Some(n) = &old.id_name {
            drop_holder(&mut self.ids, n, key);
        }
        drop_holder(&mut self.titles, &old.title_name, key);
        drop_incoming(&mut self.ids, &old.id_targets, key);
        drop_incoming(&mut self.titles, &old.title_targets, key);
    }

    fn resolve_in(&self, space: &Space, name: &str) -> Resolution {
        let Some(found) = space.holders.get(name) else {
            return Resolution {
                state: LinkState::Missing,
                keys: Vec::new(),
            };
        };
        let (mut live, mut trashed) = (Vec::new(), Vec::new());
        for k in found {
            // A holder always has a stored note; treat a missing one as trashed-neutral.
            match self.notes.get(k) {
                Some(s) if s.trashed => trashed.push(k.clone()),
                _ => live.push(k.clone()),
            }
        }
        if live.is_empty() {
            trashed.sort_by(|a, b| by_units(a, b));
            return Resolution {
                state: LinkState::Trashed,
                keys: trashed,
            };
        }
        live.sort_by(|a, b| by_units(a, b));
        Resolution {
            state: if live.len() == 1 {
                LinkState::Ok
            } else {
                LinkState::Ambiguous
            },
            keys: live,
        }
    }

    /// Resolves a target as seen from any note.
    #[must_use]
    pub fn resolve(&self, target: &NoteLinkTarget) -> Resolution {
        match target {
            NoteLinkTarget::Id(id) => self.resolve_in(&self.ids, &id.to_uppercase()),
            NoteLinkTarget::Title(t) => self.resolve_in(&self.titles, &topic_key(t)),
        }
    }

    /// Links from other notes outside the trash that resolve (state `Ok`) to the note with
    /// `key`, ordered by source key, then offset. A note's links to itself are not backlinks.
    #[must_use]
    pub fn backlinks(&self, key: &str) -> Vec<Backlink> {
        let Some(me) = self.notes.get(key) else {
            return Vec::new();
        };
        let own = [
            (&self.ids, me.id_name.as_deref()),
            (
                &self.titles,
                (!me.title_name.is_empty()).then_some(me.title_name.as_str()),
            ),
        ];
        let mut out = Vec::new();
        for (space, name) in own {
            let Some(name) = name else { continue };
            let Some(list) = space.incoming.get(name) else {
                continue;
            };
            let r = self.resolve_in(space, name);
            if r.state != LinkState::Ok || r.keys.first().map(String::as_str) != Some(key) {
                continue;
            }
            out.extend(list.iter().filter(|b| b.source != key).cloned());
        }
        out.sort_by(|a, b| {
            by_source_then_offset((&a.source, a.link.from), (&b.source, b.link.from))
        });
        out
    }

    /// Links of the note with `key` whose state is not `Ok`, in body order, with the matching
    /// keys. Empty for an unknown or trashed note. Same entries as `broken` for that source.
    #[must_use]
    pub fn broken_from(&self, key: &str) -> Vec<OutgoingProblem> {
        let Some(me) = self.notes.get(key) else {
            return Vec::new();
        };
        let mut out: Vec<OutgoingProblem> = me
            .links
            .iter()
            .filter_map(|link| {
                let r = self.resolve(&link.target);
                (r.state != LinkState::Ok).then(|| OutgoingProblem {
                    link: link.clone(),
                    state: r.state,
                    keys: r.keys,
                })
            })
            .collect();
        out.sort_by_key(|p| p.link.from);
        out
    }

    /// Links of notes outside the trash whose state is not `Ok`, ordered by source key, then
    /// offset.
    #[must_use]
    pub fn broken(&self) -> Vec<BrokenLink> {
        let mut out = Vec::new();
        for space in [&self.ids, &self.titles] {
            for (name, list) in &space.incoming {
                let state = self.resolve_in(space, name).state;
                if state == LinkState::Ok {
                    continue;
                }
                // A note embed is a backlink and a graph edge, not a broken link to report.
                out.extend(list.iter().filter(|b| !b.embed).map(|b| BrokenLink {
                    source: b.source.clone(),
                    link: b.link.clone(),
                    state,
                }));
            }
        }
        out.sort_by(|a, b| {
            by_source_then_offset((&a.source, a.link.from), (&b.source, b.link.from))
        });
        out
    }
}

impl FromIterator<LinkSource> for BacklinkIndex {
    fn from_iter<I: IntoIterator<Item = LinkSource>>(sources: I) -> Self {
        let mut ix = Self::new();
        for s in sources {
            ix.update(s);
        }
        ix
    }
}
