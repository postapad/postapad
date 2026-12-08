//! Renders the TypeScript files in `packages/protocol/src/gen/` from the Rust types. The test
//! `tests/generated_ts.rs` fails when the committed files differ; `npm run protocol:gen` rewrites them.

use std::fmt::Write as _;

use ts_rs::{Config, TS};

use crate::consts::CONSTANTS;
use crate::ids::{
    AuthToken, Body, ClientName, MsgId, Nameplate, PeerId, ResumeToken, RoomId, SessionId,
};
use crate::message::{
    Ack, Allocate, Allocated, Auth, ClientMessage, ClientSignal, CloseNameplate, ErrorCode, Hello,
    IceServer, Join, Joined, Leave, Limits, PeerEvent, PeerState, Ping, Pong, RelayError,
    RelayMessage, RelaySignal, Welcome,
};

const HEADER: &str = "// Generated from the Rust crate postapad-protocol. Do not edit: run `npm run protocol:gen`.\n";

fn decl<T: TS>(cfg: &Config, out: &mut String) {
    if let Some(docs) = T::docs() {
        out.push_str(&docs);
    }
    let _ = writeln!(out, "export {}\n", T::decl(cfg));
}

/// `(file name, contents)` of every generated file.
#[must_use]
pub fn render() -> Vec<(&'static str, String)> {
    let cfg = Config::new();
    let mut types = String::from(HEADER);
    types.push('\n');
    decl::<MsgId>(&cfg, &mut types);
    decl::<ResumeToken>(&cfg, &mut types);
    decl::<SessionId>(&cfg, &mut types);
    decl::<Nameplate>(&cfg, &mut types);
    decl::<RoomId>(&cfg, &mut types);
    decl::<ClientName>(&cfg, &mut types);
    decl::<AuthToken>(&cfg, &mut types);
    decl::<Body>(&cfg, &mut types);
    decl::<PeerId>(&cfg, &mut types);
    decl::<ClientMessage>(&cfg, &mut types);
    decl::<RelayMessage>(&cfg, &mut types);
    decl::<Auth>(&cfg, &mut types);
    decl::<Hello>(&cfg, &mut types);
    decl::<Allocate>(&cfg, &mut types);
    decl::<Join>(&cfg, &mut types);
    decl::<ClientSignal>(&cfg, &mut types);
    decl::<CloseNameplate>(&cfg, &mut types);
    decl::<Leave>(&cfg, &mut types);
    decl::<Ping>(&cfg, &mut types);
    decl::<Limits>(&cfg, &mut types);
    decl::<IceServer>(&cfg, &mut types);
    decl::<Welcome>(&cfg, &mut types);
    decl::<Allocated>(&cfg, &mut types);
    decl::<Joined>(&cfg, &mut types);
    decl::<Ack>(&cfg, &mut types);
    decl::<RelaySignal>(&cfg, &mut types);
    decl::<Pong>(&cfg, &mut types);
    decl::<PeerState>(&cfg, &mut types);
    decl::<PeerEvent>(&cfg, &mut types);
    decl::<ErrorCode>(&cfg, &mut types);
    decl::<RelayError>(&cfg, &mut types);
    let types = format!("{}\n", types.trim_end());

    let mut consts = String::from(HEADER);
    for (name, value) in CONSTANTS {
        let _ = write!(consts, "\nexport const {name} = {value};");
    }
    consts.push('\n');

    vec![("types.ts", types), ("constants.ts", consts)]
}
