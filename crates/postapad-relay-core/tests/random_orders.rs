//! Property tests: random event orders against the relay, with the internal audit after every step and
//! a model of what clients may observe. Seeds are fixed, so a failure is reproducible by seed.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::Net;
use postapad_protocol::message::RelayMessage;
use postapad_protocol::{Body, ForwardFrame, MsgId, PeerId, RoomId, room_hash};
use postapad_relay_core::{Config, ConnId, ForwardConfig, SeededEntropy};

const CLIENTS: usize = 5;

#[derive(Default)]
struct Client {
    link: Option<ConnId>,
    welcome_peer: Option<PeerId>,
    /// Latest token per room with the seat it is for, and tokens a newer token of the same seat
    /// replaced (a token for another seat leaves the older seat's token valid while it is held).
    token: BTreeMap<usize, (PeerId, String)>,
    stale: BTreeMap<usize, Vec<String>>,
}

struct Sim {
    n: Net,
    rng: SeededEntropy,
    rooms: [RoomId; 2],
    clients: Vec<Client>,
    sent_ids: BTreeSet<MsgId>,
    all_peers: BTreeSet<PeerId>,
    recent: Vec<(usize, String)>,
    /// Seats a link holds, from `joined` replies.
    seats: BTreeMap<(ConnId, usize), PeerId>,
    forward: bool,
}

impl Sim {
    fn new(seed: u64) -> Self {
        let forward = seed % 2 == 1;
        let cfg = Config {
            forward: forward.then_some(ForwardConfig {
                payload_max: 200,
                room_day_bytes: 2_000,
                room_bytes_per_sec: 400,
                ..ForwardConfig::default()
            }),
            ..Config::default()
        };
        Self {
            n: Net::new(cfg, seed),
            rng: SeededEntropy::new(seed ^ 0xA5A5),
            rooms: [RoomId::pair(&[1; 32]), RoomId::pair(&[2; 32])],
            clients: (0..CLIENTS).map(|_| Client::default()).collect(),
            sent_ids: BTreeSet::new(),
            all_peers: BTreeSet::new(),
            recent: Vec::new(),
            seats: BTreeMap::new(),
            forward,
        }
    }

    fn pick(&mut self, n: usize) -> usize {
        (self.rng.next_u64() % n as u64) as usize
    }

    fn known_peer(&mut self) -> PeerId {
        let v: Vec<_> = self.all_peers.iter().copied().collect();
        if v.is_empty() || self.pick(8) == 0 {
            return PeerId(7_777_777);
        }
        v[self.pick(v.len())]
    }

    /// Reads what each client link received and checks what a client may observe.
    fn observe(&mut self, k: usize, stale_join_of: Option<usize>) {
        let Some(link) = self.clients[k].link else {
            return;
        };
        let cap = self.n.relay.config().room_capacity as usize;
        for m in self.n.take(link) {
            match m {
                RelayMessage::Welcome(w) => {
                    assert!(
                        self.all_peers.insert(w.peer_id),
                        "peer ids are never reused"
                    );
                    self.clients[k].welcome_peer = Some(w.peer_id);
                }
                RelayMessage::Joined(j) => {
                    let r = self.rooms.iter().position(|r| *r == j.room).unwrap();
                    assert!(j.peers.len() < cap, "peers fit beside this one");
                    assert!(!j.peers.contains(&j.peer));
                    self.all_peers.insert(j.peer);
                    if stale_join_of == Some(r) && !self.seats.contains_key(&(link, r)) {
                        // A superseded token must not reclaim a seat: only a new seat is possible.
                        assert_eq!(Some(j.peer), self.clients[k].welcome_peer);
                    }
                    self.seats.insert((link, r), j.peer);
                    let c = &mut self.clients[k];
                    if let Some((old_peer, old)) =
                        c.token.insert(r, (j.peer, j.resume.as_str().to_string()))
                        && old_peer == j.peer
                        && old != j.resume.as_str()
                    {
                        c.stale.entry(r).or_default().push(old);
                    }
                }
                RelayMessage::Signal(s) => {
                    assert!(
                        self.sent_ids.contains(&s.id),
                        "only sent signals are delivered"
                    );
                    assert!(self.all_peers.contains(&s.from));
                }
                RelayMessage::Peer(p) => {
                    assert!(self.all_peers.contains(&p.peer));
                }
                _ => {}
            }
        }
        for f in self.n.frames.remove(&link).unwrap_or_default() {
            let f = ForwardFrame::decode(&f).unwrap();
            assert!(f.payload.len() <= 200 && self.all_peers.contains(&f.peer));
            assert!(self.forward);
        }
    }

