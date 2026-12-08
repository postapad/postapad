//! L2 resume + L3 channels as a sans-IO state machine: no clock, no timers, no links. The caller
//! feeds events with the current time (ms) and carries out the actions it drains, in order.
//!
//! Contract: `docs/SESSION.md` section 4. Every implementation runs the scripts in
//! `fixtures/session/scenarios.json`; the TypeScript twin is `packages/protocol/src/session/core.ts`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt;

use super::wire::{
    ACK_MAP_BITS, AckEntry, CLOSE_BAD_VERSION, CLOSE_NORMAL, CLOSE_RESTARTED, MESSAGE_MAX, SEQ_MAX,
    SESSION_ID_LEN, SESSION_WIRE_V, SessionFrame, decode_session_frame, encode_data,
    encode_session_frame, is_channel_name, is_message_id,
};

/// Timing and window of a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CoreConfig {
    /// Messages per channel in flight beyond the peer's `next` (1-64).
    pub window: u32,
    /// First retransmission timeout; doubles per retry up to `rto_max_ms`.
    pub rto_base_ms: u64,
    /// Largest retransmission timeout.
    pub rto_max_ms: u64,
    /// A ping goes out when nothing was sent for this long.
    pub ping_ms: u64,
    /// The link is dead when nothing was received for this long.
    pub dead_ms: u64,
}

impl Default for CoreConfig {
    fn default() -> Self {
        CoreConfig {
            window: 64,
            rto_base_ms: 1000,
            rto_max_ms: 16000,
            ping_ms: 10000,
            dead_ms: 30000,
        }
    }
}

/// A configuration the state machine refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    /// `window` is not 1-64.
    Window,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Window => f.write_str("window must be 1-64"),
        }
    }
}

impl std::error::Error for ConfigError {}

/// Where a session stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SessionState {
    /// No link has opened the session yet.
    Connecting,
    /// The peer's `hello` arrived on the current link.
    Open,
    /// The session was open and waits for a (new) link.
    Reconnecting,
    /// Over; every event does nothing.
    Closed,
}

impl SessionState {
    /// The code used by the fixtures and the TypeScript implementation.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            SessionState::Connecting => "connecting",
            SessionState::Open => "open",
            SessionState::Reconnecting => "reconnecting",
            SessionState::Closed => "closed",
        }
    }
}

/// Why a session closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CloseReason {
    /// Closed locally.
    Closed,
    /// The peer sent `close`.
    PeerClosed,
    /// The peer speaks another wire version.
    BadVersion,
    /// The peer's `hello` carried another session id: it restarted.
    PeerRestarted,
}

impl CloseReason {
    /// The code used by the fixtures and the TypeScript implementation.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            CloseReason::Closed => "closed",
            CloseReason::PeerClosed => "peer-closed",
            CloseReason::BadVersion => "bad-version",
            CloseReason::PeerRestarted => "peer-restarted",
        }
    }
}

/// What the caller must do, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreAction {
    /// Send these bytes (one L2 frame) on the current link.
    Tx(Vec<u8>),
    /// Hand a message to the channel's user.
    Deliver {
        /// Channel name.
        channel: String,
        /// The message id (`#<seq>` when the sender gave none).
        id: String,
        /// The message.
        payload: Vec<u8>,
    },
    /// The peer has delivered the message: its send is done.
    Acked {
        /// Channel name.
        channel: String,
        /// The id [`SessionCore::send`] returned.
        id: String,
    },
    /// The state changed (never to [`SessionState::Closed`]; that is [`CoreAction::Closed`]).
    State(SessionState),
    /// The session is over; pending sends fail. Always the last action.
    Closed(CloseReason),
    /// Nothing arrived for `dead_ms`: the caller drops the current link. The core is already
    /// link-down.
    LinkDead,
}

