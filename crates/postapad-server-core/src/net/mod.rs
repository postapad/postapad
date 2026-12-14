//! The network endpoint of the server (contract: `docs/SERVER.md`): `GET /v1/info`, `GET /healthz`
//! and `GET /v1/ws`, a direct WebSocket link that carries the device session layers of
//! `docs/SESSION.md` (secure link, resume, channels) with the channels `rpc`, `sync`, `awareness` and
//! `policy`.
//!
//! - `conn`: one task per link (opening message, Noise handshake) and one task per session (resume
//!   across links, channel routing, timers from the state machines' deadlines).
//! - `vault`: one thread per open vault, the vault's only writer: storage calls (`rpc`) and one
//!   live-sync hub per open note, with flush-first file writes.
//! - `rpc`: the `rpc` channel framing and its method table.
//!
//! Nothing here logs: no payloads, keys, invite codes or addresses reach any output.

mod conn;
mod info;
pub(crate) mod limits;

pub mod rpc;
mod vault;

#[cfg(feature = "client")]
pub mod client;

pub use conn::{PeerPort, PeerRecv};
pub use vault::VaultIo;

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ConnectInfo;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Extension, Router};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use postapad_crypto::derive::fingerprint;
use postapad_crypto::keys::public_key;
use postapad_sidecar::{WireError, WireEvent};
use postapad_vault::sha256::sha256;
use serde_json::Value;

use crate::config::{self, ServerConfig};
use crate::data::DataDir;
use crate::invites::Invites;
use crate::members::{Members, device_id_of};
use crate::{Error, Result};

/// Version of this endpoint (`/v1/info` `serverApi`).
pub const SERVER_API: u32 = 1;
/// Name of the server's Noise private key in `keys/`.
pub const SERVER_KEY_NAME: &str = "server";
/// Largest WebSocket message: one secure-link envelope (`docs/SESSION.md` section 1).
pub const WS_MESSAGE_MAX: usize = postapad_protocol::session::wire::LINK_FRAME_MAX;
/// Largest opening message (text) of a link.
pub const OPENING_MAX: usize = 1024;
/// An HTTP request's header must arrive this soon after the connection (or the previous request).
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
/// After an accept error (for example no file descriptors left), wait this long before the next.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// The pre-shared key of the invite handshake: binds it to the server's public key, so a client that
/// expects another server fails the handshake.
#[must_use]
pub fn invite_psk(server_public: &[u8; 32]) -> [u8; 32] {
    let mut m = b"postapad-server-invite-v1".to_vec();
    m.extend_from_slice(server_public);
    sha256(&m)
}

/// WebSocket close codes of `/v1/ws` (with the reason text as the close reason).
pub mod close {
    /// The session ended normally.
    pub const NORMAL: u16 = 1000;
    /// The opening message is missing, late, malformed or of another version (`bad-opening`).
    pub const BAD_OPENING: u16 = 4400;
    /// The device key is not a member (`unknown-device`).
    pub const UNKNOWN_DEVICE: u16 = 4401;
    /// The member was removed (`removed`).
    pub const REMOVED: u16 = 4403;
    /// The secure link failed (`handshake-failed`, `handshake-timeout`, a frame error).
    pub const SECURE_FAILED: u16 = 4408;
    /// A limit was hit (`too-many-sessions`, `rate-limited`, `slow-consumer`).
    pub const LIMIT: u16 = 4429;
    /// A newer link of the same session replaced this one (`replaced`).
    pub const REPLACED: u16 = 4409;
}

/// Makes the storage of the embedded vault each time its thread starts.
pub type VaultIoFactory = Arc<dyn Fn() -> Box<dyn VaultIo> + Send + Sync>;

/// The desktop's embedded server serves one vault in place (the folder the app has open) through the
/// desktop's own writer, instead of a vault in the data directory.
pub(crate) struct Embedded {
    pub id: String,
    pub make: VaultIoFactory,
}

