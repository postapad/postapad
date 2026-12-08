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

/// Extra host methods served next to the vault: the desktop's embedded server (`$serve`).
///
/// The program that embeds the serve loop supplies it; this crate never opens a network socket.
pub trait HostExtension: Send + Sync {
    /// Runs one `$serve` request. Called on its own thread (never the reader or the writer), so it
    /// may wait for calls it makes through its [`WriterHandle`].
    ///
    /// # Errors
    /// Any wire error; `bad-params` for params it does not accept.
    fn call(&self, params: Value) -> Result<Value, WireError>;
    /// The storage events of the host's own connections and of the watcher, in the order they were
    /// written, each with its cause. Events of [`WriterHandle`] calls are not repeated here (the
    /// caller got them with its result). Called on the writer thread: must not block on it.
    fn events(&self, events: &[(u32, WireEvent)]);
    /// End of input: stop everything that uses the writer handle and write what is pending through
    /// it. The writer still runs until this returns; afterwards its calls fail with `unavailable`.
    fn shutdown(&self);
}

/// Builds the extension once the writer runs: the handle runs storage calls on the writer thread,
/// the info is the vault's `$hello` information.
pub type ExtensionFactory =
    Box<dyn FnOnce(WriterHandle, &HelloInfo) -> Arc<dyn HostExtension> + Send>;

/// The cause of storage events of [`WriterHandle`] calls on the output stream: a connection number
/// the host never assigns (it counts up from 1), so every window sees them as external changes.
pub const DIRECT_CONN: u32 = crate::protocol::MAX_CONN;

/// The result of one [`WriterHandle`] call and the storage events it caused (cause `0` for a change
/// it only noticed, else the `conn` the caller gave).
pub type DirectResult = (Result<Value, WireError>, Vec<(u32, WireEvent)>);

/// Runs storage calls on the serve loop's writer thread, in queue order with the host's own
/// requests and the watcher, so the vault keeps one writer. Their events also go to the output
/// stream with cause [`DIRECT_CONN`]; progress frames are dropped.
#[derive(Clone)]
pub struct WriterHandle {
    jobs: Sender<Work>,
}

impl WriterHandle {
    /// Runs `params` as connection `conn` (only used for the causes in the result). Blocks until
    /// the writer ran it; `unavailable` once the serve loop is shutting down.
    pub fn call(&self, conn: u32, params: Params) -> DirectResult {
        let (tx, rx) = mpsc::channel();
        let gone = || {
            (
                Err(WireError::new(
                    code::UNAVAILABLE,
                    "the storage engine is stopping",
                )),
                Vec::new(),
            )
        };
        if self.jobs.send(Work::Direct { params, reply: tx }).is_err() {
            return gone();
        }
        match rx.recv() {
            Ok((result, events)) => {
                let events = events
                    .into_iter()
                    .map(|(cause, e)| (if cause == DIRECT_CONN { conn } else { cause }, e))
                    .collect();
                (result, events)
            }
            Err(_) => gone(),
        }
    }
}

pub struct ServeConfig {
    /// Frame limit in bytes; `None` = the limit of the engine's `limits.maxFrameBytes`.
    pub max_frame: Option<usize>,
    pub log: Logger,
    /// The canonical vault folder to watch for changes made by other programs; `None` = no
    /// watching (the status stays as the engine reports it).
    pub watch: Option<PathBuf>,
    /// Batching limits of the watcher.
    pub watch_config: WatchConfig,
    /// `$serve` and what it needs; `None` answers `$serve` with `unsupported`.
    pub extension: Option<ExtensionFactory>,
}

