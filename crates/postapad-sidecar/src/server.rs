//! The serve loop: reader, single writer thread, worker threads and one output thread.
//!
//! Ordering (section 6) comes from one queue and one output stream, never from timing:
//! every request that touches vault state goes through the writer queue in arrival order, and a
//! request's `evt` frames are sent on the same channel just before its `res` frame.

use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use postapad_vault::watch::{Batch, Mode, WatchConfig, Watcher};
use serde_json::{Value, json};

use crate::engine::{CallCtx, CancelFlag, Engine, FrameSink, HelloInfo, Snapshot};
use crate::framing::{Frame, FrameReader};
use crate::log::{Level, Logger};
use crate::params::{HelloParams, Params};
use crate::protocol::{
    HelloResult, Limits, OutFrame, RequestFrame, ResFrame, SIDECAR_API, WatcherState, WireError,
    WireEvent, code, detail, parse_request, recover_id,
};

pub struct ServeConfig {
    /// Frame limit in bytes; `None` = the limit of the engine's `limits.maxFrameBytes`.
    pub max_frame: Option<usize>,
    pub log: Logger,
    /// The canonical vault folder to watch for changes made by other programs; `None` = no
    /// watching (the status stays as the engine reports it).
    pub watch: Option<PathBuf>,
    /// Batching limits of the watcher.
    pub watch_config: WatchConfig,
}

impl Default for ServeConfig {
    fn default() -> Self {
        Self {
            max_frame: None,
            log: Logger::silent(),
            watch: None,
            watch_config: WatchConfig::default(),
        }
    }
}

struct ChannelSink {
    tx: Sender<OutFrame>,
    broken: AtomicBool,
}

impl FrameSink for ChannelSink {
    fn send(&self, frame: OutFrame) {
        if self.tx.send(frame).is_err() {
            self.broken.store(true, Ordering::SeqCst);
        }
    }
}

#[derive(Default)]
struct State {
    cancels: HashMap<(u32, u64), CancelFlag>,
    inflight: HashMap<u32, usize>,
}

/// Bookkeeping shared by the reader, the writer and the workers.
#[derive(Default)]
struct Shared {
    state: Mutex<State>,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Reserves a slot for a request; false when the connection is at its in-flight limit.
    fn start(&self, conn: u32, id: u64, flag: Option<&CancelFlag>, max: usize) -> bool {
        let mut st = self.lock();
        let n = st.inflight.entry(conn).or_insert(0);
        if *n >= max {
            return false;
        }
        *n += 1;
        if let Some(f) = flag {
            st.cancels.insert((conn, id), f.clone());
        }
        true
    }

    fn finish(&self, conn: u32, id: u64) {
        let mut st = self.lock();
        st.cancels.remove(&(conn, id));
        if let Some(n) = st.inflight.get_mut(&conn) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                st.inflight.remove(&conn);
            }
        }
    }

    fn cancel(&self, conn: u32, id: u64) {
        if let Some(f) = self.lock().cancels.get(&(conn, id)) {
            f.cancel();
        }
    }

    fn cancel_all(&self) {
        for f in self.lock().cancels.values() {
            f.cancel();
        }
    }
}

struct Job {
    id: u64,
    conn: u32,
    params: Params,
    cancel: CancelFlag,
}

/// What the writer thread runs, in the order it was queued.
enum Work {
    Request(Job),
    /// A batch of external changes to reconcile (queued by the watcher thread).
    Watch(Batch),
}

fn respond(sink: &dyn FrameSink, id: u64, conn: u32, result: Result<Value, WireError>) {
    sink.send(match result {
        Ok(v) => OutFrame::ok(id, conn, v),
        Err(e) => OutFrame::err(Some(id), Some(conn), e),
    });
}

/// Finishes one request: queued events, then the response.
fn complete(
    mut ctx: CallCtx,
    shared: &Shared,
    sink: &dyn FrameSink,
    id: u64,
    result: Result<Value, WireError>,
) {
    let conn = ctx.conn();
    ctx.flush();
    shared.finish(conn, id);
    respond(sink, id, conn, result);
}

