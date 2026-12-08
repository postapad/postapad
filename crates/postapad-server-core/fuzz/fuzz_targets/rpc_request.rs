//! The `rpc` channel as a client sends it: fragments are joined under a size limit, the message is
//! parsed as a request, and a storage method's params are checked as the vault thread checks them.
//! Nothing may panic; a joined message never exceeds the limit.
#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use postapad_server_core::net::rpc::{Assembled, Reassembler, parse_request, vault_action};
use postapad_sidecar::Params;
use postapad_sidecar::protocol::Limits;

const LIMIT: usize = 64 * 1024;

fuzz_target!(|data: &[u8]| {
    // The input is a list of fragments: a 2-byte length, then that many bytes.
    let mut r = Reassembler::new(LIMIT);
    let mut rest = data;
    while rest.len() >= 2 {
        let n = usize::from(u16::from_be_bytes([rest[0], rest[1]])).min(rest.len() - 2);
        let (fragment, tail) = rest[2..].split_at(n);
        rest = tail;
        if let Some(Assembled::Message(m)) = r.push(fragment) {
            assert!(m.len() <= LIMIT);
            if let Ok(req) = parse_request(&m)
                && vault_action(&req.method).is_some()
            {
                let _ = Params::parse(&req.method, req.params, &Limits::default());
            }
        }
    }
    let _ = parse_request(data);
});