/// What became of a [`SessionCore::send`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SendStatus {
    /// Queued now.
    New,
    /// The id is already queued and not yet acknowledged; nothing was queued.
    Pending,
    /// The id was acknowledged earlier; nothing was queued.
    Done,
}

impl SendStatus {
    /// The code used by the fixtures and the TypeScript implementation.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            SendStatus::New => "new",
            SendStatus::Pending => "pending",
            SendStatus::Done => "done",
        }
    }
}

/// The id a send got and what became of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendResult {
    /// The given id, or the automatic id `#<seq>`.
    pub id: String,
    /// See [`SendStatus`].
    pub status: SendStatus,
}

/// A send (or channel open) the state machine refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SendError {
    /// The session is closed.
    Closed,
    /// Not a channel name.
    BadChannel,
    /// Not a message id.
    BadId,
    /// The message is over [`MESSAGE_MAX`] bytes.
    TooLarge,
    /// The channel used up its sequence numbers.
    Exhausted,
    /// A 256th channel: a `hello` lists at most 255 channels, so the core keeps at most that many.
    TooManyChannels,
}

impl SendError {
    /// The stable code, shared with the TypeScript implementation.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            SendError::Closed => "closed",
            SendError::BadChannel => "bad-channel",
            SendError::BadId => "bad-id",
            SendError::TooLarge => "too-large",
            SendError::Exhausted => "exhausted",
            SendError::TooManyChannels => "too-many-channels",
        }
    }
}

impl fmt::Display for SendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for SendError {}

/// Acknowledged app-given ids remembered per channel, so a repeated send stays done.
pub const DONE_IDS_MAX: usize = 65536;

/// Most channels one session keeps (a `hello` carries at most 255 acknowledgement entries).
pub const CHANNELS_MAX: usize = 255;

struct OutEntry {
    seq: u32,
    id: String,
    auto: bool,
    payload: Vec<u8>,
    sent_at: Option<u64>,
    tries: u32,
    sacked: bool,
}

struct Chan {
    name: String,
    // Sending side.
    /// Next seq to give out; `SEQ_MAX + 1` when used up.
    next_seq: u64,
    /// The peer's `next`: everything below was delivered.
    acked: u64,
    out: VecDeque<OutEntry>,
    pending: HashSet<String>,
    done: HashSet<String>,
    done_order: VecDeque<String>,
    // Receiving side.
    next: u64,
    buffer: BTreeMap<u64, (String, Vec<u8>)>,
    rx_seen: bool,
}

impl Chan {
    fn new(name: &str) -> Self {
        Chan {
            name: name.to_owned(),
            next_seq: 0,
            acked: 0,
            out: VecDeque::new(),
            pending: HashSet::new(),
            done: HashSet::new(),
            done_order: VecDeque::new(),
            next: 0,
            buffer: BTreeMap::new(),
            rx_seen: false,
        }
    }

    fn ack_entry(&self) -> AckEntry {
        AckEntry {
            channel: self.name.clone(),
            // Below 2^32: `next` only grows past delivered seqs, which are at most SEQ_MAX.
            next: self.next as u32,
            have: self.buffer.keys().map(|&s| s as u32).collect(),
        }
    }

    fn remember(&mut self, id: String) {
        if self.done.insert(id.clone()) {
            self.done_order.push_back(id);
        }
        if self.done_order.len() > DONE_IDS_MAX
            && let Some(old) = self.done_order.pop_front()
        {
            self.done.remove(&old);
        }
    }
}

/// The session state machine of one side.
pub struct SessionCore {
    config: CoreConfig,
    sid: [u8; SESSION_ID_LEN],
    channels: Vec<Chan>,
    index: HashMap<String, usize>,
    actions: Vec<CoreAction>,
    st: SessionState,
    link: bool,
    got_peer_hello: bool,
    hello_tries: u32,
    hello_at: u64,
    last_rx: u64,
    last_tx: u64,
    peer_sid: Option<Vec<u8>>,
}