fn writer_loop(
    mut engine: Box<dyn Engine>,
    jobs: &Receiver<Work>,
    shared: &Shared,
    sink: &Arc<dyn FrameSink>,
    ready: &AtomicBool,
) {
    for work in jobs {
        match work {
            Work::Request(job) => {
                let mut ctx = CallCtx::new(job.id, job.conn, job.cancel, Arc::clone(sink));
                let result = engine.call(&mut ctx, job.params);
                complete(ctx, shared, sink.as_ref(), job.id, result);
            }
            // Nothing is reported before the handshake; the first successful `$hello` queues
            // a full rescan that catches up with whatever changed in between.
            Work::Watch(batch) if ready.load(Ordering::SeqCst) => {
                let mut ctx = CallCtx::new(0, 0, CancelFlag::new(), Arc::clone(sink));
                engine.reconcile(&mut ctx, batch);
                ctx.flush();
            }
            Work::Watch(_) => {}
        }
    }
}

fn encode(frame: &OutFrame, max: usize) -> Option<Vec<u8>> {
    let mut bytes = serde_json::to_vec(frame).ok()?;
    if bytes.len() < max {
        bytes.push(b'\n');
        return Some(bytes);
    }
    let replacement = match frame {
        OutFrame::Res(ResFrame::Ok { id, conn, .. }) => OutFrame::err(
            Some(*id),
            Some(*conn),
            WireError::new(
                code::TOO_LARGE,
                "the response is larger than the frame limit",
            ),
        ),
        OutFrame::Res(ResFrame::Err { id, conn, .. }) => OutFrame::err(
            *id,
            *conn,
            WireError::new(
                code::TOO_LARGE,
                "the response is larger than the frame limit",
            ),
        ),
        OutFrame::Evt { cause, .. } => OutFrame::Evt {
            cause: *cause,
            event: WireEvent::Reset,
        },
        _ => return None,
    };
    let mut bytes = serde_json::to_vec(&replacement).ok()?;
    bytes.push(b'\n');
    Some(bytes)
}

fn output_loop<W: Write>(rx: &Receiver<OutFrame>, out: W, max: usize) -> io::Result<()> {
    let mut w = BufWriter::new(out);
    loop {
        let frame = match rx.try_recv() {
            Ok(f) => f,
            Err(TryRecvError::Empty) => {
                w.flush()?;
                match rx.recv() {
                    Ok(f) => f,
                    Err(_) => break,
                }
            }
            Err(TryRecvError::Disconnected) => break,
        };
        if let Some(bytes) = encode(&frame, max) {
            w.write_all(&bytes)?;
        }
    }
    w.flush()
}

struct Reader {
    sink: Arc<ChannelSink>,
    shared: Arc<Shared>,
    jobs: Sender<Work>,
    ready: Arc<AtomicBool>,
    watching: bool,
    snapshot: Arc<dyn Snapshot>,
    info: HelloInfo,
    limits: Limits,
    log: Logger,
    hello_done: bool,
    open: HashSet<u32>,
    ever_opened: HashSet<u32>,
    workers: Vec<JoinHandle<()>>,
}

impl Reader {
    fn reply(&self, id: u64, conn: u32, result: Result<Value, WireError>) {
        respond(self.sink.as_ref(), id, conn, result);
    }

    fn hello(&mut self, p: &HelloParams) -> Result<Value, WireError> {
        if self.hello_done {
            return Err(WireError::bad_params());
        }
        self.hello_done = true;
        let accepted = (p.accept.min..=p.accept.max).contains(&SIDECAR_API);
        self.log
            .log(Level::Info, "hello", &[("accepted", json!(accepted))]);
        let result = HelloResult {
            sidecar_api: SIDECAR_API,
            version: self.info.version.clone(),
            vault: self.info.vault.clone(),
            capabilities: self.info.capabilities.clone(),
            limits: self.limits.clone(),
        };
        serde_json::to_value(result).map_err(|_| WireError::internal())
    }

