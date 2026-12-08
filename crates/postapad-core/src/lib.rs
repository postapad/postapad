//! Postapad note format core: the Rust twin of `packages/core` (format, content and share bundles).
//!
//! The contract is `docs/FORMAT.md`; the shared golden corpus in `fixtures/format/` is the
//! oracle both implementations must pass. No I/O: everything works on text.
//!
//! Offsets and lengths in this crate are UTF-8 byte offsets into the text they refer to. The
//! corpus states UTF-16 code units; `utf16_len` converts for comparison.
#![forbid(unsafe_code)]

pub mod content;
pub mod format;
pub mod ledger;
pub mod links;
pub mod merge;
pub mod sha256;
pub mod share;
pub mod vault;

/// Crate name, used by tools that report which core is in use.
pub const CRATE_NAME: &str = "postapad-core";

/// Length of `text` in UTF-16 code units (the unit of the corpus and of the web editor).
#[must_use]
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke() {
        assert_eq!(CRATE_NAME, "postapad-core");
    }

    #[test]
    fn utf16_units() {
        assert_eq!(utf16_len("a한😀"), 4);
    }
}
