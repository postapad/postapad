//! `postapad sidecar --vault <absolute dir> [--create] [--log <level>]`: the storage process of the
//! desktop app. Frames travel as line-delimited JSON on stdin and stdout; stderr is the log.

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
/// Fewer files than this to read opens quickly enough that no progress is announced.
const OPENING_MIN_READS: u64 = 64;

struct Args {
    vault: PathBuf,
    create: bool,
    watch: bool,
    level: Level,
}

fn parse(args: &[String]) -> Result<Args, String> {
    let (mut vault, mut create, mut watch, mut level) = (None, false, true, Level::Info);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--vault" => vault = Some(PathBuf::from(it.next().ok_or("--vault needs a folder")?)),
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
    Ok(Args {
        vault,
        create,
        watch,
        level,
    })
}

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    let args = parse(args)?;
    let log = Logger::stderr(args.level);
    // Opening takes the vault lock, recovers leftover temporary files and scans the folder. While
    // many files have to be read, `opening` frames tell the host how far it is.
    let mut announced = false;
    let mut report = |done: u64, total: u64| {
        if !announced && total.saturating_sub(done) < OPENING_MIN_READS {
            return;
        }
        announced = true;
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
