//! Folder vault storage for Postapad. This crate is a scaffold; the store is added later.
#![forbid(unsafe_code)]

/// Name of this crate, reported by the scaffold smoke test.
pub const CRATE_NAME: &str = "postapad-vault";

#[cfg(test)]
mod tests {
    use super::CRATE_NAME;

    #[test]
    fn crate_name_is_set() {
        assert_eq!(CRATE_NAME, "postapad-vault");
    }
}