    fn step(&mut self) {
        let k = self.pick(CLIENTS);
        let r = self.pick(2);
        let action = self.pick(100);
        let mut stale_join = None;
        if self.clients[k]
            .link
            .is_some_and(|l| self.n.closed.contains_key(&l))
        {
            self.clients[k].link = None;
        }
        match (action, self.clients[k].link) {
            (0..=14, None) => {
                let c = self.n.connect_ip(k as u64 + 1);
                self.clients[k].link = Some(c);
                self.n.send(c, r#"{"t":"hello","v":1,"client":"sim/1"}"#);
            }
            (15..=34, Some(c)) => {
                let id = self.n.id();
                let room = self.rooms[r].clone();
                let token = match self.pick(10) {
                    0..=5 => self.clients[k].token.get(&r).map(|(_, t)| t.clone()),
                    6 | 7 => {
                        let s = self.clients[k].stale.get(&r).cloned().unwrap_or_default();
                        if s.is_empty() {
                            None
                        } else {
                            stale_join = Some(r);
                            Some(s[self.pick(s.len())].clone())
                        }
                    }
                    _ => None,
                };
                let res = token.map_or(String::new(), |t| format!(r#","resume":"{t}""#));
                let text = format!(r#"{{"t":"join","id":"{id}","room":"{room}"{res}}}"#);
                self.n.send(c, &text);
                self.recent.push((k, text));
            }
            (35..=59, Some(c)) => {
                let id = self.n.id();
                self.sent_ids.insert(id.clone());
                let to = if self.pick(3) == 0 {
                    Some(self.known_peer())
                } else {
                    None
                };
                let to = to.map_or(String::new(), |p| format!(r#","to":{}"#, p.0));
                let body = Body::from_bytes(&[self.pick(250) as u8, 9]).unwrap();
                let room = &self.rooms[r];
                let text = format!(
                    r#"{{"t":"signal","id":"{id}","room":"{room}"{to},"body":"{}"}}"#,
                    body.as_str()
                );
                self.n.send(c, &text);
                self.recent.push((k, text));
            }
            (60..=64, Some(c)) => {
                let id = self.n.id();
                let room = &self.rooms[r];
                self.n.send(
                    c,
                    &format!(r#"{{"t":"leave","id":"{id}","room":"{room}"}}"#),
                );
            }
            (65..=74, Some(c)) => {
                self.n.disconnect(c);
                self.clients[k].link = None;
            }
            (75..=84, _) => {
                let ms = self.pick(40_000) as u64;
                self.n.advance(ms);
            }
            (85..=89, Some(c)) => {
                let id = self.n.id();
                self.n.send(c, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
            }
            (90..=94, Some(c)) => {
                // Replay an earlier request verbatim (same id): dedup, or an ordinary retry.
                if !self.recent.is_empty() {
                    let i = self.pick(self.recent.len());
                    let text = self.recent[i].1.clone();
                    self.n.send(c, &text);
                }
            }
            (95..=97, Some(c)) => {
                let t = ["{", r#"{"t":"nope"}"#, r#"{"t":"leave"}"#, "[]"][self.pick(4)];
                self.n.send(c, t);
            }
            (98..=99, Some(c)) => {
                let to = self.known_peer();
                let len = 1 + self.pick(250);
                let f = ForwardFrame {
                    room_hash: room_hash(&self.rooms[r]),
                    peer: to,
                    payload: &vec![0x5A; len],
                }
                .encode()
                .unwrap();
                self.n.send_bin(c, &f);
            }
            _ => {}
        }
        if self.recent.len() > 40 {
            self.recent.remove(0);
        }
        for i in 0..CLIENTS {
            self.observe(i, if i == k { stale_join } else { None });
        }
        self.n.relay.audit().unwrap();
    }

    /// Everything ends: the relay must forget it all and ask for no further wake-up.
    fn quiesce(&mut self) {
        for k in 0..CLIENTS {
            if let Some(c) = self.clients[k].link.take() {
                self.n.disconnect(c);
            }
        }
        for _ in 0..40 {
            self.n.advance(60_000);
        }
        let s = self.n.relay.stats();
        assert_eq!((s.conns, s.rooms, s.seats, s.queued), (0, 0, 0, 0), "{s:?}");
        assert_eq!(s.nameplates, 0);
        assert_eq!(self.n.relay.next_deadline(), None);
    }
}

fn run(seed: u64, steps: usize) -> Vec<String> {
    let mut sim = Sim::new(seed);
    for _ in 0..steps {
        sim.step();
    }
    sim.quiesce();
    sim.n.transcript
}

#[test]
fn random_event_orders_keep_the_invariants() {
    for seed in 0..300 {
        run(seed, 250);
    }
}

#[test]
fn random_runs_are_reproducible_by_seed() {
    for seed in [3, 4, 77, 1234] {
        assert_eq!(run(seed, 200), run(seed, 200), "seed {seed}");
    }
}

#[test]
fn heavy_random_run() {
    run(0xDEAD_BEEF, 5_000);
    run(0xFEED_F00D, 5_000);
}
