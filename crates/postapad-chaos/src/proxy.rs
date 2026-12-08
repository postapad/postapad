//! WebSocket chaos proxy.
//!
//! The proxy accepts a client, performs the HTTP upgrade against a plain `ws://` upstream by
//! forwarding the handshake (only the request path and `Host` are rewritten), then relays
//! WebSocket frames in both directions. Each complete message (fragments reassembled for fault
//! purposes, forwarded byte-for-byte) is subjected to the seeded fault schedule: drop, duplicate,
//! delay, reorder. Control frames pass through unfaulted. The proxy also cuts every open
//! connection at each scheduled disconnect and refuses connections while the link is down, and
//! caps throughput. Payloads are never parsed or logged; log lines carry sizes and timings only.

use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::fmt::Write as _;
use std::io::{self, BufReader, Cursor, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::profile::Profile;
use crate::rng::Rng;
use crate::schedule::{self, Fate, Window};

/// Largest single WebSocket message the proxy buffers.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;
const MAX_HEAD: usize = 32 * 1024;

/// Where connections are forwarded to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upstream {
    pub host: String,
    pub port: u16,
    /// Prepended to the client's request path (empty or like `/relay`).
    pub path_prefix: String,
}

impl Upstream {
    /// Parse `ws://host[:port][/prefix]`. `wss://` is rejected: the proxy does not terminate TLS,
    /// so point it at the plain-WebSocket port of the upstream.
    ///
    /// # Errors
    /// Returns a message for other schemes or a bad port.
    pub fn parse(url: &str) -> Result<Self, String> {
        if url.starts_with("wss://") {
            return Err(
                "wss:// is not supported (no TLS); use the upstream's plain ws:// port".into(),
            );
        }
        let rest = url
            .strip_prefix("ws://")
            .ok_or("upstream must start with ws://")?;
        let (authority, path) = rest.find('/').map_or((rest, ""), |i| rest.split_at(i));
        let (host, port) = match authority.rsplit_once(':') {
            Some((h, p)) if !h.ends_with(']') || h.starts_with('[') => (
                h,
                p.parse::<u16>()
                    .map_err(|_| format!("bad port in {authority}"))?,
            ),
            _ => (authority, 80),
        };
        if host.is_empty() {
            return Err("upstream has no host".into());
        }
        Ok(Self {
            host: host.trim_matches(['[', ']']).to_string(),
            port,
            path_prefix: path.trim_end_matches('/').to_string(),
        })
    }
}

/// Everything the proxy needs.
#[derive(Clone, Debug)]
pub struct ProxyConfig {
    /// Listen address such as `127.0.0.1:9100` (port 0 picks a free one).
    pub listen: String,
    pub upstream: Upstream,
    pub seed: u64,
    pub profile: Profile,
    /// Log one line per message (direction, kind, size, fate). Never payload bytes.
    pub log_messages: bool,
}

struct Shared {
    cfg: ProxyConfig,
    windows: Vec<Window>,
    start: Instant,
    open: Mutex<Vec<(u64, TcpStream, TcpStream)>>,
}

/// A bound proxy; call [`Proxy::serve`] to run it.
pub struct Proxy {
    listener: TcpListener,
    shared: Arc<Shared>,
}

impl Proxy {
    /// # Errors
    /// Fails when the listen address cannot be bound.
    pub fn bind(cfg: ProxyConfig) -> io::Result<Self> {
        let listener = TcpListener::bind(&cfg.listen)?;
        let windows = schedule::windows(&cfg.profile, cfg.seed);
        Ok(Self {
            listener,
            shared: Arc::new(Shared {
                cfg,
                windows,
                start: Instant::now(),
                open: Mutex::new(Vec::new()),
            }),
        })
    }

