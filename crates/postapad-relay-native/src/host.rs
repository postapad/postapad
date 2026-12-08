//! The host loop: the one owner of the [`Relay`]. It takes events from the connection tasks over a
//! channel, feeds them to the core, performs the outputs and arms one timer from `next_deadline()`.
//!
//! Ordering comes from the channel (one writer, one consumer), never from sleeping. The loop runs
//! on its own thread with a single-threaded runtime because the core's auth hook is not `Send`.

use std::collections::HashMap;
use std::time::Duration;

use postapad_relay_core::{Auth, CloseReason, ConnId, Entropy, IpKey, Output, Relay};
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::config::Settings;

/// What a connection task is asked to write to its socket.
#[derive(Debug, PartialEq, Eq)]
pub enum Out {
    /// A text frame.
    Text(String),
    /// A binary forwarder frame.
    Binary(Vec<u8>),
    /// Close with this WebSocket code, then stop.
    Close(u16),
}

/// An event from a connection task to the host loop.
#[derive(Debug)]
pub enum Event {
    /// A socket was accepted; `tx` carries what to write to it.
    Open {
        conn: ConnId,
        ip: IpKey,
        tx: mpsc::Sender<Out>,
    },
    /// A text frame arrived.
    Text(ConnId, String),
    /// A binary frame arrived.
    Binary(ConnId, Vec<u8>),
    /// The socket ended.
    Closed(ConnId),
}

/// Where frames are logged when the `test-log-all` feature is on.
#[cfg(feature = "test-log-all")]
struct FrameLog(std::fs::File);

#[cfg(feature = "test-log-all")]
impl FrameLog {
    fn open(path: Option<&std::path::Path>) -> Option<Self> {
        use std::fs::OpenOptions;
        let p = path?;
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .ok()
            .map(Self)
    }

    fn record(&mut self, dir: &str, bytes: &[u8]) {
        use std::io::Write;
        // One line per frame: direction, length, the raw bytes, newline. Errors are ignored: this is a test aid.
        let _ = write!(self.0, "{dir} {} ", bytes.len());
        let _ = self.0.write_all(bytes);
        let _ = self.0.write_all(b"\n");
        let _ = self.0.flush();
    }
}

/// Everything the loop owns.
struct Host<R: Entropy> {
    relay: Relay<R>,
    conns: HashMap<ConnId, mpsc::Sender<Out>>,
    #[cfg(feature = "test-log-all")]
    frames: Option<FrameLog>,
}

impl<R: Entropy> Host<R> {
    fn perform(&mut self, now: u64, outputs: Vec<Output>) {
        let mut overflowed: Vec<ConnId> = Vec::new();
        for o in outputs {
            match o {
                Output::Send { conn, msg } => {
                    let text = msg.to_text();
                    #[cfg(feature = "test-log-all")]
                    if let Some(f) = &mut self.frames {
                        f.record("out", text.as_bytes());
                    }
                    self.deliver(conn, Out::Text(text), &mut overflowed);
                }
                Output::Forward { conn, frame } => {
                    #[cfg(feature = "test-log-all")]
                    if let Some(f) = &mut self.frames {
                        f.record("out", &frame);
                    }
                    self.deliver(conn, Out::Binary(frame), &mut overflowed);
                }
                Output::Close { conn, reason } => {
                    self.close(conn, reason);
                }
            }
        }
        // A reader too slow to keep up is dropped like a lost connection (its seat can be resumed).
        for conn in overflowed {
            if self.conns.remove(&conn).is_some() {
                let more = self.relay.on_disconnect(now, conn);
                self.perform(now, more);
            }
        }
    }

    fn deliver(&mut self, conn: ConnId, out: Out, overflowed: &mut Vec<ConnId>) {
        if let Some(tx) = self.conns.get(&conn)
            && tx.try_send(out).is_err()
        {
            overflowed.push(conn);
        }
    }

    fn close(&mut self, conn: ConnId, reason: CloseReason) {
        if let Some(tx) = self.conns.remove(&conn) {
            // If the queue is full the sender is dropped below and the socket task closes on its own.
            let _ = tx.try_send(Out::Close(reason.ws_code()));
        }
    }

    fn handle(&mut self, now: u64, ev: Event) {
        let outputs = match ev {
            Event::Open { conn, ip, tx } => {
                self.conns.insert(conn, tx);
                self.relay.connect(now, conn, ip)
            }
            Event::Text(conn, text) => {
                #[cfg(feature = "test-log-all")]
                if let Some(f) = &mut self.frames {
                    f.record("in", text.as_bytes());
                }
                self.relay.on_text(now, conn, &text)
            }
            Event::Binary(conn, bytes) => {
                #[cfg(feature = "test-log-all")]
                if let Some(f) = &mut self.frames {
                    f.record("in", &bytes);
                }
                self.relay.on_binary(now, conn, &bytes)
            }
            Event::Closed(conn) => {
                self.conns.remove(&conn);
                self.relay.on_disconnect(now, conn)
            }
        };
        self.perform(now, outputs);
    }
}

/// Runs the loop until every sender of `rx` is gone. `start` is the zero of the relay clock.
pub async fn run<R: Entropy>(
    settings: &Settings,
    auth: Box<dyn Auth>,
    rng: R,
    mut rx: mpsc::Receiver<Event>,
) {
    let start = Instant::now();
    let now_ms = || u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let mut host = Host {
        relay: Relay::new(settings.core_config(), auth, rng),
        conns: HashMap::new(),
        #[cfg(feature = "test-log-all")]
        frames: FrameLog::open(settings.log.log_all_file.as_deref()),
    };
    loop {
        // The timer is derived from the core's own deadline after every batch of events.
        let wake = host
            .relay
            .next_deadline()
            .map(|d| start + Duration::from_millis(d));
        tokio::select! {
            ev = rx.recv() => {
                let Some(ev) = ev else { break };
                host.handle(now_ms(), ev);
                // Drain what is already queued so one deadline scan serves the whole batch.
                while let Ok(ev) = rx.try_recv() {
                    host.handle(now_ms(), ev);
                }
            }
            () = async {
                match wake {
                    Some(t) => tokio::time::sleep_until(t).await,
                    None => std::future::pending().await,
                }
            } => {
                let now = now_ms();
                let outputs = host.relay.tick(now);
                host.perform(now, outputs);
            }
        }
    }
}

/// Starts the host loop on its own thread. The thread ends when all `Event` senders are dropped.
///
/// # Panics
/// If the runtime cannot be built.
pub fn spawn<R: Entropy + Send + 'static>(
    settings: Settings,
    auth: impl FnOnce() -> Box<dyn Auth> + Send + 'static,
    rng: R,
    rx: mpsc::Receiver<Event>,
) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("relay-host".into())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .expect("runtime");
            rt.block_on(run(&settings, auth(), rng, rx));
        })
        .expect("spawn host thread")
}