/// Server state shared by every connection.
pub(crate) struct Shared {
    pub embedded: Option<Embedded>,
    pub data: DataDir,
    pub config: ServerConfig,
    pub members: Members,
    pub invites: Invites,
    pub private: [u8; 32],
    pub public: [u8; 32],
    pub fingerprint: String,
    pub device_id: String,
    pub vaults: Mutex<HashMap<String, vault::VaultTx>>,
    pub sessions: Mutex<conn::Sessions>,
    pub limits: Mutex<limits::Limits>,
    next_peer: AtomicU64,
    clock: Instant,
}

impl Shared {
    /// Monotonic milliseconds since the server started (the session state machines' clock).
    pub fn now(&self) -> u64 {
        u64::try_from(self.clock.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// The instant `now` counts from.
    pub fn clock(&self) -> Instant {
        self.clock
    }

    pub fn next_peer(&self) -> u64 {
        self.next_peer.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Whether `ip` is one of the configured reverse proxies.
    pub fn is_trusted_proxy(&self, ip: IpAddr) -> bool {
        self.config.trusted_proxies.iter().any(|n| n.contains(ip))
    }

    /// The client address the per-address limits count: the connecting address, or, when that is a
    /// trusted proxy, the last address in `X-Forwarded-For` that is not itself a trusted proxy.
    /// Without a usable header the proxy's own address counts (all its clients share one budget).
    pub fn client_ip(&self, peer: IpAddr, headers: &HeaderMap) -> IpAddr {
        if !self.is_trusted_proxy(peer) {
            return peer;
        }
        let mut hops: Vec<&str> = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .collect();
        // The rightmost entries were added by the proxies we trust; anything further left was
        // written by the client and is believed only up to the first untrusted address.
        while let Some(hop) = hops.pop() {
            match forwarded_ip(hop) {
                Some(ip) if self.is_trusted_proxy(ip) => {}
                Some(ip) => return ip,
                None => break,
            }
        }
        peer
    }
}

/// One `X-Forwarded-For` entry: an address, optionally with a port (`[v6]:port`, `v4:port`).
fn forwarded_ip(hop: &str) -> Option<IpAddr> {
    hop.parse::<IpAddr>()
        .ok()
        .or_else(|| hop.parse::<SocketAddr>().ok().map(|a| a.ip()))
}

/// Wall-clock milliseconds since 1970 (invite expiry, member records).
pub(crate) fn wall_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// The server: a data directory, its configuration and the live sessions. Cheap to clone.
#[derive(Clone)]
pub struct Server {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for Server {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Server")
            .field("fingerprint", &self.shared.fingerprint)
            .finish_non_exhaustive()
    }
}

impl Server {
    /// Opens a server on `data` with its `server.toml` (defaults when the file is missing). The Noise
    /// key `keys/server.key` and the invite key are created on first use.
    pub fn open(data: DataDir) -> Result<Server> {
        let config = match std::fs::read_to_string(data.config_path()) {
            Ok(text) => config::parse(&text).map_err(Error::Config)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => ServerConfig::default(),
            Err(e) => return Err(Error::Io(e)),
        };
        Server::with_config(data, config)
    }

    /// Opens a server with an explicit configuration (tests, the embedded server).
    pub fn with_config(data: DataDir, config: ServerConfig) -> Result<Server> {
        Server::build(data, config, None)
    }

    /// The desktop's embedded server: vault `vault_id` is served through `make` (the desktop's single
    /// writer) instead of from `vaults/` in the data directory, which then holds only the server's
    /// keys, members, invites and derived state. The desktop user is the vault's owner implicitly and
    /// administers it with [`Server::local_admin`], never over the network.
    pub fn with_embedded_vault(
        data: DataDir,
        config: ServerConfig,
        vault_id: &str,
        make: VaultIoFactory,
    ) -> Result<Server> {
        if !crate::data::is_valid_vault_id(vault_id) {
            return Err(Error::Invalid("invalid vault id"));
        }
        Server::build(
            data,
            config,
            Some(Embedded {
                id: vault_id.to_string(),
                make,
            }),
        )
    }

    fn build(data: DataDir, config: ServerConfig, embedded: Option<Embedded>) -> Result<Server> {
        let private = data.secret_key(SERVER_KEY_NAME)?;
        let public = public_key(&private).map_err(|_| Error::Invalid("bad server key"))?;
        let fingerprint = fingerprint(&public).map_err(|_| Error::Invalid("bad server key"))?;
        let invites = Invites::open(&data)?;
        let members = Members::new(data.members_path());
        Ok(Server {
            shared: Arc::new(Shared {
                embedded,
                device_id: device_id_of(&public),
                members,
                invites,
                private,
                public,
                fingerprint,
                vaults: Mutex::new(HashMap::new()),
                sessions: Mutex::new(conn::Sessions::default()),
                limits: Mutex::new(limits::Limits::default()),
                next_peer: AtomicU64::new(0),
                clock: Instant::now(),
                config,
                data,
            }),
        })
    }

    /// The server's Noise public key (clients pin it).
    #[must_use]
    pub fn public_key(&self) -> [u8; 32] {
        self.shared.public
    }

    /// The fingerprint of the public key (`docs/CRYPTO.md` section 3), shown next to invites.
    #[must_use]
    pub fn fingerprint(&self) -> &str {
        &self.shared.fingerprint
    }

    /// The state shared by every connection (the inbox counts its sockets in the same limits).
    #[cfg(feature = "bot")]
    pub(crate) fn shared(&self) -> &Arc<Shared> {
        &self.shared
    }

    #[must_use]
    pub fn config(&self) -> &ServerConfig {
        &self.shared.config
    }

    #[must_use]
    pub fn data(&self) -> &DataDir {
        &self.shared.data
    }

    #[must_use]
    pub fn members(&self) -> &Members {
        &self.shared.members
    }

    #[must_use]
    pub fn invites(&self) -> &Invites {
        &self.shared.invites
    }

    /// Applies a member change made outside a session (the admin command line) to the live sessions
    /// of that device: a new role takes effect on the next message, a removed device is disconnected.
    pub fn member_changed(&self, noise_pub_hex: &str) {
        conn::member_changed(&self.shared, noise_pub_hex);
    }

    /// Storage events of writes made next to the server (the desktop and the programs its watcher
    /// sees) on the embedded vault: every session gets them as external changes, and live notes
    /// rebase onto the stored text. Nothing happens while no session has the vault open.
    pub fn embedded_events(&self, events: Vec<WireEvent>) {
        let Some(e) = &self.shared.embedded else {
            return;
        };
        let tx = self
            .shared
            .vaults
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&e.id)
            .cloned();
        if let Some(tx) = tx
            && !events.is_empty()
        {
            let _ = tx.send(vault::VaultMsg::External { events });
        }
    }

    /// Writes every vault's pending live-sync text and ends the vault threads; waits at most
    /// `timeout` for each. Stop accepting connections first (drop the `serve` future): messages
    /// already queued are applied before the final write. Returns false when a thread did not
    /// confirm in time (its text stays pending in memory, and the CRDT state of its guests still
    /// holds it).
    pub fn shutdown_vaults(&self, timeout: std::time::Duration) -> bool {
        let txs: Vec<vault::VaultTx> = self
            .shared
            .vaults
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        let mut waits = Vec::new();
        for tx in txs {
            let (done, wait) = std::sync::mpsc::channel();
            if tx.send(vault::VaultMsg::Shutdown { done }).is_ok() {
                waits.push(wait);
            }
        }
        let deadline = Instant::now() + timeout;
        waits.iter().all(|w| {
            w.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .is_ok()
        })
    }

    /// The owner methods of `docs/SERVER.md` section 5.4 on the embedded vault, for the desktop
    /// user (the implicit owner): no network, no member key. Invites are recorded as created by
    /// the server itself.
    ///
    /// # Errors
    /// The wire errors of the owner methods; `unsupported` on a server without an embedded vault.
    pub fn local_admin(
        &self,
        method: &str,
        params: Value,
    ) -> std::result::Result<Value, WireError> {
        let Some(e) = &self.shared.embedded else {
            return Err(WireError::new("unsupported", "no embedded vault"));
        };
        // The desktop user stays the only owner of the embedded vault.
        if matches!(method, "invites.create" | "members.setRole") && params["role"] == "owner" {
            return Err(WireError::bad_params());
        }
        conn::admin_call(&self.shared, &self.shared.device_id, &e.id, method, params)
    }

    /// Starts the session of a relayed peer: the app carries the peer's device-session messages
    /// (`rpc`, `sync`, `awareness`, `policy`) through the returned port, after it authenticated the
    /// peer's Noise key `key_hex` with the pairing record. The session applies the member's role
    /// exactly as a direct link does; a key that is not a member can only redeem an invite.
    ///
    /// # Errors
    /// `bad-params` for a malformed key, `rate-limited` when invite attempts or sessions of this
    /// key are used up.
    pub fn open_peer(
        &self,
        rt: &tokio::runtime::Handle,
        key_hex: &str,
    ) -> std::result::Result<PeerPort, WireError> {
        conn::open_peer(&self.shared, rt, key_hex)
    }

    /// The HTTP routes: `/healthz`, `/v1/info`, `/v1/ws`.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/healthz", get(info::healthz))
            .route("/v1/info", get(info::info))
            .route("/v1/ws", get(conn::ws))
            .with_state(self.shared.clone())
    }

    /// Serves connections from `listener` until the returned future is dropped. The peer address is
    /// used only for the per-address limits.
    ///
    /// Each connection takes a connection slot before its request is read (bounded per address and
    /// in total), must send its request header within 10 s, and carries one request (no keep-alive),
    /// so slow or idle HTTP connections cannot hold the server's sockets.
    ///
    /// # Errors
    /// None so far: accept errors are retried. The `Result` leaves room for a listener that can fail.
    pub async fn serve(self, listener: tokio::net::TcpListener) -> std::io::Result<()> {
        self.serve_with(listener, Router::new()).await
    }

    /// Like [`Server::serve`], with the routes of `extra` (for example the messenger inbox) merged into the
    /// server's own router behind the same listener and limits. `extra` must not repeat a route of the server.
    ///
    /// # Errors
    /// As [`Server::serve`].
    pub async fn serve_with(
        self,
        listener: tokio::net::TcpListener,
        extra: Router,
    ) -> std::io::Result<()> {
        let router = self.router().merge(extra);
        loop {
            let Ok((stream, peer)) = listener.accept().await else {
                // Out of file descriptors and the like: back off instead of spinning.
                tokio::time::sleep(ACCEPT_BACKOFF).await;
                continue;
            };
            let Some(slot) = limits::take_tcp_slot(&self.shared, peer.ip()) else {
                drop(stream);
                continue;
            };
            let _ = stream.set_nodelay(true);
            let service =
                TowerToHyperService::new(router.clone().layer(Extension(ConnectInfo(peer))));
            tokio::spawn(async move {
                let mut http = hyper::server::conn::http1::Builder::new();
                http.timer(TokioTimer::new())
                    .header_read_timeout(HEADER_TIMEOUT)
                    .keep_alive(false);
                // Ends when the response is sent or the connection became a WebSocket (which then
                // holds its own slot).
                let _ = http
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades()
                    .await;
                drop(slot);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn embedded(tmp: &std::path::Path) -> Server {
        let data = DataDir::init(&tmp.join("data")).unwrap();
        let folder = tmp.join("vault");
        let make: VaultIoFactory = Arc::new(move || {
            let v = postapad_vault::FolderVault::open(
                &folder,
                postapad_vault::OpenOptions {
                    create: true,
                    cache_dir: None,
                },
            )
            .unwrap();
            Box::new(postapad_sidecar::VaultEngine::new(v)) as Box<dyn VaultIo>
        });
        Server::with_embedded_vault(data, ServerConfig::default(), "desk", make).unwrap()
    }

    #[test]
    fn the_embedded_vault_is_administered_locally() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path().canonicalize().unwrap();
        let server = embedded(&tmp);
        let r = server
            .local_admin(
                "invites.create",
                serde_json::json!({"role": "editor", "ttlMinutes": 5}),
            )
            .unwrap();
        assert_eq!(r["fingerprint"], server.fingerprint());
        let list = server
            .local_admin("invites.list", serde_json::json!({}))
            .unwrap();
        assert_eq!(list[0]["vault"], "desk");
        assert_eq!(list[0]["createdBy"], server.shared.device_id.as_str());
        assert_eq!(
            server
                .local_admin("members.list", serde_json::json!({}))
                .unwrap(),
            serde_json::json!([])
        );
        assert_eq!(
            server
                .local_admin("purge", serde_json::json!({}))
                .unwrap_err()
                .code,
            "unknown-method"
        );
        // Nothing of the embedded vault lives in the data directory's vault folder.
        assert!(!tmp.join("data/vaults/desk").exists());
    }

    #[test]
    fn a_plain_server_has_no_local_admin_and_ids_are_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
        let plain = Server::with_config(data.clone(), ServerConfig::default()).unwrap();
        assert_eq!(
            plain
                .local_admin("members.list", serde_json::json!({}))
                .unwrap_err()
                .code,
            "unsupported"
        );
        let make: VaultIoFactory = Arc::new(|| unreachable!("never opened"));
        assert!(
            Server::with_embedded_vault(data, ServerConfig::default(), "Bad/Id", make).is_err()
        );
    }

    #[test]
    fn external_events_reach_an_open_vault_and_shutdown_writes_and_ends_it() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path().canonicalize().unwrap();
        let server = embedded(&tmp);
        // No thread yet: events are dropped, and there is nothing to stop.
        server.embedded_events(vec![WireEvent::Reset]);
        assert!(server.shutdown_vaults(Duration::from_secs(5)));
        // A running vault thread takes them, then ends on shutdown.
        let tx = vault::vault_tx(&server.shared, "desk").unwrap();
        server.embedded_events(vec![WireEvent::Reset]);
        assert!(server.shutdown_vaults(Duration::from_secs(5)));
        for _ in 0..500 {
            if tx.is_closed() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(tx.is_closed(), "the vault thread ended");
    }

    #[test]
    fn client_addresses_behind_trusted_proxies() {
        let tmp = tempfile::tempdir().unwrap();
        let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
        let config =
            config::parse("[server]\ntrusted_proxies = [\"127.0.0.1\", \"10.0.0.0/8\"]").unwrap();
        let server = Server::with_config(data, config).unwrap();
        let shared = &server.shared;
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let headers = |values: &[&str]| {
            let mut h = HeaderMap::new();
            for v in values {
                h.append("x-forwarded-for", v.parse().unwrap());
            }
            h
        };
        // Not from a proxy: the header is the client's own claim and is ignored.
        assert_eq!(
            shared.client_ip(ip("203.0.113.9"), &headers(&["198.51.100.1"])),
            ip("203.0.113.9")
        );
        // From the proxy: the address it added (the last one).
        assert_eq!(
            shared.client_ip(ip("127.0.0.1"), &headers(&["6.6.6.6, 198.51.100.1"])),
            ip("198.51.100.1")
        );
        // A chain of trusted proxies is skipped; what the client wrote further left is not used.
        assert_eq!(
            shared.client_ip(
                ip("127.0.0.1"),
                &headers(&["6.6.6.6", "198.51.100.1, 10.0.0.2"])
            ),
            ip("198.51.100.1")
        );
        assert_eq!(
            shared.client_ip(ip("::ffff:127.0.0.1"), &headers(&["[2001:db8::7]:4431"])),
            ip("2001:db8::7")
        );
        // No usable header: the proxy's own address (its clients share one budget).
        assert_eq!(
            shared.client_ip(ip("127.0.0.1"), &HeaderMap::new()),
            ip("127.0.0.1")
        );
        assert_eq!(
            shared.client_ip(ip("127.0.0.1"), &headers(&["unknown"])),
            ip("127.0.0.1")
        );
    }
}
