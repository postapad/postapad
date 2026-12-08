//! A Rust client of `/v1/ws` (integration tests, smoke tools): the same session layers as the web
//! app, driven by the caller. Nothing runs in the background: every `await` on the client moves its
//! link, timers and state machines forward, and messages that arrive while waiting for something
//! else are kept per channel.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use postapad_crypto::Handshake;
use postapad_crypto::keys::public_key;
use postapad_protocol::session::wire::SESSION_ID_LEN;
use postapad_protocol::session::{
    CoreAction, CoreConfig, SecureAction, SecureConfig, SecureLink, SessionCore, is_initiator,
};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::conn::CHANNELS;
use super::invite_psk;
use super::rpc::{self, Assembled, Reassembler};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// How long a call waits by default.
pub const DEFAULT_WAIT: Duration = Duration::from_secs(10);

/// Why the client cannot go on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientError {
    /// The server refused the upgrade with this HTTP status.
    Http(u16),
    /// The server closed the link with this WebSocket close code and reason.
    Closed { code: u16, reason: String },
    /// The session ended (the session close reason).
    SessionClosed(String),
    /// Connecting or the link failed.
    Io(String),
    /// Nothing arrived in time.
    Timeout,
    /// No link to send on.
    NoLink,
    /// Bad local input (a key, a channel).
    Invalid(&'static str),
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for ClientError {}

/// One device's session with a server.
pub struct Client {
    url: String,
    private: [u8; 32],
    public: [u8; 32],
    server: [u8; 32],
    invite: bool,
    ws: Option<Ws>,
    secure: Option<SecureLink<Handshake>>,
    link_open: bool,
    core: SessionCore,
    clock: Instant,
    inbox: HashMap<String, VecDeque<Vec<u8>>>,
    rpc_in: Reassembler,
    next_id: u64,
    ended: Option<ClientError>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client").finish_non_exhaustive()
    }
}

impl Client {
    fn new(
        url: &str,
        private: [u8; 32],
        server: [u8; 32],
        invite: bool,
    ) -> Result<Self, ClientError> {
        let public = public_key(&private).map_err(|_| ClientError::Invalid("private key"))?;
        let mut sid = [0u8; SESSION_ID_LEN];
        getrandom::fill(&mut sid).map_err(|_| ClientError::Invalid("randomness"))?;
        let mut core = SessionCore::new(sid, CoreConfig::default())
            .map_err(|_| ClientError::Invalid("config"))?;
        for c in CHANNELS {
            core.open(c).map_err(|_| ClientError::Invalid("channel"))?;
        }
        Ok(Client {
            url: url.to_string(),
            private,
            public,
            server,
            invite,
            ws: None,
            secure: None,
            link_open: false,
            core,
            clock: Instant::now(),
            inbox: HashMap::new(),
            rpc_in: Reassembler::new(usize::MAX),
            next_id: 0,
            ended: None,
        })
    }

    /// A member's session (Noise KK with the pinned server key). `url` is `ws://host:port/v1/ws`.
    ///
    /// # Errors
    /// Connecting, the server's refusal, the handshake, or a timeout.
    pub async fn connect(
        url: &str,
        private: [u8; 32],
        server: [u8; 32],
    ) -> Result<Client, ClientError> {
        let mut c = Client::new(url, private, server, false)?;
        c.open_link().await?;
        Ok(c)
    }

    /// An invite session (Noise `XXpsk3` bound to the pinned server key): call `redeem` first.
    ///
    /// # Errors
    /// As [`Client::connect`].
    pub async fn connect_invite(
        url: &str,
        private: [u8; 32],
        server: [u8; 32],
    ) -> Result<Client, ClientError> {
        let mut c = Client::new(url, private, server, true)?;
        c.open_link().await?;
        Ok(c)
    }

    #[must_use]
    pub fn public_key(&self) -> [u8; 32] {
        self.public
    }