    /// # Errors
    /// Fails when the socket address cannot be read.
    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// Accept connections forever. The fault schedule's clock starts at [`Proxy::bind`].
    ///
    /// # Errors
    /// Fails when the cutter thread cannot be started.
    pub fn serve(self) -> io::Result<()> {
        let sh = Arc::clone(&self.shared);
        thread::Builder::new()
            .name("chaos-cutter".into())
            .spawn(move || cutter(&sh))?;
        let mut next_id = 0u64;
        for conn in self.listener.incoming() {
            let Ok(client) = conn else { continue };
            let id = next_id;
            next_id += 1;
            let sh = Arc::clone(&self.shared);
            if schedule::is_down(&sh.windows, elapsed_ms(sh.start)) {
                log(&format!("conn={id} refused (link down)"));
                let _ = client.shutdown(Shutdown::Both);
                continue;
            }
            let _ = thread::Builder::new()
                .name(format!("chaos-conn-{id}"))
                .spawn(move || {
                    if let Err(e) = handle(&sh, id, client) {
                        log(&format!("conn={id} ended: {e}"));
                    }
                    sh.open
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .retain(|c| c.0 != id);
                });
        }
        Ok(())
    }
}

fn elapsed_ms(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn log(line: &str) {
    eprintln!("chaos {line}");
}

/// Sleeps until each cut window starts and kills every open connection.
fn cutter(sh: &Shared) {
    for w in &sh.windows {
        let now = elapsed_ms(sh.start);
        if w.start_ms > now {
            thread::sleep(Duration::from_millis(w.start_ms - now));
        }
        let mut open = sh
            .open
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        log(&format!(
            "cut t={}ms conns={} down_for={}ms",
            w.start_ms,
            open.len(),
            w.end_ms - w.start_ms
        ));
        for (_, a, b) in open.drain(..) {
            let _ = a.shutdown(Shutdown::Both);
            let _ = b.shutdown(Shutdown::Both);
        }
    }
}

/// Read an HTTP head up to and including the blank line; returns (head, bytes read past it).
fn read_head(s: &mut TcpStream) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let extra = buf.split_off(i + 4);
            return Ok((buf, extra));
        }
        if buf.len() > MAX_HEAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP head too large",
            ));
        }
        let n = s.read(&mut chunk)?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// Rewrite the request path (prefix) and `Host` for the upstream.
fn rewrite_request(head: &[u8], up: &Upstream) -> io::Result<Vec<u8>> {
    let bad = |m: &str| io::Error::new(io::ErrorKind::InvalidData, m.to_string());
    let text = std::str::from_utf8(head).map_err(|_| bad("request head is not UTF-8"))?;
    let mut out = String::new();
    for (i, line) in text.split("\r\n").enumerate() {
        if i == 0 {
            let mut parts = line.splitn(3, ' ');
            let (m, p, v) = (parts.next(), parts.next(), parts.next());
            let (Some(m), Some(p), Some(v)) = (m, p, v) else {
                return Err(bad("bad request line"));
            };
            let _ = write!(out, "{m} {}{p} {v}\r\n", up.path_prefix);
        } else if line.to_ascii_lowercase().starts_with("host:") {
            let _ = write!(out, "Host: {}:{}\r\n", up.host, up.port);
        } else if !line.is_empty() {
            out.push_str(line);
            out.push_str("\r\n");
        }
    }
    out.push_str("\r\n");
    Ok(out.into_bytes())
}

fn handle(sh: &Arc<Shared>, id: u64, mut client: TcpStream) -> io::Result<()> {
    let _ = client.set_nodelay(true);
    let (head, client_extra) = read_head(&mut client)?;
    let up = &sh.cfg.upstream;
    let addr = (up.host.as_str(), up.port)
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "upstream does not resolve"))?;
    let mut server = TcpStream::connect_timeout(&addr, Duration::from_secs(10))?;
    let _ = server.set_nodelay(true);
    server.write_all(&rewrite_request(&head, up)?)?;
    let (resp, server_extra) = read_head(&mut server)?;
    client.write_all(&resp)?;
    if !resp.starts_with(b"HTTP/1.1 101") && !resp.starts_with(b"HTTP/1.0 101") {
        log(&format!("conn={id} upstream refused the upgrade"));
        return Ok(());
    }
    log(&format!("conn={id} open"));
    sh.open
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push((id, client.try_clone()?, server.try_clone()?));

    let rng = Rng::new(sh.cfg.seed).fork(id);
    let up_dir = Dir {
        name: "c2s",
        rng: rng.fork(0),
    };
    let down_dir = Dir {
        name: "s2c",
        rng: rng.fork(1),
    };
    let t1 = pump(
        sh,
        id,
        up_dir,
        client.try_clone()?,
        client_extra,
        server.try_clone()?,
    )?;
    let t2 = pump(sh, id, down_dir, server, server_extra, client)?;
    let _ = t1.join();
    let _ = t2.join();
    log(&format!("conn={id} closed"));
    Ok(())
}

