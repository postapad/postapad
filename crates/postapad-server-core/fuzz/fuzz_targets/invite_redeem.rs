//! The `redeem` request: params parsing, code normalisation, and the member profile checks that run
//! before any code is compared. Nothing may panic; a normalised code is always 10 characters of the
//! code alphabet.
#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use postapad_server_core::invites::normalize_code;
use postapad_server_core::members::{check_profile, normalize_pub};
use postapad_server_core::net::rpc::parse_redeem;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else {
        return;
    };
    if let Some(code) = normalize_code(text) {
        assert_eq!(code.len(), 10);
        assert!(
            code.iter()
                .all(|c| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(c))
        );
    }
    let _ = normalize_pub(text);
    if let Ok(params) = serde_json::from_str(text)
        && let Ok(p) = parse_redeem(params)
    {
        let _ = normalize_code(&p.code);
        let _ = check_profile(&p.name, &p.person);
    }
});