    fn handle(&mut self, req: RequestFrame) {
        let RequestFrame {
            id,
            conn,
            method,
            params,
        } = req;
        if method.starts_with('$') && conn != 0 {
            return self.reply(id, conn, Err(WireError::unknown_method()));
        }
        if !self.hello_done && method != "$hello" {
            return self.reply(
                id,
                conn,
                Err(WireError::new(
                    code::NOT_READY,
                    "the hello handshake is not done",
                )),
            );
        }
        let params = match Params::parse(&method, params, &self.limits) {
            Ok(p) => p,
            Err(e) => {
                self.log
                    .log(Level::Debug, "rejected params", &[("code", json!(e.code))]);
                return self.reply(id, conn, Err(e));
            }
        };
        match params {
            Params::Hello(p) => {
                let result = self.hello(&p);
                let ok = result.is_ok();
                self.reply(id, conn, result);
                if ok {
                    let (vault, watcher) = self.info.status;
                    self.sink.send(OutFrame::Status { vault, watcher });
                    self.ready.store(true, Ordering::SeqCst);
                    if self.watching {
                        let _ = self.jobs.send(Work::Watch(Batch::Poll));
                    }
                }
            }
            Params::Open(p) => {
                let result = if self.ever_opened.insert(p.conn) {
                    self.open.insert(p.conn);
                    Ok(Value::Null)
                } else {
                    Err(WireError::new(
                        code::ALREADY_EXISTS,
                        "the connection number was already used",
                    ))
                };
                self.reply(id, conn, result);
            }
            Params::Close(p) => {
                let result = if self.open.remove(&p.conn) {
                    Ok(Value::Null)
                } else {
                    Err(WireError::new(
                        code::NOT_FOUND,
                        "the connection is not open",
                    ))
                };
                self.reply(id, conn, result);
            }
            Params::Cancel(p) => {
                self.shared.cancel(p.conn, p.id);
                self.reply(id, conn, Ok(Value::Null));
            }
            Params::Ping(_) => self.reply(id, conn, Ok(Value::Null)),
            other => self.dispatch(id, conn, other),
        }
    }

    fn dispatch(&mut self, id: u64, conn: u32, params: Params) {
        if conn != 0 && !self.open.contains(&conn) {
            return self.reply(
                id,
                conn,
                Err(WireError::new(
                    code::UNAVAILABLE,
                    "the connection is not open",
                )),
            );
        }
        let cancel = CancelFlag::new();
        let flag = params.is_cancellable().then_some(&cancel);
        if !self
            .shared
            .start(conn, id, flag, self.limits.max_in_flight_per_conn)
        {
            let e = WireError::new(code::UNAVAILABLE, "too many requests in flight")
                .with_detail(detail::BUSY);
            return self.reply(id, conn, Err(e));
        }
        self.log.log(
            Level::Debug,
            "request",
            &[("method", json!(params.name())), ("conn", json!(conn))],
        );
        if params.runs_off_writer() {
            let sink: Arc<dyn FrameSink> = Arc::clone(&self.sink) as Arc<dyn FrameSink>;
            let snapshot = Arc::clone(&self.snapshot);
            let shared = Arc::clone(&self.shared);
            self.workers.retain(|h| !h.is_finished());
            self.workers.push(thread::spawn(move || {
                let mut ctx = CallCtx::new(id, conn, cancel, Arc::clone(&sink));
                let result = snapshot.call(&mut ctx, params);
                complete(ctx, &shared, sink.as_ref(), id, result);
            }));
        } else if self
            .jobs
            .send(Work::Request(Job {
                id,
                conn,
                params,
                cancel,
            }))
            .is_err()
        {
            self.shared.finish(conn, id);
            self.reply(id, conn, Err(WireError::internal()));
        }
    }

    /// Ends the reader, dropping its sink handle and returning what must still be joined.
    fn finish(self) -> (Sender<Work>, Vec<JoinHandle<()>>) {
        (self.jobs, self.workers)
    }

    fn reject(&self, id: Option<u64>, error: WireError) {
        self.log.log(
            Level::Warn,
            "rejected frame",
            &[("code", json!(error.code)), ("id", json!(id))],
        );
        self.sink.send(OutFrame::err(id, None, error));
    }
}

