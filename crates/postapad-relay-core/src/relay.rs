//! The relay state machine.

use std::collections::{BTreeMap, VecDeque};
use std::fmt::Write as _;
use std::net::IpAddr;

use postapad_protocol::consts::{MAX_TEXT_FRAME, PROTOCOL_V};
use postapad_protocol::message::{
    Ack, Allocated, ClientMessage, ClientSignal, ErrorCode, Hello, Joined, Limits, PeerEvent,
    PeerState, Pong, RelayError, RelayMessage, RelaySignal, Welcome,
};
use postapad_protocol::{
    Body, ForwardError, ForwardFrame, MsgId, Nameplate, PeerId, ResumeToken, RoomId, SessionId,
    negotiate, parse_client, room_hash,
};
use serde::{Deserialize, Serialize};

use crate::auth::{Auth, AuthDecision};
use crate::bucket::Bucket;
use crate::config::{Config, Entropy};
use crate::nameplate::{NameplateStatus, Nameplates};

/// Milliseconds on the relay's monotonic clock. The host supplies it; the core never reads a clock.
pub type Millis = u64;

/// Most replies remembered per scope (connection or seat) for repeated ids, on top of the time window.
pub const REPLY_CACHE_MAX: usize = 64;

const DAY_MS: u64 = 86_400_000;
const FULL_RETRY_MS: u64 = 5_000;
/// Added to the stored peer counter, so that peers assigned after the last save (and lost with it)
/// cannot be assigned again to someone else after a restore.
const PEER_MARGIN: u32 = 65_536;

/// Host-assigned handle of one WebSocket connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ConnId(pub u64);

/// What per-IP limits are counted by: an IPv4 address as a number, or the /56 network of an IPv6
/// address (see [`IpKey::from_addr`]). Hosts that cannot see addresses pass one constant (limits
/// become global).
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
pub struct IpKey(pub u64);

/// How many leading bits of an IPv6 address name one client: one home or small site usually gets a
/// /56 (or a /48), so counting /64s would let one site appear as 256 clients.
pub const IPV6_PREFIX_BITS: u32 = 56;

impl IpKey {
    /// The key of an address: an IPv4 address (also when written as IPv4-mapped IPv6) as its number,
    /// an IPv6 address by its /56 network ([`IPV6_PREFIX_BITS`]), with the top bit set so the two
    /// kinds never collide.
    #[must_use]
    pub fn from_addr(ip: IpAddr) -> Self {
        match ip {
            IpAddr::V4(v4) => Self(u64::from(u32::from(v4))),
            IpAddr::V6(v6) => {
                if let Some(v4) = v6.to_ipv4_mapped() {
                    return Self(u64::from(u32::from(v4)));
                }
                let prefix = u128::from(v6) >> (128 - IPV6_PREFIX_BITS);
                Self((1 << 63) | u64::try_from(prefix).unwrap_or(0))
            }
        }
    }
}

/// Step of the coarse activity mark ([`Relay::seen_mark`]) that a host which hibernates keeps per
/// connection. Well under the client's ping interval, so a live connection's restored last-seen
/// time is never more than this behind the real one.
pub const SEEN_MARK_MS: Millis = 10_000;

/// Why the core closes a connection (the host closes the socket with [`CloseReason::ws_code`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    /// After a fatal error (`bad-version`, `auth-*`, `bad-message` before `hello`).
    Fatal,
    /// A frame over the size limit.
    TooLarge,
    /// No `hello` in time.
    HelloTimeout,
    /// Silent for the idle limit.
    Idle,
    /// The same seat was reclaimed from a newer connection.
    Replaced,
    /// Too many connections from one IP key.
    TooManyConnections,
}

impl CloseReason {
    /// WebSocket close code.
    #[must_use]
    pub fn ws_code(self) -> u16 {
        match self {
            Self::Fatal | Self::HelloTimeout | Self::TooManyConnections => 1008,
            Self::TooLarge => 1009,
            Self::Idle | Self::Replaced => 1000,
        }
    }
}

/// Something for the host to do. Outputs of one call are in the order they must be performed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Output {
    /// Send a control frame as text (`msg.to_text()`).
    Send {
        /// Target connection.
        conn: ConnId,
        /// The message.
        msg: Box<RelayMessage>,
    },
    /// Send a binary forwarder frame.
    Forward {
        /// Target connection.
        conn: ConnId,
        /// Complete frame bytes (ciphertext payload; opaque).
        frame: Vec<u8>,
    },
    /// Close the connection. The core has already dropped it.
    Close {
        /// Connection to close.
        conn: ConnId,
        /// Reason, with its WebSocket code.
        reason: CloseReason,
    },
}

/// Counts for metrics and tests.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stats {
    /// Open connections.
    pub conns: usize,
    /// Rooms.
    pub rooms: usize,
    /// Seats, connected or held.
    pub seats: usize,
    /// Held (away) seats.
    pub away: usize,
    /// Queued signals.
    pub queued: usize,
    /// Reserved nameplate numbers.
    pub nameplates: usize,
}

type Cache = BTreeMap<MsgId, (Millis, RelayMessage)>;

fn cache_put(cache: &mut Cache, now: Millis, window: Millis, id: &MsgId, msg: &RelayMessage) {
    cache.retain(|_, (at, _)| now.saturating_sub(*at) < window);
    if cache.len() >= REPLY_CACHE_MAX {
        let oldest = cache
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(k, _)| k.clone());
        if let Some(k) = oldest {
            cache.remove(&k);
        }
    }
    cache.insert(id.clone(), (now, msg.clone()));
}