    fn now(&self) -> u64 {
        u64::try_from(self.clock.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Opens a new link for this session (first connect, or a reconnect that resumes it).
    async fn open_link(&mut self) -> Result<(), ClientError> {
        let (mut ws, _) = match tokio_tungstenite::connect_async(self.url.as_str()).await {
            Ok(x) => x,
            Err(tokio_tungstenite::tungstenite::Error::Http(r)) => {
                return Err(ClientError::Http(r.status().as_u16()));
            }
            Err(e) => return Err(ClientError::Io(e.to_string())),
        };
        let opening = if self.invite {
            json!({"t": "hello", "v": 1, "invite": true})
        } else {
            json!({"t": "hello", "v": 1, "key": crate::hex(&self.public)})
        };
        ws.send(Message::text(opening.to_string()))
            .await
            .map_err(|e| ClientError::Io(e.to_string()))?;
        let hs = if self.invite {
            Handshake::pairing(true, &self.private, &invite_psk(&self.server))
        } else {
            Handshake::session(
                is_initiator(&self.public, &self.server),
                &self.private,
                &self.server,
            )
        }
        .map_err(|_| ClientError::Invalid("handshake keys"))?;
        let mut secure = SecureLink::new(hs, SecureConfig::default());
        secure.start(self.now());
        self.ws = Some(ws);
        self.secure = Some(secure);
        self.link_open = false;
        let until = Instant::now() + DEFAULT_WAIT;
        while !self.link_open {
            self.step(until).await?;
        }
        Ok(())
    }

    /// Loses the link without a close (a dropped network): the session waits for a new link.
    pub fn drop_link(&mut self) {
        self.ws = None;
        self.secure = None;
        if self.link_open {
            self.link_open = false;
            self.core.link_down();
        }
    }

    /// A new link for the same session: messages in flight are delivered after it opens.
    ///
    /// # Errors
    /// As [`Client::connect`].
    pub async fn reconnect(&mut self) -> Result<(), ClientError> {
        self.drop_link();
        self.open_link().await
    }

    /// Carries out pending actions, then waits for one event (a link message or a deadline) until
    /// `until`. Errors when the session ended or `until` passed.
    async fn step(&mut self, until: Instant) -> Result<(), ClientError> {
        if let Some(e) = &self.ended {
            return Err(e.clone());
        }
        let delivered = self.pump().await;
        if self.ended.is_some() || delivered {
            // Messages that arrived (also just before the end) are read before waiting for more.
            return Ok(());
        }
        if Instant::now() >= until {
            return Err(ClientError::Timeout);
        }
        let mut deadline = self.core.next_deadline();
        if let Some(s) = &self.secure {
            deadline = match (deadline, s.next_deadline()) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
        }
        let wake = deadline
            .map_or(until, |ms| self.clock + Duration::from_millis(ms))
            .min(until);
        let ws = &mut self.ws;
        let msg = tokio::select! {
            m = async {
                match ws {
                    Some(w) => w.next().await,
                    None => std::future::pending().await,
                }
            } => Some(m),
            () = tokio::time::sleep_until(tokio::time::Instant::from_std(wake)) => None,
        };
        let now = self.now();
        match msg {
            None => {
                self.core.tick(now);
                if let Some(s) = &mut self.secure {
                    s.tick(now);
                }
            }
            Some(Some(Ok(Message::Binary(b)))) => {
                if let Some(s) = &mut self.secure {
                    s.receive(&b);
                }
            }
            Some(Some(Ok(Message::Close(frame)))) => {
                let (code, reason) = frame.map_or((1005, String::new()), |f| {
                    (u16::from(f.code), f.reason.to_string())
                });
                // Sends the close reply the WebSocket queued.
                if let Some(w) = &mut self.ws {
                    let _ = w.flush().await;
                }
                self.drop_link();
                return Err(ClientError::Closed { code, reason });
            }
            Some(Some(Ok(_))) => {}
            Some(Some(Err(e))) => {
                self.drop_link();
                return Err(ClientError::Io(e.to_string()));
            }
            Some(None) => {
                self.drop_link();
                return Err(ClientError::Io("link closed".into()));
            }
        }
        Ok(())
    }

    /// Carries out the actions of both state machines until neither has any; returns whether a
    /// message reached the inbox.
    async fn pump(&mut self) -> bool {
        let mut delivered = false;
        loop {
            let mut progressed = false;
            let now = self.now();
            for a in self.core.drain() {
                progressed = true;
                match a {
                    CoreAction::Tx(bytes) => {
                        if let Some(s) = &mut self.secure {
                            let _ = s.send(&bytes);
                        }
                    }
                    CoreAction::Deliver {
                        channel, payload, ..
                    } => {
                        delivered = true;
                        if channel == "rpc" {
                            if let Some(Assembled::Message(m)) = self.rpc_in.push(&payload) {
                                self.inbox.entry(channel).or_default().push_back(m);
                            }
                        } else {
                            self.inbox.entry(channel).or_default().push_back(payload);
                        }
                    }
                    CoreAction::Closed(r) => {
                        self.ended = Some(ClientError::SessionClosed(r.code().to_string()));
                    }
                    CoreAction::LinkDead => self.drop_link(),
                    CoreAction::Acked { .. } | CoreAction::State(_) => {}
                }
            }
            let mut failed = false;
            if let Some(s) = &mut self.secure {
                for a in s.drain() {
                    progressed = true;
                    match a {
                        SecureAction::Send(b) => {
                            if let Some(ws) = &mut self.ws
                                && ws.send(Message::binary(b)).await.is_err()
                            {
                                failed = true;
                            }
                        }
                        SecureAction::Open => {
                            // The invite handshake is keyed with a value anyone can compute from the
                            // public server key, so only this check proves which server answered.
                            if self.invite && s.remote_static() != Some(&self.server[..]) {
                                failed = true;
                                self.ended = Some(ClientError::Invalid("wrong server key"));
                            } else if !self.link_open {
                                self.link_open = true;
                                self.core.link_up(now);
                            }
                        }
                        SecureAction::Message(m) => self.core.receive(&m, now),
                        SecureAction::Closed { reason, .. } => {
                            failed = true;
                            if !self.link_open {
                                self.ended = Some(ClientError::Io(reason));
                            }
                        }
                    }
                }
            }
            if failed {
                self.drop_link();
            }
            if !progressed {
                return delivered;
            }
        }
    }

    /// Queues one message on `channel` (`rpc` messages are split into fragments).
    ///
    /// # Errors
    /// The session refused it (closed, too large).
    pub fn send(&mut self, channel: &str, payload: &[u8]) -> Result<(), ClientError> {
        let now = self.now();
        if channel == "rpc" {
            for f in rpc::fragment(payload) {
                self.core
                    .send("rpc", None, &f, now)
                    .map_err(|_| ClientError::Invalid("send"))?;
            }
            return Ok(());
        }
        self.core
            .send(channel, None, payload, now)
            .map(|_| ())
            .map_err(|_| ClientError::Invalid("send"))
    }

    /// Puts everything queued by [`Client::send`] on the link now. A client only moves while one of
    /// its methods is awaited, so a message that another client waits for must be flushed first.
    pub async fn flush(&mut self) {
        self.pump().await;
    }

    /// The next message on `channel` (an `rpc` message is whole), waiting up to `wait`.
    ///
    /// # Errors
    /// Timeout, or the session or link ended.
    pub async fn recv_within(
        &mut self,
        channel: &str,
        wait: Duration,
    ) -> Result<Vec<u8>, ClientError> {
        let until = Instant::now() + wait;
        loop {
            if let Some(m) = self.inbox.get_mut(channel).and_then(VecDeque::pop_front) {
                return Ok(m);
            }
            self.step(until).await?;
        }
    }

    /// The next message on `channel`, waiting up to [`DEFAULT_WAIT`].
    ///
    /// # Errors
    /// See [`Client::recv_within`].
    pub async fn recv(&mut self, channel: &str) -> Result<Vec<u8>, ClientError> {
        self.recv_within(channel, DEFAULT_WAIT).await
    }

    /// Moves the session forward for `wait` (acknowledgements, retransmissions, incoming
    /// messages kept per channel).
    pub async fn settle(&mut self, wait: Duration) {
        let until = Instant::now() + wait;
        while self.step(until).await.is_ok() {}
    }

    /// Storage events received so far (`{"t":"evt",...}` objects), removed from the inbox.
    pub fn take_events(&mut self) -> Vec<Value> {
        let q = self.inbox.entry("rpc".into()).or_default();
        let mut events = Vec::new();
        q.retain(|m| {
            let v: Value = serde_json::from_slice(m).unwrap_or(Value::Null);
            if v["t"] == "evt" {
                events.push(v);
                false
            } else {
                true
            }
        });
        events
    }

    /// Calls a method and waits for its response: `Ok(result)` or `Err(error object)`.
    ///
    /// # Errors
    /// The outer error when no response came (timeout, link or session ended).
    pub async fn rpc(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Result<Value, Value>, ClientError> {
        self.next_id += 1;
        let id = self.next_id;
        self.send("rpc", &rpc::encode_request(id, method, &params))?;
        self.wait_response(id).await
    }

    /// Waits for the response to request `id`.
    ///
    /// # Errors
    /// See [`Client::rpc`].
    pub async fn wait_response(&mut self, id: u64) -> Result<Result<Value, Value>, ClientError> {
        let until = Instant::now() + DEFAULT_WAIT;
        loop {
            let q = self.inbox.entry("rpc".into()).or_default();
            let found = q.iter().position(|m| {
                serde_json::from_slice::<Value>(m)
                    .is_ok_and(|v| v["t"] == "res" && v["id"] == json!(id))
            });
            if let Some(i) = found {
                let m = q.remove(i).unwrap_or_default();
                let v: Value = serde_json::from_slice(&m).unwrap_or(Value::Null);
                return Ok(if v["ok"] == true {
                    Ok(v["result"].clone())
                } else {
                    Err(v["error"].clone())
                });
            }
            self.step(until).await?;
        }
    }

    /// Queues a request without waiting; returns its id (for [`Client::wait_response`]).
    ///
    /// # Errors
    /// The session refused the message.
    pub fn start_rpc(&mut self, method: &str, params: &Value) -> Result<u64, ClientError> {
        self.next_id += 1;
        let id = self.next_id;
        self.send("rpc", &rpc::encode_request(id, method, params))?;
        Ok(id)
    }

    /// Ends the session (a `close` frame) and the link.
    pub async fn close(mut self) {
        self.core.close();
        self.pump().await;
        if let Some(mut ws) = self.ws.take() {
            let _ = ws.close(None).await;
        }
    }
}
