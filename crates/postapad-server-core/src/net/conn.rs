//! Links and sessions of `/v1/ws` (`docs/SERVER.md` sections 3 and 4).
//!
//! A link is one WebSocket: an opening text message, then one secure-link envelope per binary
//! message. The accept task runs the Noise handshake until the peer's first session `hello`, then
//! hands the link to the session with that peer key and session id (a reconnecting client resumes
//! its session and nothing in flight is lost) or starts a new session. A session task owns the
//! session state machine, the current link and the channel handlers; every timer it sets is a
//! deadline the state machines asked for, and timers only call `tick` (they never order work).

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use postapad_crypto::Handshake;
use postapad_crypto::derive::fingerprint;
use postapad_protocol::session::wire::{
    SESSION_ID_LEN, SessionFrame, decode_session_frame, encode_session_frame,
};
use postapad_protocol::session::{
    CoreAction, CoreConfig, SecureAction, SecureConfig, SecureLink, SessionCore, is_initiator,
};
use postapad_sidecar::WireError;
use postapad_sync::frames::{SyncFrame, decode_frame, encode_frame};
use postapad_sync::hub::Identity;
use postapad_sync::policy::PolicyMessage;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::limits::{self, ConnSlot};
use super::rpc::{self, Assembled, Reassembler, code};
use super::vault::{Joiner, Out, OutTx, VaultMsg, VaultTx, vault_tx};
use super::{OPENING_MAX, SERVER_API, Shared, WS_MESSAGE_MAX, close, invite_psk, wall_ms};
use crate::Error;
use crate::data::is_valid_vault_id;
use crate::invites::{MAX_TTL_MS, redeem_into_members};
use crate::members::{Action, Member, Role, normalize_pub};

/// The whole pre-session phase (opening message, handshake, the client's session `hello`) must be
/// over this soon after the upgrade. A link that stays silent, or only sends frames that are not a
/// `hello`, cannot hold its connection slot longer.
const HELLO_TIMEOUT: Duration = Duration::from_secs(12);
/// How long a close waits for the peer's close reply.
const CLOSE_WAIT: Duration = Duration::from_secs(2);
/// A WebSocket message that cannot be handed to the network this long (the client stopped reading)
/// ends the link; the session waits for the client to come back as after any lost link.
const SEND_TIMEOUT: Duration = Duration::from_secs(20);
/// A session without a link waits this long for the client to come back (ms).
pub(crate) const RESUME_MS: u64 = 60_000;
/// Sessions one device key may hold at once (windows, tabs, reconnects in progress).
const SESSIONS_PER_KEY: usize = 16;
/// Messages queued for a client and not yet acknowledged; beyond this the session is closed.
const PENDING_MAX: usize = 8192;
/// Bytes of those messages; beyond this the session is closed as well.
const PENDING_BYTES_MAX: usize = 32 << 20;
/// The channels of a server session.
pub(crate) const CHANNELS: [&str; 4] = ["rpc", "sync", "awareness", "policy"];

struct Link {
    ws: WebSocket,
    secure: SecureLink<Handshake>,
    _slot: ConnSlot,
}

struct Attach {
    link: Link,
    /// The decrypted session frames read during the handshake, starting with the peer's `hello`.
    frames: Vec<Vec<u8>>,
}

enum Ctl {
    MemberChanged,
}

struct Handle {
    attach: mpsc::UnboundedSender<Attach>,
    ctl: mpsc::UnboundedSender<Ctl>,
}

/// Live sessions by (peer key hex, peer session id).
#[derive(Default)]
pub(crate) struct Sessions {
    map: HashMap<(String, Vec<u8>), Handle>,
}

impl Sessions {
    fn count_key(&self, key: &str) -> usize {
        self.map.keys().filter(|(k, _)| k == key).count()
    }
}

pub(crate) fn member_changed(shared: &Shared, noise_pub_hex: &str) {
    let Ok(key) = normalize_pub(noise_pub_hex) else {
        return;
    };
    let sessions = shared
        .sessions
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for ((k, _), h) in &sessions.map {
        if *k == key {
            let _ = h.ctl.send(Ctl::MemberChanged);
        }
    }
}

fn deadline_instant(shared: &Shared, ms: Option<u64>) -> tokio::time::Instant {
    // No deadline: wake up rarely anyway (nothing depends on it).
    let ms = ms.unwrap_or_else(|| shared.now().saturating_add(3_600_000));
    tokio::time::Instant::from_std(shared.clock() + Duration::from_millis(ms))
}

/// Sends one message, giving up after [`SEND_TIMEOUT`]: a client that stops reading must not stall
/// the task that serves it (nor let what is queued for it grow without bound).
async fn send_ws(ws: &mut WebSocket, m: Message) -> bool {
    matches!(
        tokio::time::timeout(SEND_TIMEOUT, ws.send(m)).await,
        Ok(Ok(()))
    )
}

