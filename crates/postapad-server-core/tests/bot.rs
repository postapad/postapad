//! The `bot` feature: the `[bot]` config table and the mounted `/v1/inbox/` router.

use std::net::SocketAddr;

use postapad_server_core::bot;
use postapad_server_core::bot::postapad_bot_core::Host;
use postapad_server_core::config;
use postapad_server_core::data::DataDir;
use postapad_server_core::net::Server;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TOML: &str = r#"
[server]
bind = "127.0.0.1:8787"

[bot]
token = "123:secret"
allowed_users = [42]
default_language = "ko"
allow_cache = true
"#;

#[test]
fn bot_table_is_read_and_the_server_config_still_parses() {
    let cfg = bot::parse_config(TOML).unwrap().unwrap();
    assert_eq!(cfg.allowed_users, vec![42]);
    assert!(cfg.allow_cache);
    assert_eq!(cfg.api_base, "https://api.telegram.org");
    // The token never shows in Debug output.
    assert!(!format!("{cfg:?}").contains("secret"));
    config::parse(TOML).unwrap();
    assert!(
        bot::parse_config("[server]\nbind = \"127.0.0.1:1\"\n")
            .unwrap()
            .is_none()
    );
    assert!(bot::parse_config("[bot]\ntoken = \"\"\n").is_err());
    let plain = "[bot]\ntoken = \"1:x\"\napi_base = \"http://api.telegram.org\"\n";
    assert!(bot::parse_config(plain).is_err());
    let local = "[bot]\ntoken = \"1:x\"\napi_base = \"http://127.0.0.1:9\"\n";
    assert!(bot::parse_config(local).unwrap().is_some());
}

#[tokio::test]
async fn router_serves_info_with_cors() {
    let cfg = bot::parse_config(TOML).unwrap().unwrap();
    let host = Host::new(cfg).unwrap();
    let server_cfg = config::parse(TOML).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
    let app = bot::router(&Server::with_config(data, server_cfg).unwrap(), host);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    s.write_all(b"GET /v1/inbox/info HTTP/1.1\r\nHost: t\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");
    assert!(
        out.to_ascii_lowercase()
            .contains("access-control-allow-origin: *")
    );
    assert!(out.contains("\"protocol\":1"));
}

/// Sends a WebSocket upgrade request for the inbox stream and returns the status line of the answer.
async fn inbox_upgrade(addr: SocketAddr) -> (tokio::net::TcpStream, String) {
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    s.write_all(
        b"GET /v1/inbox/stream HTTP/1.1\r\nHost: t\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
          Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
          Sec-WebSocket-Protocol: postapad-inbox.v1\r\n\r\n",
    )
    .await
    .unwrap();
    let mut buf = vec![0u8; 512];
    let n = s.read(&mut buf).await.unwrap();
    let head = String::from_utf8_lossy(&buf[..n]).into_owned();
    (s, head.lines().next().unwrap_or("").to_owned())
}

#[tokio::test]
async fn inbox_sockets_count_against_the_connection_limits() {
    let toml = format!("{TOML}\n[limits]\nmax_connections_per_ip = 1\n");
    let tmp = tempfile::tempdir().unwrap();
    let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
    let server_cfg = config::parse(&toml).unwrap();
    let server = Server::with_config(data, server_cfg).unwrap();
    let host = Host::new(bot::parse_config(&toml).unwrap().unwrap()).unwrap();
    let app = bot::router(&server, host);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let (first, line) = inbox_upgrade(addr).await;
    assert!(line.contains("101"), "{line}");
    // The address is at its limit of one open socket: the next one is refused before the upgrade.
    let (_second, line) = inbox_upgrade(addr).await;
    assert!(line.contains("429"), "{line}");
    // Closing the first frees the slot.
    drop(first);
    let mut again = String::new();
    for _ in 0..50 {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        again = inbox_upgrade(addr).await.1;
        if again.contains("101") {
            break;
        }
    }
    assert!(again.contains("101"), "{again}");
}
