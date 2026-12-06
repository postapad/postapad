//! File watching for a folder vault.
//!
//! The OS watcher only reports *paths*. A batcher collects them until the folder has been quiet
//! for a short while and hands one [`Batch`] to the caller, who queues it on the single writer;
//! the writer then compares the files with its cache (`Vault::reconcile`). The timer decides when
//! a batch is cut, never in which order things are written (the writer's queue does that), and
//! the result of a reconciliation does not depend on the order the OS reported the changes in.
//!
//! The OS can lose changes without saying so (on Windows a burst that overflows the change
//! buffer reports nothing at all). So the batcher never trusts the reported paths to be complete.
//! The full rescan walks the whole tree on the single writer, which is slow on network drives, so
//! the check is split: this thread keeps a rolling stat snapshot of the tree and, at a fixed
//! deadline, compares it with a fresh walk. Paths named in batches since the snapshot are ignored
//! in the comparison (the writer reconciles those); any other difference is a change nobody
//! reported, and the writer is asked for a full rescan. Only then is the snapshot replaced. The
//! deadline is at most `safety` after the last comparison (`verify` after a batch) and events
//! never move it later, so a change the OS lost is found in bounded time however busy the folder
//! is, whatever the OS did.
//!
//! Own writes need no special handling: the cache already holds the new hash when the watcher
//! reports them, so the comparison finds no difference and no event is emitted.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher as _};

/// What the watcher hands over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Batch {
    /// Vault-relative, `/`-separated paths that changed. Reconcile exactly these.
    Paths(Vec<String>),
    /// The OS watcher overflowed, or too many paths changed: rescan everything, then `reset`.
    Overflow,
    /// The OS watcher failed and polling took over: rescan everything, report `degraded`.
    Degraded,
    /// A polling tick: rescan everything quietly (only while the OS watcher is not working).
    Poll,
}

/// How the changes are detected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// The OS watcher is running.
    Native,
    /// The OS watcher could not start; a periodic scan replaces it.
    Polling,
}

/// Timing and size limits of the batcher.
#[derive(Debug, Clone, Copy)]
pub struct WatchConfig {
    /// A batch is cut after this long without a new path.
    pub quiet: Duration,
    /// A batch is cut at the latest this long after its first path, even in a constant stream.
    pub max_wait: Duration,
    /// Polling period while the OS watcher is not working.
    pub poll: Duration,
    /// This long after the first batch since the last comparison (longer when the stat walk is
    /// slow), the tree is compared with the rolling snapshot; a difference no batch accounted for
    /// requests a quiet rescan. This catches changes the OS lost during a burst.
    pub verify: Duration,
    /// The longest time between two comparisons while the OS watcher works, whatever happens.
    pub safety: Duration,
    /// More changed paths than this in one batch become [`Batch::Overflow`].
    pub max_paths: usize,
}

impl Default for WatchConfig {
    fn default() -> Self {
        Self {
            quiet: Duration::from_millis(100),
            max_wait: Duration::from_secs(2),
            poll: Duration::from_secs(5),
            verify: Duration::from_secs(1),
            safety: Duration::from_secs(30),
            max_paths: 500,
        }
    }
}

fn is_md(name: &str) -> bool {
    name.len() > 3
        && name.is_char_boundary(name.len() - 3)
        && name[name.len() - 3..].eq_ignore_ascii_case(".md")
}

/// Normalizes a vault-relative path the watcher (or a caller) names, or `None` when it is not
/// something that can hold a note: empty, absolute, containing `..`, `.`, `\`, `:` or a control
/// character, inside a hidden folder (such as `.postapad`) or the top-level `attachments`
/// folder, or a hidden file that is not a note.
#[must_use]
pub fn watched_path(path: &str) -> Option<String> {
    let segs: Vec<&str> = path.split('/').collect();
    let last = segs.len() - 1;
    for (i, s) in segs.iter().enumerate() {
        if s.is_empty()
            || *s == "."
            || *s == ".."
            || s.chars().any(|c| c == '\\' || c == ':' || c.is_control())
        {
            return None;
        }
        if s.starts_with('.') && !(i == last && is_md(s)) {
            return None;
        }
    }
    if segs[0].eq_ignore_ascii_case("attachments") {
        return None;
    }
    Some(segs.join("/"))
}

