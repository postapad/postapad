//! `postapad sidecar --vault <absolute dir> [--create] [--log <level>]`: the storage process of the
//! desktop app. Frames travel as line-delimited JSON on stdin and stdout; stderr is the log.
//!
//! Built with the `server` feature it also answers `$serve`: the desktop's embedded server for remote
//! access (`sidecar_serve.rs`), off until the desktop starts it.

use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use postapad_sidecar::log::{Level, Logger};
use postapad_sidecar::protocol::OutFrame;
use postapad_sidecar::{ServeConfig, VaultEngine, serve};
use postapad_vault::{FolderVault, OpenError, OpenOptions};
use serde_json::json;

const EXIT_VAULT: u8 = 3;
const EXIT_LOCKED: u8 = 4;
/// Fewer files than this to read opens quickly enough that no counted progress is announced
/// (liveness frames are independent of this).
const OPENING_MIN_READS: u64 = 64;
/// While the progress of a short read phase is withheld, a count-less liveness frame still goes out
/// at most this often.
const LIVENESS_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// Decides which `opening` frames go out. A counted frame is held back while fewer than
/// `OPENING_MIN_READS` files remain to be read, so a short open shows no progress bar; a held-back
/// report becomes a count-less `(0, 0)` liveness frame at most once per `LIVENESS_EVERY`, so the
/// host's timer keeps running. Once any frame has been sent (or a count-less one), counted frames
/// always go out.
struct OpeningGate {
    announced: bool,
    last_liveness: std::time::Instant,
}

impl OpeningGate {
    fn new(now: std::time::Instant) -> Self {
        Self {
            announced: false,
            last_liveness: now,
        }
    }

    /// The frame to send for a report, if any.
    fn frame(&mut self, done: u64, total: u64, now: std::time::Instant) -> Option<(u64, u64)> {
        if total == 0 {
            self.announced = true;
            return Some((0, 0));
        }
        if !self.announced && total.saturating_sub(done) < OPENING_MIN_READS {
            if now.duration_since(self.last_liveness) >= LIVENESS_EVERY {
                self.last_liveness = now;
                return Some((0, 0));
            }
            return None;
        }
        self.announced = true;
        Some((done, total))
    }
}

#[cfg(test)]
mod opening_gate {
    use std::time::{Duration, Instant};

    use super::*;

    #[test]
    fn a_short_read_phase_sends_count_less_liveness_once_a_second_and_no_progress() {
        let t0 = Instant::now();
        let mut gate = OpeningGate::new(t0);
        let mut sent = Vec::new();
        // Ten reads, one report every 100 ms: 60 files would still be unread at the first one.
        for i in 0..=10u64 {
            let now = t0 + Duration::from_millis(100 * i);
            if let Some(f) = gate.frame(i, 10, now) {
                sent.push((f, now));
            }
        }
        assert!(
            sent.iter().all(|(f, _)| *f == (0, 0)),
            "no counted frame: {sent:?}"
        );
        let times: Vec<Duration> = sent.iter().map(|(_, t)| *t - t0).collect();
        assert_eq!(times, vec![Duration::from_millis(1000)], "one per second");
    }

    #[test]
    fn a_large_read_phase_shows_progress_from_the_start() {
        let t0 = Instant::now();
        let mut gate = OpeningGate::new(t0);
        assert_eq!(gate.frame(0, 1000, t0), Some((0, 1000)));
        assert_eq!(gate.frame(990, 1000, t0), Some((990, 1000)));
    }

    #[test]
    fn the_progress_threshold_is_sixty_four_reads() {
        let t0 = Instant::now();
        let mut held = OpeningGate::new(t0);
        assert_eq!(held.frame(0, 63, t0), None, "63 reads: no progress bar");
        let mut shown = OpeningGate::new(t0);
        assert_eq!(
            shown.frame(0, 64, t0),
            Some((0, 64)),
            "64 reads: progress bar"
        );
    }

    #[test]
    fn a_count_less_beat_before_the_total_is_known_turns_progress_on() {
        let t0 = Instant::now();
        let mut gate = OpeningGate::new(t0);
        assert_eq!(gate.frame(0, 0, t0), Some((0, 0)));
        assert_eq!(gate.frame(0, 100, t0), Some((0, 100)));
    }
}

struct Args {
    vault: PathBuf,
    cache_dir: Option<PathBuf>,
    create: bool,
    watch: bool,
    level: Level,
}