impl SessionCore {
    /// A new session with our 16 random session-id bytes.
    ///
    /// # Errors
    /// [`ConfigError::Window`] when `config.window` is not 1-64.
    pub fn new(sid: [u8; SESSION_ID_LEN], config: CoreConfig) -> Result<Self, ConfigError> {
        if config.window < 1 || config.window > ACK_MAP_BITS {
            return Err(ConfigError::Window);
        }
        Ok(SessionCore {
            config,
            sid,
            channels: Vec::new(),
            index: HashMap::new(),
            actions: Vec::new(),
            st: SessionState::Connecting,
            link: false,
            got_peer_hello: false,
            hello_tries: 0,
            hello_at: 0,
            last_rx: 0,
            last_tx: 0,
            peer_sid: None,
        })
    }

    /// Where the session stands.
    #[must_use]
    pub fn state(&self) -> SessionState {
        self.st
    }

    /// Actions produced since the last call, in order.
    pub fn drain(&mut self) -> Vec<CoreAction> {
        std::mem::take(&mut self.actions)
    }

    /// Accept messages on `channel`. Data for a channel that was never opened is dropped
    /// unacknowledged.
    ///
    /// # Errors
    /// [`SendError::BadChannel`], [`SendError::TooManyChannels`].
    pub fn open(&mut self, channel: &str) -> Result<(), SendError> {
        if !is_channel_name(channel) {
            return Err(SendError::BadChannel);
        }
        self.chan(channel).map(|_| ())
    }

    /// Queues a message (opening its channel). Without `id` the message gets the automatic id
    /// `#<seq>`.
    ///
    /// # Errors
    /// [`SendError`], checked in this order: closed, channel, id, size, then (after the id was
    /// found neither pending nor done) exhausted sequence numbers.
    pub fn send(
        &mut self,
        channel: &str,
        id: Option<&str>,
        payload: &[u8],
        now: u64,
    ) -> Result<SendResult, SendError> {
        if self.st == SessionState::Closed {
            return Err(SendError::Closed);
        }
        if !is_channel_name(channel) {
            return Err(SendError::BadChannel);
        }
        if id.is_some_and(|id| !is_message_id(id)) {
            return Err(SendError::BadId);
        }
        if payload.len() > MESSAGE_MAX {
            return Err(SendError::TooLarge);
        }
        let ci = self.chan(channel)?;
        let window = u64::from(self.config.window);
        let ready = self.ready();
        let c = &mut self.channels[ci];
        if let Some(id) = id {
            if c.pending.contains(id) {
                return Ok(SendResult {
                    id: id.to_owned(),
                    status: SendStatus::Pending,
                });
            }
            if c.done.contains(id) {
                return Ok(SendResult {
                    id: id.to_owned(),
                    status: SendStatus::Done,
                });
            }
        }
        if c.next_seq > u64::from(SEQ_MAX) {
            return Err(SendError::Exhausted);
        }
        let seq = c.next_seq as u32;
        c.next_seq += 1;
        let entry_id = id.map_or_else(|| format!("#{seq}"), str::to_owned);
        c.out.push_back(OutEntry {
            seq,
            id: entry_id.clone(),
            auto: id.is_none(),
            payload: payload.to_vec(),
            sent_at: None,
            tries: 0,
            sacked: false,
        });
        c.pending.insert(entry_id.clone());
        if ready && u64::from(seq) < c.acked + window {
            let last = c.out.len() - 1;
            self.send_data(ci, last, now);
        }
        Ok(SendResult {
            id: entry_id,
            status: SendStatus::New,
        })
    }

    /// A new link is ready to carry frames (any previous link is gone).
    pub fn link_up(&mut self, now: u64) {
        if self.st == SessionState::Closed {
            return;
        }
        if self.st == SessionState::Open {
            self.set_state(SessionState::Reconnecting);
        }
        self.link = true;
        self.got_peer_hello = false;
        self.hello_tries = 0;
        self.last_rx = now;
        self.send_hello(false, now);
        self.hello_at = now.saturating_add(self.rto(0));
    }