/// Serves requests from `input` until end of input, writing frames to `output`.
///
/// On end of input it cancels cancellable requests, finishes everything queued, writes the
/// responses, flushes and returns.
///
/// # Errors
/// Read or write errors of the streams, or a panicked internal thread.
pub fn serve<R, W>(input: R, output: W, engine: Box<dyn Engine>, cfg: ServeConfig) -> io::Result<()>
where
    R: BufRead,
    W: Write + Send + 'static,
{
    let ServeConfig {
        max_frame,
        log,
        watch,
        watch_config,
    } = cfg;
    let mut info = engine.hello_info();
    let max_frame = max_frame.unwrap_or(info.limits.max_frame_bytes);
    let mut limits = info.limits.clone();
    limits.max_frame_bytes = max_frame;
    info.limits = limits.clone();
    let snapshot = engine.snapshot();

    let (out_tx, out_rx) = mpsc::channel::<OutFrame>();
    let out_thread = thread::spawn(move || output_loop(&out_rx, output, max_frame));
    let sink = Arc::new(ChannelSink {
        tx: out_tx,
        broken: AtomicBool::new(false),
    });
    let shared = Arc::new(Shared::default());

    let (job_tx, job_rx) = mpsc::channel::<Work>();
    let ready = Arc::new(AtomicBool::new(false));
    let writer = {
        let shared = Arc::clone(&shared);
        let sink: Arc<dyn FrameSink> = Arc::clone(&sink) as Arc<dyn FrameSink>;
        let ready = Arc::clone(&ready);
        thread::spawn(move || writer_loop(engine, &job_rx, &shared, &sink, &ready))
    };
    // The watcher thread only queues batches on the writer's queue, so external changes are
    // applied between requests, in queue order.
    let watcher = watch.map(|root| {
        let tx = job_tx.clone();
        let w = Watcher::start(&root, watch_config, move |b| {
            let _ = tx.send(Work::Watch(b));
        });
        log.log(
            Level::Info,
            "watcher started",
            &[("native", json!(w.mode() == Mode::Native))],
        );
        w
    });
    info.status.1 = match &watcher {
        // No watcher: external changes are not detected, so say so (the client offers "Reload vault").
        None => WatcherState::Off,
        Some(w) if w.mode() == Mode::Native => WatcherState::Ok,
        Some(_) => WatcherState::Degraded,
    };

    let mut reader = Reader {
        sink: Arc::clone(&sink),
        shared: Arc::clone(&shared),
        jobs: job_tx,
        ready,
        watching: watcher.is_some(),
        snapshot,
        info,
        limits,
        log: log.clone(),
        hello_done: false,
        open: HashSet::new(),
        ever_opened: HashSet::new(),
        workers: Vec::new(),
    };

    let mut frames = FrameReader::new(input, max_frame);
    let mut read_error = None;
    while !sink.broken.load(Ordering::SeqCst) {
        match frames.next_frame() {
            Ok(Some(Frame::Line(line))) => match parse_request(&line) {
                Ok(req) => reader.handle(req),
                Err(rej) => reader.reject(rej.id, rej.error),
            },
            Ok(Some(Frame::Oversize { head })) => {
                let e = WireError::new(code::TOO_LARGE, "the frame is larger than the frame limit");
                reader.reject(recover_id(&head), e);
            }
            Ok(None) => break,
            Err(e) => {
                read_error = Some(e);
                break;
            }
        }
    }

    // Shutdown: cancellable work answers `cancelled`, everything queued still runs and answers.
    log.log(Level::Info, "shutting down", &[]);
    shared.cancel_all();
    let (jobs, workers) = reader.finish();
    drop(jobs);
    // Stops the watcher thread, which holds the last other sender of the writer's queue.
    drop(watcher);
    let mut panicked = writer.join().is_err();
    for w in workers {
        panicked |= w.join().is_err();
    }
    drop(sink);
    let written = out_thread
        .join()
        .map_err(|_| io::Error::other("output thread panicked"))?;
    if panicked {
        return Err(io::Error::other("a sidecar thread panicked"));
    }
    written?;
    read_error.map_or(Ok(()), Err)
}
