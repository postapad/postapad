//! Command line: `postapad-relay [--config FILE] [overrides]` and `postapad-relay healthcheck`.
//! Flags and environment variables override the file (flag, then environment, then file).

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::time::Duration;

use clap::{Parser, Subcommand};

use crate::config::{ConfigError, Settings};

/// Arguments of the `postapad-relay` binary.
#[derive(Debug, Parser)]
#[command(
    name = "postapad-relay",
    version,
    about = "Self-hostable Postapad relay"
)]
pub struct Cli {
    /// TOML configuration file.
    #[arg(long, short, env = "POSTAPAD_RELAY_CONFIG")]
    pub config: Option<PathBuf>,
    /// Address to listen on, like 0.0.0.0:8787.
    #[arg(long, env = "POSTAPAD_RELAY_BIND")]
    pub bind: Option<String>,
    /// Allowed browser origin (repeat, or comma-separated in the environment).
    #[arg(
        long = "allowed-origin",
        env = "POSTAPAD_RELAY_ALLOWED_ORIGINS",
        value_delimiter = ','
    )]
    pub allowed_origins: Vec<String>,
    /// Proxy header that carries the client address.
    #[arg(long, env = "POSTAPAD_RELAY_CLIENT_IP_HEADER")]
    pub client_ip_header: Option<String>,
    /// Hex SHA-256 of an allowed token; switches the auth mode to token (repeat, or comma-separated).
    #[arg(
        long = "token-sha256",
        env = "POSTAPAD_RELAY_TOKEN_SHA256",
        value_delimiter = ','
    )]
    pub token_sha256: Vec<String>,
    /// Turn the ciphertext forwarder on.
    #[arg(long, env = "POSTAPAD_RELAY_FORWARD")]
    pub forward: bool,
    /// Log level: error, warn, info or debug.
    #[arg(long, env = "POSTAPAD_RELAY_LOG")]
    pub log: Option<String>,
    #[command(subcommand)]
    pub command: Option<Command>,
}

/// Subcommands.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Ask a running relay for `/healthz` on the configured address; exit 0 when healthy (for Docker).
    Healthcheck,
}

impl Cli {
    /// Reads the file (if any) and applies the overrides.
    ///
    /// # Errors
    /// If the file cannot be read or parsed.
    pub fn settings(&self) -> Result<Settings, ConfigError> {
        let mut s = match &self.config {
            Some(p) => {
                let text = std::fs::read_to_string(p)
                    .map_err(|e| ConfigError(format!("config file: {:?}", e.kind())))?;
                Settings::from_toml(&text)?
            }
            None => Settings::default(),
        };
        self.apply(&mut s);
        Ok(s)
    }

    /// Applies the overrides on top of `s`.
    pub fn apply(&self, s: &mut Settings) {
        if let Some(b) = &self.bind {
            s.bind.clone_from(b);
        }
        if !self.allowed_origins.is_empty() {
            s.allowed_origins.clone_from(&self.allowed_origins);
        }
        if let Some(h) = &self.client_ip_header {
            s.client_ip_header.clone_from(h);
        }
        if !self.token_sha256.is_empty() {
            s.auth.mode = crate::config::AuthMode::Token;
            s.auth.token_sha256.clone_from(&self.token_sha256);
        }
        if self.forward {
            s.forward.enabled = true;
        }
        if let Some(l) = &self.log {
            s.log.level.clone_from(l);
        }
    }
}

/// Connects to the relay's own health endpoint. True when it answers 200.
#[must_use]
pub fn healthcheck(settings: &Settings) -> bool {
    let Ok(addr) = settings.validate() else {
        return false;
    };
    // A wildcard bind address is reached through loopback.
    let target = if addr.ip().is_unspecified() {
        let ip: std::net::IpAddr = if addr.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        };
        std::net::SocketAddr::new(ip, addr.port())
    } else {
        addr
    };
    let Ok(mut s) = TcpStream::connect_timeout(&target, Duration::from_secs(3)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    if s.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 32];
    let n = s.read(&mut buf).unwrap_or(0);
    buf[..n].starts_with(b"HTTP/1.1 200")
}