async fn close_ws(ws: &mut WebSocket, code: u16, reason: &str) {
    let close = Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }));
    if !send_ws(ws, close).await {
        return;
    }
    // Wait briefly for the peer's close reply, so the code reaches it before the socket goes.
    let _ = tokio::time::timeout(CLOSE_WAIT, async {
        while let Some(Ok(m)) = ws.recv().await {
            if matches!(m, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

/// The reason code of a secure link's close, without detail.
fn short_reason(reason: &str) -> String {
    reason
        .split(':')
        .next()
        .unwrap_or("closed")
        .trim()
        .to_string()
}

// ---- opening and handshake ----

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Opening {
    t: String,
    v: u32,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    invite: bool,
}

enum Kind {
    Session([u8; 32]),
    Invite,
}

fn parse_opening(text: &str) -> Option<Kind> {
    if text.len() > OPENING_MAX {
        return None;
    }
    let o: Opening = serde_json::from_str(text).ok()?;
    if o.t != "hello" || o.v != 1 {
        return None;
    }
    match (o.key, o.invite) {
        (Some(k), false) => {
            let hex = normalize_pub(&k).ok()?;
            let mut key = [0u8; 32];
            for (i, b) in key.iter_mut().enumerate() {
                *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).ok()?;
            }
            Some(Kind::Session(key))
        }
        (None, true) => Some(Kind::Invite),
        _ => None,
    }
}

/// `GET /v1/ws`.
pub(crate) async fn ws(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    // A page of another origin cannot open a link (native clients send no `Origin`). This comes
    // first, so such a page uses up neither a connection slot nor an invite attempt.
    if let Some(origin) = headers.get(axum::http::header::ORIGIN)
        && !origin
            .to_str()
            .is_ok_and(|o| shared.config.origin_allowed(o))
    {
        return (StatusCode::FORBIDDEN, "origin-not-allowed").into_response();
    }
    let ip = shared.client_ip(addr.ip(), &headers);
    let Some(slot) = limits::take_slot(&shared, ip) else {
        return (StatusCode::TOO_MANY_REQUESTS, "rate-limited").into_response();
    };
    upgrade
        .max_message_size(WS_MESSAGE_MAX)
        .max_frame_size(WS_MESSAGE_MAX)
        .on_upgrade(move |ws| accept(shared, ws, ip, slot))
}

enum Auth {
    Member(Member),
    /// An invite link: may only redeem (once a code was rejected, the session closes).
    Invite,
}

async fn accept(shared: Arc<Shared>, mut ws: WebSocket, ip: IpAddr, slot: ConnSlot) {
    let overall = tokio::time::Instant::now() + HELLO_TIMEOUT;
    let opening = match tokio::time::timeout_at(overall, ws.recv()).await {
        Ok(Some(Ok(Message::Text(t)))) => parse_opening(t.as_str()),
        _ => None,
    };
    let Some(kind) = opening else {
        return close_ws(&mut ws, close::BAD_OPENING, "bad-opening").await;
    };
    let (handshake, auth) = match kind {
        Kind::Session(key) => {
            let member = shared.members.get(&crate::hex(&key)).ok().flatten();
            let Some(member) = member else {
                return close_ws(&mut ws, close::UNKNOWN_DEVICE, "unknown-device").await;
            };
            let hs = Handshake::session(is_initiator(&shared.public, &key), &shared.private, &key);
            (hs, Auth::Member(member))
        }
        Kind::Invite => {
            if !limits::invite_attempt(&shared, ip) {
                return close_ws(&mut ws, close::LIMIT, "rate-limited").await;
            }
            // The device that typed the code starts the handshake.
            let hs = Handshake::pairing(false, &shared.private, &invite_psk(&shared.public));
            (hs, Auth::Invite)
        }
    };
    let Ok(handshake) = handshake else {
        return close_ws(&mut ws, close::SECURE_FAILED, "handshake-failed").await;
    };
    let mut secure = SecureLink::new(handshake, SecureConfig::default());
    secure.start(shared.now());
    let mut frames: Vec<Vec<u8>> = Vec::new();
    let mut sid: Option<Vec<u8>> = None;
    while sid.is_none() {
        let mut actions = secure.drain();
        while !actions.is_empty() {
            for a in actions {
                match a {
                    SecureAction::Send(b) => {
                        if !send_ws(&mut ws, Message::Binary(b.into())).await {
                            return;
                        }
                    }
                    SecureAction::Open => {
                        // The session starts only with the client's hello, so prove our side now: a
                        // client that wrote the last handshake message opens on our first frame. A
                        // ping is ignored by a session that has not seen our hello yet.
                        if let Ok(ping) = encode_session_frame(&SessionFrame::Ping) {
                            let _ = secure.send(&ping);
                        }
                    }
                    SecureAction::Message(m) => {
                        if sid.is_none() {
                            // Frames before the peer's hello would be dropped by the session anyway.
                            match decode_session_frame(&m) {
                                Ok(SessionFrame::Hello { sid: s, .. }) => sid = Some(s),
                                _ => continue,
                            }
                        }
                        frames.push(m);
                    }
                    SecureAction::Closed { reason, .. } => {
                        return close_ws(&mut ws, close::SECURE_FAILED, &short_reason(&reason))
                            .await;
                    }
                }
            }
            actions = secure.drain();
        }
        if sid.is_some() {
            break;
        }
        let deadline = deadline_instant(&shared, secure.next_deadline());
        tokio::select! {
            m = ws.recv() => match m {
                Some(Ok(Message::Binary(b))) => secure.receive(&b),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Text(_))) => {
                    return close_ws(&mut ws, close::BAD_OPENING, "bad-opening").await;
                }
                _ => return,
            },
            () = tokio::time::sleep_until(deadline) => secure.tick(shared.now()),
            () = tokio::time::sleep_until(overall) => {
                return close_ws(&mut ws, close::SECURE_FAILED, "handshake-timeout").await;
            }
        }
    }
    let (Some(sid), Some(remote)) = (sid, secure.remote_static().map(<[u8]>::to_vec)) else {
        return;
    };
    let key = crate::hex(&remote);
    let mut attach = Attach {
        link: Link {
            ws,
            secure,
            _slot: slot,
        },
        frames,
    };
    // Resume: the same device and session id continue on this link.
    let existing = shared
        .sessions
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .map
        .get(&(key.clone(), sid.clone()))
        .map(|h| h.attach.clone());
    if let Some(tx) = existing {
        match tx.send(attach) {
            Ok(()) => return,
            Err(e) => attach = e.0,
        }
    }
    let (attach_tx, attach_rx) = mpsc::unbounded_channel();
    let (ctl_tx, ctl_rx) = mpsc::unbounded_channel();
    let registered = {
        let mut sessions = shared
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let room = sessions.count_key(&key) < SESSIONS_PER_KEY;
        if room {
            sessions.map.insert(
                (key.clone(), sid.clone()),
                Handle {
                    attach: attach_tx,
                    ctl: ctl_tx,
                },
            );
        }
        room
    };
    if !registered {
        return close_ws(&mut attach.link.ws, close::LIMIT, "too-many-sessions").await;
    }
    let Some(mut session) = Session::new(shared.clone(), key.clone(), sid.clone(), auth) else {
        shared
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .map
            .remove(&(key, sid));
        return close_ws(&mut attach.link.ws, close::SECURE_FAILED, "internal").await;
    };
    session.attach(attach);
    session.run(attach_rx, ctl_rx).await;
}

// ---- relayed peers ----

/// The two ends of a peer session the app carries over a relayed device session: messages in per
/// channel (as the peer's session layer delivered them, already decrypted and authenticated against
/// the pairing record) and messages out.
pub struct PeerPort {
    to_session: mpsc::UnboundedSender<(String, Vec<u8>)>,
    from_session: std::sync::Mutex<std::sync::mpsc::Receiver<(String, Vec<u8>)>>,
}

/// What `PeerPort::recv` found.
pub enum PeerRecv {
    Message(String, Vec<u8>),
    Empty,
    /// The session ended and everything it sent was read.
    Closed,
}

impl PeerPort {
    /// Hands one message of `channel` to the session. False once the session has ended.
    #[must_use]
    pub fn send(&self, channel: &str, message: Vec<u8>) -> bool {
        self.to_session.send((channel.to_string(), message)).is_ok()
    }

    /// The next message the session sent, waiting at most `wait`.
    #[must_use]
    pub fn recv(&self, wait: Duration) -> PeerRecv {
        let rx = self
            .from_session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let r = if wait.is_zero() {
            rx.try_recv().map_err(|e| match e {
                std::sync::mpsc::TryRecvError::Empty => std::sync::mpsc::RecvTimeoutError::Timeout,
                std::sync::mpsc::TryRecvError::Disconnected => {
                    std::sync::mpsc::RecvTimeoutError::Disconnected
                }
            })
        } else {
            rx.recv_timeout(wait)
        };
        match r {
            Ok((c, m)) => PeerRecv::Message(c, m),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => PeerRecv::Empty,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => PeerRecv::Closed,
        }
    }
}

/// Starts the session of a device whose identity the app already authenticated (its Noise key from
/// the pairing record, proven by the pairing handshake of the relayed device session). It is the
/// same session as a direct link's: a member of the vault gets exactly its role, any other key can
/// only redeem an invite (one code per session), and removing the member or changing its role
/// applies to the next message. Nothing about the peer is trusted beyond its key.
pub(crate) fn open_peer(
    shared: &Arc<Shared>,
    rt: &tokio::runtime::Handle,
    key_hex: &str,
) -> Result<PeerPort, WireError> {
    let key = normalize_pub(key_hex).map_err(|_| WireError::bad_params())?;
    let auth = match shared.members.get(&key) {
        Ok(Some(m)) => Auth::Member(m),
        Ok(None) => {
            // Relayed devices all come from this computer: each has its own budget.
            if !limits::peer_invite_attempt(shared, &key) {
                return Err(WireError::new("rate-limited", "too many invite attempts"));
            }
            Auth::Invite
        }
        Err(_) => return Err(WireError::internal()),
    };
    let mut sid = vec![0u8; SESSION_ID_LEN];
    getrandom::fill(&mut sid).map_err(|_| WireError::internal())?;
    let (attach_tx, _attach_rx) = mpsc::unbounded_channel();
    let (ctl_tx, ctl_rx) = mpsc::unbounded_channel();
    {
        let mut sessions = shared
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if sessions.count_key(&key) >= SESSIONS_PER_KEY {
            return Err(WireError::new("rate-limited", "too many sessions"));
        }
        sessions.map.insert(
            (key.clone(), sid.clone()),
            Handle {
                attach: attach_tx,
                ctl: ctl_tx,
            },
        );
    }
    let Some(mut session) = Session::new(shared.clone(), key.clone(), sid.clone(), auth) else {
        shared
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .map
            .remove(&(key, sid));
        return Err(WireError::internal());
    };
    let (out_tx, from_session) = std::sync::mpsc::channel();
    let (to_session, mut in_rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    session.direct = Some(out_tx);
    rt.spawn(async move {
        let mut ctl_rx = ctl_rx;
        loop {
            if session.done {
                break;
            }
            let ev = {
                let out_rx = &mut session.out_rx;
                tokio::select! {
                    m = in_rx.recv() => m.map(|(c, p)| (Some((c, p)), None, None)),
                    Some(o) = out_rx.recv() => Some((None, Some(o), None)),
                    c = ctl_rx.recv() => Some((None, None, Some(c))),
                }
            };
            match ev {
                None => break,
                Some((Some((channel, payload)), _, _)) => session.deliver(&channel, payload).await,
                Some((_, Some(o), _)) => session.on_out(o),
                Some((_, _, Some(Some(Ctl::MemberChanged)))) => session.member_changed(),
                Some(_) => {}
            }
        }
        session.finish().await;
    });
    Ok(PeerPort {
        to_session,
        from_session: std::sync::Mutex::new(from_session),
    })
}

// ---- sessions ----

struct Bound {
    vault: String,
    tx: VaultTx,
    role: Role,
}

enum Event {
    Ws(Option<Result<Message, axum::Error>>),
    Attach(Option<Box<Attach>>),
    Out(Out),
    Ctl(Option<Ctl>),
    Tick,
}

struct Session {
    shared: Arc<Shared>,
    key: String,
    sid: Vec<u8>,
    peer: u64,
    core: SessionCore,
    link: Option<Link>,
    linkless_since: Option<u64>,
    auth: Auth,
    bound: Option<Bound>,
    out_tx: OutTx,
    out_rx: mpsc::UnboundedReceiver<Out>,
    rpc_in: Reassembler,
    pending: usize,
    /// Sizes of the unacknowledged messages per channel, oldest first (acks come in order).
    pending_sizes: HashMap<String, VecDeque<usize>>,
    pending_bytes: usize,
    /// An invite session has had its one code check.
    invite_tried: bool,
    /// WebSocket close code and reason when the session ends.
    ending: (u16, &'static str),
    /// Set by a rejected invite code: the session ends once the answer is sent.
    end_after_reply: bool,
    /// A session of a relayed peer (no link of its own): what it would send goes here instead.
    direct: Option<std::sync::mpsc::Sender<(String, Vec<u8>)>>,
    done: bool,
}

impl Session {
    fn new(shared: Arc<Shared>, key: String, sid: Vec<u8>, auth: Auth) -> Option<Session> {
        let mut own_sid = [0u8; SESSION_ID_LEN];
        getrandom::fill(&mut own_sid).ok()?;
        let mut core = SessionCore::new(own_sid, CoreConfig::default()).ok()?;
        for c in CHANNELS {
            core.open(c).ok()?;
        }
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let max = usize::try_from(shared.config.limits.max_message_bytes).unwrap_or(usize::MAX);
        Some(Session {
            peer: shared.next_peer(),
            shared,
            key,
            sid,
            core,
            link: None,
            linkless_since: None,
            auth,
            bound: None,
            out_tx,
            out_rx,
            rpc_in: Reassembler::new(max),
            pending: 0,
            pending_sizes: HashMap::new(),
            pending_bytes: 0,
            invite_tried: false,
            ending: (close::NORMAL, "closed"),
            end_after_reply: false,
            direct: None,
            done: false,
        })
    }

    fn attach(&mut self, a: Attach) {
        let now = self.shared.now();
        if let Some(mut old) = self.link.replace(a.link) {
            // The newest link wins; the old one is closed (in the background: it may hang).
            tokio::spawn(async move {
                close_ws(&mut old.ws, close::REPLACED, "replaced").await;
            });
        }
        self.linkless_since = None;
        self.core.link_up(now);
        for f in a.frames {
            self.core.receive(&f, now);
        }
    }

    async fn drop_link(&mut self, code: u16, reason: &str) {
        if let Some(mut l) = self.link.take() {
            close_ws(&mut l.ws, code, reason).await;
        }
        self.core.link_down();
        self.linkless_since = Some(self.shared.now());
    }

    fn deadline(&self) -> Option<u64> {
        let mut d = self.core.next_deadline();
        if let Some(l) = &self.link {
            d = min_opt(d, l.secure.next_deadline());
        }
        if let Some(since) = self.linkless_since {
            d = min_opt(d, Some(since.saturating_add(RESUME_MS)));
        }
        d
    }

    async fn run(
        mut self,
        mut attach_rx: mpsc::UnboundedReceiver<Attach>,
        mut ctl_rx: mpsc::UnboundedReceiver<Ctl>,
    ) {
        loop {
            self.pump().await;
            if self.done {
                break;
            }
            let deadline = deadline_instant(&self.shared, self.deadline());
            let link = &mut self.link;
            let out_rx = &mut self.out_rx;
            let ev = tokio::select! {
                m = async {
                    match link {
                        Some(l) => l.ws.recv().await,
                        None => std::future::pending().await,
                    }
                } => Event::Ws(m),
                a = attach_rx.recv() => Event::Attach(a.map(Box::new)),
                Some(o) = out_rx.recv() => Event::Out(o),
                c = ctl_rx.recv() => Event::Ctl(c),
                () = tokio::time::sleep_until(deadline) => Event::Tick,
            };
            match ev {
                Event::Ws(m) => self.on_ws(m).await,
                Event::Attach(Some(a)) => self.attach(*a),
                Event::Out(o) => self.on_out(o),
                Event::Ctl(Some(Ctl::MemberChanged)) => self.member_changed(),
                Event::Attach(None) | Event::Ctl(None) => {}
                Event::Tick => self.tick(),
            }
        }
        self.finish().await;
    }

    async fn finish(&mut self) {
        self.pump().await;
        if let Some(b) = self.bound.take() {
            let _ = b.tx.send(VaultMsg::Leave { peer: self.peer });
        }
        self.shared
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .map
            .remove(&(self.key.clone(), self.sid.clone()));
        let (code, reason) = self.ending;
        if let Some(mut l) = self.link.take() {
            close_ws(&mut l.ws, code, reason).await;
        }
    }

    fn end(&mut self, code: u16, reason: &'static str) {
        self.ending = (code, reason);
        self.core.close();
        if self.direct.is_some() {
            self.done = true;
        }
    }

    fn tick(&mut self) {
        let now = self.shared.now();
        self.core.tick(now);
        if let Some(l) = &mut self.link {
            l.secure.tick(now);
        }
        if self
            .linkless_since
            .is_some_and(|s| now >= s.saturating_add(RESUME_MS))
        {
            self.core.close();
            self.done = true;
        }
    }

    async fn on_ws(&mut self, m: Option<Result<Message, axum::Error>>) {
        match m {
            Some(Ok(Message::Binary(b))) => {
                if let Some(l) = &mut self.link {
                    l.secure.receive(&b);
                }
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Text(_))) => {
                self.drop_link(close::BAD_OPENING, "bad-opening").await;
            }
            Some(Ok(Message::Close(_)) | Err(_)) | None => {
                if let Some(l) = &mut self.link {
                    l.secure.link_closed("closed");
                }
                self.drop_link(close::NORMAL, "closed").await;
            }
        }
    }

    /// Carries out the actions of both state machines until neither has any.
    async fn pump(&mut self) {
        loop {
            let mut progressed = false;
            let now = self.shared.now();
            for a in self.core.drain() {
                progressed = true;
                match a {
                    CoreAction::Tx(bytes) => {
                        if let Some(l) = &mut self.link {
                            // A seal failure closes the secure link, reported below.
                            let _ = l.secure.send(&bytes);
                        }
                    }
                    CoreAction::Deliver {
                        channel, payload, ..
                    } => self.deliver(&channel, payload).await,
                    CoreAction::Acked { channel, .. } => {
                        self.pending = self.pending.saturating_sub(1);
                        if let Some(n) = self
                            .pending_sizes
                            .get_mut(&channel)
                            .and_then(VecDeque::pop_front)
                        {
                            self.pending_bytes = self.pending_bytes.saturating_sub(n);
                        }
                    }
                    CoreAction::State(_) => {}
                    CoreAction::Closed(_) => self.done = true,
                    CoreAction::LinkDead => {
                        self.drop_link(close::SECURE_FAILED, "link-dead").await;
                    }
                }
            }
            let mut failed = None;
            if let Some(l) = &mut self.link {
                for a in l.secure.drain() {
                    progressed = true;
                    match a {
                        SecureAction::Send(b) => {
                            if !send_ws(&mut l.ws, Message::Binary(b.into())).await {
                                failed = Some("closed".to_string());
                            }
                        }
                        SecureAction::Open => {}
                        SecureAction::Message(m) => self.core.receive(&m, now),
                        SecureAction::Closed { reason, .. } => failed = Some(short_reason(&reason)),
                    }
                }
            }
            if let Some(reason) = failed {
                self.drop_link(close::SECURE_FAILED, &reason).await;
            }
            if !progressed {
                return;
            }
        }
    }

    fn send_on(&mut self, channel: &str, payload: &[u8]) {
        if let Some(d) = &self.direct {
            // The peer's own session layer (in the app) carries it from here.
            let _ = d.send((channel.to_string(), payload.to_vec()));
            return;
        }
        let now = self.shared.now();
        if self.core.send(channel, None, payload, now).is_ok() {
            self.pending += 1;
            self.pending_bytes = self.pending_bytes.saturating_add(payload.len());
            self.pending_sizes
                .entry(channel.to_string())
                .or_default()
                .push_back(payload.len());
        }
        if (self.pending > PENDING_MAX || self.pending_bytes > PENDING_BYTES_MAX) && !self.done {
            self.end(close::LIMIT, "slow-consumer");
        }
    }

    fn send_rpc(&mut self, message: &[u8]) {
        for f in rpc::fragment(message) {
            self.send_on("rpc", &f);
        }
    }

    fn respond(&mut self, id: Option<u64>, result: &Result<Value, WireError>) {
        self.send_rpc(&rpc::encode_response(id, result));
    }

    fn on_out(&mut self, o: Out) {
        match o {
            Out::Rpc(m) => self.send_rpc(&m),
            Out::Sync(m) => self.send_on("sync", &m),
            Out::Awareness(m) => self.send_on("awareness", &m),
            Out::Policy(m) => self.send_on("policy", &m),
        }
    }

    fn member(&self) -> Option<&Member> {
        match &self.auth {
            Auth::Member(m) => Some(m),
            Auth::Invite => None,
        }
    }

    // ---- channels ----

    async fn deliver(&mut self, channel: &str, payload: Vec<u8>) {
        if channel == "rpc" {
            return self.on_rpc(&payload).await;
        }
        let Some(b) = self.bound.as_ref().filter(|_| self.member().is_some()) else {
            // Not in a vault: nothing to route to.
            match channel {
                "sync" => {
                    if let Some(f) = decode_frame(&payload)
                        && !matches!(f, SyncFrame::Unsubscribe { .. })
                    {
                        let refused = encode_frame(&SyncFrame::Refused {
                            note_id: f.note_id().to_string(),
                            reason: "unknown-note".into(),
                        });
                        self.send_on("sync", &refused);
                    }
                }
                "policy" => {
                    if let Ok(text) = std::str::from_utf8(&payload)
                        && let Some(m) = PolicyMessage::decode(text)
                    {
                        let json = m.to_json();
                        let request = json["t"].as_str().unwrap_or("").to_string();
                        let e = PolicyMessage::Error {
                            note_id: json["noteId"].as_str().map(str::to_owned),
                            request,
                            reason: "unknown-note".into(),
                        };
                        self.send_on("policy", e.encode().as_bytes());
                    }
                }
                _ => {}
            }
            return;
        };
        let peer = self.peer;
        let msg = match channel {
            "sync" => VaultMsg::Sync {
                peer,
                bytes: payload,
            },
            "awareness" => VaultMsg::Awareness {
                peer,
                bytes: payload,
            },
            "policy" => match String::from_utf8(payload) {
                Ok(text) => VaultMsg::Policy { peer, text },
                Err(_) => return,
            },
            _ => return,
        };
        if b.tx.send(msg).is_err() {
            // The vault's thread ended (it stops only by a fault): the session is no longer in the
            // vault, so the client is told on its next request instead of waiting forever.
            self.bound = None;
        }
    }

    async fn on_rpc(&mut self, fragment: &[u8]) {
        let message = match self.rpc_in.push(fragment) {
            None => return,
            Some(Assembled::Message(m)) => m,
            Some(Assembled::TooLarge) => {
                return self.respond(
                    None,
                    &Err(WireError::new("too-large", "the request is over the limit")),
                );
            }
            Some(Assembled::BadFragment) => {
                return self.respond(None, &Err(WireError::bad_frame()));
            }
        };
        match rpc::parse_request(&message) {
            Err((id, e)) => self.respond(id, &Err(e)),
            Ok(req) => self.request(req.id, &req.method, req.params).await,
        }
    }

    async fn request(&mut self, id: u64, method: &str, params: Value) {
        // A role changed or removed by another process (the command line) never reaches the live
        // sessions as a message, so a call that changes something reads the members file first.
        if self.bound.is_some()
            && !matches!(method, "hello" | "redeem" | "open")
            && rpc::vault_action(method).is_some_and(|a| a != Action::Read)
        {
            self.member_changed();
            if self.ending.0 == close::REMOVED {
                return;
            }
        }
        let result = match method {
            "hello" => Ok(self.hello()),
            "redeem" => self.redeem(params),
            "open" => match self.open(id, params).await {
                // Answered by the vault thread once it registered the session.
                Ok(()) => return,
                Err(e) => Err(e),
            },
            "invites.create" | "invites.list" | "invites.revoke" | "members.list"
            | "members.setRole" | "members.remove" => self.admin(method, params),
            _ => {
                if self.member().is_none() {
                    Err(rpc::error(code::NOT_ALLOWED, "redeem an invite first"))
                } else if let Some(b) = &self.bound {
                    let sent = b.tx.send(VaultMsg::Rpc {
                        peer: self.peer,
                        id,
                        method: method.to_string(),
                        params,
                    });
                    if sent.is_ok() {
                        return;
                    }
                    // The vault's thread ended: see `deliver`.
                    self.bound = None;
                    Err(rpc::error(code::NO_VAULT, "open a vault first"))
                } else if rpc::vault_action(method).is_some() {
                    Err(rpc::error(code::NO_VAULT, "open a vault first"))
                } else {
                    Err(WireError::unknown_method())
                }
            }
        };
        self.respond(Some(id), &result);
        if std::mem::take(&mut self.end_after_reply) {
            self.end(close::NORMAL, "invite-rejected");
        }
    }

    fn hello(&self) -> Value {
        let (device_id, name, vaults) = match self.member() {
            Some(m) => (
                Value::from(m.device_id.clone()),
                Value::from(m.name.clone()),
                m.roles
                    .iter()
                    .map(|(v, r)| json!({"id": v, "role": r}))
                    .collect::<Vec<_>>(),
            ),
            None => (Value::Null, Value::Null, Vec::new()),
        };
        json!({
            "serverApi": SERVER_API,
            "protocolV": postapad_protocol::session::wire::SESSION_WIRE_V,
            "fingerprint": self.shared.fingerprint,
            "deviceId": device_id,
            "name": name,
            "invite": self.member().is_none(),
            "vaults": vaults,
            "vault": self.bound.as_ref().map(|b| b.vault.clone()),
            "maxMessageBytes": self.shared.config.limits.max_message_bytes,
        })
    }

    fn redeem(&mut self, params: Value) -> Result<Value, WireError> {
        if self.member().is_some() {
            return Err(rpc::error(code::NOT_ALLOWED, "not an invite session"));
        }
        let p = rpc::parse_redeem(params)?;
        if self.invite_tried {
            // One code per session, also for requests that arrived together with the first one
            // (the session layer may deliver a batch of them at once).
            self.end_after_reply = true;
            return Err(rpc::error(code::INVITE_REJECTED, "invite rejected"));
        }
        let result = redeem_into_members(
            &self.shared.invites,
            &self.shared.members,
            &p.code,
            &self.key,
            &p.name,
            &p.person,
            wall_ms(),
        );
        // A bad name or key is refused before any code is checked; anything else used the try.
        if !matches!(result, Err(Error::Invalid(_))) {
            self.invite_tried = true;
        }
        match result {
            Ok(m) => {
                let result = json!({"deviceId": m.device_id, "vaults": m.roles});
                self.auth = Auth::Member(m);
                // Other sessions of this device learn the new vault.
                member_changed(&self.shared, &self.key);
                Ok(result)
            }
            Err(Error::Invalid(_)) => Err(WireError::bad_params()),
            Err(_) => {
                // One guess per link: the session ends after this answer.
                self.end_after_reply = true;
                Err(rpc::error(code::INVITE_REJECTED, "invite rejected"))
            }
        }
    }

    async fn open(&mut self, id: u64, params: Value) -> Result<(), WireError> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct P {
            vault: String,
        }
        let Some(member) = self.member().cloned() else {
            return Err(rpc::error(code::NOT_ALLOWED, "redeem an invite first"));
        };
        let p: P = serde_json::from_value(params).map_err(|_| WireError::bad_params())?;
        if !is_valid_vault_id(&p.vault) {
            return Err(WireError::bad_params());
        }
        let Ok(Some(role)) = self.shared.members.role_of(&self.key, &p.vault) else {
            return Err(rpc::error(code::DENIED, "not a member of this vault"));
        };
        let shared = self.shared.clone();
        let vault = p.vault.clone();
        let tx = tokio::task::spawn_blocking(move || vault_tx(&shared, &vault))
            .await
            .map_err(|_| WireError::internal())?
            .map_err(|_| WireError::new("not-found", "no such vault"))?;
        if let Some(old) = self.bound.take() {
            let _ = old.tx.send(VaultMsg::Leave { peer: self.peer });
        }
        let joiner = Joiner {
            identity: Identity {
                device_id: member.device_id.clone(),
                name: member.name.clone(),
            },
            role,
            out: self.out_tx.clone(),
        };
        let _ = tx.send(VaultMsg::Join {
            peer: self.peer,
            joiner,
            rpc_id: id,
        });
        self.bound = Some(Bound {
            vault: p.vault,
            tx,
            role,
        });
        Ok(())
    }

    /// The member's role changed or it was removed: applies to the next message.
    fn member_changed(&mut self) {
        let Auth::Member(_) = self.auth else {
            return;
        };
        match self.shared.members.get(&self.key) {
            Ok(Some(m)) => {
                if let Some(b) = &mut self.bound {
                    match m.roles.get(&b.vault) {
                        None => {
                            let _ = b.tx.send(VaultMsg::Leave { peer: self.peer });
                            self.bound = None;
                        }
                        Some(&r) if r != b.role => {
                            b.role = r;
                            let _ = b.tx.send(VaultMsg::SetRole {
                                peer: self.peer,
                                role: r,
                            });
                        }
                        Some(_) => {}
                    }
                }
                self.auth = Auth::Member(m);
            }
            Ok(None) => self.end(close::REMOVED, "removed"),
            // The members file cannot be read: keep the session as it is.
            Err(_) => {}
        }
    }

    fn admin(&mut self, method: &str, params: Value) -> Result<Value, WireError> {
        let Some(me) = self.member().cloned() else {
            return Err(rpc::error(code::NOT_ALLOWED, "redeem an invite first"));
        };
        let Some(vault) = self.bound.as_ref().map(|b| b.vault.clone()) else {
            return Err(rpc::error(code::NO_VAULT, "open a vault first"));
        };
        // Checked against the members file now, not the session's copy.
        self.shared
            .members
            .authorize(&self.key, &vault, Action::ManageMembers)
            .map_err(|e| map_error(&e))?;
        admin_call(&self.shared, &me.device_id, &vault, method, params)
    }
}

/// The owner methods (`docs/SERVER.md` section 5.4) on `vault`, by the device `by`, who was checked
/// to be an owner (or is the desktop user of an embedded server).
pub(crate) fn admin_call(
    shared: &Arc<Shared>,
    by: &str,
    vault: &str,
    method: &str,
    params: Value,
) -> Result<Value, WireError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct Create {
        role: Role,
        #[serde(default)]
        ttl_minutes: Option<u32>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ById {
        id: String,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct SetRole {
        device_id: String,
        role: Role,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct Device {
        device_id: String,
    }
    fn parse<T: serde::de::DeserializeOwned>(v: Value) -> Result<T, WireError> {
        serde_json::from_value(v).map_err(|_| WireError::bad_params())
    }
    let members = &shared.members;
    let now = wall_ms();
    match method {
        "invites.create" => {
            let p: Create = parse(params)?;
            let ttl_ms = p.ttl_minutes.map_or_else(
                || i64::from(shared.config.limits.invite_ttl_minutes) * 60_000,
                |m| i64::from(m) * 60_000,
            );
            if ttl_ms <= 0 || ttl_ms > MAX_TTL_MS {
                return Err(WireError::bad_params());
            }
            let code = shared
                .invites
                .create(vault, p.role, by, ttl_ms, now)
                .map_err(|e| map_error(&e))?;
            Ok(
                json!({"code": code, "expiresAt": now.saturating_add(ttl_ms), "fingerprint": shared.fingerprint}),
            )
        }
        "invites.list" => {
            let list = shared.invites.list(vault).map_err(|e| map_error(&e))?;
            Ok(json!(list))
        }
        "invites.revoke" => {
            let p: ById = parse(params)?;
            shared
                .invites
                .revoke(&p.id, vault, now)
                .map_err(|e| map_error(&e))?;
            Ok(json!({}))
        }
        "members.list" => {
            let list = members.list().map_err(|e| map_error(&e))?;
            Ok(Value::Array(
                list.iter()
                    .filter_map(|m| {
                        let role = m.roles.get(vault)?;
                        let fp = hex_key(&m.noise_pub)
                            .and_then(|k| fingerprint(&k).ok())
                            .unwrap_or_default();
                        Some(
                            json!({"deviceId": m.device_id, "name": m.name, "person": m.person,
                            "role": role, "fingerprint": fp, "addedAt": m.added_at}),
                        )
                    })
                    .collect(),
            ))
        }
        "members.setRole" => {
            let p: SetRole = parse(params)?;
            let target = members
                .find_device(&p.device_id)
                .map_err(|e| map_error(&e))?
                .filter(|m| m.roles.contains_key(vault))
                .ok_or_else(|| WireError::new("not-found", "no such member"))?;
            members
                .set_role(&target.noise_pub, vault, p.role)
                .map_err(|e| map_error(&e))?;
            if p.role != Role::Owner {
                // Open invites of a member who can no longer invite must not outlive the role.
                shared
                    .invites
                    .revoke_created_by(vault, &target.device_id, now)
                    .map_err(|e| map_error(&e))?;
            }
            member_changed(shared, &target.noise_pub);
            Ok(json!({}))
        }
        "members.remove" => {
            let p: Device = parse(params)?;
            let target = members
                .find_device(&p.device_id)
                .map_err(|e| map_error(&e))?
                .ok_or_else(|| WireError::new("not-found", "no such member"))?;
            members
                .remove_from_vault(&target.noise_pub, vault, by, now)
                .map_err(|e| map_error(&e))?;
            shared
                .invites
                .revoke_created_by(vault, &target.device_id, now)
                .map_err(|e| map_error(&e))?;
            member_changed(shared, &target.noise_pub);
            Ok(json!({}))
        }
        _ => Err(WireError::unknown_method()),
    }
}

fn min_opt(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (x, None) => x,
        (None, y) => y,
    }
}

fn hex_key(h: &str) -> Option<[u8; 32]> {
    let mut k = [0u8; 32];
    if h.len() != 64 || !h.is_ascii() {
        return None;
    }
    for (i, b) in k.iter_mut().enumerate() {
        *b = u8::from_str_radix(&h[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(k)
}

fn map_error(e: &Error) -> WireError {
    match e {
        Error::Denied => rpc::error(code::DENIED, "not allowed for this member"),
        Error::LastOwner => rpc::error(code::LAST_OWNER, "a vault must keep at least one owner"),
        Error::NotFound(m) => WireError::new("not-found", m),
        Error::Invalid(_) => WireError::bad_params(),
        Error::InviteRejected => rpc::error(code::INVITE_REJECTED, "invite rejected"),
        _ => WireError::internal(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use crate::data::DataDir;

    fn shared() -> (tempfile::TempDir, Arc<Shared>) {
        let tmp = tempfile::tempdir().unwrap();
        let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
        drop(data.create_vault("main").unwrap());
        let server = super::super::Server::with_config(data, ServerConfig::default()).unwrap();
        (tmp, server.shared)
    }

    #[tokio::test]
    async fn an_invite_session_checks_one_code_even_when_requests_arrive_together() {
        let (_tmp, shared) = shared();
        let code = shared
            .invites
            .create("main", Role::Editor, "owner", 60_000, wall_ms())
            .unwrap();
        let wrong = if code == "00000-00000" {
            "11111-11111"
        } else {
            "00000-00000"
        };
        // The session layer can deliver several requests in one batch (buffered out-of-order
        // messages): the session has not ended yet when the second one is handled.
        let mut s =
            Session::new(shared.clone(), "ab".repeat(32), vec![1; 16], Auth::Invite).unwrap();
        s.request(1, "redeem", json!({"code": wrong, "name": "Eve"}))
            .await;
        s.request(2, "redeem", json!({"code": code, "name": "Eve"}))
            .await;
        assert!(s.member().is_none());
        assert_eq!(shared.invites.list("main").unwrap()[0].used_at, None);
        // A refused name or key checks no code, so it does not use up the try.
        let mut t =
            Session::new(shared.clone(), "cd".repeat(32), vec![2; 16], Auth::Invite).unwrap();
        let long = "x".repeat(200);
        t.request(1, "redeem", json!({"code": wrong, "name": long}))
            .await;
        t.request(2, "redeem", json!({"code": code, "name": "Ann"}))
            .await;
        assert!(t.member().is_some());
    }

    #[tokio::test]
    async fn a_session_whose_vault_thread_is_gone_is_unbound() {
        let (_tmp, shared) = shared();
        let mut s =
            Session::new(shared.clone(), "ab".repeat(32), vec![1; 16], Auth::Invite).unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        drop(rx);
        s.bound = Some(Bound {
            vault: "main".into(),
            tx,
            role: Role::Editor,
        });
        s.auth = Auth::Member(Member {
            device_id: "d".into(),
            noise_pub: "ab".repeat(32),
            name: "A".into(),
            person: "A".into(),
            roles: [("main".to_string(), Role::Editor)].into(),
            added_by: "x".into(),
            added_at: 0,
        });
        s.request(1, "list", json!({})).await;
        assert!(s.bound.is_none());
    }

    #[test]
    fn openings_parse_strictly() {
        let key = "ab".repeat(32);
        assert!(matches!(
            parse_opening(&format!(r#"{{"t":"hello","v":1,"key":"{key}"}}"#)),
            Some(Kind::Session(k)) if k == [0xab; 32]
        ));
        assert!(matches!(
            parse_opening(r#"{"t":"hello","v":1,"invite":true}"#),
            Some(Kind::Invite)
        ));
        for bad in [
            String::new(),
            "{}".into(),
            r#"{"t":"hello","v":2,"invite":true}"#.into(),
            r#"{"t":"hi","v":1,"invite":true}"#.into(),
            r#"{"t":"hello","v":1}"#.into(),
            format!(r#"{{"t":"hello","v":1,"key":"{key}","invite":true}}"#),
            r#"{"t":"hello","v":1,"key":"zz"}"#.into(),
            r#"{"t":"hello","v":1,"invite":true,"extra":1}"#.into(),
            format!(
                r#"{{"t":"hello","v":1,"invite":true,"pad":"{}"}}"#,
                "x".repeat(2000)
            ),
        ] {
            assert!(parse_opening(&bad).is_none(), "{bad}");
        }
    }
}
