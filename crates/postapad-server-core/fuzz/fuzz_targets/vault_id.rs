//! Vault and note ids from the network: a vault id the server accepts is always one plain path
//! component directly under `vaults/` (no separators, dots, drive letters or reserved names).
#![no_main]
#![forbid(unsafe_code)]

use std::path::{Component, Path};

use libfuzzer_sys::fuzz_target;
use postapad_server_core::data::{is_valid_note_id, is_valid_vault_id};

fuzz_target!(|data: &[u8]| {
    let Ok(id) = std::str::from_utf8(data) else {
        return;
    };
    let _ = is_valid_note_id(id);
    if is_valid_vault_id(id) {
        let mut components = Path::new(id).components();
        assert!(matches!(components.next(), Some(Component::Normal(c)) if c == id));
        assert!(components.next().is_none());
        assert!(!id.contains(['/', '\\', ':', '.']));
        let joined = Path::new("/data/vaults").join(id);
        assert_eq!(joined.parent(), Some(Path::new("/data/vaults")));
    }
});
