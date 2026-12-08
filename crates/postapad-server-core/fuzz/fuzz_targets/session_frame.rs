//! Session frames (the plaintext of a secure-link frame) as a client sends them: decoding never
//! panics, and a decoded frame encodes back to bytes that decode to the same frame.
#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use postapad_protocol::session::wire::{decode_session_frame, encode_session_frame};

fuzz_target!(|data: &[u8]| {
    if let Ok(frame) = decode_session_frame(data) {
        let bytes = encode_session_frame(&frame).expect("a decoded frame encodes");
        assert_eq!(decode_session_frame(&bytes), Ok(frame));
    }
});
