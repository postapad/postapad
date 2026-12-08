//! Convergence under chaos: the Rust hub with 2 to 5 clients over seeded `SimNet`s (one per client link).
//!
//! Each run mixes drops, duplicates, reordering, delay, cuts, silent partitions, role changes, an exclusive
//! session with takeovers, and "block others' edits". Time is virtual: the loop moves the network clock in
//! fixed steps, so a seed fixes the whole run and nothing sleeps. A run ends when every replica equals the hub.
//!
//! 200 fixed seeds run by default. `POSTAPAD_CHAOS_SEEDS=2000` runs more, `POSTAPAD_CHAOS_SEED=17` replays one;
//! a failing seed prints its replay command. Twin of `packages/sync/test/chaos-driver.ts`.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::time::Instant;

use postapad_chaos::{NodeId, Profile, Rng, SimNet};
use postapad_sync::doc::{LineageInfo, NoteDoc, ORIGIN_LOCAL, ORIGIN_REMOTE};
use postapad_sync::frames::{SyncFrame, SyncMessageType, decode_frame, encode_frame};
use postapad_sync::hub::{
    HubLimits, HubOptions, HubOutput, Identity, NoteHub, Outgoing, PeerId, Target,
};
use postapad_sync::policy::{Access, Mode, PolicyMessage, Role};
use postapad_sync::yrs::StateVector;
use postapad_sync::yrs::updates::decoder::Decode;
use postapad_sync::yrs::updates::encoder::Encode;

const NOTE_ID: &str = "01JF0000000000000000000001";
const LINEAGE: &str = "01JF00000000000000000000A1";
const FILE: &str = "---\nid: 01JF0000000000000000000001\ntitle: T\n---\nstart\n";

const HUB: NodeId = 0;
const CLIENT: NodeId = 1;
const TAG_SYNC: u8 = 0;
const TAG_POLICY: u8 = 1;
/// Virtual time of one loop step.
const STEP_MS: u64 = 50;
const RESYNC_MS: u64 = 1_000;
const RECONNECT_MS: u64 = 200;
const ACTIVE_MS: u64 = 14_000;
const WORDS: [&str; 8] = ["a", "bc", "def", "ghij", "k\n", " lm", "no ", "pqr\n"];
const POLICY_REFUSALS: [&str; 4] = [
    "role-viewer",
    "policy-view",
    "policy-blocked",
    "policy-exclusive",
];

fn seeds() -> Vec<u64> {
    if let Ok(one) = std::env::var("POSTAPAD_CHAOS_SEED")
        && !one.is_empty()
    {
        return vec![one.parse().expect("POSTAPAD_CHAOS_SEED is a number")];
    }
    let n = std::env::var("POSTAPAD_CHAOS_SEEDS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(200);
    (1..=n).collect()
}

fn replay(seed: u64) -> String {
    format!("POSTAPAD_CHAOS_SEED={seed} cargo test -p postapad-sync --test chaos -- --nocapture")
}

fn profile_for(pick: u64, cuts_until_ms: u64) -> Profile {
    let mut p = match pick {
        0 => Profile {
            name: "lossy".into(),
            latency_ms: (5, 120),
            jitter_ms: 40,
            loss: 0.2,
            dup: 0.1,
            reorder: 0.2,
            reorder_extra_ms: (20, 400),
            ..Profile::clean()
        },
        1 => Profile::flaky(),
        2 => Profile {
            name: "hostile".into(),
            latency_ms: (10, 150),
            jitter_ms: 30,
            loss: 0.05,
            dup: 0.03,
            reorder: 0.05,
            reorder_extra_ms: (30, 300),
            disconnect_every_ms: Some((2_000, 8_000)),
            disconnect_for_ms: (300, 4_000),
            ..Profile::clean()
        },
        _ => {
            let mut s = Profile::standard();
            s.outage = Some((6_000, 5_000));
            s
        }
    };
    p.horizon_ms = cuts_until_ms;
    p
}

fn mux(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 1);
    out.push(tag);
    out.extend_from_slice(payload);
    out
}

fn sync_bytes(f: &SyncFrame) -> Vec<u8> {
    mux(TAG_SYNC, &encode_frame(f))
}

fn y(kind: SyncMessageType, payload: Vec<u8>) -> Vec<u8> {
    sync_bytes(&SyncFrame::Y {
        note_id: NOTE_ID.into(),
        kind,
        payload,
    })
}

fn policy_bytes(m: &PolicyMessage) -> Vec<u8> {
    mux(TAG_POLICY, m.encode().as_bytes())
}

