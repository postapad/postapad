//! The part of a note that the Markdown body conventions (FORMAT.md 6: checkboxes, labels,
//! links) apply to.

use crate::format::parse::ParsedNote;

/// The body to scan for checkboxes, labels and links: the note's body, or `""` for a code note
/// (FORMAT.md 3.3), whose whole body is code. Full-text search still uses the whole body.
#[must_use]
pub fn markdown_body(note: &ParsedNote) -> &str {
    if note.metadata.known.is_code_note() {
        ""
    } else {
        &note.source.body
    }
}