fn cache_get(cache: &Cache, now: Millis, window: Millis, id: &MsgId) -> Option<RelayMessage> {
    cache
        .get(id)
        .filter(|(at, _)| now.saturating_sub(*at) < window)
        .map(|(_, m)| m.clone())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Ready {
    session: SessionId,
    peer: PeerId,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Conn {
    ip: IpKey,
    opened: Millis,
    last_seen: Millis,
    bucket: Bucket,
    ready: Option<Ready>,
    /// Joined rooms with their forwarder room hash.
    rooms: BTreeMap<RoomId, [u8; 16]>,
    cache: Cache,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Queued {
    at: Millis,
    id: MsgId,
    from: PeerId,
    body: Body,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Seat {
    /// The live connection, or `None` while the seat is held.
    conn: Option<ConnId>,
    token: ResumeToken,
    /// Id of the `join` that created or last claimed the seat (lets a retried `join` whose reply was
    /// lost reclaim it without the token).
    join_id: MsgId,
    /// While away: when the hold ends.
    hold_until: Millis,
    /// The address key of the connection that took the seat (counted against the per-IP seat cap).
    #[serde(default)]
    ip: IpKey,
    queue: VecDeque<Queued>,
    /// Replies to room requests, kept across connections so a retry after resume is answered.
    cache: Cache,
}

impl Seat {
    fn purge(&mut self, now: Millis, max_age: Millis) {
        while self
            .queue
            .front()
            .is_some_and(|q| now.saturating_sub(q.at) >= max_age)
        {
            self.queue.pop_front();
        }
    }

    fn enqueue(&mut self, now: Millis, max_msgs: usize, max_age: Millis, q: Queued) {
        self.purge(now, max_age);
        // Overflow drops the oldest first: newer signals describe the current state of the session.
        while self.queue.len() >= max_msgs {
            self.queue.pop_front();
        }
        self.queue.push_back(q);
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Room {
    seats: BTreeMap<PeerId, Seat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct IpState {
    sockets: u32,
    allocate: Bucket,
    join: Bucket,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DayBytes {
    day_start: Millis,
    day_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Acct {
    day_start: Millis,
    day_bytes: u64,
    rate: Bucket,
}

/// Everything the relay remembers, as plain serde data. A host may persist it between calls (the
/// maps are keyed by strings and integers only, so JSON works too).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct State {
    conns: BTreeMap<ConnId, Conn>,
    rooms: BTreeMap<RoomId, Room>,
    nameplates: Nameplates,
    ips: BTreeMap<IpKey, IpState>,
    /// Forwarder accounting per room; outlives the room so recreating it does not reset quotas.
    ledger: BTreeMap<RoomId, Acct>,
    /// Forwarder bytes per IP key per rolling day, over all its rooms (new rooms do not reset it).
    #[serde(default)]
    ip_ledger: BTreeMap<IpKey, DayBytes>,
    /// `allocate` over all addresses (made on the first `allocate`).
    #[serde(default)]
    allocate_all: Option<Bucket>,
    next_peer: u32,
}

/// The relay core. `R` supplies randomness.
pub struct Relay<R: Entropy> {
    cfg: Config,
    auth: Box<dyn Auth>,
    rng: R,
    st: State,
    out: Vec<Output>,
}

fn err(re: Option<MsgId>, code: ErrorCode, retry: Option<u64>) -> RelayMessage {
    RelayMessage::Error(RelayError {
        re,
        code,
        retry_after_ms: retry.map(|w| u32::try_from(w).unwrap_or(u32::MAX)),
    })
}

fn request_id(m: &ClientMessage) -> Option<&MsgId> {
    match m {
        ClientMessage::Hello(_) => None,
        ClientMessage::Allocate(a) => Some(&a.id),
        ClientMessage::Join(a) => Some(&a.id),
        ClientMessage::Signal(a) => Some(&a.id),
        ClientMessage::CloseNameplate(a) => Some(&a.id),
        ClientMessage::Leave(a) => Some(&a.id),
        ClientMessage::Ping(a) => Some(&a.id),
    }
}

fn request_room(m: &ClientMessage) -> Option<&RoomId> {
    match m {
        ClientMessage::Signal(a) => Some(&a.room),
        ClientMessage::CloseNameplate(a) => Some(&a.room),
        _ => None,
    }
}

impl<R: Entropy> Relay<R> {
    /// A new, empty relay.
    #[must_use]
    pub fn new(cfg: Config, auth: Box<dyn Auth>, rng: R) -> Self {
        Self::with_state(cfg, auth, rng, State::default())
    }

    /// A relay continuing from a persisted [`State`].
    #[must_use]
    pub fn with_state(cfg: Config, auth: Box<dyn Auth>, rng: R, st: State) -> Self {
        Self {
            cfg: cfg.sanitized(),
            auth,
            rng,
            st,
            out: Vec::new(),
        }
    }

    /// The state, for persisting.
    #[must_use]
    pub fn state(&self) -> &State {
        &self.st
    }

    /// The part of the state that has to survive a restart of the host, and nothing else.
    ///
    /// Left out, because the host can do without it and because it changes with almost every frame:
    /// last-seen times (a host that hibernates keeps a coarse mark per connection instead, see
    /// [`Relay::seen_mark`]), per-connection message buckets, reply caches (a repeated request is
    /// then just handled again, which is safe by design), queued signals (short-lived, and resent by
    /// the session layer), forwarder accounting. What is kept: who holds which seat (with the resume
    /// token), which connections exist, the nameplate table, and the `allocate` and `join` buckets
    /// in a form that only changes when a token is taken (so a wake does not refill them). Two equal
    /// durable states mean "nothing worth saving happened", so a host can compare them to skip a
    /// write.
    ///
    /// Call [`Relay::rebase`] on a relay built from it.
    #[must_use]
    pub fn durable_state(&self) -> State {
        let cfg = &self.cfg;
        let mut st = self.st.clone();
        for c in st.conns.values_mut() {
            c.opened = 0;
            c.last_seen = 0;
            c.bucket = Bucket::new(cfg.msg_burst, cfg.msg_rate, 1000, 0);
            c.cache.clear();
        }
        for room in st.rooms.values_mut() {
            for s in room.seats.values_mut() {
                s.queue.clear();
                s.cache.clear();
            }
        }
        for ip in st.ips.values_mut() {
            ip.allocate = ip.allocate.at_rest();
            ip.join = ip.join.at_rest();
        }
        st.allocate_all = st.allocate_all.as_ref().map(Bucket::at_rest);
        st.ledger.clear();
        st.ip_ledger.clear();
        st.next_peer = st.next_peer.wrapping_add(PEER_MARGIN);
        st
    }

    /// Makes a relay built from a [`Relay::durable_state`] usable at `now`. Every connection counts as
    /// just seen (the host reconciles the ones whose socket is gone, and passes the marks it kept to
    /// [`Relay::restore_seen`]); the `allocate` and `join` buckets continue where they were (they are
    /// full again at the time they would have been, not at the wake).
    pub fn rebase(&mut self, now: Millis) {
        let cfg = &self.cfg;
        for c in self.st.conns.values_mut() {
            c.opened = now;
            c.last_seen = now;
            c.bucket = Bucket::new(cfg.msg_burst, cfg.msg_rate, 1000, now);
        }
        let per_min = |n: u32, saved: &Bucket| {
            Bucket::new(n, n, 60_000, now).until_full_at(saved.full_at(), now)
        };
        for ip in self.st.ips.values_mut() {
            ip.allocate = per_min(cfg.allocate_per_min, &ip.allocate);
            ip.join = per_min(cfg.joins_per_min, &ip.join);
        }
        if let Some(b) = &self.st.allocate_all {
            self.st.allocate_all = Some(per_min(cfg.allocate_total_per_min, b));
        }
    }

    /// The coarse activity mark of `conn`: its last-seen time rounded down to [`SEEN_MARK_MS`]. It
    /// changes at most once per step, so a host that hibernates can keep it next to the socket (on
    /// Cloudflare, in the WebSocket attachment) whenever it differs from the kept one, without a
    /// storage write per frame. `None` for an unknown connection.
    #[must_use]
    pub fn seen_mark(&self, conn: ConnId) -> Option<Millis> {
        self.st
            .conns
            .get(&conn)
            .map(|c| c.last_seen / SEEN_MARK_MS * SEEN_MARK_MS)
    }

    /// After [`Relay::rebase`]: the host still has the socket of `conn`, opened at `opened`, with the
    /// activity mark `mark` from [`Relay::seen_mark`]. The connection's clocks continue from there
    /// instead of from the wake, so a client that went silent is still closed after the idle limit
    /// (at most one mark step late) however often the host sleeps and wakes.
    pub fn restore_seen(&mut self, now: Millis, conn: ConnId, opened: Millis, mark: Millis) {
        if let Some(c) = self.st.conns.get_mut(&conn) {
            c.opened = opened.min(now);
            // The real time lies within one step after the mark; take the late end, so a live
            // connection is never closed early.
            c.last_seen = mark.saturating_add(SEEN_MARK_MS).min(now).max(c.opened);
        }
    }

    /// The connections the core knows (for a host that must reconcile them with its live sockets).
    #[must_use]
    pub fn conn_ids(&self) -> Vec<ConnId> {
        self.st.conns.keys().copied().collect()
    }

    /// Takes the state out (the relay is left empty).
    pub fn take_state(&mut self) -> State {
        std::mem::take(&mut self.st)
    }

    /// The effective configuration.
    #[must_use]
    pub fn config(&self) -> &Config {
        &self.cfg
    }

    // ---- entry points -------------------------------------------------------------------------

    /// A new connection from `ip`. Over the per-IP socket limit the connection is refused with an
    /// error and a close.
    pub fn connect(&mut self, now: Millis, conn: ConnId, ip: IpKey) -> Vec<Output> {
        if !self.st.conns.contains_key(&conn) {
            let cfg = &self.cfg;
            let ips = self.st.ips.entry(ip).or_insert_with(|| IpState {
                sockets: 0,
                allocate: Bucket::new(cfg.allocate_per_min, cfg.allocate_per_min, 60_000, now),
                join: Bucket::new(cfg.joins_per_min, cfg.joins_per_min, 60_000, now),
            });
            if ips.sockets >= cfg.max_sockets_per_ip {
                self.push(conn, err(None, ErrorCode::RateLimited, Some(1000)));
                self.out.push(Output::Close {
                    conn,
                    reason: CloseReason::TooManyConnections,
                });
            } else {
                ips.sockets += 1;
                self.st.conns.insert(
                    conn,
                    Conn {
                        ip,
                        opened: now,
                        last_seen: now,
                        bucket: Bucket::new(cfg.msg_burst, cfg.msg_rate, 1000, now),
                        ready: None,
                        rooms: BTreeMap::new(),
                        cache: BTreeMap::new(),
                    },
                );
            }
        }
        self.finish()
    }

    /// A text frame arrived.
    pub fn on_text(&mut self, now: Millis, conn: ConnId, text: &str) -> Vec<Output> {
        if self.admit(now, conn) {
            self.text(now, conn, text);
        }
        self.finish()
    }

    /// A binary frame arrived (a forwarder frame).
    pub fn on_binary(&mut self, now: Millis, conn: ConnId, bytes: &[u8]) -> Vec<Output> {
        if self.admit(now, conn) {
            self.binary(now, conn, bytes);
        }
        self.finish()
    }

    /// The connection ended (closed by the peer, dropped, or closed by the host). Idempotent.
    pub fn on_disconnect(&mut self, now: Millis, conn: ConnId) -> Vec<Output> {
        self.drop_conn(now, conn);
        self.finish()
    }

    /// Runs every time limit that has come due. Call it at or after [`Relay::next_deadline`].
    pub fn tick(&mut self, now: Millis) -> Vec<Output> {
        let cfg = self.cfg.clone();
        let mut closes = Vec::new();
        for (id, c) in &self.st.conns {
            let (due, reason) = if c.ready.is_some() {
                (
                    now.saturating_sub(c.last_seen) >= cfg.idle_ms,
                    CloseReason::Idle,
                )
            } else {
                (
                    now.saturating_sub(c.opened) >= cfg.hello_timeout_ms,
                    CloseReason::HelloTimeout,
                )
            };
            if due {
                closes.push((*id, reason));
            }
        }
        for (id, reason) in closes {
            self.close_conn(now, id, reason);
        }
        let mut gone = Vec::new();
        for (rid, room) in &mut self.st.rooms {
            for (p, s) in &mut room.seats {
                if s.conn.is_none() && now >= s.hold_until {
                    gone.push((rid.clone(), *p));
                } else {
                    s.purge(now, cfg.queue_max_age_ms);
                    s.cache
                        .retain(|_, (at, _)| now.saturating_sub(*at) < cfg.dedup_ms);
                }
            }
        }
        for (rid, p) in gone {
            self.remove_seat(now, &rid, p, PeerState::Left);
        }
        for c in self.st.conns.values_mut() {
            c.cache
                .retain(|_, (at, _)| now.saturating_sub(*at) < cfg.dedup_ms);
        }
        self.st.nameplates.sweep(now);
        self.st.ips.retain(|_, s| {
            s.sockets > 0 || !(s.allocate.is_full_at(now) && s.join.is_full_at(now))
        });
        self.st
            .ledger
            .retain(|_, a| now.saturating_sub(a.day_start) < DAY_MS || !a.rate.is_full_at(now));
        self.st
            .ip_ledger
            .retain(|_, a| now.saturating_sub(a.day_start) < DAY_MS);
        self.finish()
    }

    /// When [`Relay::tick`] next has work, or `None` when nothing is pending (a host with alarms may
    /// then sleep or hibernate). Scans the state; call it once per batch of events.
    #[must_use]
    pub fn next_deadline(&self) -> Option<Millis> {
        let mut best: Option<Millis> = self.st.nameplates.next_deadline();
        let mut min = |t: Millis| best = Some(best.map_or(t, |b| b.min(t)));
        for c in self.st.conns.values() {
            min(if c.ready.is_some() {
                c.last_seen + self.cfg.idle_ms
            } else {
                c.opened + self.cfg.hello_timeout_ms
            });
        }
        for room in self.st.rooms.values() {
            for s in room.seats.values() {
                if s.conn.is_none() {
                    min(s.hold_until);
                }
                if let Some(q) = s.queue.front() {
                    min(q.at + self.cfg.queue_max_age_ms);
                }
            }
        }
        best
    }

    /// Counts for metrics.
    #[must_use]
    pub fn stats(&self) -> Stats {
        let mut s = Stats {
            conns: self.st.conns.len(),
            rooms: self.st.rooms.len(),
            nameplates: self.st.nameplates.len(),
            ..Stats::default()
        };
        for r in self.st.rooms.values() {
            for seat in r.seats.values() {
                s.seats += 1;
                s.away += usize::from(seat.conn.is_none());
                s.queued += seat.queue.len();
            }
        }
        s
    }

    /// Checks the internal invariants (for tests and debugging; cost is linear in the state).
    ///
    /// # Errors
    /// A description of the first broken invariant.
    pub fn audit(&self) -> Result<(), String> {
        let st = &self.st;
        let pairing = st.rooms.keys().filter(|r| r.nameplate().is_some()).count();
        if st.rooms.len() - pairing > self.cfg.max_rooms || pairing > self.cfg.max_pairing_rooms {
            return Err("more rooms than the room caps".into());
        }
        for (rid, room) in &st.rooms {
            if room.seats.is_empty() {
                return Err(format!("empty room {rid}"));
            }
            if room.seats.len() > self.cfg.room_capacity as usize {
                return Err(format!("room {rid} over capacity"));
            }
            for (p, s) in &room.seats {
                if s.queue.len() > self.cfg.queue_max_msgs || s.cache.len() > REPLY_CACHE_MAX {
                    return Err("seat queue or cache over its cap".into());
                }
                match s.conn {
                    Some(c) => {
                        let ok = st.conns.get(&c).is_some_and(|k| k.rooms.contains_key(rid));
                        if !ok {
                            return Err(format!("seat {p:?} of {rid} points at a missing link"));
                        }
                        if !s.queue.is_empty() {
                            return Err("connected seat has queued signals".into());
                        }
                    }
                    None => {
                        if s.hold_until == 0 {
                            return Err("away seat without a hold end".into());
                        }
                    }
                }
            }
        }
        let mut sockets: BTreeMap<IpKey, u32> = BTreeMap::new();
        for (id, c) in &st.conns {
            *sockets.entry(c.ip).or_default() += 1;
            if c.cache.len() > REPLY_CACHE_MAX {
                return Err("connection cache over its cap".into());
            }
            for rid in c.rooms.keys() {
                let ok = st
                    .rooms
                    .get(rid)
                    .is_some_and(|r| r.seats.values().any(|s| s.conn == Some(*id)));
                if !ok {
                    return Err(format!("connection lists room {rid} without a seat"));
                }
            }
        }
        for (ip, s) in &st.ips {
            if s.sockets != sockets.get(ip).copied().unwrap_or(0) {
                return Err("per-IP socket count is off".into());
            }
        }
        Ok(())
    }

    // ---- plumbing -----------------------------------------------------------------------------

    fn finish(&mut self) -> Vec<Output> {
        std::mem::take(&mut self.out)
    }

    fn push(&mut self, conn: ConnId, msg: RelayMessage) {
        self.out.push(Output::Send {
            conn,
            msg: Box::new(msg),
        });
    }

    fn fatal(&mut self, now: Millis, conn: ConnId, code: ErrorCode) {
        self.push(conn, err(None, code, None));
        self.close_conn(now, conn, CloseReason::Fatal);
    }

    fn close_conn(&mut self, now: Millis, conn: ConnId, reason: CloseReason) {
        if self.st.conns.contains_key(&conn) {
            self.out.push(Output::Close { conn, reason });
            self.drop_conn(now, conn);
        }
    }

    fn drop_conn(&mut self, now: Millis, conn: ConnId) {
        let Some(c) = self.st.conns.remove(&conn) else {
            return;
        };
        if let Some(ip) = self.st.ips.get_mut(&c.ip) {
            ip.sockets = ip.sockets.saturating_sub(1);
        }
        let hold = now + self.cfg.resume_ms;
        for rid in c.rooms.keys() {
            let mut away = None;
            if let Some(room) = self.st.rooms.get_mut(rid) {
                for (p, s) in &mut room.seats {
                    if s.conn == Some(conn) {
                        s.conn = None;
                        s.hold_until = hold;
                        away = Some(*p);
                        break;
                    }
                }
            }
            if let Some(p) = away {
                self.notify(rid, p, PeerState::Away);
            }
        }
    }

    /// Tells every connected seat of the room except `about`.
    fn notify(&mut self, room: &RoomId, about: PeerId, state: PeerState) {
        let targets: Vec<ConnId> = self.st.rooms.get(room).map_or_else(Vec::new, |r| {
            r.seats
                .iter()
                .filter(|(p, _)| **p != about)
                .filter_map(|(_, s)| s.conn)
                .collect()
        });
        for t in targets {
            self.push(
                t,
                RelayMessage::Peer(PeerEvent {
                    room: room.clone(),
                    peer: about,
                    state,
                }),
            );
        }
    }

    /// Removes a seat (leave or hold expiry), tells the others, drops the room when empty. A pairing
    /// room that empties ends its code: nobody is waiting on it any more, and an abandoned code must
    /// not keep counting against its owner's few open codes for the rest of its lifetime.
    fn remove_seat(&mut self, now: Millis, room: &RoomId, peer: PeerId, state: PeerState) {
        let mut conn = None;
        if let Some(r) = self.st.rooms.get_mut(room) {
            conn = r.seats.remove(&peer).and_then(|s| s.conn);
        }
        if let Some(c) = conn.and_then(|c| self.st.conns.get_mut(&c)) {
            c.rooms.remove(room);
        }
        self.notify(room, peer, state);
        if self.st.rooms.get(room).is_some_and(|r| r.seats.is_empty()) {
            self.st.rooms.remove(room);
            if let Some(np) = room.nameplate() {
                let hold = self.cfg.nameplate_closed_hold_ms;
                self.st.nameplates.close(np.number(), now, hold);
            }
        }
    }

    /// Counts the frame against the connection's rate limit and its idle clock. False when the frame
    /// must not be processed.
    fn admit(&mut self, now: Millis, conn: ConnId) -> bool {
        let Some(c) = self.st.conns.get_mut(&conn) else {
            return false;
        };
        c.last_seen = c.last_seen.max(now);
        if let Err(wait) = c.bucket.take(now, 1) {
            self.push(conn, err(None, ErrorCode::RateLimited, Some(wait)));
            return false;
        }
        true
    }

    /// Why a connection may not take a new seat in `room` now, as a wait; `None` when it may.
    fn seat_cap(&self, conn: ConnId, room: &RoomId) -> Option<Millis> {
        let cfg = &self.cfg;
        let c = self.st.conns.get(&conn)?;
        let pairing = room.nameplate().is_some();
        if c.rooms.len() >= cfg.max_rooms_per_conn {
            return Some(FULL_RETRY_MS);
        }
        if pairing
            && c.rooms.keys().filter(|r| r.nameplate().is_some()).count()
                >= cfg.max_pairing_rooms_per_conn
        {
            return Some(FULL_RETRY_MS);
        }
        let (mut seats, mut pairing_seats) = (0u32, 0u32);
        for (rid, r) in &self.st.rooms {
            let is_pairing = rid.nameplate().is_some();
            for s in r.seats.values() {
                if s.ip == c.ip {
                    seats += 1;
                    pairing_seats += u32::from(is_pairing);
                }
            }
        }
        if seats >= cfg.max_seats_per_ip
            || (pairing && pairing_seats >= cfg.max_pairing_seats_per_ip)
        {
            return Some(FULL_RETRY_MS);
        }
        None
    }

    fn queued_total(&self) -> usize {
        self.st
            .rooms
            .values()
            .flat_map(|r| r.seats.values())
            .map(|s| s.queue.len())
            .sum()
    }

    fn seat_of(&self, conn: ConnId, room: &RoomId) -> Option<PeerId> {
        self.st
            .rooms
            .get(room)?
            .seats
            .iter()
            .find(|(_, s)| s.conn == Some(conn))
            .map(|(p, _)| *p)
    }

    fn take_ip(&mut self, now: Millis, conn: ConnId, allocate: bool) -> Result<(), u64> {
        let Some(ip) = self.st.conns.get(&conn).map(|c| c.ip) else {
            return Ok(());
        };
        let Some(s) = self.st.ips.get_mut(&ip) else {
            return Ok(());
        };
        if allocate {
            s.allocate.take(now, 1)
        } else {
            s.join.take(now, 1)
        }
    }

    // ---- replies and dedup --------------------------------------------------------------------

    fn cached(&self, now: Millis, conn: ConnId, m: &ClientMessage) -> Option<RelayMessage> {
        let id = request_id(m)?;
        let w = self.cfg.dedup_ms;
        let c = self.st.conns.get(&conn)?;
        if let Some(r) = cache_get(&c.cache, now, w, id) {
            return Some(r);
        }
        let room = request_room(m)?;
        let peer = self.seat_of(conn, room)?;
        cache_get(
            &self.st.rooms.get(room)?.seats.get(&peer)?.cache,
            now,
            w,
            id,
        )
    }

    /// Sends a success reply and remembers it for repeated ids.
    fn reply(
        &mut self,
        now: Millis,
        conn: ConnId,
        room: Option<&RoomId>,
        id: &MsgId,
        m: RelayMessage,
    ) {
        let w = self.cfg.dedup_ms;
        if let Some(room) = room
            && let Some(p) = self.seat_of(conn, room)
            && let Some(seat) = self
                .st
                .rooms
                .get_mut(room)
                .and_then(|r| r.seats.get_mut(&p))
        {
            cache_put(&mut seat.cache, now, w, id, &m);
        }
        if let Some(c) = self.st.conns.get_mut(&conn) {
            cache_put(&mut c.cache, now, w, id, &m);
        }
        self.push(conn, m);
    }

    // ---- frames -------------------------------------------------------------------------------

    fn text(&mut self, now: Millis, conn: ConnId, text: &str) {
        let ready = self.st.conns.get(&conn).is_some_and(|c| c.ready.is_some());
        if text.len() > MAX_TEXT_FRAME as usize {
            self.push(conn, err(None, ErrorCode::TooLarge, None));
            self.close_conn(now, conn, CloseReason::TooLarge);
            return;
        }
        let msg = match parse_client(text) {
            Ok(m) => m,
            Err(e) if !ready => return self.fatal(now, conn, e.code),
            Err(e) => return self.push(conn, err(None, e.code, None)),
        };
        match (ready, msg) {
            (false, ClientMessage::Hello(h)) => self.hello(now, conn, &h),
            (false, _) => self.fatal(now, conn, ErrorCode::BadMessage),
            (true, ClientMessage::Hello(_)) => {
                self.push(conn, err(None, ErrorCode::BadMessage, None));
            }
            (true, m) => {
                if let Some(r) = self.cached(now, conn, &m) {
                    self.push(conn, r);
                    return;
                }
                match m {
                    ClientMessage::Hello(_) => {}
                    ClientMessage::Ping(p) => {
                        let m = RelayMessage::Pong(Pong { re: p.id.clone() });
                        self.reply(now, conn, None, &p.id, m);
                    }
                    ClientMessage::Allocate(a) => self.allocate(now, conn, a.id),
                    ClientMessage::Join(j) => {
                        self.join(now, conn, j.id, &j.room, j.resume.as_ref());
                    }
                    ClientMessage::Signal(s) => self.signal(now, conn, s),
                    ClientMessage::CloseNameplate(c) => {
                        self.close_nameplate(now, conn, c.id, &c.room);
                    }
                    ClientMessage::Leave(l) => self.leave(now, conn, &l.id, &l.room),
                }
            }
        }
    }

    fn hello(&mut self, now: Millis, conn: ConnId, h: &Hello) {
        let Some(v) = negotiate(h.v, PROTOCOL_V, self.cfg.min_client_v) else {
            return self.fatal(now, conn, ErrorCode::BadVersion);
        };
        match self.auth.check(h.auth.as_ref().map(|a| &a.token)) {
            AuthDecision::Allow => {}
            AuthDecision::Required => return self.fatal(now, conn, ErrorCode::AuthRequired),
            AuthDecision::Denied => return self.fatal(now, conn, ErrorCode::AuthFailed),
        }
        let mut b = [0u8; 8];
        self.rng.fill(&mut b);
        let mut s = String::from("s_");
        for x in b {
            let _ = write!(s, "{x:02x}");
        }
        let Ok(session) = SessionId::try_from(s) else {
            return self.fatal(now, conn, ErrorCode::Internal);
        };
        self.st.next_peer = self.st.next_peer.wrapping_add(1).max(1);
        let peer = PeerId(self.st.next_peer);
        let cfg = &self.cfg;
        let welcome = Welcome {
            v,
            session: session.clone(),
            peer_id: peer,
            limits: Limits {
                signal_body: cfg.signal_body,
                forward_payload: cfg.forward.as_ref().map_or(0, |f| f.payload_max),
                room_capacity: cfg.room_capacity,
                msg_rate: cfg.msg_rate,
                msg_burst: cfg.msg_burst,
                idle_sec: u32::try_from(cfg.idle_ms / 1000).unwrap_or(u32::MAX).max(1),
                resume_sec: u32::try_from(cfg.resume_ms / 1000)
                    .unwrap_or(u32::MAX)
                    .max(1),
            },
            ice: cfg.ice.clone(),
            forward: cfg.forward.is_some(),
            min_client_v: cfg.min_client_v,
        };
        if let Some(c) = self.st.conns.get_mut(&conn) {
            c.ready = Some(Ready { session, peer });
        }
        self.push(conn, RelayMessage::Welcome(welcome));
    }

    fn allocate(&mut self, now: Millis, conn: ConnId, id: MsgId) {
        // The relay-wide bucket guards the table against many addresses filling it. It applies only
        // once the table is crowded, so while it is mostly empty a handful of addresses at their own
        // limit cannot turn it into a pairing outage for everyone; it is untouched (nothing to save)
        // below that mark. It is only charged when the address's own bucket lets the request
        // through, so one address over its limit cannot drain it for everyone else.
        let crowded = self.st.nameplates.reserved(now)
            >= usize::try_from(self.cfg.allocate_total_from_reserved).unwrap_or(usize::MAX);
        let mut all = None;
        if crowded {
            let n = self.cfg.allocate_total_per_min;
            let mut b = self
                .st
                .allocate_all
                .clone()
                .unwrap_or_else(|| Bucket::new(n, n, 60_000, now));
            if let Err(w) = b.take(now, 1) {
                return self.push(conn, err(Some(id), ErrorCode::RateLimited, Some(w)));
            }
            all = Some(b);
        }
        if let Err(w) = self.take_ip(now, conn, true) {
            return self.push(conn, err(Some(id), ErrorCode::RateLimited, Some(w)));
        }
        if all.is_some() {
            self.st.allocate_all = all;
        }
        let ttl = self.cfg.nameplate_ttl_ms;
        let (ip, open_here) = self.st.conns.get(&conn).map_or((0, 0), |c| {
            (c.ip.0, self.st.nameplates.open_by_conn(conn.0, now))
        });
        // A few open codes per connection and per address: one client cannot hold the whole table.
        if open_here >= self.cfg.max_nameplates_per_conn as usize
            || self.st.nameplates.open_by_ip(ip, now) >= self.cfg.max_nameplates_per_ip as usize
        {
            return self.push(
                conn,
                err(Some(id), ErrorCode::RateLimited, Some(FULL_RETRY_MS)),
            );
        }
        let Some(n) = self
            .st
            .nameplates
            .allocate(now, ttl, (conn.0, ip), &mut self.rng)
        else {
            let wait = self
                .st
                .nameplates
                .next_deadline()
                .map_or(1000, |t| t.saturating_sub(now).max(1));
            return self.push(conn, err(Some(id), ErrorCode::RateLimited, Some(wait)));
        };
        let Ok(nameplate) = Nameplate::from_number(n) else {
            return self.push(conn, err(Some(id), ErrorCode::Internal, None));
        };
        let m = RelayMessage::Allocated(Allocated {
            re: id.clone(),
            nameplate,
            ttl_sec: u32::try_from(ttl.div_ceil(1000)).unwrap_or(u32::MAX),
        });
        self.reply(now, conn, None, &id, m);
    }

    fn new_token(&mut self) -> ResumeToken {
        let mut b = [0u8; 16];
        self.rng.fill(&mut b);
        ResumeToken::from_bytes(&b)
    }

    #[allow(clippy::too_many_lines)]
    fn join(
        &mut self,
        now: Millis,
        conn: ConnId,
        id: MsgId,
        room: &RoomId,
        resume: Option<&ResumeToken>,
    ) {
        if let Err(w) = self.take_ip(now, conn, false) {
            return self.push(conn, err(Some(id), ErrorCode::RateLimited, Some(w)));
        }
        // A seat is claimed (not newly taken) when the caller already holds it on this connection,
        // presents its current token, or repeats the id of the join that made it. A connection holds at
        // most one seat per room, so the seat it already holds wins over any other match.
        let claim = self.st.rooms.get(room).and_then(|r| {
            r.seats
                .iter()
                .find(|(_, s)| s.conn == Some(conn))
                .or_else(|| {
                    r.seats.iter().find(|(_, s)| {
                        s.join_id == id || resume.as_ref().is_some_and(|t| s.token.ct_eq(t))
                    })
                })
                .map(|(p, _)| *p)
        });
        let hash = room_hash(room);
        let token = self.new_token();
        let (peer, was_away, old_conn) = if let Some(p) = claim {
            let Some(seat) = self
                .st
                .rooms
                .get_mut(room)
                .and_then(|r| r.seats.get_mut(&p))
            else {
                return self.push(conn, err(Some(id), ErrorCode::Internal, None));
            };
            let old = seat.conn;
            seat.conn = Some(conn);
            seat.token = token.clone();
            seat.join_id = id.clone();
            seat.hold_until = 0;
            (p, old.is_none(), old.filter(|o| *o != conn))
        } else {
            if let Some(np) = room.nameplate() {
                match self.st.nameplates.status(np.number(), now) {
                    NameplateStatus::Active { .. } => {}
                    NameplateStatus::Expired => {
                        return self.push(conn, err(Some(id), ErrorCode::NameplateExpired, None));
                    }
                    NameplateStatus::Unknown => {
                        return self.push(conn, err(Some(id), ErrorCode::UnknownRoom, None));
                    }
                }
            }
            let existing = self.st.rooms.get(room).map(|r| r.seats.len());
            match existing {
                Some(n) if n >= self.cfg.room_capacity as usize => {
                    return self.push(conn, err(Some(id), ErrorCode::RoomFull, None));
                }
                None => {
                    let pairing = room.nameplate().is_some();
                    let in_kind = self
                        .st
                        .rooms
                        .keys()
                        .filter(|r| r.nameplate().is_some() == pairing)
                        .count();
                    let cap = if pairing {
                        self.cfg.max_pairing_rooms
                    } else {
                        self.cfg.max_rooms
                    };
                    if in_kind >= cap {
                        return self.push(
                            conn,
                            err(Some(id), ErrorCode::RateLimited, Some(FULL_RETRY_MS)),
                        );
                    }
                }
                _ => {}
            }
            if let Some(wait) = self.seat_cap(conn, room) {
                return self.push(conn, err(Some(id), ErrorCode::RateLimited, Some(wait)));
            }
            let Some(peer) = self
                .st
                .conns
                .get(&conn)
                .and_then(|c| c.ready.as_ref().map(|r| r.peer))
            else {
                return;
            };
            let ip = self.st.conns.get(&conn).map_or(IpKey::default(), |c| c.ip);
            let r = self.st.rooms.entry(room.clone()).or_default();
            if r.seats.contains_key(&peer) {
                return self.push(conn, err(Some(id), ErrorCode::Internal, None));
            }
            r.seats.insert(
                peer,
                Seat {
                    conn: Some(conn),
                    token: token.clone(),
                    join_id: id.clone(),
                    hold_until: 0,
                    ip,
                    queue: VecDeque::new(),
                    cache: BTreeMap::new(),
                },
            );
            (peer, false, None)
        };
        if let Some(c) = self.st.conns.get_mut(&conn) {
            c.rooms.insert(room.clone(), hash);
        }
        if let Some(old) = old_conn {
            // Reclaimed from a connection the relay had not noticed dying: forget that link for this
            // room, then close it (its other seats go away as usual).
            if let Some(oc) = self.st.conns.get_mut(&old) {
                oc.rooms.remove(room);
            }
            self.close_conn(now, old, CloseReason::Replaced);
        }
        let peers: Vec<PeerId> = self.st.rooms.get(room).map_or_else(Vec::new, |r| {
            r.seats.keys().copied().filter(|p| *p != peer).collect()
        });
        let m = RelayMessage::Joined(Joined {
            re: id.clone(),
            room: room.clone(),
            peer,
            peers,
            resume: token,
        });
        self.reply(now, conn, None, &id, m);
        // Deliver what queued while the seat was away, oldest first.
        let max_age = self.cfg.queue_max_age_ms;
        let mut queued = Vec::new();
        if let Some(seat) = self
            .st
            .rooms
            .get_mut(room)
            .and_then(|r| r.seats.get_mut(&peer))
        {
            seat.purge(now, max_age);
            queued.extend(seat.queue.drain(..));
        }
        for q in queued {
            self.push(
                conn,
                RelayMessage::Signal(RelaySignal {
                    id: q.id,
                    room: room.clone(),
                    from: q.from,
                    body: q.body,
                }),
            );
        }
        if claim.is_none() {
            self.notify(room, peer, PeerState::Joined);
        } else if was_away {
            self.notify(room, peer, PeerState::Resumed);
        }
    }

    fn signal(&mut self, now: Millis, conn: ConnId, s: ClientSignal) {
        let Some(from) = self.seat_of(conn, &s.room) else {
            return self.push(conn, err(Some(s.id), ErrorCode::UnknownRoom, None));
        };
        if s.body.decoded_len() > self.cfg.signal_body as usize {
            return self.push(conn, err(Some(s.id), ErrorCode::TooLarge, None));
        }
        let (max_msgs, max_age) = (self.cfg.queue_max_msgs, self.cfg.queue_max_age_ms);
        // Signals for away seats wait in memory: when the relay as a whole holds too many, the sender
        // is told to slow down instead of the relay growing without bound.
        let needs_queue = self.st.rooms.get(&s.room).is_some_and(|r| {
            r.seats
                .iter()
                .any(|(p, seat)| *p != from && seat.conn.is_none() && s.to.is_none_or(|t| t == *p))
        });
        if needs_queue && self.queued_total() >= self.cfg.max_queued_total {
            return self.push(
                conn,
                err(Some(s.id), ErrorCode::RateLimited, Some(FULL_RETRY_MS)),
            );
        }
        let mut live = Vec::new();
        let mut bad_target = false;
        if let Some(room) = self.st.rooms.get_mut(&s.room) {
            let targets: Vec<PeerId> = match s.to {
                Some(t) if t == from || !room.seats.contains_key(&t) => {
                    bad_target = true;
                    Vec::new()
                }
                Some(t) => vec![t],
                None => room.seats.keys().copied().filter(|p| *p != from).collect(),
            };
            for t in targets {
                let Some(seat) = room.seats.get_mut(&t) else {
                    continue;
                };
                if let Some(c) = seat.conn {
                    live.push(c);
                } else {
                    seat.enqueue(
                        now,
                        max_msgs,
                        max_age,
                        Queued {
                            at: now,
                            id: s.id.clone(),
                            from,
                            body: s.body.clone(),
                        },
                    );
                }
            }
        }
        if bad_target {
            return self.push(conn, err(Some(s.id), ErrorCode::UnknownPeer, None));
        }
        for c in live {
            self.push(
                c,
                RelayMessage::Signal(RelaySignal {
                    id: s.id.clone(),
                    room: s.room.clone(),
                    from,
                    body: s.body.clone(),
                }),
            );
        }
        let ack = RelayMessage::Ack(Ack { re: s.id.clone() });
        self.reply(now, conn, Some(&s.room), &s.id, ack);
    }

    fn close_nameplate(&mut self, now: Millis, conn: ConnId, id: MsgId, room: &RoomId) {
        let (Some(np), Some(_)) = (room.nameplate(), self.seat_of(conn, room)) else {
            return self.push(conn, err(Some(id), ErrorCode::UnknownRoom, None));
        };
        let hold = self.cfg.nameplate_closed_hold_ms;
        self.st.nameplates.close(np.number(), now, hold);
        let ack = RelayMessage::Ack(Ack { re: id.clone() });
        self.reply(now, conn, Some(room), &id, ack);
    }

    fn leave(&mut self, now: Millis, conn: ConnId, id: &MsgId, room: &RoomId) {
        // Leaving is idempotent: a room the connection is not in is answered like one it just left.
        let seat = self.seat_of(conn, room);
        let ack = RelayMessage::Ack(Ack { re: id.clone() });
        self.reply(now, conn, None, id, ack);
        if let Some(p) = seat {
            self.remove_seat(now, room, p, PeerState::Left);
        }
    }

    fn binary(&mut self, now: Millis, conn: ConnId, bytes: &[u8]) {
        let ready = self.st.conns.get(&conn).is_some_and(|c| c.ready.is_some());
        if !ready {
            return self.fatal(now, conn, ErrorCode::BadMessage);
        }
        let Some(fc) = self.cfg.forward.clone() else {
            return self.push(conn, err(None, ErrorCode::ForwardDisabled, None));
        };
        let frame = match ForwardFrame::decode(bytes) {
            Ok(f) => f,
            Err(ForwardError::TooLarge) => {
                return self.push(conn, err(None, ErrorCode::TooLarge, None));
            }
            Err(_) => return self.push(conn, err(None, ErrorCode::BadMessage, None)),
        };
        if frame.payload.len() > fc.payload_max as usize {
            return self.push(conn, err(None, ErrorCode::TooLarge, None));
        }
        let room = self.st.conns.get(&conn).and_then(|c| {
            c.rooms
                .iter()
                .find(|(_, h)| **h == frame.room_hash)
                .map(|(r, _)| r.clone())
        });
        let Some(room) = room else {
            return self.push(conn, err(None, ErrorCode::UnknownRoom, None));
        };
        let Some(from) = self.seat_of(conn, &room) else {
            return self.push(conn, err(None, ErrorCode::UnknownRoom, None));
        };
        let target = self
            .st
            .rooms
            .get(&room)
            .and_then(|r| r.seats.get(&frame.peer))
            .filter(|_| frame.peer != from);
        let Some(target) = target else {
            return self.push(conn, err(None, ErrorCode::UnknownPeer, None));
        };
        // The forwarder is not reliable: a recipient that is away simply misses the frame, and the
        // session layer above resends. Nothing is charged for it.
        let Some(to) = target.conn else {
            return;
        };
        let n = frame.payload.len() as u64;
        let ip = self.st.conns.get(&conn).map_or(IpKey::default(), |c| c.ip);
        let acct = self.st.ledger.entry(room.clone()).or_insert_with(|| Acct {
            day_start: now,
            day_bytes: 0,
            rate: Bucket::new(fc.room_bytes_per_sec, fc.room_bytes_per_sec, 1000, now),
        });
        if now.saturating_sub(acct.day_start) >= DAY_MS {
            acct.day_start = now;
            acct.day_bytes = 0;
        }
        if acct.day_bytes.saturating_add(n) > fc.room_day_bytes {
            return self.push(conn, err(None, ErrorCode::QuotaExceeded, None));
        }
        let ip_acct = self.st.ip_ledger.entry(ip).or_insert(DayBytes {
            day_start: now,
            day_bytes: 0,
        });
        if now.saturating_sub(ip_acct.day_start) >= DAY_MS {
            ip_acct.day_start = now;
            ip_acct.day_bytes = 0;
        }
        if ip_acct.day_bytes.saturating_add(n) > fc.ip_day_bytes {
            return self.push(conn, err(None, ErrorCode::QuotaExceeded, None));
        }
        if let Err(w) = acct.rate.take(now, n) {
            return self.push(conn, err(None, ErrorCode::RateLimited, Some(w)));
        }
        acct.day_bytes += n;
        ip_acct.day_bytes += n;
        if let Ok(frame) = frame.with_peer(from).encode() {
            self.out.push(Output::Forward { conn: to, frame });
        }
    }
}