struct Client {
    peer: PeerId,
    role: Role,
    doc: NoteDoc,
    access: Access,
    synced: bool,
    linked: bool,
    /// Cuts of this link that had started when it was last connected.
    epoch: usize,
    retry_at: u64,
    next_edit: u64,
    next_resync: u64,
    edits: u32,
    rebuilds: u32,
    /// Takeover asks to answer: (due ms, request id, accept).
    answers: Vec<(u64, String, bool)>,
}

struct Sim {
    now: u64,
    hub: NoteHub,
    nets: Vec<SimNet>,
    clients: Vec<Client>,
    next_client_id: u64,
    typing: Rng,
    answers: Rng,
    active: bool,
}

struct Outcome {
    ok: bool,
    why: String,
    clients: usize,
    profile: String,
    dropped: u64,
    duplicated: u64,
    reordered: u64,
    cut: u64,
    edits: u32,
    rebuilds: u32,
    text: String,
}

impl Sim {
    fn ci(peer: PeerId) -> usize {
        usize::try_from(peer - 2).expect("small peer id")
    }

    fn send_to_client(&mut self, ci: usize, bytes: &[u8]) {
        if self.clients[ci].linked {
            self.nets[ci].send(HUB, CLIENT, bytes);
        }
    }

    fn send_to_hub(&mut self, ci: usize, bytes: &[u8]) {
        if self.clients[ci].linked {
            self.nets[ci].send(CLIENT, HUB, bytes);
        }
    }

    fn dispatch(&mut self, out: &HubOutput) {
        for o in &out.send {
            let (to, bytes) = match o {
                Outgoing::Awareness { .. } => continue,
                Outgoing::Sync { to, frame } => (*to, mux(TAG_SYNC, frame)),
                Outgoing::Policy { to, message } => (*to, policy_bytes(message)),
            };
            let subs = self.hub.subscribers();
            let targets: Vec<PeerId> = match to {
                Target::All => subs,
                Target::Peer(p) => vec![p],
                Target::Except(p) => subs.into_iter().filter(|s| *s != p).collect(),
            };
            for p in targets {
                self.send_to_client(Self::ci(p), &bytes);
            }
        }
        // The runtime writes the file as soon as it can.
        if let Some(w) = self.hub.take_write() {
            self.hub.written(&w);
        }
    }

    fn resync(&mut self, ci: usize) {
        if !self.clients[ci].linked {
            return;
        }
        let sub = sync_bytes(&SyncFrame::Subscribe {
            note_id: NOTE_ID.into(),
            lineage: String::new(),
            epoch: 0,
        });
        self.send_to_hub(ci, &sub);
        let sv = self.clients[ci].doc.state_vector().encode_v1();
        self.send_to_hub(ci, &y(SyncMessageType::Step1, sv));
    }

    fn rebuild(&mut self, ci: usize) {
        let id = self.next_client_id;
        self.next_client_id += 1;
        let c = &mut self.clients[ci];
        c.doc = NoteDoc::new(Some(id));
        c.synced = false;
        c.rebuilds += 1;
        self.resync(ci);
    }

    fn connect(&mut self, ci: usize) {
        let epoch = self.nets[ci].epoch();
        let c = &mut self.clients[ci];
        c.linked = true;
        c.epoch = epoch;
        let identity = Identity {
            device_id: format!("device-{}", c.peer),
            name: format!("Guest {}", c.peer),
        };
        self.hub.connect(c.peer, identity, c.role);
        self.resync(ci);
    }

    fn maintain(&mut self) {
        for ci in 0..self.clients.len() {
            let peer = self.clients[ci].peer;
            if self.clients[ci].linked && self.nets[ci].epoch() != self.clients[ci].epoch {
                // A cut ended the connection on both sides.
                self.clients[ci].linked = false;
                self.clients[ci].retry_at = self.now + RECONNECT_MS;
                let out = self.hub.disconnect(peer);
                self.dispatch(&out);
            }
            if !self.clients[ci].linked
                && self.nets[ci].is_up(HUB, CLIENT)
                && self.now >= self.clients[ci].retry_at
            {
                self.connect(ci);
            }
        }
    }

    fn hub_in(&mut self, ci: usize, bytes: &[u8]) {
        let Some((&tag, payload)) = bytes.split_first() else {
            return;
        };
        if !self.clients[ci].linked {
            return;
        }
        let peer = self.clients[ci].peer;
        let out = match tag {
            TAG_SYNC => Some(self.hub.handle_frame(peer, payload)),
            TAG_POLICY => std::str::from_utf8(payload)
                .ok()
                .and_then(PolicyMessage::decode)
                .and_then(|m| self.hub.handle_policy(peer, &m)),
            _ => None,
        };
        if let Some(out) = out {
            self.dispatch(&out);
        }
    }

