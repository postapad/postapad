//! The desktop's embedded server (remote access): `$serve` on the sidecar's stdio, answered by the
//! Postapad server endpoint (`postapad-server-core`, `docs/SERVER.md`) running inside the sidecar process.
//!
//! - **One writer.** The server serves the vault the sidecar has open, in place, through the sidecar's
//!   writer thread ([`WriterHandle`]): devices' storage calls and live-sync writes queue with the
//!   desktop's own requests and the watcher. The desktop's writes reach the server as external
//!   changes, so live notes rebase onto them.
//! - **Off until asked.** Nothing listens until the shell sends `start`; the shell chooses the address
//!   (loopback by default) and the data directory (in the app's user data, never in the vault, which
//!   may be synced elsewhere: it holds the server's private key).
//! - **The desktop administers locally.** Invites and members are managed through `admin` on stdio,
//!   as the vault's implicit owner; there is no owner key that could be used over the network, and
//!   invited devices are editors or viewers only.
//! - **Relayed devices.** The app can carry a paired device's session over a relay (`peer-open`,
//!   `peer-send`, `peer-poll`, `peer-close`): the page authenticated the device's key with the pairing
//!   record, and the server runs the same session it runs for a direct link, so the device's
//!   membership and role apply exactly as there (a key that is not a member can only redeem an
//!   invite). Only while the server runs.
//! - **Stopping writes first.** `stop` (and the end of input) stops accepting connections, then writes
//!   every pending live-sync change through the writer before the sidecar exits.
//!
//! Nothing here logs addresses of devices, codes or keys.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use postapad_server_core::config::ServerConfig;
use postapad_server_core::data::DataDir;
use postapad_server_core::net::{PeerPort, PeerRecv, Server, VaultIo, VaultIoFactory};
use postapad_sidecar::protocol::code;
use postapad_sidecar::{
    ExtensionFactory, HelloInfo, HostExtension, Params, WireError, WireEvent, WriterHandle,
};
use serde::Deserialize;
use serde_json::{Value, json};

/// Largest message the page may hand to a peer session (a whole `rpc` fragment or sync frame).
const PEER_MESSAGE_MAX: usize = 1 << 20;
/// Peer sessions open at once (each is a relayed device session).
const PEERS_MAX: usize = 64;
/// Longest a `peer-poll` waits for the first message, and the most it returns at once.
const POLL_WAIT_MAX: Duration = Duration::from_millis(2_000);
const POLL_BYTES_MAX: usize = 512 << 10;

/// How long `stop` waits for connections to close, then for the vault threads' last writes.
const NET_STOP: Duration = Duration::from_secs(2);
const FLUSH_WAIT: Duration = Duration::from_secs(10);

/// The `$serve` extension for `postapad sidecar`.
pub fn extension() -> ExtensionFactory {
    Box::new(|writer, info| Arc::new(Embedded::new(writer, info)) as Arc<dyn HostExtension>)
}

/// True for the addresses the embedded server may listen on: loopback (the default), every interface
/// (LAN), or this computer's Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`).
#[must_use]
pub fn allowed_bind(addr: &SocketAddr) -> bool {
    let ip = addr.ip();
    ip.is_loopback() || ip.is_unspecified() || is_tailscale(ip)
}

fn is_tailscale(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (o[1] & 0xc0) == 64
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
}

/// The vault's storage for the server's vault thread: the sidecar's writer.
struct WriterIo {
    writer: WriterHandle,
    info: HelloInfo,
}

impl VaultIo for WriterIo {
    fn hello_info(&self) -> HelloInfo {
        self.info.clone()
    }

    fn call_direct(
        &mut self,
        conn: u32,
        params: Params,
    ) -> (Result<Value, WireError>, Vec<(u32, WireEvent)>) {
        self.writer.call(conn, params)
    }
}

struct Running {
    server: Server,
    rt: tokio::runtime::Runtime,
    address: SocketAddr,
}

