//! Postapad note format core. Placeholder: the format twin lands later.
#![forbid(unsafe_code)]

/// Crate name, used by tools that report which core is in use.
pub const CRATE_NAME: &str = "postapad-core";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke() {
        assert_eq!(CRATE_NAME, "postapad-core");
    }
}