/// Maps an absolute path reported by the OS to a watched vault-relative path; anything outside
/// the vault root is ignored.
fn relative(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let mut parts: Vec<&str> = Vec::new();
    for c in rel.components() {
        match c {
            Component::Normal(s) => parts.push(s.to_str()?),
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    watched_path(&parts.join("/"))
}

/// What the OS callback sends to the batcher thread.
enum Raw {
    Paths(Vec<std::path::PathBuf>),
    Overflow,
    Failed,
}

/// Collects paths into batches. Pure state: the thread decides when to call [`Batcher::take`].
#[derive(Default)]
struct Batcher {
    paths: BTreeSet<String>,
    overflow: bool,
    degraded: bool,
}

impl Batcher {
    fn push(&mut self, root: &Path, raw: Raw, max_paths: usize) {
        match raw {
            Raw::Paths(list) => {
                for p in &list {
                    if let Some(rel) = relative(root, p) {
                        self.paths.insert(rel);
                    }
                }
                if self.paths.len() > max_paths {
                    self.overflow = true;
                    self.paths.clear();
                }
            }
            Raw::Overflow => {
                self.overflow = true;
                self.paths.clear();
            }
            Raw::Failed => {
                self.degraded = true;
                self.paths.clear();
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.paths.is_empty() && !self.overflow && !self.degraded
    }

    fn take(&mut self) -> Option<Batch> {
        let b = if self.degraded {
            Batch::Degraded
        } else if self.overflow {
            Batch::Overflow
        } else if self.paths.is_empty() {
            return None;
        } else {
            Batch::Paths(std::mem::take(&mut self.paths).into_iter().collect())
        };
        *self = Batcher::default();
        Some(b)
    }
}

/// A running watcher. Dropping it stops the OS watcher and the batcher thread.
pub struct Watcher {
    mode: Mode,
    native: Option<RecommendedWatcher>,
    keep: Option<Sender<Raw>>,
    thread: Option<JoinHandle<()>>,
}

impl Watcher {
    /// Starts watching `root` (an absolute, canonical folder). `emit` is called from the
    /// batcher thread with each batch; it should only queue the batch for the writer.
    ///
    /// When the OS watcher cannot start, the result is in [`Mode::Polling`] and `emit` receives
    /// [`Batch::Poll`] every `cfg.poll`.
    pub fn start<F>(root: &Path, cfg: WatchConfig, emit: F) -> Watcher
    where
        F: FnMut(Batch) + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<Raw>();
        let cb_tx = tx.clone();
        let native = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| {
                let raw = match res {
                    Ok(e) if e.need_rescan() => Raw::Overflow,
                    Ok(e) if matches!(e.kind, EventKind::Access(_)) => return,
                    Ok(e) => Raw::Paths(e.paths),
                    Err(_) => Raw::Failed,
                };
                let _ = cb_tx.send(raw);
            },
            Config::default(),
        )
        .ok()
        .and_then(|mut w| w.watch(root, RecursiveMode::Recursive).ok().map(|()| w));
        let mode = if native.is_some() {
            Mode::Native
        } else {
            Mode::Polling
        };
        let root = root.to_path_buf();
        let thread = thread::spawn(move || run(&root, cfg, mode, &rx, emit));
        Watcher {
            mode,
            native,
            keep: Some(tx),
            thread: Some(thread),
        }
    }

    #[must_use]
    pub fn mode(&self) -> Mode {
        self.mode
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.native.take();
        self.keep.take();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Size and modification time of every entry the vault scan can see (folders, `.md` files, trash
/// notes, `labels.json`), by vault-relative path. Hidden folders such as `.git` and `.obsidian`
/// and the top-level `attachments` folder are not entered, exactly like the scan. Internal
/// bookkeeping under `.postapad` (index, locks, revisions, temp files) is left out: it changes
/// with our own saves and never decides what the note list shows.
type Stat = BTreeMap<String, (u64, Option<SystemTime>)>;

fn probe(root: &Path) -> Stat {
    fn walk(dir: &Path, rel: &str, out: &mut Stat) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for item in rd.flatten() {
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            let path = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let Ok(meta) = item.metadata() else { continue };
            if rel == ".postapad" {
                if name == "trash" {
                    walk(&item.path(), &path, out);
                } else if name == "labels.json" {
                    out.insert(path, (meta.len(), meta.modified().ok()));
                }
                continue;
            }
            if rel == ".postapad/trash" && name != "notes" {
                continue;
            }
            if rel.is_empty() && name == ".postapad" {
                walk(&item.path(), &path, out);
            } else if meta.is_dir() {
                if rel != ".postapad/trash" && crate::scan::is_skipped_dir(rel.is_empty(), &name) {
                    continue;
                }
                out.insert(path.clone(), (0, meta.modified().ok()));
                walk(&item.path(), &path, out);
            } else if is_md(&name) {
                out.insert(path, (meta.len(), meta.modified().ok()));
            }
        }
    }
    let mut out = Stat::new();
    walk(root, "", &mut out);
    out
}

/// True when `k` is one of the `reported` paths, below one, or a folder holding one (its time
/// changes with the reported change).
fn covered(k: &str, reported: &BTreeSet<String>) -> bool {
    reported.iter().any(|r| {
        r == k
            || (k.starts_with(r.as_str()) && k.as_bytes().get(r.len()) == Some(&b'/'))
            || (r.starts_with(k) && r.as_bytes().get(k.len()) == Some(&b'/'))
    })
}

/// Whether `fresh` differs from `known` anywhere the batches since `known` did not account for.
fn unreported_difference(known: &Stat, fresh: &Stat, reported: &BTreeSet<String>) -> bool {
    known
        .keys()
        .chain(fresh.keys())
        .any(|k| known.get(k) != fresh.get(k) && !covered(k, reported))
}

/// The rolling stat snapshot and the single deadline of the next check (a walk on this thread,
/// never on the writer).
struct Check {
    /// The tree as of the last completed comparison (`None` while polling).
    known: Option<Stat>,
    /// Paths reported in batches since `known` was taken.
    reported: BTreeSet<String>,
    /// A whole-tree batch was handed over since: the writer rescans everything anyway.
    all: bool,
    /// When the next comparison is due. Events never move it later.
    at: Instant,
    /// `at` was already pulled in by a batch since the last comparison.
    quick: bool,
    /// How long the last stat walk took: a slow drive is checked less eagerly.
    walk_took: Duration,
}

impl Check {
    fn new(root: &Path, cfg: &WatchConfig, mode: Mode) -> Check {
        let started = Instant::now();
        let known = (mode == Mode::Native).then(|| probe(root));
        let walk_took = started.elapsed();
        let mut c = Check {
            known,
            reported: BTreeSet::new(),
            all: false,
            at: Instant::now(),
            quick: false,
            walk_took,
        };
        c.schedule_idle(cfg, mode);
        c
    }

    fn schedule_idle(&mut self, cfg: &WatchConfig, mode: Mode) {
        let after = if mode == Mode::Polling {
            cfg.poll
        } else {
            cfg.safety.max(self.walk_took * 20)
        };
        self.at = Instant::now() + after;
        self.quick = false;
    }

    /// A batch was handed over: remember what it named and make sure a check is due soon.
    fn batch_emitted(&mut self, batch: &Batch, cfg: &WatchConfig, mode: Mode) {
        if mode == Mode::Polling {
            return;
        }
        match batch {
            Batch::Paths(p) => self.reported.extend(p.iter().cloned()),
            Batch::Overflow | Batch::Degraded => self.all = true,
            Batch::Poll => {}
        }
        if !self.quick {
            self.quick = true;
            let soon = Instant::now() + cfg.verify.max(self.walk_took * 4);
            self.at = self.at.min(soon);
        }
    }

    /// The deadline passed: compare a fresh walk with the snapshot, then replace the snapshot.
    /// A difference nobody reported asks the writer for a full rescan.
    fn run_due<F: FnMut(Batch)>(
        &mut self,
        root: &Path,
        cfg: &WatchConfig,
        mode: Mode,
        emit: &mut F,
    ) {
        if mode == Mode::Polling {
            self.known = None;
            emit(Batch::Poll);
            self.schedule_idle(cfg, mode);
            return;
        }
        let started = Instant::now();
        let fresh = probe(root);
        self.walk_took = started.elapsed();
        let differs = match &self.known {
            Some(known) if !self.all => unreported_difference(known, &fresh, &self.reported),
            // No snapshot yet: nothing to compare with.
            _ => false,
        };
        self.known = Some(fresh);
        self.reported.clear();
        self.all = false;
        self.schedule_idle(cfg, mode);
        if differs {
            emit(Batch::Poll);
        }
    }
}

fn run<F: FnMut(Batch)>(
    root: &Path,
    cfg: WatchConfig,
    mut mode: Mode,
    rx: &mpsc::Receiver<Raw>,
    mut emit: F,
) {
    let mut b = Batcher::default();
    let mut first: Option<Instant> = None;
    let mut last_event = Instant::now();
    let mut check = Check::new(root, &cfg, mode);
    // The open scan ran before this snapshot, so a change in between is in neither. One rescan
    // queued after the snapshot closes that gap: it sees everything up to now, and the first
    // comparison sees everything after.
    if mode == Mode::Native {
        emit(Batch::Poll);
    }
    loop {
        if Instant::now() >= check.at {
            check.run_due(root, &cfg, mode, &mut emit);
        }
        let until_check = check.at.saturating_duration_since(Instant::now());
        let wait = if b.is_empty() {
            until_check
        } else {
            let left = cfg
                .max_wait
                .saturating_sub(first.map_or(Duration::ZERO, |t| t.elapsed()));
            cfg.quiet.min(left).min(until_check)
        };
        match rx.recv_timeout(wait) {
            Ok(raw) => {
                if matches!(raw, Raw::Failed) {
                    mode = Mode::Polling;
                    check.known = None;
                    check.schedule_idle(&cfg, mode);
                }
                b.push(root, raw, cfg.max_paths);
                last_event = Instant::now();
                if first.is_none() && !b.is_empty() {
                    first = Some(Instant::now());
                }
                let cut = first.is_some_and(|t| t.elapsed() >= cfg.max_wait);
                if cut && let Some(batch) = b.take() {
                    first = None;
                    check.batch_emitted(&batch, &cfg, mode);
                    emit(batch);
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                // A batch is cut only after a quiet spell; a due check is handled at the top.
                if !b.is_empty()
                    && last_event.elapsed() >= cfg.quiet
                    && let Some(batch) = b.take()
                {
                    first = None;
                    check.batch_emitted(&batch, &cfg, mode);
                    emit(batch);
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

#[cfg(test)]
mod unit {
    use super::*;
    use std::path::PathBuf;

    fn root() -> PathBuf {
        std::env::temp_dir().join("vault-root")
    }

    fn real_root(tag: &str) -> PathBuf {
        let p =
            std::env::temp_dir().join(format!("postapad-watch-unit-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn spawn_run(
        r: &Path,
        cfg: WatchConfig,
    ) -> (Sender<Raw>, mpsc::Receiver<Batch>, JoinHandle<()>) {
        let (tx, rx) = mpsc::channel::<Raw>();
        let (out_tx, out_rx) = mpsc::channel::<Batch>();
        let r2 = r.to_path_buf();
        let t = thread::spawn(move || {
            run(&r2, cfg, Mode::Native, &rx, move |b| {
                let _ = out_tx.send(b);
            });
        });
        (tx, out_rx, t)
    }

    /// Consumes the rescan the watcher requests right after its first snapshot.
    fn start_poll(out_rx: &mpsc::Receiver<Batch>) {
        assert_eq!(
            out_rx.recv_timeout(Duration::from_secs(10)).unwrap(),
            Batch::Poll
        );
    }

    /// A file written after the open scan and before the watcher starts is covered by the
    /// rescan queued at start, with no other event.
    #[test]
    fn the_watcher_requests_a_rescan_when_it_starts() {
        let r = real_root("start");
        std::fs::write(r.join("between.md"), "x").unwrap();
        let (tx, out_rx, t) = spawn_run(&r, WatchConfig::default());
        start_poll(&out_rx);
        assert!(out_rx.recv_timeout(Duration::from_millis(300)).is_err());
        drop(tx);
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&r);
    }

    /// The OS dropped events (nothing was reported for them): the check after the batch finds the
    /// difference on this thread and asks the writer for a full rescan within a bounded time.
    #[test]
    fn a_change_the_os_never_reported_requests_a_rescan() {
        let r = real_root("lost");
        let cfg = WatchConfig {
            quiet: Duration::from_millis(20),
            verify: Duration::from_millis(600),
            safety: Duration::from_secs(60),
            ..WatchConfig::default()
        };
        let (tx, out_rx, t) = spawn_run(&r, cfg);
        start_poll(&out_rx);
        tx.send(Raw::Paths(vec![r.join("only-one-reported.md")]))
            .unwrap();
        let wait = Duration::from_secs(10);
        assert_eq!(
            out_rx.recv_timeout(wait).unwrap(),
            Batch::Paths(vec!["only-one-reported.md".into()])
        );
        // Written after the snapshot, never reported.
        thread::sleep(Duration::from_millis(150));
        std::fs::write(r.join("lost.md"), "x").unwrap();
        assert_eq!(out_rx.recv_timeout(wait).unwrap(), Batch::Poll);
        drop(tx);
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&r);
    }

    /// Nothing changed behind the watcher's back: the writer is not asked to walk the tree.
    #[test]
    fn a_batch_with_no_lost_change_costs_the_writer_no_rescan() {
        let r = real_root("quiet");
        std::fs::write(r.join("a.md"), "x").unwrap();
        let cfg = WatchConfig {
            quiet: Duration::from_millis(20),
            verify: Duration::from_millis(50),
            safety: Duration::from_secs(60),
            ..WatchConfig::default()
        };
        let (tx, out_rx, t) = spawn_run(&r, cfg);
        start_poll(&out_rx);
        tx.send(Raw::Paths(vec![r.join("a.md")])).unwrap();
        assert!(matches!(
            out_rx.recv_timeout(Duration::from_secs(10)).unwrap(),
            Batch::Paths(_)
        ));
        assert!(out_rx.recv_timeout(Duration::from_millis(500)).is_err());
        drop(tx);
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn the_snapshot_skips_internal_bookkeeping() {
        let r = real_root("probe");
        std::fs::create_dir_all(r.join(".postapad/revisions")).unwrap();
        std::fs::create_dir_all(r.join(".postapad/trash/notes/X")).unwrap();
        std::fs::write(r.join(".postapad/index.json"), "x").unwrap();
        std::fs::write(r.join(".postapad/labels.json"), "x").unwrap();
        std::fs::write(r.join(".postapad/trash/notes/X/n.md"), "x").unwrap();
        std::fs::create_dir(r.join("g")).unwrap();
        std::fs::write(r.join("g/n.md"), "x").unwrap();
        let keys: Vec<String> = probe(&r).into_keys().collect();
        assert_eq!(
            keys,
            [
                ".postapad/labels.json",
                ".postapad/trash/notes",
                ".postapad/trash/notes/X",
                ".postapad/trash/notes/X/n.md",
                "g",
                "g/n.md"
            ]
        );
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn an_idle_native_watcher_rescans_now_and_then() {
        let r = real_root("idle");
        let cfg = WatchConfig {
            safety: Duration::from_millis(100),
            ..WatchConfig::default()
        };
        let (tx, out_rx, t) = spawn_run(&r, cfg);
        start_poll(&out_rx);
        // Nothing changed: no rescan is requested.
        assert!(out_rx.recv_timeout(Duration::from_millis(500)).is_err());
        std::fs::write(r.join("lost.md"), "x").unwrap();
        assert_eq!(
            out_rx.recv_timeout(Duration::from_secs(10)).unwrap(),
            Batch::Poll
        );
        drop(tx);
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&r);
    }

    /// A change lost before the first batch is found even though batches keep arriving every
    /// 200 ms: events neither hide it nor postpone the check.
    #[test]
    fn a_lost_change_is_found_while_events_keep_arriving() {
        let r = real_root("busy");
        let cfg = WatchConfig {
            quiet: Duration::from_millis(20),
            verify: Duration::from_millis(500),
            safety: Duration::from_secs(60),
            ..WatchConfig::default()
        };
        let (tx, out_rx, t) = spawn_run(&r, cfg);
        start_poll(&out_rx);
        // Lost: no report ever names it, and it predates every batch.
        std::fs::write(r.join("lost.md"), "x").unwrap();
        let started = Instant::now();
        let mut found = false;
        while started.elapsed() < Duration::from_secs(10) && !found {
            tx.send(Raw::Paths(vec![r.join("typing.md")])).unwrap();
            thread::sleep(Duration::from_millis(200));
            while let Ok(b) = out_rx.try_recv() {
                found |= b == Batch::Poll;
            }
        }
        assert!(found, "the lost change was not found");
        assert!(started.elapsed() < Duration::from_secs(5));
        drop(tx);
        t.join().unwrap();
        let _ = std::fs::remove_dir_all(&r);
    }

    /// The snapshot is replaced only after a comparison: a change that was reported (and so is
    /// ignored in the comparison) does not hide a second one that was not.
    #[test]
    fn the_snapshot_is_compared_before_it_is_replaced() {
        let r = real_root("rolling");
        let reported: BTreeSet<String> = ["a.md".to_string()].into();
        let known = probe(&r);
        std::fs::write(r.join("a.md"), "x").unwrap();
        let after_a = probe(&r);
        assert!(!unreported_difference(&known, &after_a, &reported));
        std::fs::write(r.join("b.md"), "x").unwrap();
        let after_b = probe(&r);
        // Compared against the old snapshot, the unreported file shows.
        assert!(unreported_difference(&known, &after_b, &reported));
        // Replacing the snapshot without comparing would have hidden it.
        assert!(!unreported_difference(&after_b, &after_b, &reported));
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn reported_folders_cover_their_children_and_parents() {
        let reported: BTreeSet<String> = ["g".to_string(), "h/n.md".to_string()].into();
        assert!(covered("g", &reported));
        assert!(covered("g/x.md", &reported));
        assert!(covered("h", &reported));
        assert!(!covered("gg/x.md", &reported));
        assert!(!covered("h/m.md", &reported));
    }

    #[test]
    fn the_snapshot_does_not_walk_ignored_folders() {
        let r = real_root("ignored");
        for d in [".git", ".obsidian", "attachments", "g/.hidden"] {
            std::fs::create_dir_all(r.join(d)).unwrap();
            std::fs::write(r.join(d).join("n.md"), "x").unwrap();
        }
        std::fs::write(r.join("g/n.md"), "x").unwrap();
        std::fs::write(r.join("g/pic.png"), "x").unwrap();
        let keys: Vec<String> = probe(&r).into_keys().collect();
        assert_eq!(keys, ["g", "g/n.md"]);
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn watched_paths_are_confined_and_filtered() {
        assert_eq!(watched_path("a/b.md").as_deref(), Some("a/b.md"));
        assert_eq!(
            watched_path("한글/메모.md").as_deref(),
            Some("한글/메모.md")
        );
        assert_eq!(watched_path(".hidden.md").as_deref(), Some(".hidden.md"));
        for bad in [
            "",
            "/abs.md",
            "../x.md",
            "a/../x.md",
            "a//b.md",
            "./a.md",
            "a\\b.md",
            "C:/x.md",
            ".postapad/labels.json",
            ".postapad/clock.0123abcd.tmp",
            ".postapad/trash/notes/X/a.md",
            ".git/config",
            "a/.cache/b.md",
            ".hidden",
            "attachments/img.png",
            "Attachments/img.png",
        ] {
            assert_eq!(watched_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn paths_outside_the_vault_are_ignored() {
        let r = root();
        let mut b = Batcher::default();
        b.push(
            &r,
            Raw::Paths(vec![
                r.join("a.md"),
                r.parent().unwrap().join("other.md"),
                r.join("..").join("escape.md"),
                r.clone(),
                r.join(".postapad").join("tmp").join("x"),
            ]),
            500,
        );
        assert_eq!(b.take(), Some(Batch::Paths(vec!["a.md".into()])));
        assert!(b.is_empty());
    }

    #[test]
    fn a_burst_becomes_one_sorted_deduplicated_batch() {
        let r = root();
        let mut b = Batcher::default();
        for _ in 0..50 {
            b.push(&r, Raw::Paths(vec![r.join("b.md"), r.join("a.md")]), 500);
        }
        b.push(&r, Raw::Paths(vec![r.join("한글").join("메모.md")]), 500);
        assert_eq!(
            b.take(),
            Some(Batch::Paths(vec![
                "a.md".into(),
                "b.md".into(),
                "한글/메모.md".into()
            ]))
        );
        assert_eq!(b.take(), None);
    }

    #[test]
    fn too_many_paths_or_an_overflow_becomes_one_overflow() {
        let r = root();
        let mut b = Batcher::default();
        let many: Vec<PathBuf> = (0..11).map(|i| r.join(format!("n{i}.md"))).collect();
        b.push(&r, Raw::Paths(many), 10);
        assert_eq!(b.take(), Some(Batch::Overflow));
        b.push(&r, Raw::Overflow, 10);
        b.push(&r, Raw::Paths(vec![r.join("a.md")]), 10);
        assert_eq!(b.take(), Some(Batch::Overflow));
        b.push(&r, Raw::Failed, 10);
        b.push(&r, Raw::Overflow, 10);
        assert_eq!(b.take(), Some(Batch::Degraded));
    }
}
