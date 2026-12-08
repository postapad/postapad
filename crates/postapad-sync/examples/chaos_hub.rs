//! A stdio host for one `NoteHub`, used by `scripts/e2e/sync-chaos.mjs` to drive the Rust hub from
//! TypeScript clients through the WebSocket chaos proxy. Test support only: it has no authentication and
//! trusts its parent process completely.
//!
//! Messages in both directions are `op:u8, peer:u32 BE, len:u32 BE, payload`.
//!
//! In: 1 connect (payload: role 0 owner / 1 editor / 2 viewer), 2 disconnect, 3 sync frame, 4 policy JSON,
//! 5 set mode (0 co-edit / 1 exclusive / 2 view), 6 set blocked (0/1), 7 set role (as connect), 8 state query.
//! Out: 3 sync frame for `peer`, 4 policy JSON for `peer`, 9 the hub's encoded state (answer to 8).
//!
//! `cargo run -p postapad-sync --example chaos_hub`

use std::io::{self, Read, Write};

use postapad_sync::doc::LineageInfo;
use postapad_sync::hub::{
    HubLimits, HubOptions, HubOutput, Identity, NoteHub, Outgoing, PeerId, Target,
};
use postapad_sync::policy::{Mode, PolicyMessage, Role};

const NOTE_ID: &str = "01JF0000000000000000000001";
const LINEAGE: &str = "01JF00000000000000000000A1";
const FILE: &str = "---\nid: 01JF0000000000000000000001\ntitle: T\n---\nstart\n";

fn role_of(b: u8) -> Role {
    match b {
        0 => Role::Owner,
        2 => Role::Viewer,
        _ => Role::Editor,
    }
}

fn mode_of(b: u8) -> Mode {
    match b {
        1 => Mode::Exclusive,
        2 => Mode::View,
        _ => Mode::CoEdit,
    }
}

fn message(out: &mut impl Write, op: u8, peer: PeerId, payload: &[u8]) -> io::Result<()> {
    let peer = u32::try_from(peer).unwrap_or(u32::MAX);
    let len = u32::try_from(payload.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
    out.write_all(&[op])?;
    out.write_all(&peer.to_be_bytes())?;
    out.write_all(&len.to_be_bytes())?;
    out.write_all(payload)
}

fn dispatch(hub: &mut NoteHub, out: &mut impl Write, o: &HubOutput) -> io::Result<()> {
    for item in &o.send {
        let (to, op, bytes) = match item {
            Outgoing::Awareness { .. } => continue,
            Outgoing::Sync { to, frame } => (*to, 3, frame.clone()),
            Outgoing::Policy { to, message } => (*to, 4, message.encode().into_bytes()),
        };
        let subs = hub.subscribers();
        let targets: Vec<PeerId> = match to {
            Target::All => subs,
            Target::Peer(p) => vec![p],
            Target::Except(p) => subs.into_iter().filter(|s| *s != p).collect(),
        };
        for p in targets {
            message(out, op, p, &bytes)?;
        }
    }
    // The runtime writes the file as soon as it can.
    if let Some(w) = hub.take_write() {
        hub.written(&w);
    }
    out.flush()
}

fn main() -> io::Result<()> {
    let mut hub = NoteHub::open(
        FILE,
        &LineageInfo {
            note_id: NOTE_ID.into(),
            lineage: LINEAGE.into(),
            epoch: 1,
        },
        &HubOptions {
            host: Identity {
                device_id: "host".into(),
                name: "Host".into(),
            },
            client_id: Some(1),
            limits: HubLimits::default(),
        },
    )
    .map_err(|e| io::Error::other(e.to_string()))?;
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    loop {
        let mut head = [0u8; 9];
        if stdin.read_exact(&mut head).is_err() {
            return Ok(());
        }
        let op = head[0];
        let peer = PeerId::from(u32::from_be_bytes([head[1], head[2], head[3], head[4]]));
        let len = u32::from_be_bytes([head[5], head[6], head[7], head[8]]) as usize;
        let mut payload = vec![0u8; len];
        stdin.read_exact(&mut payload)?;
        let first = payload.first().copied().unwrap_or(1);
        let out = match op {
            1 => {
                hub.connect(
                    peer,
                    Identity {
                        device_id: format!("device-{peer}"),
                        name: format!("Guest {peer}"),
                    },
                    role_of(first),
                );
                None
            }
            2 => Some(hub.disconnect(peer)),
            3 => Some(hub.handle_frame(peer, &payload)),
            4 => std::str::from_utf8(&payload)
                .ok()
                .and_then(PolicyMessage::decode)
                .and_then(|m| hub.handle_policy(peer, &m)),
            5 => Some(hub.set_mode(mode_of(first))),
            6 => Some(hub.set_blocked(first != 0)),
            7 => Some(hub.set_role(peer, role_of(first))),
            8 => {
                message(&mut stdout, 9, 0, &hub.encode_state())?;
                stdout.flush()?;
                None
            }
            _ => None,
        };
        if let Some(out) = out {
            dispatch(&mut hub, &mut stdout, &out)?;
        }
    }
}