    /// The current link is gone.
    pub fn link_down(&mut self) {
        if self.st == SessionState::Closed || !self.link {
            return;
        }
        self.link = false;
        self.got_peer_hello = false;
        if self.st == SessionState::Open {
            self.set_state(SessionState::Reconnecting);
        }
    }

    /// One decrypted L2 frame from the current link. Frames that do not decode are dropped.
    pub fn receive(&mut self, bytes: &[u8], now: u64) {
        if self.st == SessionState::Closed || !self.link {
            return;
        }
        let Ok(f) = decode_session_frame(bytes) else {
            return;
        };
        self.last_rx = now;
        match f {
            SessionFrame::Close { .. } => self.finish(CloseReason::PeerClosed, None),
            SessionFrame::Hello { v, seen, sid, acks } => self.on_hello(v, seen, sid, &acks, now),
            // Until the peer's hello arrives on this link its session is unknown: drop.
            _ if !self.got_peer_hello => {}
            SessionFrame::Data {
                channel,
                seq,
                id,
                payload,
            } => self.on_data(&channel, seq, id, payload, now),
            SessionFrame::Ack { acks } => {
                self.apply_acks(&acks);
                self.flush(now, false);
            }
            SessionFrame::Ping => self.tx(&SessionFrame::Pong, now),
            SessionFrame::Pong => {}
        }
    }

    /// Time passed: resend what is due, ping, detect a dead link.
    pub fn tick(&mut self, now: u64) {
        if self.st == SessionState::Closed || !self.link {
            return;
        }
        if now >= self.last_rx.saturating_add(self.config.dead_ms) {
            self.push(CoreAction::LinkDead);
            self.link_down();
            return;
        }
        if !self.got_peer_hello {
            if now >= self.hello_at {
                self.hello_tries = self.hello_tries.saturating_add(1);
                self.send_hello(false, now);
                self.hello_at = now.saturating_add(self.rto(self.hello_tries));
            }
            return;
        }
        let window = u64::from(self.config.window);
        for ci in 0..self.channels.len() {
            for ei in 0..self.channels[ci].out.len() {
                let c = &self.channels[ci];
                let e = &c.out[ei];
                if u64::from(e.seq) >= c.acked + window {
                    break;
                }
                let Some(sent_at) = e.sent_at else { continue };
                if e.sacked || now < sent_at.saturating_add(self.rto(e.tries)) {
                    continue;
                }
                let e = &mut self.channels[ci].out[ei];
                e.tries = e.tries.saturating_add(1);
                self.send_data(ci, ei, now);
            }
        }
        if now >= self.last_tx.saturating_add(self.config.ping_ms) {
            self.tx(&SessionFrame::Ping, now);
        }
    }

    /// When [`SessionCore::tick`] next has something to do; `None` when nothing is scheduled.
    #[must_use]
    pub fn next_deadline(&self) -> Option<u64> {
        if self.st == SessionState::Closed || !self.link {
            return None;
        }
        let mut d = self.last_rx.saturating_add(self.config.dead_ms);
        if !self.got_peer_hello {
            return Some(d.min(self.hello_at));
        }
        let window = u64::from(self.config.window);
        for c in &self.channels {
            for e in &c.out {
                if u64::from(e.seq) >= c.acked + window {
                    break;
                }
                if let Some(sent_at) = e.sent_at
                    && !e.sacked
                {
                    d = d.min(sent_at.saturating_add(self.rto(e.tries)));
                }
            }
        }
        Some(d.min(self.last_tx.saturating_add(self.config.ping_ms)))
    }

    /// Ends the session; the peer is told when a link is up.
    pub fn close(&mut self) {
        if self.st == SessionState::Closed {
            return;
        }
        self.finish(CloseReason::Closed, Some(CLOSE_NORMAL));
    }

