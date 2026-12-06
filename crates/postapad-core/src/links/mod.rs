//! Link model (docs/FORMAT.md 6.3, link convention 1): note links `[[target|text]]`, URL links
//! (standard Markdown), quotes and embeds `![[name]]` (6.5). Mirrors `packages/core/src/links`.
//!
//! Offsets are UTF-8 byte offsets into the body; the corpus states UTF-16 code units.

pub mod backlinks;
pub mod blocks;
pub mod find;
pub mod flatten;
pub mod syntax;

pub use backlinks::{
    Backlink, BacklinkIndex, BrokenLink, LinkSource, LinkState, OutgoingProblem, Resolution,
};
pub use blocks::{TopHeading, top_level_blocks};
pub use find::{find_embeds, find_links, find_note_embeds, find_note_links};
pub use flatten::{
    EmbedSkipReason, FlattenNote, FlattenResult, FlattenVault, MAX_EMBED_DEPTH,
    MAX_EXPANDED_EMBEDS, SkippedEmbed, embed_content, flatten_body, flatten_note, note_section,
};
pub use syntax::{
    EmbedInside, FormatNoteLinkOptions, format_embed, format_note_link, format_quote,
    is_openable_url, parse_embed_inside, parse_embed_kind, parse_note_link_inside,
    unescape_markdown,
};

/// Version of the link convention described in FORMAT.md 6.3.
pub const LINK_CONVENTION_VERSION: u32 = 1;

/// What a note link points at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoteLinkTarget {
    /// Target is a ULID: identity (rename-safe). The id is upper case.
    Id(String),
    /// Any other target: matched against display titles (compatibility; not rename-safe).
    Title(String),
}

/// The parts of a note link's inside (the text between `[[` and `]]`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteLinkParts {
    pub target: NoteLinkTarget,
    /// Text after `#` in the target part, unescaped and trimmed.
    pub anchor: Option<String>,
    /// Display text after the separator, unescaped and trimmed.
    pub text: Option<String>,
}

/// One `[[...]]` occurrence in a note body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteLink {
    /// Byte offset of the first `[`.
    pub from: usize,
    /// Byte offset just after the closing `]]`.
    pub to: usize,
    pub target: NoteLinkTarget,
    pub anchor: Option<String>,
    pub text: Option<String>,
    /// The link is the whole first line of a block quote (a quote of the target).
    pub quote: bool,
}

/// How a URL link is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UrlLinkKind {
    /// `[text](url)` or `![alt](url)`.
    Inline,
    /// `<scheme:...>` or `<user@example.com>`.
    Autolink,
    /// A bare `https://...`, `http://...` or `www....` in text (GFM autolink).
    Bare,
    /// A link reference definition line `[label]: url`.
    Definition,
}

impl UrlLinkKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Inline => "inline",
            Self::Autolink => "autolink",
            Self::Bare => "bare",
            Self::Definition => "definition",
        }
    }
}

/// One URL link occurrence in a note body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlLink {
    pub from: usize,
    pub to: usize,
    pub kind: UrlLinkKind,
    /// Destination as written, without `<` `>` and with backslash escapes removed.
    pub href: String,
    /// The URL to open: `href`, `http://` + `href` for `www.`, `mailto:` + `href` for an email.
    pub url: String,
    pub image: bool,
    /// `url` may be opened (outside the app window).
    pub openable: bool,
}

/// A block quote whose first line is a single note link: a quote of that note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuoteBlock {
    /// Index of the quote's link in `LinkScan::notes`.
    pub link: usize,
    /// Byte offset of the first quote line.
    pub from: usize,
    /// Byte offset of the end of the last quote line, before its line ending.
    pub to: usize,
    /// The quoted lines after the first, one quote marker removed, joined by `\n`.
    pub text: String,
}

/// One embed `![[name]]` in a note body (FORMAT.md 6.5): an attached file of the note shown
/// inside it. An embed is never a note link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Embed {
    /// Byte offset of the `!`.
    pub from: usize,
    /// Byte offset just after the closing `]]`.
    pub to: usize,
    /// Attachment name: the inside, escapes removed and trimmed (never empty).
    pub name: String,
    /// Alone on a paragraph line (only spaces and tabs before it, whitespace after it).
    pub block: bool,
}

/// One note embed `![[ID|text]]` in a note body (FORMAT.md 6.6): another note, or a section of
/// it, shown here as if its text were written in this place. It is not a note link and not an
/// attachment embed, but resolves like an id link and counts as a backlink and a graph edge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteEmbed {
    /// Byte offset of the `!`.
    pub from: usize,
    /// Byte offset just after the closing `]]`.
    pub to: usize,
    /// Upper-case id of the embedded note.
    pub id: String,
    /// Heading after `#`, unescaped and trimmed.
    pub anchor: Option<String>,
    /// Display text after the separator, unescaped and trimmed.
    pub text: Option<String>,
    /// A block note embed: alone on its line, indented at most three spaces, paragraph text at
    /// the top level (not a heading, table row, list item or block quote, not a lazy
    /// continuation line). Only block note embeds can be expanded.
    pub block: bool,
}

/// Every link and embed of one note body, in body order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LinkScan {
    pub notes: Vec<NoteLink>,
    pub urls: Vec<UrlLink>,
    pub quotes: Vec<QuoteBlock>,
    /// Attachment embeds (6.5).
    pub embeds: Vec<Embed>,
    /// Note embeds (6.6).
    pub note_embeds: Vec<NoteEmbed>,
}