struct Dir {
    name: &'static str,
    rng: Rng,
}

struct Item {
    due: Instant,
    seq: u64,
    bytes: Vec<u8>,
}
impl PartialEq for Item {
    fn eq(&self, o: &Self) -> bool {
        (self.due, self.seq) == (o.due, o.seq)
    }
}
impl Eq for Item {}
impl PartialOrd for Item {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Item {
    fn cmp(&self, o: &Self) -> Ordering {
        (self.due, self.seq).cmp(&(o.due, o.seq))
    }
}

#[derive(Default)]
struct QState {
    heap: BinaryHeap<Reverse<Item>>,
    closed: bool,
}

struct Queue {
    st: Mutex<QState>,
    cv: Condvar,
}

impl Queue {
    fn lock(&self) -> std::sync::MutexGuard<'_, QState> {
        self.st
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn push(&self, item: Item) {
        self.lock().heap.push(Reverse(item));
        self.cv.notify_all();
    }

    fn close(&self) {
        self.lock().closed = true;
        self.cv.notify_all();
    }

    /// Next item once it is due; `None` when closed and drained.
    fn pop_due(&self) -> Option<Item> {
        let mut g = self.lock();
        loop {
            let now = Instant::now();
            match g.heap.peek().map(|Reverse(i)| i.due) {
                Some(due) if due <= now => return g.heap.pop().map(|Reverse(i)| i),
                Some(due) => {
                    g = self
                        .cv
                        .wait_timeout(g, due - now)
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .0;
                }
                None if g.closed => return None,
                None => {
                    g = self
                        .cv
                        .wait(g)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
            }
        }
    }
}

/// One direction: a reader thread (parse, decide, enqueue) and a writer thread (wait, write, pace).
/// Returns a handle that finishes when the writer has drained.
fn pump(
    sh: &Arc<Shared>,
    id: u64,
    mut dir: Dir,
    src: TcpStream,
    leftover: Vec<u8>,
    mut dst: TcpStream,
) -> io::Result<thread::JoinHandle<()>> {
    let q = Arc::new(Queue {
        st: Mutex::new(QState::default()),
        cv: Condvar::new(),
    });
    let qw = Arc::clone(&q);
    let bps = sh.cfg.profile.bandwidth_bps;
    let profile = sh.cfg.profile.clone();
    let verbose = sh.cfg.log_messages;
    let name = dir.name;

    thread::Builder::new()
        .name(format!("chaos-{id}-{name}-r"))
        .spawn(move || {
            let mut reader = BufReader::new(Cursor::new(leftover).chain(src));
            let mut asm = Assembler::default();
            let mut seq = 0u64;
            let mut last_due = Instant::now();
            while let Ok(frame) = read_frame(&mut reader) {
                let Some(msg) = asm.push(frame) else {
                    if asm.too_big() {
                        break;
                    }
                    continue;
                };
                let now = Instant::now();
                let fate = if msg.control {
                    Fate::Deliver {
                        delay_ms: 0,
                        copies: 1,
                        reordered: false,
                    }
                } else {
                    schedule::decide(&profile, &mut dir.rng)
                };
                if verbose {
                    log(&format!(
                        "conn={id} {name} {} len={} wire={} {}",
                        if msg.control { "control" } else { "data" },
                        msg.payload_len,
                        msg.raw.len(),
                        describe(fate)
                    ));
                }
                if let Fate::Deliver {
                    delay_ms,
                    copies,
                    reordered,
                } = fate
                {
                    let mut due = now + Duration::from_millis(delay_ms);
                    if !reordered {
                        due = due.max(last_due);
                        last_due = due;
                    }
                    for _ in 0..copies {
                        seq += 1;
                        q.push(Item {
                            due,
                            seq,
                            bytes: msg.raw.clone(),
                        });
                    }
                }
            }
            q.close();
        })?;

    thread::Builder::new()
        .name(format!("chaos-{id}-{name}-w"))
        .spawn(move || {
            while let Some(item) = qw.pop_due() {
                if dst.write_all(&item.bytes).is_err() {
                    break;
                }
                if let Some(bps) = bps {
                    let ms = (item.bytes.len() as u64).saturating_mul(8_000) / bps;
                    thread::sleep(Duration::from_millis(ms));
                }
            }
            let _ = dst.shutdown(Shutdown::Write);
        })
}

fn describe(f: Fate) -> String {
    match f {
        Fate::Drop => "drop".into(),
        Fate::Deliver {
            delay_ms,
            copies,
            reordered,
        } => {
            format!("deliver delay={delay_ms}ms copies={copies} reordered={reordered}")
        }
    }
}

struct Frame {
    opcode: u8,
    fin: bool,
    payload_len: usize,
    raw: Vec<u8>,
}

struct Message {
    control: bool,
    payload_len: usize,
    raw: Vec<u8>,
}

/// Groups fragments into whole messages; the raw bytes are kept verbatim.
#[derive(Default)]
struct Assembler {
    raw: Vec<u8>,
    payload_len: usize,
}

impl Assembler {
    fn push(&mut self, f: Frame) -> Option<Message> {
        if f.opcode >= 8 {
            return Some(Message {
                control: true,
                payload_len: f.payload_len,
                raw: f.raw,
            });
        }
        if f.opcode != 0 {
            self.raw.clear();
            self.payload_len = 0;
        }
        self.raw.extend_from_slice(&f.raw);
        self.payload_len += f.payload_len;
        if f.fin {
            let payload_len = std::mem::take(&mut self.payload_len);
            return Some(Message {
                control: false,
                payload_len,
                raw: std::mem::take(&mut self.raw),
            });
        }
        None
    }

