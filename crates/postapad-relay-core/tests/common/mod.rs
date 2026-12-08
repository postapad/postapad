//! Test harness: a relay plus per-connection inboxes, with a deterministic id source.
#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};

use postapad_protocol::message::{ErrorCode, PeerState, RelayMessage};
use postapad_protocol::{Body, MsgId, PeerId, RoomId};
use postapad_relay_core::{
    Auth, CloseReason, Config, ConnId, IpKey, Millis, Output, PublicAuth, Relay, SeededEntropy,
};

pub struct Net {
    pub relay: Relay<SeededEntropy>,
    pub now: Millis,
    pub inbox: BTreeMap<ConnId, Vec<RelayMessage>>,
    pub frames: BTreeMap<ConnId, Vec<Vec<u8>>>,
    pub closed: BTreeMap<ConnId, CloseReason>,
    /// Every output, as text, in order (for determinism checks).
    pub transcript: Vec<String>,
    next_id: u64,
    next_conn: u64,
}

impl Net {
    pub fn new(cfg: Config, seed: u64) -> Self {
        Self::with_auth(cfg, Box::new(PublicAuth), seed)
    }

    pub fn with_auth(cfg: Config, auth: Box<dyn Auth>, seed: u64) -> Self {
        Self {
            relay: Relay::new(cfg, auth, SeededEntropy::new(seed)),
            now: 1_000,
            inbox: BTreeMap::new(),
            frames: BTreeMap::new(),
            closed: BTreeMap::new(),
            transcript: Vec::new(),
            next_id: 0,
            next_conn: 0,
        }
    }

    pub fn id(&mut self) -> MsgId {
        self.next_id += 1;
        MsgId::from_parts(self.next_id, u128::from(self.next_id) * 0x9E37_79B9)
    }

    pub fn apply(&mut self, outs: Vec<Output>) {
        for o in outs {
            match o {
                Output::Send { conn, msg } => {
                    assert!(
                        !self.closed.contains_key(&conn),
                        "send to a closed connection"
                    );
                    self.transcript
                        .push(format!("{} {}", conn.0, msg.to_text()));
                    self.inbox.entry(conn).or_default().push(*msg);
                }
                Output::Forward { conn, frame } => {
                    assert!(
                        !self.closed.contains_key(&conn),
                        "forward to a closed connection"
                    );
                    self.transcript
                        .push(format!("{} bin {}", conn.0, frame.len()));
                    self.frames.entry(conn).or_default().push(frame);
                }
                Output::Close { conn, reason } => {
                    self.transcript.push(format!("{} close {reason:?}", conn.0));
                    self.closed.insert(conn, reason);
                }
            }
        }
        self.relay.audit().expect("invariants hold");
    }

    pub fn connect_ip(&mut self, ip: u64) -> ConnId {
        self.next_conn += 1;
        let c = ConnId(self.next_conn);
        let o = self.relay.connect(self.now, c, IpKey(ip));
        self.apply(o);
        c
    }

    pub fn connect(&mut self) -> ConnId {
        self.connect_ip(1)
    }

    pub fn send(&mut self, c: ConnId, text: &str) {
        let o = self.relay.on_text(self.now, c, text);
        self.apply(o);
    }

    pub fn send_bin(&mut self, c: ConnId, bytes: &[u8]) {
        let o = self.relay.on_binary(self.now, c, bytes);
        self.apply(o);
    }

    pub fn hello(&mut self, c: ConnId) -> PeerId {
        self.send(c, r#"{"t":"hello","v":1,"client":"postapad-test/0"}"#);
        match self.take(c).first() {
            Some(RelayMessage::Welcome(w)) => w.peer_id,
            other => panic!("expected welcome, got {other:?}"),
        }
    }

    pub fn connect_hello(&mut self) -> (ConnId, PeerId) {
        let c = self.connect();
        let p = self.hello(c);
        (c, p)
    }

    pub fn disconnect(&mut self, c: ConnId) {
        let o = self.relay.on_disconnect(self.now, c);
        self.apply(o);
    }

    pub fn advance(&mut self, ms: u64) {
        self.now += ms;
        let o = self.relay.tick(self.now);
        self.apply(o);
    }

    pub fn take(&mut self, c: ConnId) -> Vec<RelayMessage> {
        self.inbox.remove(&c).unwrap_or_default()
    }

    pub fn allocate(&mut self, c: ConnId) -> RoomId {
        let id = self.id();
        self.send(c, &format!(r#"{{"t":"allocate","id":"{id}"}}"#));
        match self.take(c).pop() {
            Some(RelayMessage::Allocated(a)) => a.nameplate.room(),
            other => panic!("expected allocated, got {other:?}"),
        }
    }

    /// Sends a join and returns the reply (and anything delivered with it).
    pub fn join(&mut self, c: ConnId, room: &RoomId, resume: Option<&str>) -> Vec<RelayMessage> {
        let id = self.id();
        self.join_with_id(c, &id, room, resume)
    }

    pub fn join_with_id(
        &mut self,
        c: ConnId,
        id: &MsgId,
        room: &RoomId,
        resume: Option<&str>,
    ) -> Vec<RelayMessage> {
        let r = resume.map_or(String::new(), |t| format!(r#","resume":"{t}""#));
        self.send(
            c,
            &format!(r#"{{"t":"join","id":"{id}","room":"{room}"{r}}}"#),
        );
        self.take(c)
    }

    pub fn signal(&mut self, c: ConnId, room: &RoomId, to: Option<PeerId>, tag: u8) -> MsgId {
        let id = self.id();
        self.signal_with_id(c, &id, room, to, tag);
        id
    }

    pub fn signal_with_id(
        &mut self,
        c: ConnId,
        id: &MsgId,
        room: &RoomId,
        to: Option<PeerId>,
        tag: u8,
    ) {
        let body = Body::from_bytes(&[tag, 1, 2, 3]).unwrap();
        let to = to.map_or(String::new(), |p| format!(r#","to":{}"#, p.0));
        self.send(
            c,
            &format!(
                r#"{{"t":"signal","id":"{id}","room":"{room}"{to},"body":"{}"}}"#,
                body.as_str()
            ),
        );
    }
}

pub fn joined(msgs: &[RelayMessage]) -> (PeerId, Vec<PeerId>, String) {
    for m in msgs {
        if let RelayMessage::Joined(j) = m {
            return (j.peer, j.peers.clone(), j.resume.as_str().to_string());
        }
    }
    panic!("no joined in {msgs:?}");
}

pub fn error_code(msgs: &[RelayMessage]) -> Option<ErrorCode> {
    msgs.iter().find_map(|m| match m {
        RelayMessage::Error(e) => Some(e.code),
        _ => None,
    })
}

pub fn peer_events(msgs: &[RelayMessage]) -> Vec<(PeerId, PeerState)> {
    msgs.iter()
        .filter_map(|m| match m {
            RelayMessage::Peer(p) => Some((p.peer, p.state)),
            _ => None,
        })
        .collect()
}

pub fn signal_ids(msgs: &[RelayMessage]) -> Vec<MsgId> {
    msgs.iter()
        .filter_map(|m| match m {
            RelayMessage::Signal(s) => Some(s.id.clone()),
            _ => None,
        })
        .collect()
}

pub fn set<T: Ord>(v: impl IntoIterator<Item = T>) -> BTreeSet<T> {
    v.into_iter().collect()
}
