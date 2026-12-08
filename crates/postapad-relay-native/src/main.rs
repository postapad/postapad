//! `postapad-relay`: runs the relay host.
#![forbid(unsafe_code)]

use std::process::ExitCode;

use clap::Parser;
use postapad_relay_native::cli::{Cli, Command, healthcheck};

fn init_logging(level: &str) {
    let max = match level {
        "error" => tracing::Level::ERROR,
        "warn" => tracing::Level::WARN,
        "debug" => tracing::Level::DEBUG,
        _ => tracing::Level::INFO,
    };
    tracing_subscriber::fmt()
        .with_max_level(max)
        .with_target(false)
        .init();
}

#[tokio::main(flavor = "multi_thread")]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let settings = match cli.settings() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("postapad-relay: {e}");
            return ExitCode::from(2);
        }
    };
    let addr = match settings.validate() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("postapad-relay: {e}");
            return ExitCode::from(2);
        }
    };
    if matches!(cli.command, Some(Command::Healthcheck)) {
        return if healthcheck(&settings) {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    init_logging(&settings.log.level);
    #[cfg(feature = "test-log-all")]
    tracing::warn!(
        "test-log-all is on: every frame is written to a file. Never use this build for real users."
    );
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("postapad-relay: cannot listen: {:?}", e.kind());
            return ExitCode::FAILURE;
        }
    };
    tracing::info!("listening");
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    match postapad_relay_native::serve(listener, settings, shutdown).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("postapad-relay: {e}");
            ExitCode::FAILURE
        }
    }
}