/// The per-device cache directory used when `--cache-dir` is not given. It is never inside a
/// vault, so cloud clients and git do not carry it to other devices.
fn default_cache_dir() -> Option<PathBuf> {
    let var = |k: &str| {
        std::env::var_os(k)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(windows) {
        var("LOCALAPPDATA")?
    } else if cfg!(target_os = "macos") {
        var("HOME")?.join("Library").join("Caches")
    } else {
        var("XDG_CACHE_HOME").or_else(|| var("HOME").map(|h| h.join(".cache")))?
    };
    base.is_absolute()
        .then(|| base.join("Postapad").join("scan-index"))
}

fn parse(args: &[String]) -> Result<Args, String> {
    let (mut vault, mut create, mut watch, mut level) = (None, false, true, Level::Info);
    let mut cache_dir = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--vault" => vault = Some(PathBuf::from(it.next().ok_or("--vault needs a folder")?)),
            "--cache-dir" => {
                cache_dir = Some(PathBuf::from(
                    it.next().ok_or("--cache-dir needs a folder")?,
                ));
            }
            "--create" => create = true,
            "--no-watch" => watch = false,
            "--log" => {
                level = Level::parse(it.next().ok_or("--log needs a level")?)
                    .ok_or("--log must be one of error, warn, info, debug")?;
            }
            _ => return Err(format!("unexpected argument {a}")),
        }
    }
    let vault = vault.ok_or("--vault is required")?;
    if !vault.is_absolute() {
        return Err("--vault must be an absolute path".into());
    }
    if cache_dir.as_ref().is_some_and(|c| !c.is_absolute()) {
        return Err("--cache-dir must be an absolute path".into());
    }
    Ok(Args {
        vault,
        cache_dir,
        create,
        watch,
        level,
    })
}

#[cfg(feature = "server")]
#[allow(clippy::unnecessary_wraps)] // the same signature as the build without the feature
fn serve_extension() -> Option<postapad_sidecar::ExtensionFactory> {
    Some(crate::sidecar_serve::extension())
}

/// Without the `server` feature `$serve` answers `unsupported`.
#[cfg(not(feature = "server"))]
fn serve_extension() -> Option<postapad_sidecar::ExtensionFactory> {
    None
}

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    let args = parse(args)?;
    let log = Logger::stderr(args.level);
    // Opening takes the vault lock, recovers leftover temporary files and scans the folder. While
    // many files have to be read, `opening` frames tell the host how far it is. A report without a
    // count (`total == 0`) says only that the open is alive; the vault rate-limits those, they always
    // go out, and the host does not show them.
    let mut gate = OpeningGate::new(std::time::Instant::now());
    let mut report = |done: u64, total: u64| {
        let Some((done, total)) = gate.frame(done, total, std::time::Instant::now()) else {
            return;
        };
        let mut line = serde_json::to_vec(&OutFrame::Opening { done, total }).unwrap_or_default();
        line.push(b'\n');
        let mut out = io::stdout().lock();
        // A closed stdout is noticed by the serve loop later.
        let _ = out.write_all(&line).and_then(|()| out.flush());
    };
    let vault = match FolderVault::open_with_progress(
        &args.vault,
        OpenOptions {
            create: args.create,
            cache_dir: args.cache_dir.clone().or_else(default_cache_dir),
        },
        &mut report,
    ) {
        Ok(v) => v,
        Err(OpenError::Locked) => {
            log.log(Level::Error, "the vault is open in another process", &[]);
            return Ok(ExitCode::from(EXIT_LOCKED));
        }
        Err(e) => {
            let msg = match e {
                OpenError::Io => "the vault folder cannot be read",
                _ => "the vault folder is not available",
            };
            log.log(Level::Error, msg, &[]);
            return Ok(ExitCode::from(EXIT_VAULT));
        }
    };
    // A panic must end the process: the writer's in-memory state may disagree with the disk, and a
    // fresh process rebuilds it. The panic text is not logged because it could embed content.
    let panic_log = log.clone();
    std::panic::set_hook(Box::new(move |_| {
        panic_log.log(Level::Error, "panic", &[]);
        std::process::exit(101);
    }));
    log.log(
        Level::Info,
        "sidecar started",
        &[("api", json!(postapad_sidecar::protocol::SIDECAR_API))],
    );
    let engine = Box::new(VaultEngine::new(vault));
    let cfg = ServeConfig {
        max_frame: None,
        log: log.clone(),
        // The canonical folder: the vault canonicalizes the path it was given when it opens.
        watch: if args.watch {
            std::fs::canonicalize(&args.vault).ok()
        } else {
            None
        },
        extension: serve_extension(),
        ..ServeConfig::default()
    };
    match serve(io::stdin().lock(), io::stdout(), engine, cfg) {
        Ok(()) => Ok(ExitCode::SUCCESS),
        Err(e) => {
            log.log(
                Level::Error,
                "stream error",
                &[("kind", json!(format!("{:?}", e.kind())))],
            );
            Ok(ExitCode::FAILURE)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn arguments() {
        assert!(parse(&s(&[])).is_err());
        assert!(parse(&s(&["--vault", "relative/dir"])).is_err());
        assert!(parse(&s(&["--vault", "/abs", "--log", "loud"])).is_err());
        assert!(parse(&s(&["--vault", "/abs", "--what"])).is_err());
        let cwd = std::env::current_dir().unwrap();
        let a = parse(&s(&[
            "--vault",
            cwd.to_str().unwrap(),
            "--create",
            "--log",
            "debug",
        ]))
        .unwrap();
        assert!(a.create && a.level == Level::Debug);
    }
}