    fn ready(&self) -> bool {
        self.link && self.got_peer_hello && self.st != SessionState::Closed
    }

    fn rto(&self, tries: u32) -> u64 {
        let factor = 1u64 << tries.min(30);
        self.config
            .rto_max_ms
            .min(self.config.rto_base_ms.saturating_mul(factor))
    }

    fn chan(&mut self, name: &str) -> Result<usize, SendError> {
        if let Some(&i) = self.index.get(name) {
            return Ok(i);
        }
        if self.channels.len() >= CHANNELS_MAX {
            return Err(SendError::TooManyChannels);
        }
        self.channels.push(Chan::new(name));
        let i = self.channels.len() - 1;
        self.index.insert(name.to_owned(), i);
        Ok(i)
    }

    fn push(&mut self, a: CoreAction) {
        self.actions.push(a);
    }

    fn set_state(&mut self, state: SessionState) {
        if self.st == state {
            return;
        }
        self.st = state;
        self.push(CoreAction::State(state));
    }

    fn push_tx(&mut self, encoded: Result<Vec<u8>, super::wire::WireError>, now: u64) {
        // Every frame the core builds is valid by construction (names, ids and sizes are checked
        // on entry, at most 255 channels), so encoding cannot fail.
        debug_assert!(encoded.is_ok(), "the session core built an invalid frame");
        if let Ok(bytes) = encoded {
            self.push(CoreAction::Tx(bytes));
            self.last_tx = now;
        }
    }

    fn tx(&mut self, frame: &SessionFrame, now: u64) {
        self.push_tx(encode_session_frame(frame), now);
    }

    fn send_hello(&mut self, seen: bool, now: u64) {
        let acks = self.rx_state();
        self.tx(
            &SessionFrame::Hello {
                v: SESSION_WIRE_V,
                seen,
                sid: self.sid.to_vec(),
                acks,
            },
            now,
        );
    }

    fn send_data(&mut self, ci: usize, ei: usize, now: u64) {
        let c = &self.channels[ci];
        let e = &c.out[ei];
        let encoded = encode_data(&c.name, e.seq, if e.auto { "" } else { &e.id }, &e.payload);
        self.push_tx(encoded, now);
        self.channels[ci].out[ei].sent_at = Some(now);
    }

    fn rx_state(&self) -> Vec<AckEntry> {
        self.channels
            .iter()
            .filter(|c| c.rx_seen)
            .map(Chan::ack_entry)
            .collect()
    }

    fn on_hello(&mut self, v: u8, seen: bool, sid: Vec<u8>, acks: &[AckEntry], now: u64) {
        if v != SESSION_WIRE_V {
            self.finish(CloseReason::BadVersion, Some(CLOSE_BAD_VERSION));
            return;
        }
        if self.peer_sid.as_ref().is_some_and(|p| *p != sid) {
            self.finish(CloseReason::PeerRestarted, Some(CLOSE_RESTARTED));
            return;
        }
        self.peer_sid = Some(sid);
        let first = !self.got_peer_hello;
        self.got_peer_hello = true;
        self.apply_acks(acks);
        if !seen {
            self.send_hello(true, now);
        }
        if first {
            self.set_state(SessionState::Open);
        }
        self.flush(now, first);
    }

    fn on_data(&mut self, channel: &str, seq: u32, id: String, payload: Vec<u8>, now: u64) {
        let Some(&ci) = self.index.get(channel) else {
            return;
        };
        if seq > SEQ_MAX {
            return;
        }
        let seq = u64::from(seq);
        let c = &mut self.channels[ci];
        if seq < c.next {
            let ack = c.ack_entry();
            self.tx(&SessionFrame::Ack { acks: vec![ack] }, now);
            return;
        }
        if seq > c.next + u64::from(ACK_MAP_BITS) {
            return;
        }
        c.rx_seen = true;
        let id = if id.is_empty() { format!("#{seq}") } else { id };
        let mut delivered = Vec::new();
        if seq == c.next {
            delivered.push(CoreAction::Deliver {
                channel: c.name.clone(),
                id,
                payload,
            });
            c.next += 1;
            while let Some((id, payload)) = c.buffer.remove(&c.next) {
                delivered.push(CoreAction::Deliver {
                    channel: c.name.clone(),
                    id,
                    payload,
                });
                c.next += 1;
            }
        } else {
            c.buffer.entry(seq).or_insert((id, payload));
        }
        let ack = c.ack_entry();
        self.actions.extend(delivered);
        self.tx(&SessionFrame::Ack { acks: vec![ack] }, now);
    }