    fn too_big(&self) -> bool {
        self.raw.len() > MAX_MESSAGE
    }
}

fn read_frame<R: Read>(r: &mut R) -> io::Result<Frame> {
    let mut raw = vec![0u8; 2];
    r.read_exact(&mut raw)?;
    let (fin, opcode) = (raw[0] & 0x80 != 0, raw[0] & 0x0f);
    let masked = raw[1] & 0x80 != 0;
    let mut len = u64::from(raw[1] & 0x7f);
    let ext = match len {
        126 => 2,
        127 => 8,
        _ => 0,
    };
    if ext > 0 {
        let mut b = [0u8; 8];
        r.read_exact(&mut b[..ext])?;
        raw.extend_from_slice(&b[..ext]);
        len = b[..ext]
            .iter()
            .fold(0u64, |acc, x| (acc << 8) | u64::from(*x));
    }
    if masked {
        let mut m = [0u8; 4];
        r.read_exact(&mut m)?;
        raw.extend_from_slice(&m);
    }
    let payload_len = usize::try_from(len)
        .ok()
        .filter(|n| *n <= MAX_MESSAGE)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "frame too large"))?;
    let start = raw.len();
    raw.resize(start + payload_len, 0);
    r.read_exact(&mut raw[start..])?;
    Ok(Frame {
        opcode,
        fin,
        payload_len,
        raw,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn upstream_parsing() {
        let u = Upstream::parse("ws://127.0.0.1:8787/relay/").unwrap();
        assert_eq!(
            (u.host.as_str(), u.port, u.path_prefix.as_str()),
            ("127.0.0.1", 8787, "/relay")
        );
        let u = Upstream::parse("ws://example.test").unwrap();
        assert_eq!((u.port, u.path_prefix.as_str()), (80, ""));
        assert!(Upstream::parse("wss://x").is_err());
        assert!(Upstream::parse("http://x").is_err());
        assert!(Upstream::parse("ws://x:99999").is_err());
    }

    #[test]
    fn frame_roundtrip_is_verbatim() {
        // text "hi", masked, FIN; then a 130-byte unmasked binary frame (16-bit length).
        let mut wire = vec![0x81, 0x82, 1, 2, 3, 4, b'h' ^ 1, b'i' ^ 2];
        wire.extend_from_slice(&[0x82, 126, 0, 130]);
        wire.extend(std::iter::repeat_n(7u8, 130));
        let mut cur = Cursor::new(wire.clone());
        let a = read_frame(&mut cur).unwrap();
        let b = read_frame(&mut cur).unwrap();
        assert_eq!((a.opcode, a.fin, a.payload_len), (1, true, 2));
        assert_eq!((b.opcode, b.payload_len), (2, 130));
        assert_eq!([a.raw, b.raw].concat(), wire);
        assert!(read_frame(&mut cur).is_err());
    }

    #[test]
    fn fragments_become_one_message() {
        let mut asm = Assembler::default();
        let first = Frame {
            opcode: 1,
            fin: false,
            payload_len: 1,
            raw: vec![0x01, 0x01, b'a'],
        };
        let ping = Frame {
            opcode: 9,
            fin: true,
            payload_len: 0,
            raw: vec![0x89, 0x00],
        };
        let last = Frame {
            opcode: 0,
            fin: true,
            payload_len: 1,
            raw: vec![0x80, 0x01, b'b'],
        };
        assert!(asm.push(first).is_none());
        assert!(asm.push(ping).unwrap().control);
        let m = asm.push(last).unwrap();
        assert_eq!((m.control, m.payload_len, m.raw.len()), (false, 2, 6));
    }

    #[test]
    fn rewrite_sets_host_and_prefix() {
        let up = Upstream {
            host: "relay.test".into(),
            port: 9,
            path_prefix: "/r".into(),
        };
        let out = rewrite_request(
            b"GET /s?x=1 HTTP/1.1\r\nHost: localhost:1\r\nUpgrade: websocket\r\n\r\n",
            &up,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "GET /r/s?x=1 HTTP/1.1\r\nHost: relay.test:9\r\nUpgrade: websocket\r\n\r\n"
        );
    }

    /// Clean profile through a loopback fake upstream: frames arrive unchanged.
    #[test]
    fn clean_proxy_passes_frames_through() {
        let up = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = up.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut s, _) = up.accept().unwrap();
            let _ = read_head(&mut s).unwrap();
            s.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
                .unwrap();
            let f = read_frame(&mut s).unwrap();
            s.write_all(&f.raw).unwrap();
            s.shutdown(Shutdown::Write).unwrap();
        });
        let proxy = Proxy::bind(ProxyConfig {
            listen: "127.0.0.1:0".into(),
            upstream: Upstream {
                host: "127.0.0.1".into(),
                port: up_port,
                path_prefix: String::new(),
            },
            seed: 1,
            profile: Profile::clean(),
            log_messages: false,
        })
        .unwrap();
        let addr = proxy.local_addr().unwrap();
        thread::spawn(move || {
            let _ = proxy.serve();
        });
        let mut c = TcpStream::connect(addr).unwrap();
        c.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let (head, _) = read_head(&mut c).unwrap();
        assert!(head.starts_with(b"HTTP/1.1 101"));
        let wire = [0x81, 0x83, 9, 8, 7, 6, 1, 2, 3];
        c.write_all(&wire).unwrap();
        let echoed = read_frame(&mut c).unwrap();
        assert_eq!(echoed.raw, wire);
        server.join().unwrap();
    }
}