    fn client_in(&mut self, ci: usize, bytes: &[u8]) {
        let Some((&tag, payload)) = bytes.split_first() else {
            return;
        };
        if !self.clients[ci].linked {
            return;
        }
        match tag {
            TAG_SYNC => self.client_sync(ci, payload),
            TAG_POLICY => {
                let Some(m) = std::str::from_utf8(payload)
                    .ok()
                    .and_then(PolicyMessage::decode)
                else {
                    return;
                };
                match m {
                    PolicyMessage::State(s) => self.clients[ci].access = s.access,
                    PolicyMessage::TakeoverAsk { request_id, .. } => {
                        let wait = self.answers.range(100, 800);
                        let accept = self.answers.chance(0.7);
                        let due = self.now + wait;
                        self.clients[ci].answers.push((due, request_id, accept));
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn client_sync(&mut self, ci: usize, payload: &[u8]) {
        let Some(f) = decode_frame(payload) else {
            return;
        };
        if f.note_id() != NOTE_ID {
            return;
        }
        match f {
            SyncFrame::Subscribed { access, .. } => self.clients[ci].access = access,
            SyncFrame::Y {
                kind: SyncMessageType::Step1,
                payload,
                ..
            } => {
                let Ok(sv) = StateVector::decode_v1(&payload) else {
                    return;
                };
                let diff = self.clients[ci].doc.encode_diff_v1(&sv);
                self.send_to_hub(ci, &y(SyncMessageType::Step2, diff));
            }
            SyncFrame::Y { kind, payload, .. } => {
                let c = &mut self.clients[ci];
                if c.doc.apply_update(&payload, ORIGIN_REMOTE).is_ok()
                    && kind == SyncMessageType::Step2
                {
                    c.synced = true;
                }
            }
            SyncFrame::Refused { reason, .. } => {
                // A write the hub will not take can never be sent again: start over from the hub's state.
                if POLICY_REFUSALS.contains(&reason.as_str()) {
                    self.rebuild(ci);
                }
            }
            _ => {}
        }
    }

    fn edit(&mut self, ci: usize, force: bool) {
        let c = &mut self.clients[ci];
        if !c.synced || (c.access != Access::Edit && !force) {
            return;
        }
        let len = u32::try_from(c.doc.body_units().len()).expect("small body");
        let update = if len > 3 && self.typing.chance(0.3) {
            let at = u32::try_from(self.typing.range(0, u64::from(len) - 2)).expect("small");
            let max = u64::from((len - at).min(3));
            let n = u32::try_from(self.typing.range(1, max)).expect("small");
            c.doc.delete_body(at, n, ORIGIN_LOCAL)
        } else {
            let at = u32::try_from(self.typing.range(0, u64::from(len))).expect("small");
            let w = WORDS[usize::try_from(self.typing.range(0, 7)).expect("small")];
            c.doc.insert_body(at, w, ORIGIN_LOCAL)
        };
        c.edits += 1;
        if let Ok(Some(update)) = update {
            self.send_to_hub(ci, &y(SyncMessageType::Update, update));
        }
    }

    fn timers(&mut self) {
        for ci in 0..self.clients.len() {
            let due: Vec<(u64, String, bool)> = {
                let c = &mut self.clients[ci];
                let (now, later): (Vec<_>, Vec<_>) = std::mem::take(&mut c.answers)
                    .into_iter()
                    .partition(|a| a.0 <= self.now);
                c.answers = later;
                now
            };
            for (_, request_id, accept) in due {
                let m = PolicyMessage::TakeoverAnswer {
                    note_id: NOTE_ID.into(),
                    request_id,
                    accept,
                };
                self.send_to_hub(ci, &policy_bytes(&m));
            }
            if self.active && self.now >= self.clients[ci].next_edit {
                // A few clients type although the hub told them not to: the hub must refuse, the client start over.
                let force = self.typing.chance(0.03);
                self.edit(ci, force);
                self.clients[ci].next_edit = self.now + self.typing.range(100, 500);
            }
            if self.now >= self.clients[ci].next_resync {
                self.resync(ci);
                self.clients[ci].next_resync = self.now + RESYNC_MS;
            }
        }
    }

    fn converged(&self) -> bool {
        let sv = self.hub.doc().state_vector();
        self.clients.iter().all(|c| {
            c.synced && c.doc.materialize() == self.hub.text() && c.doc.state_vector() == sv
        })
    }

    fn set_role(&mut self, ci: usize, role: Role) {
        self.clients[ci].role = role;
        let peer = self.clients[ci].peer;
        let out = self.hub.set_role(peer, role);
        self.dispatch(&out);
    }
}

#[derive(Clone, Copy)]
enum Ev {
    Mode(Mode),
    Blocked(bool),
    Role(usize, Role),
    Takeover(usize, u32),
    Partition(usize),
    Heal(usize),
    Cut(usize),
    EndActive,
}

fn run(seed: u64) -> Outcome {
    let mut rng = Rng::new(seed).fork(0x4348_4f53);
    let count = usize::try_from(2 + rng.range(0, 3)).expect("small");
    let pick = rng.range(0, 3);
    let profile = profile_for(pick, ACTIVE_MS + 4_000);
    let hub = NoteHub::open(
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
    .expect("open hub");
    let mut sim = Sim {
        now: 0,
        hub,
        nets: Vec::new(),
        clients: Vec::new(),
        next_client_id: 10_000,
        typing: rng.fork(2),
        answers: rng.fork(1),
        active: true,
    };
    for i in 0..count {
        sim.nets
            .push(SimNet::new(seed * 16 + i as u64 + 1, profile.clone()));
        let id = sim.next_client_id;
        sim.next_client_id += 1;
        sim.clients.push(Client {
            peer: i as u64 + 2,
            role: if i == 0 { Role::Owner } else { Role::Editor },
            doc: NoteDoc::new(Some(id)),
            access: Access::Read,
            synced: false,
            linked: false,
            epoch: 0,
            retry_at: 0,
            next_edit: sim.typing.range(100, 500),
            next_resync: RESYNC_MS,
            edits: 0,
            rebuilds: 0,
            answers: Vec::new(),
        });
    }

    // The scripted chaos at seeded times.
    let mut script = rng.fork(3);
    let mut events: Vec<(u64, Ev)> = Vec::new();
    let ex_from = script.range(1_500, 4_000);
    let ex_to = script.range(ex_from + 3_000, ACTIVE_MS - 1_500);
    events.push((ex_from, Ev::Mode(Mode::Exclusive)));
    events.push((ex_to, Ev::Mode(Mode::CoEdit)));
    let pick_client =
        |s: &mut Rng, lo: u64| usize::try_from(s.range(lo, count as u64 - 1)).expect("small");
    for k in 0..script.range(2, 5) {
        let who = pick_client(&mut script, 0);
        let at = script.range(ex_from + 300, ex_to - 100);
        events.push((at, Ev::Takeover(who, u32::try_from(k).expect("small"))));
    }
    for _ in 0..script.range(1, 3) {
        let who = pick_client(&mut script, 1);
        let t = script.range(1_000, ACTIVE_MS - 4_000);
        events.push((t, Ev::Role(who, Role::Viewer)));
        events.push((t + script.range(1_500, 3_500), Ev::Role(who, Role::Editor)));
    }
    let block_at = script.range(2_000, ACTIVE_MS - 5_000);
    events.push((block_at, Ev::Blocked(true)));
    events.push((block_at + script.range(1_000, 3_000), Ev::Blocked(false)));
    for _ in 0..script.range(1, 3) {
        let who = pick_client(&mut script, 0);
        let t = script.range(500, ACTIVE_MS - 3_000);
        events.push((t, Ev::Partition(who)));
        events.push((t + script.range(1_000, 4_000), Ev::Heal(who)));
    }
    for _ in 0..script.range(1, 4) {
        let who = pick_client(&mut script, 0);
        events.push((script.range(500, ACTIVE_MS - 500), Ev::Cut(who)));
    }
    events.push((ACTIVE_MS, Ev::EndActive));
    events.sort_by_key(|e| e.0);

    let horizon = ACTIVE_MS + 120_000;
    let mut next = 0;
    let mut stable_since: Option<u64> = None;
    let mut failure: Option<String> = None;
    loop {
        sim.now += STEP_MS;
        let now = sim.now;
        for ci in 0..sim.clients.len() {
            for d in sim.nets[ci].advance_to(now) {
                if d.to == HUB {
                    sim.hub_in(ci, &d.bytes);
                } else {
                    sim.client_in(ci, &d.bytes);
                }
            }
        }
        sim.timers();
        while next < events.len() && events[next].0 <= now {
            match events[next].1 {
                Ev::Mode(m) => {
                    let out = sim.hub.set_mode(m);
                    sim.dispatch(&out);
                }
                Ev::Blocked(b) => {
                    let out = sim.hub.set_blocked(b);
                    sim.dispatch(&out);
                }
                Ev::Role(ci, r) => sim.set_role(ci, r),
                Ev::Takeover(ci, k) => {
                    let m = PolicyMessage::TakeoverRequest {
                        note_id: NOTE_ID.into(),
                        request_id: format!("r{k}-{ci}"),
                    };
                    sim.send_to_hub(ci, &policy_bytes(&m));
                }
                // A silent partition: nothing arrives either way, and no connection closes.
                Ev::Partition(ci) => sim.nets[ci].partition(HUB, CLIENT),
                Ev::Heal(ci) => sim.nets[ci].heal(HUB, CLIENT),
                Ev::Cut(ci) => {
                    // Drop the connection on both ends at once, as a closed socket does.
                    if sim.clients[ci].linked {
                        sim.clients[ci].linked = false;
                        sim.clients[ci].retry_at = now + RECONNECT_MS;
                        let peer = sim.clients[ci].peer;
                        let out = sim.hub.disconnect(peer);
                        sim.dispatch(&out);
                    }
                }
                Ev::EndActive => {
                    sim.active = false;
                    for net in &mut sim.nets {
                        net.heal_all();
                    }
                }
            }
            next += 1;
        }
        sim.maintain();
        if now >= ACTIVE_MS && sim.converged() {
            let since = *stable_since.get_or_insert(now);
            // Equal for three seconds in a row: nothing is still on its way.
            if now - since >= 3_000 {
                break;
            }
        } else {
            stable_since = None;
        }
        if now >= horizon {
            failure = Some(format!("no convergence within {horizon} virtual ms"));
            break;
        }
    }

    let mut why = String::new();
    if let Some(f) = failure {
        why = f;
        for (i, c) in sim.clients.iter().enumerate() {
            let _ = write!(
                why,
                "\n  client {i} ({:?}, access {:?}, synced {}): {:?}",
                c.role,
                c.access,
                c.synced,
                c.doc.materialize()
            );
        }
        let _ = write!(why, "\n  hub: {:?}", sim.hub.text());
    }
    let stats: Vec<_> = sim.nets.iter().map(SimNet::stats).collect();
    Outcome {
        ok: why.is_empty(),
        why,
        clients: count,
        profile: profile.name,
        dropped: stats.iter().map(|s| s.dropped).sum(),
        duplicated: stats.iter().map(|s| s.duplicated).sum(),
        reordered: stats.iter().map(|s| s.reordered).sum(),
        cut: stats.iter().map(|s| s.cut).sum(),
        edits: sim.clients.iter().map(|c| c.edits).sum(),
        rebuilds: sim.clients.iter().map(|c| c.rebuilds).sum(),
        text: sim.hub.text().to_string(),
    }
}

#[test]
fn a_seed_replays_exactly() {
    let a = run(7);
    let b = run(7);
    assert!(a.ok, "{}", a.why);
    assert_eq!(a.text, b.text);
    assert_eq!((a.dropped, a.cut, a.edits), (b.dropped, b.cut, b.edits));
    assert_ne!(run(8).text, a.text);
}

#[test]
fn every_seed_converges() {
    let seeds = seeds();
    let started = Instant::now();
    let (mut failures, mut profiles) = (Vec::new(), BTreeSet::new());
    let (mut dropped, mut duplicated, mut reordered, mut cut, mut edits, mut rebuilds) =
        (0, 0, 0, 0, 0, 0);
    for &seed in &seeds {
        let r = run(seed);
        profiles.insert(r.profile.clone());
        dropped += r.dropped;
        duplicated += r.duplicated;
        reordered += r.reordered;
        cut += r.cut;
        edits += u64::from(r.edits);
        rebuilds += u64::from(r.rebuilds);
        if !r.ok {
            failures.push(format!(
                "seed {seed} ({} clients, {}): {}\n  replay: {}",
                r.clients,
                r.profile,
                r.why,
                replay(seed)
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    if seeds.len() >= 20 {
        assert!(dropped > 0 && duplicated > 0 && reordered > 0 && cut > 0);
        assert!(edits > 10 * seeds.len() as u64, "{edits} edits");
        assert_eq!(profiles.len(), 4);
    }
    println!(
        "{} seeds converged in {:?} ({edits} edits, {rebuilds} replicas restarted after a refusal)",
        seeds.len(),
        started.elapsed()
    );
    // The CI budget is 30 s; this limit only catches a hang.
    assert!(started.elapsed().as_secs() < 120);
}