struct Embedded {
    writer: WriterHandle,
    info: HelloInfo,
    /// The vault id devices open: the vault's own id, lower case (one id per vault, so a device's
    /// records of two desktops' vaults never collide).
    vault_id: String,
    /// Held during start and stop (which wait for the writer), never on the writer thread.
    running: Mutex<Option<Running>>,
    /// The relayed peer sessions by id (ended with the server).
    peers: Mutex<HashMap<u64, Arc<PeerPort>>>,
    next_peer: std::sync::atomic::AtomicU64,
    /// Where the writer thread hands events: a short lock that never waits for anything.
    notify: Mutex<Option<Server>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartParams {
    #[allow(dead_code)] // the dispatch key
    op: String,
    bind: String,
    data_dir: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AdminParams {
    #[allow(dead_code)] // the dispatch key
    op: String,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PeerOpen {
    #[allow(dead_code)] // the dispatch key
    op: String,
    /// The device's Noise public key (64 hex digits), authenticated by the page.
    peer: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PeerSend {
    #[allow(dead_code)] // the dispatch key
    op: String,
    session: u64,
    channel: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PeerPoll {
    #[allow(dead_code)] // the dispatch key
    op: String,
    session: u64,
    #[serde(default)]
    wait_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PeerClose {
    #[allow(dead_code)] // the dispatch key
    op: String,
    session: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpOnly {
    #[allow(dead_code)] // the dispatch key
    op: String,
}

fn parse<T: serde::de::DeserializeOwned>(v: Value) -> Result<T, WireError> {
    serde_json::from_value(v).map_err(|_| WireError::bad_params())
}

/// The owner methods a desktop may use locally. Invites and role changes are for editors and
/// viewers: the desktop user stays the only owner of the embedded vault.
fn check_admin(method: &str, params: &Value) -> Result<(), WireError> {
    match method {
        "invites.create" | "members.setRole" => {
            if params["role"] == "owner" {
                return Err(WireError::bad_params());
            }
            Ok(())
        }
        "invites.list" | "invites.revoke" | "members.list" | "members.remove" => Ok(()),
        _ => Err(WireError::unknown_method()),
    }
}

impl Embedded {
    fn new(writer: WriterHandle, info: &HelloInfo) -> Embedded {
        Embedded {
            writer,
            vault_id: info.vault.id.to_ascii_lowercase(),
            info: info.clone(),
            running: Mutex::new(None),
            peers: Mutex::new(HashMap::new()),
            next_peer: std::sync::atomic::AtomicU64::new(1),
            notify: Mutex::new(None),
        }
    }

    fn lock_peers(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<PeerPort>>> {
        self.peers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn peer(&self, session: u64) -> Result<Arc<PeerPort>, WireError> {
        self.lock_peers()
            .get(&session)
            .cloned()
            .ok_or_else(|| WireError::new(code::NOT_FOUND, "no such peer session"))
    }

    fn peer_open(&self, p: &PeerOpen) -> Result<Value, WireError> {
        let running = self.lock_running();
        let Some(r) = running.as_ref() else {
            return Err(WireError::new(
                code::UNAVAILABLE,
                "remote access is not running",
            ));
        };
        if self.lock_peers().len() >= PEERS_MAX {
            return Err(WireError::new("rate-limited", "too many relayed devices"));
        }
        let port = r.server.open_peer(r.rt.handle(), &p.peer)?;
        let id = self
            .next_peer
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.lock_peers().insert(id, Arc::new(port));
        Ok(json!({"session": id}))
    }

    fn peer_send(&self, p: &PeerSend) -> Result<Value, WireError> {
        let data = postapad_sidecar::base64::decode(&p.data).ok_or_else(WireError::bad_params)?;
        if data.len() > PEER_MESSAGE_MAX
            || !["rpc", "sync", "awareness", "policy"].contains(&p.channel.as_str())
        {
            return Err(WireError::bad_params());
        }
        let port = self.peer(p.session)?;
        if port.send(&p.channel, data) {
            Ok(json!({}))
        } else {
            self.lock_peers().remove(&p.session);
            Err(WireError::new(code::NOT_FOUND, "the peer session ended"))
        }
    }

    /// The messages the session sent: waits for the first one, then takes what is already there.
    fn peer_poll(&self, p: &PeerPoll) -> Result<Value, WireError> {
        let port = self.peer(p.session)?;
        let mut wait = Duration::from_millis(p.wait_ms).min(POLL_WAIT_MAX);
        let mut out = Vec::new();
        let mut bytes = 0usize;
        let mut closed = false;
        while bytes < POLL_BYTES_MAX {
            match port.recv(wait) {
                PeerRecv::Message(channel, data) => {
                    bytes += data.len();
                    out.push(json!({"channel": channel, "data": postapad_sidecar::base64::encode(&data)}));
                    wait = Duration::ZERO;
                }
                PeerRecv::Empty => break,
                PeerRecv::Closed => {
                    closed = true;
                    break;
                }
            }
        }
        if closed {
            self.lock_peers().remove(&p.session);
        }
        Ok(json!({"messages": out, "closed": closed}))
    }

    fn peer_close(&self, session: u64) -> Value {
        // Dropping the port ends the session (the vault learns it left).
        self.lock_peers().remove(&session);
        json!({})
    }

    fn lock_running(&self) -> std::sync::MutexGuard<'_, Option<Running>> {
        self.running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn set_notify(&self, server: Option<Server>) {
        *self
            .notify
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = server;
    }

    fn status(&self, running: Option<&Running>) -> Value {
        match running {
            Some(r) => json!({
                "running": true,
                "address": r.address.to_string(),
                "fingerprint": r.server.fingerprint(),
                "vault": self.vault_id,
            }),
            None => {
                json!({"running": false, "address": null, "fingerprint": null, "vault": self.vault_id})
            }
        }
    }

    fn start(&self, p: &StartParams) -> Result<Value, WireError> {
        let bind: SocketAddr = p.bind.parse().map_err(|_| WireError::bad_params())?;
        let data_dir = PathBuf::from(&p.data_dir);
        if !allowed_bind(&bind) || !data_dir.is_absolute() {
            return Err(WireError::bad_params());
        }
        let mut running = self.lock_running();
        // A new address replaces the old listener; the shell decided (and asked) before.
        if let Some(r) = running.take() {
            self.stop_running(r);
        }
        let data = DataDir::init(&data_dir).map_err(|_| {
            WireError::new(code::UNAVAILABLE, "the server data folder cannot be used")
        })?;
        // On loopback the usual front is `tailscale serve`, a local proxy that adds `X-Forwarded-For`:
        // trust it, so tailnet devices do not share one per-address budget. Relayed devices are
        // counted by their key, and pages may only come from the app's own origins and, on
        // loopback, local development pages (the defaults of the config).
        let trusted_proxies = if bind.ip().is_loopback() {
            ["127.0.0.1", "::1"]
                .iter()
                .filter_map(|a| postapad_server_core::config::IpNet::parse(a))
                .collect()
        } else {
            Vec::new()
        };
        let config = ServerConfig {
            bind,
            trusted_proxies,
            ..ServerConfig::default()
        };
        let writer = self.writer.clone();
        let info = self.info.clone();
        let make: VaultIoFactory = Arc::new(move || {
            Box::new(WriterIo {
                writer: writer.clone(),
                info: info.clone(),
            }) as Box<dyn VaultIo>
        });
        let server = Server::with_embedded_vault(data, config, &self.vault_id, make)
            .map_err(|_| WireError::new(code::UNAVAILABLE, "the server could not start"))?;
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("postapad-serve")
            .enable_all()
            .build()
            .map_err(|_| WireError::internal())?;
        let listener = rt
            .block_on(tokio::net::TcpListener::bind(bind))
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AddrInUse {
                    WireError::new(code::ALREADY_EXISTS, "the port is in use")
                } else {
                    WireError::new(code::UNAVAILABLE, "cannot listen on that address")
                }
            })?;
        let address = listener.local_addr().map_err(|_| WireError::internal())?;
        rt.spawn(server.clone().serve(listener));
        self.set_notify(Some(server.clone()));
        let r = Running {
            server,
            rt,
            address,
        };
        let status = self.status(Some(&r));
        *running = Some(r);
        Ok(status)
    }

    /// Stops listening and ends every connection, then writes the vault threads' pending text
    /// through the writer (which still runs).
    fn stop_running(&self, r: Running) {
        self.set_notify(None);
        let Running { server, rt, .. } = r;
        // Relayed sessions end with the server: their ports close, the vault threads see them leave.
        self.lock_peers().clear();
        rt.shutdown_timeout(NET_STOP);
        // Messages the sessions queued before they ended are applied before this last write.
        let _ = server.shutdown_vaults(FLUSH_WAIT);
    }
}

impl HostExtension for Embedded {
    fn call(&self, params: Value) -> Result<Value, WireError> {
        let op = params["op"].as_str().unwrap_or_default().to_string();
        match op.as_str() {
            "start" => self.start(&parse::<StartParams>(params)?),
            "stop" => {
                parse::<OpOnly>(params)?;
                let mut running = self.lock_running();
                if let Some(r) = running.take() {
                    self.stop_running(r);
                }
                Ok(self.status(None))
            }
            "status" => {
                parse::<OpOnly>(params)?;
                Ok(self.status(self.lock_running().as_ref()))
            }
            "peer-open" => self.peer_open(&parse::<PeerOpen>(params)?),
            "peer-send" => self.peer_send(&parse::<PeerSend>(params)?),
            "peer-poll" => self.peer_poll(&parse::<PeerPoll>(params)?),
            "peer-close" => Ok(self.peer_close(parse::<PeerClose>(params)?.session)),
            "admin" => {
                let p = parse::<AdminParams>(params)?;
                let inner = p.params.unwrap_or_else(|| json!({}));
                check_admin(&p.method, &inner)?;
                let running = self.lock_running();
                let Some(r) = running.as_ref() else {
                    return Err(WireError::new(
                        code::UNAVAILABLE,
                        "remote access is not running",
                    ));
                };
                r.server.local_admin(&p.method, inner)
            }
            _ => Err(WireError::bad_params()),
        }
    }

    fn events(&self, events: &[(u32, WireEvent)]) {
        let server = self
            .notify
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Some(server) = server {
            server.embedded_events(events.iter().map(|(_, e)| e.clone()).collect());
        }
    }

    fn shutdown(&self) {
        let mut running = self.lock_running();
        if let Some(r) = running.take() {
            self.stop_running(r);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::sync::mpsc;
    use std::thread;

    use postapad_sidecar::{ServeConfig, VaultEngine, serve};
    use postapad_vault::{FolderVault, OpenOptions};

    use super::*;

    fn addr(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    #[test]
    fn only_loopback_all_interfaces_and_tailscale_addresses_are_allowed() {
        for ok in [
            "127.0.0.1:8787",
            "[::1]:8787",
            "0.0.0.0:8787",
            "[::]:8787",
            "100.64.0.1:8787",
            "100.127.255.254:1",
            "[fd7a:115c:a1e0::1]:8787",
        ] {
            assert!(allowed_bind(&addr(ok)), "{ok}");
        }
        for bad in [
            "192.168.1.5:8787",
            "10.0.0.1:8787",
            "100.63.255.255:8787",
            "100.128.0.1:8787",
            "8.8.8.8:8787",
            "[fd7a:115c:a1e1::1]:8787",
            "[2001:db8::1]:8787",
        ] {
            assert!(!allowed_bind(&addr(bad)), "{bad}");
        }
    }

    #[test]
    fn owner_roles_are_not_handed_out_locally() {
        assert!(check_admin("invites.create", &json!({"role": "owner"})).is_err());
        assert!(
            check_admin(
                "members.setRole",
                &json!({"deviceId": "d", "role": "owner"})
            )
            .is_err()
        );
        assert!(check_admin("invites.create", &json!({"role": "editor"})).is_ok());
        assert!(check_admin("members.list", &json!({})).is_ok());
        assert_eq!(
            check_admin("purge", &json!({})).unwrap_err().code,
            "unknown-method"
        );
    }

    /// The sidecar's serve loop over a real folder vault, with the extension, driven over pipes.
    struct Sidecar {
        input: Option<std::io::PipeWriter>,
        frames: mpsc::Receiver<Value>,
        join: Option<thread::JoinHandle<std::io::Result<()>>>,
        next_id: u64,
    }

    impl Sidecar {
        fn start(vault: &std::path::Path) -> Sidecar {
            let v = FolderVault::open(
                vault,
                OpenOptions {
                    create: true,
                    cache_dir: None,
                },
            )
            .unwrap();
            let (in_r, in_w) = std::io::pipe().unwrap();
            let (out_r, out_w) = std::io::pipe().unwrap();
            let cfg = ServeConfig {
                extension: Some(extension()),
                ..ServeConfig::default()
            };
            let join = thread::spawn(move || {
                serve(
                    BufReader::new(in_r),
                    out_w,
                    Box::new(VaultEngine::new(v)),
                    cfg,
                )
            });
            let (tx, frames) = mpsc::channel();
            thread::spawn(move || {
                for line in BufReader::new(out_r).lines() {
                    let Ok(line) = line else { break };
                    if tx.send(serde_json::from_str(&line).unwrap()).is_err() {
                        break;
                    }
                }
            });
            let mut s = Sidecar {
                input: Some(in_w),
                frames,
                join: Some(join),
                next_id: 1,
            };
            let hello = s.call(
                0,
                "$hello",
                &json!({"client": "test/0", "accept": {"min": 1, "max": 1}}),
            );
            assert_eq!(hello["ok"], true);
            assert_eq!(s.call(0, "$open", &json!({"conn": 1}))["ok"], true);
            s
        }

        /// Sends one request and returns its response (other frames are skipped).
        fn call(&mut self, conn: u32, method: &str, params: &Value) -> Value {
            let id = self.next_id;
            self.next_id += 1;
            let line = format!(
                "{}\n",
                json!({"id": id, "conn": conn, "method": method, "params": params})
            );
            // `json!` orders keys alphabetically; the sidecar wants `id` first.
            let line = line.replacen(
                &format!("{{\"conn\":{conn},\"id\":{id},"),
                &format!("{{\"id\":{id},\"conn\":{conn},"),
                1,
            );
            self.input
                .as_mut()
                .unwrap()
                .write_all(line.as_bytes())
                .unwrap();
            loop {
                let f = self
                    .frames
                    .recv_timeout(Duration::from_secs(30))
                    .expect("a response");
                if f["t"] == "res" && f["id"] == id {
                    return f;
                }
            }
        }

        fn serve(&mut self, params: &Value) -> Value {
            self.call(0, "$serve", params)
        }

        fn finish(&mut self) {
            drop(self.input.take());
            self.join.take().unwrap().join().unwrap().unwrap();
        }
    }

    fn http_get(address: &str, path: &str) -> Option<String> {
        let mut s = std::net::TcpStream::connect(address).ok()?;
        s.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
        write!(
            s,
            "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        )
        .ok()?;
        let mut out = String::new();
        s.read_to_string(&mut out).ok()?;
        Some(out)
    }

    #[test]
    fn starts_on_loopback_administers_locally_and_stops() {
        let vault = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let mut sc = Sidecar::start(vault.path());

        let st = sc.serve(&json!({"op": "status"}));
        assert_eq!(st["result"]["running"], false);
        // Before start, admin has nothing to act on.
        let r = sc.serve(&json!({"op": "admin", "method": "members.list"}));
        assert_eq!(r["error"]["code"], "unavailable");
        // Addresses on the LAN by name are refused; so is a relative data folder.
        for bad in [
            json!({"op": "start", "bind": "192.168.1.5:8787", "dataDir": data.path()}),
            json!({"op": "start", "bind": "127.0.0.1:0", "dataDir": "relative"}),
            json!({"op": "start", "bind": "127.0.0.1:0", "dataDir": data.path(), "x": 1}),
        ] {
            assert_eq!(sc.serve(&bad)["error"]["code"], "bad-params");
        }

        let started =
            sc.serve(&json!({"op": "start", "bind": "127.0.0.1:0", "dataDir": data.path()}));
        let res = &started["result"];
        assert_eq!(res["running"], true, "{started}");
        let address = res["address"].as_str().unwrap().to_string();
        assert!(address.starts_with("127.0.0.1:"));
        let fingerprint = res["fingerprint"].as_str().unwrap().to_string();
        assert!(!fingerprint.is_empty());
        // The keys live in the data folder, never in the vault.
        assert!(data.path().join("keys/server.key").is_file());
        assert!(!vault.path().join("keys").exists());

        let info = http_get(&address, "/v1/info").unwrap();
        assert!(info.starts_with("HTTP/1.1 200"), "{info}");
        assert!(info.contains(&fingerprint));

        // Local administration: an editor invite, shown once; never an owner invite.
        let inv = sc.serve(&json!({"op": "admin", "method": "invites.create", "params": {"role": "editor", "ttlMinutes": 30}}));
        let code = inv["result"]["code"].as_str().unwrap().to_string();
        assert_eq!(code.len(), 11);
        assert_eq!(inv["result"]["fingerprint"], fingerprint.as_str());
        let owner = sc.serve(
            &json!({"op": "admin", "method": "invites.create", "params": {"role": "owner"}}),
        );
        assert_eq!(owner["error"]["code"], "bad-params");
        let list = sc.serve(&json!({"op": "admin", "method": "invites.list"}));
        let invites = list["result"].as_array().unwrap();
        assert_eq!(invites.len(), 1);
        assert_eq!(invites[0]["role"], "editor");
        assert!(
            !list.to_string().contains(&code),
            "the code is never listed"
        );
        let id = invites[0]["id"].as_str().unwrap();
        let revoked =
            sc.serve(&json!({"op": "admin", "method": "invites.revoke", "params": {"id": id}}));
        assert_eq!(revoked["ok"], true);
        let members = sc.serve(&json!({"op": "admin", "method": "members.list"}));
        assert_eq!(members["result"], json!([]));

        // The desktop keeps working while the server runs.
        let created = sc.call(
            1,
            "create",
            &json!({"text": "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B6C\n---\nhello\n"}),
        );
        assert_eq!(created["ok"], true, "{created}");

        // Stop: nothing listens any more; the same keys come back on the next start.
        let stopped = sc.serve(&json!({"op": "stop"}));
        assert_eq!(stopped["result"]["running"], false);
        assert!(http_get(&address, "/healthz").is_none_or(|r| r.is_empty()));
        let again =
            sc.serve(&json!({"op": "start", "bind": "127.0.0.1:0", "dataDir": data.path()}));
        assert_eq!(again["result"]["fingerprint"], fingerprint.as_str());

        // The end of input stops the server too, and the process ends cleanly.
        sc.finish();
        assert!(data.path().join("invites.json").is_file());
    }

    /// One `rpc` request through a peer session, and its answer.
    fn peer_rpc(sc: &mut Sidecar, session: u64, id: u64, method: &str, params: &Value) -> Value {
        let msg = json!({"id": id, "method": method, "params": params}).to_string();
        let mut frag = vec![0u8];
        frag.extend_from_slice(msg.as_bytes());
        let sent = sc.serve(
            &json!({"op": "peer-send", "session": session, "channel": "rpc",
            "data": postapad_sidecar::base64::encode(&frag)}),
        );
        assert_eq!(sent["ok"], true, "{sent}");
        for _ in 0..50 {
            let polled = sc.serve(&json!({"op": "peer-poll", "session": session, "waitMs": 200}));
            for m in polled["result"]["messages"].as_array().unwrap() {
                let data = postapad_sidecar::base64::decode(m["data"].as_str().unwrap()).unwrap();
                let v: Value = serde_json::from_slice(&data[1..]).unwrap();
                if v["t"] == "res" && v["id"] == id {
                    return v;
                }
            }
        }
        panic!("no answer to {method}");
    }

    #[test]
    fn a_relayed_peer_needs_membership_and_gets_its_role() {
        let vault = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let mut sc = Sidecar::start(vault.path());
        let key = "ab".repeat(32);
        // Not running: no peer sessions.
        let r = sc.serve(&json!({"op": "peer-open", "peer": key}));
        assert_eq!(r["error"]["code"], "unavailable");
        let started =
            sc.serve(&json!({"op": "start", "bind": "127.0.0.1:0", "dataDir": data.path()}));
        assert_eq!(started["result"]["running"], true, "{started}");
        // Malformed keys and unknown fields are refused.
        for bad in [
            json!({"op": "peer-open", "peer": "xyz"}),
            json!({"op": "peer-open", "peer": key, "x": 1}),
        ] {
            assert_eq!(sc.serve(&bad)["error"]["code"], "bad-params");
        }

        // Pairing alone is not membership: the session can only redeem an invite.
        let opened = sc.serve(&json!({"op": "peer-open", "peer": key}));
        let session = opened["result"]["session"].as_u64().unwrap();
        let hello = peer_rpc(&mut sc, session, 1, "hello", &json!({}));
        assert_eq!(hello["result"]["invite"], true);
        let list = peer_rpc(&mut sc, session, 2, "list", &json!({}));
        assert_eq!(list["ok"], false);

        // The owner invites a viewer; the code redeems through the relayed session.
        let inv = sc.serve(
            &json!({"op": "admin", "method": "invites.create", "params": {"role": "viewer"}}),
        );
        let code = inv["result"]["code"].as_str().unwrap().to_string();
        let redeemed = peer_rpc(
            &mut sc,
            session,
            3,
            "redeem",
            &json!({"code": code, "name": "Guest"}),
        );
        assert_eq!(redeemed["ok"], true, "{redeemed}");
        sc.serve(&json!({"op": "peer-close", "session": session}));
        assert_eq!(
            sc.serve(&json!({"op": "peer-poll", "session": session}))["error"]["code"],
            "not-found"
        );

        // A new session of the same key is a member now: a viewer reads and cannot write.
        let session = sc.serve(&json!({"op": "peer-open", "peer": key}))["result"]["session"]
            .as_u64()
            .unwrap();
        let hello = peer_rpc(&mut sc, session, 1, "hello", &json!({}));
        assert_eq!(hello["result"]["invite"], false);
        let vault_id = hello["result"]["vaults"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let open = peer_rpc(&mut sc, session, 2, "open", &json!({"vault": vault_id}));
        assert_eq!(open["ok"], true, "{open}");
        let list = peer_rpc(&mut sc, session, 3, "list", &json!({}));
        assert_eq!(list["ok"], true, "{list}");
        let create = peer_rpc(
            &mut sc,
            session,
            4,
            "create",
            &json!({"text": "---
id: 01JFD3Q8ZK7W2N5V9XGMRT4B6D
---
nope
"}),
        );
        assert_eq!(create["ok"], false);
        assert_eq!(create["error"]["code"], "denied");

        // Stopping the server ends relayed sessions.
        sc.serve(&json!({"op": "stop"}));
        assert_eq!(
            sc.serve(&json!({"op": "peer-poll", "session": session}))["error"]["code"],
            "not-found"
        );
        sc.finish();
    }

    #[test]
    fn a_taken_port_is_reported() {
        let vault = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = taken.local_addr().unwrap().port();
        let mut sc = Sidecar::start(vault.path());
        let r = sc.serve(
            &json!({"op": "start", "bind": format!("127.0.0.1:{port}"), "dataDir": data.path()}),
        );
        assert_eq!(r["error"]["code"], "already-exists");
        assert_eq!(
            sc.serve(&json!({"op": "status"}))["result"]["running"],
            false
        );
        sc.finish();
    }
}
