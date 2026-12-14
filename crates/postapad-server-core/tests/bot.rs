//! The `bot` feature: the `[bot]` config table and the mounted `/v1/inbox/` router.

use std::net::SocketAddr;

use postapad_server_core::bot;
use postapad_server_core::bot::postapad_bot_core::Host;
use postapad_server_core::config;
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
    let app = bot::router(&server_cfg, host);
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
