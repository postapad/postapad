//! `postapad-telegram`: runs the Telegram bot host of the messenger inbox.
//!
//! Usage: `postapad-telegram [--config <file>]`, `postapad-telegram healthcheck [--config <file>]` or
//! `--version`. The config file defaults to `$POSTAPAD_TELEGRAM_CONFIG`, else `./telegram.toml`; the bot
//! token may come from `$POSTAPAD_BOT_TOKEN`.
#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::process::ExitCode;

#[tokio::main(flavor = "multi_thread")]
async fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let mut config: Option<PathBuf> =
        std::env::var_os("POSTAPAD_TELEGRAM_CONFIG").map(PathBuf::from);
    let mut check = false;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--version" | "-V" => {
                println!("postapad-telegram {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            "healthcheck" => check = true,
            "--config" => {
                let Some(p) = args.next() else {
                    eprintln!("postapad-telegram: --config needs a file name");
                    return ExitCode::from(2);
                };
                config = Some(PathBuf::from(p));
            }
            _ => {
                eprintln!("usage: postapad-telegram [healthcheck] [--config <file>] | --version");
                return ExitCode::from(2);
            }
        }
    }
    let path = config.unwrap_or_else(|| PathBuf::from("telegram.toml"));
    let token = std::env::var("POSTAPAD_BOT_TOKEN").ok();
    let settings = match postapad_telegram::load(&path, token.as_deref()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("postapad-telegram: {e}");
            return ExitCode::from(2);
        }
    };
    if check {
        return if postapad_telegram::healthcheck(settings.bind) {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    let listener = match tokio::net::TcpListener::bind(settings.bind).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!(
                "postapad-telegram: cannot listen on {}: {:?}",
                settings.bind,
                e.kind()
            );
            return ExitCode::FAILURE;
        }
    };
    eprintln!(
        "postapad-telegram {} listening on {}",
        env!("CARGO_PKG_VERSION"),
        settings.bind
    );
    let shutdown = async {
        // docker stop sends SIGTERM; as PID 1 the process would ignore it without a handler.
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            if let Ok(mut term) = signal(SignalKind::terminate()) {
                tokio::select! {
                    _ = term.recv() => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
                return;
            }
        }
        let _ = tokio::signal::ctrl_c().await;
    };
    match postapad_telegram::serve(listener, settings, shutdown).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("postapad-telegram: {e}");
            ExitCode::FAILURE
        }
    }
}