    fn apply_acks(&mut self, entries: &[AckEntry]) {
        for a in entries {
            let Some(&ci) = self.index.get(&a.channel) else {
                continue;
            };
            let next = u64::from(a.next);
            let c = &mut self.channels[ci];
            if next > c.next_seq {
                continue;
            }
            let mut acked = Vec::new();
            while c.out.front().is_some_and(|e| u64::from(e.seq) < next) {
                let Some(e) = c.out.pop_front() else { break };
                c.pending.remove(&e.id);
                if !e.auto {
                    c.remember(e.id.clone());
                }
                acked.push(CoreAction::Acked {
                    channel: c.name.clone(),
                    id: e.id,
                });
            }
            if next > c.acked {
                c.acked = next;
            }
            if !a.have.is_empty() {
                for e in &mut c.out {
                    if a.have.contains(&e.seq) {
                        e.sacked = true;
                    }
                }
            }
            self.actions.extend(acked);
        }
    }

    /// Sends what the window allows: `all` resends everything not known held (new link), else
    /// only what was never sent.
    fn flush(&mut self, now: u64, all: bool) {
        if !self.ready() {
            return;
        }
        let window = u64::from(self.config.window);
        for ci in 0..self.channels.len() {
            for ei in 0..self.channels[ci].out.len() {
                let c = &self.channels[ci];
                let e = &c.out[ei];
                if u64::from(e.seq) >= c.acked + window {
                    break;
                }
                if e.sacked || (!all && e.sent_at.is_some()) {
                    continue;
                }
                self.channels[ci].out[ei].tries = 0;
                self.send_data(ci, ei, now);
            }
        }
    }

    fn finish(&mut self, reason: CloseReason, code: Option<u8>) {
        if self.link
            && let Some(code) = code
        {
            self.tx(&SessionFrame::Close { code }, self.last_tx);
        }
        self.st = SessionState::Closed;
        self.link = false;
        self.push(CoreAction::Closed(reason));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

    #[test]
    fn refuses_bad_windows() {
        for window in [0, 65] {
            let config = CoreConfig {
                window,
                ..CoreConfig::default()
            };
            assert_eq!(
                SessionCore::new(SID, config).err(),
                Some(ConfigError::Window)
            );
        }
        assert!(SessionCore::new(SID, CoreConfig::default()).is_ok());
    }

    #[test]
    fn rto_doubles_up_to_the_cap() {
        let core = SessionCore::new(SID, CoreConfig::default()).unwrap();
        assert_eq!(core.rto(0), 1000);
        assert_eq!(core.rto(1), 2000);
        assert_eq!(core.rto(4), 16000);
        assert_eq!(core.rto(5), 16000);
        assert_eq!(core.rto(u32::MAX), 16000);
    }

    #[test]
    fn at_most_255_channels() {
        let mut core = SessionCore::new(SID, CoreConfig::default()).unwrap();
        for i in 0..CHANNELS_MAX {
            core.open(&format!("c{i}")).unwrap();
        }
        assert_eq!(core.open("c0"), Ok(()));
        assert_eq!(core.open("extra"), Err(SendError::TooManyChannels));
        assert_eq!(
            core.send("extra", None, b"", 0).err(),
            Some(SendError::TooManyChannels)
        );
    }
}