impl Default for ServeConfig {
    fn default() -> Self {
        Self {
            max_frame: None,
            log: Logger::silent(),
            watch: None,
            watch_config: WatchConfig::default(),
            extension: None,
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
    /// A [`WriterHandle`] call.
    Direct {
        params: Params,
        reply: Sender<DirectResult>,
    },
    /// End of the queue: everything queued before it has run.
    Close,
}

/// Passes frames on and keeps a copy of the storage events.
struct Tee {
    inner: Arc<dyn FrameSink>,
    /// Pass only `evt` frames on (direct calls: their progress means nothing to the host).
    events_only: bool,
    seen: Mutex<Vec<(u32, WireEvent)>>,
}

impl Tee {
    fn new(inner: &Arc<dyn FrameSink>, events_only: bool) -> Arc<Tee> {
        Arc::new(Tee {
            inner: Arc::clone(inner),
            events_only,
            seen: Mutex::new(Vec::new()),
        })
    }

    fn take(&self) -> Vec<(u32, WireEvent)> {
        std::mem::take(
            &mut *self
                .seen
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
    }
}

impl FrameSink for Tee {
    fn send(&self, frame: OutFrame) {
        if let OutFrame::Evt { cause, event } = &frame {
            self.seen
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push((*cause, event.clone()));
        } else if self.events_only {
            return;
        }
        self.inner.send(frame);
    }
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
    observer: &Mutex<Option<Arc<dyn HostExtension>>>,
) {
    let observer = || {
        observer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    };
    for work in jobs {
        match work {
            Work::Request(job) => {
                let tee = Tee::new(sink, false);
                let mut ctx =
                    CallCtx::new(job.id, job.conn, job.cancel, Arc::clone(&tee) as Arc<_>);
                let result = engine.call(&mut ctx, job.params);
                complete(ctx, shared, sink.as_ref(), job.id, result);
                notify(observer(), &tee);
            }
            // Nothing is reported before the handshake; the first successful `$hello` queues
            // a full rescan that catches up with whatever changed in between.
            Work::Watch(batch) if ready.load(Ordering::SeqCst) => {
                let tee = Tee::new(sink, false);
                let mut ctx = CallCtx::new(0, 0, CancelFlag::new(), Arc::clone(&tee) as Arc<_>);
                engine.reconcile(&mut ctx, batch);
                ctx.flush();
                notify(observer(), &tee);
            }
            Work::Watch(_) => {}
            Work::Direct { params, reply } => {
                let tee = Tee::new(sink, true);
                let mut ctx = CallCtx::new(
                    0,
                    DIRECT_CONN,
                    CancelFlag::new(),
                    Arc::clone(&tee) as Arc<_>,
                );
                let result = engine.call(&mut ctx, params);
                ctx.flush();
                // A caller that gave up is no reason to stop.
                let _ = reply.send((result, tee.take()));
            }
            Work::Close => break,
        }
    }
}

/// Hands the events a request or the watcher wrote to the extension.
fn notify(observer: Option<Arc<dyn HostExtension>>, tee: &Tee) {
    if let Some(ext) = observer {
        let events = tee.take();
        if !events.is_empty() {
            ext.events(&events);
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

/// What the reader leaves behind: the writer's queue, the threads to join and the extension.
type Finished = (
    Sender<Work>,
    Vec<JoinHandle<()>>,
    Option<Arc<dyn HostExtension>>,
);

struct Reader {
    extension: Option<Arc<dyn HostExtension>>,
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
            Params::Serve(p) => self.serve_ext(id, p),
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

    /// `$serve` runs on its own thread: it may wait for the writer, and the reader goes on.
    fn serve_ext(&mut self, id: u64, params: Value) {
        let Some(ext) = self.extension.clone() else {
            return self.reply(
                id,
                0,
                Err(WireError::new(
                    code::UNSUPPORTED,
                    "this build does not include remote access",
                )),
            );
        };
        self.log
            .log(Level::Debug, "request", &[("method", json!("$serve"))]);
        let sink: Arc<dyn FrameSink> = Arc::clone(&self.sink) as Arc<dyn FrameSink>;
        self.workers.retain(|h| !h.is_finished());
        self.workers.push(thread::spawn(move || {
            respond(sink.as_ref(), id, 0, ext.call(params));
        }));
    }

    /// Ends the reader, dropping its sink handle and returning what must still be joined.
    fn finish(self) -> Finished {
        (self.jobs, self.workers, self.extension)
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
        extension,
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
    let observer: Arc<Mutex<Option<Arc<dyn HostExtension>>>> = Arc::new(Mutex::new(None));
    let writer = {
        let shared = Arc::clone(&shared);
        let sink: Arc<dyn FrameSink> = Arc::clone(&sink) as Arc<dyn FrameSink>;
        let ready = Arc::clone(&ready);
        let observer = Arc::clone(&observer);
        thread::spawn(move || writer_loop(engine, &job_rx, &shared, &sink, &ready, &observer))
    };
    let extension = extension.map(|make| {
        let ext = make(
            WriterHandle {
                jobs: job_tx.clone(),
            },
            &info,
        );
        *observer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::clone(&ext));
        ext
    });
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
        extension,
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
    let (jobs, workers, extension) = reader.finish();
    // The extension stops first, while the writer still runs its last writes; then the writer
    // finishes what is queued and ends (a handle the extension kept no longer holds it open).
    if let Some(ext) = extension {
        ext.shutdown();
        *observer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }
    let _ = jobs.send(Work::Close);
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
