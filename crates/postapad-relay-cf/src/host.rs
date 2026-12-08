//! The host wrapper around the relay core, free of wasm types so it can be tested natively.

use postapad_relay_core::{Auth, Config, ConnId, Entropy, IpKey, Millis, Output, Relay, State};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::net::IpAddr;

const SNAPSHOT_V: u32 = 2;
/// Added to the stored connection counter. Connections opened after the last save (and lost with
/// it) keep their id in their socket attachment; the jump keeps a restored host from handing one
/// of those ids to someone else.
const CONN_MARGIN: u64 = 65_536;

/// Something for the Durable Object to do, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// Send a text frame.
    Send {
        /// Target connection.
        conn: u64,
        /// The frame (a JSON control message).
        text: String,
    },
    /// Send a binary forwarder frame.
    Forward {
        /// Target connection.
        conn: u64,
        /// The frame (ciphertext; opaque).
        frame: Vec<u8>,
    },
    /// Close the socket; the core has already forgotten the connection.
    Close {
        /// Connection to close.
        conn: u64,
        /// WebSocket close code.
        code: u16,
    },
}

/// A stored snapshot could not be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotError(pub String);

impl std::fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SnapshotError {}

#[derive(Serialize)]
struct SnapshotRef<'a> {
    v: u32,
    next_conn: u64,
    state: &'a State,
}

#[derive(Deserialize)]
struct SnapshotOwned {
    v: u32,
    next_conn: u64,
    state: State,
}

/// Key a client address is counted under by the per-IP limits: IPv4 by address, IPv6 by its /56
/// (the core's [`IpKey::from_addr`], shared with the native relay). The result is a one-way hash of
/// that key, so the stored state holds no address. An unreadable address maps to one shared key
/// (the limits then apply to all such clients together).
#[must_use]
pub fn ip_key(ip: &str) -> IpKey {
    let mut h = Sha256::new();
    match ip.trim().parse::<IpAddr>() {
        Ok(a) => {
            h.update(b"ip");
            h.update(IpKey::from_addr(a).0.to_le_bytes());
        }
        Err(_) => h.update(b"none"),
    }
    let d = h.finalize();
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[..8]);
    IpKey(u64::from_le_bytes(b))
}

fn actions(outs: Vec<Output>) -> Vec<Action> {
    outs.into_iter()
        .map(|o| match o {
            Output::Send { conn, msg } => Action::Send {
                conn: conn.0,
                text: msg.to_text(),
            },
            Output::Forward { conn, frame } => Action::Forward {
                conn: conn.0,
                frame,
            },
            Output::Close { conn, reason } => Action::Close {
                conn: conn.0,
                code: reason.ws_code(),
            },
        })
        .collect()
}

/// One relay plus the connection counter. Time is passed in by the caller on every call.
pub struct Host<R: Entropy> {
    relay: Relay<R>,
    next_conn: u64,
}

impl<R: Entropy> Host<R> {
    /// A relay, empty or continuing from `snapshot` (the string [`Host::snapshot`] returned).
    ///
    /// # Errors
    /// The snapshot is not valid or is of an unknown version. The caller must not silently start
    /// empty then: that would drop every held seat.
    pub fn new(
        cfg: Config,
        auth: Box<dyn Auth>,
        rng: R,
        snapshot: Option<&str>,
    ) -> Result<Self, SnapshotError> {
        match snapshot {
            None => Ok(Self {
                relay: Relay::new(cfg, auth, rng),
                next_conn: 1,
            }),
            Some(text) => {
                let s: SnapshotOwned = serde_json::from_str(text)
                    .map_err(|_| SnapshotError("stored relay state is not readable".into()))?;
                if s.v != SNAPSHOT_V {
                    return Err(SnapshotError(
                        "stored relay state has an unknown version".into(),
                    ));
                }
                Ok(Self {
                    relay: Relay::with_state(cfg, auth, rng, s.state),
                    next_conn: s.next_conn.max(1),
                })
            }
        }
    }

    /// What has to survive a restart, as one JSON string: seats with their resume tokens, the
    /// connections, the nameplate table, the per-address buckets at rest. Not saved (see
    /// `Relay::durable_state`): timestamps, per-connection message buckets, reply caches, queued
    /// signals. Two equal strings mean nothing worth saving happened, so the caller can skip the
    /// write; the string is identical across frames that only moved clocks, and across a wake and a
    /// rebase.
    ///
    /// # Panics
    /// Never in practice: the state is plain data that serialises.
    #[must_use]
    pub fn snapshot(&self) -> String {
        serde_json::to_string(&SnapshotRef {
            v: SNAPSHOT_V,
            next_conn: self.next_conn.saturating_add(CONN_MARGIN),
            state: &self.relay.durable_state(),
        })
        .expect("relay state serialises")
    }

    /// After building from a snapshot: counts every restored connection as just seen at `now` (until
    /// [`Host::restore_seen`] says otherwise); the `allocate` and `join` buckets continue where they
    /// were saved.
    pub fn rebase(&mut self, now: Millis) {
        self.relay.rebase(now);
    }

    /// The coarse activity mark of `conn` to keep in its socket attachment (`None` for an unknown
    /// connection). It changes at most once per `SEEN_MARK_MS`.
    #[must_use]
    pub fn seen_mark(&self, conn: u64) -> Option<Millis> {
        self.relay.seen_mark(ConnId(conn))
    }

    /// After [`Host::rebase`]: the socket of `conn` is still there, opened at `opened`, with the
    /// activity mark `mark` from its attachment, so its idle and hello limits run on from there.
    pub fn restore_seen(&mut self, now: Millis, conn: u64, opened: Millis, mark: Millis) {
        self.relay.restore_seen(now, ConnId(conn), opened, mark);
    }

    /// The connections the core knows, so the host can reconcile them with its live sockets.
    #[must_use]
    pub fn conns(&self) -> Vec<u64> {
        self.relay.conn_ids().into_iter().map(|c| c.0).collect()
    }

    /// Accepts a new connection from `ip` and returns its id with the actions it caused.
    pub fn open(&mut self, now: Millis, ip: &str) -> (u64, Vec<Action>) {
        let id = self.next_conn;
        self.next_conn += 1;
        let outs = self.relay.connect(now, ConnId(id), ip_key(ip));
        (id, actions(outs))
    }

    /// A text frame arrived.
    pub fn text(&mut self, now: Millis, conn: u64, text: &str) -> Vec<Action> {
        actions(self.relay.on_text(now, ConnId(conn), text))
    }

    /// A binary frame arrived.
    pub fn binary(&mut self, now: Millis, conn: u64, bytes: &[u8]) -> Vec<Action> {
        actions(self.relay.on_binary(now, ConnId(conn), bytes))
    }

    /// The socket closed or failed.
    pub fn closed(&mut self, now: Millis, conn: u64) -> Vec<Action> {
        actions(self.relay.on_disconnect(now, ConnId(conn)))
    }

    /// Runs the time limits that are due (call from the alarm).
    pub fn tick(&mut self, now: Millis) -> Vec<Action> {
        actions(self.relay.tick(now))
    }

    /// When the next alarm is due, or `None` for no alarm.
    #[must_use]
    pub fn deadline(&self) -> Option<Millis> {
        self.relay.next_deadline()
    }
}
