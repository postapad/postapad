//! The Telegram Bot API: the types the host reads, the client trait and an HTTP/1.1 client (TLS for `https://`).

use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::{Request, header};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

#[derive(Debug, Clone, Deserialize)]
pub struct Update {
    pub update_id: i64,
    #[serde(default)]
    pub message: Option<Message>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Message {
    pub message_id: i64,
    #[serde(default)]
    pub date: i64,
    pub chat: Chat,
    #[serde(default)]
    pub from: Option<TgUser>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub reply_to_message: Option<Box<ReplyTo>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Chat {
    pub id: i64,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TgUser {
    pub id: i64,
    #[serde(default)]
    pub is_bot: bool,
    #[serde(default)]
    pub first_name: String,
    #[serde(default)]
    pub last_name: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub language_code: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReplyTo {
    pub message_id: i64,
    #[serde(default)]
    pub from: Option<TgUser>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub entities: Vec<Entity>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entity {
    #[serde(rename = "type")]
    pub kind: String,
    pub offset: usize,
    pub length: usize,
}

/// A Telegram call failed.
#[derive(Debug, Clone)]
pub struct TgError {
    /// Seconds Telegram asked us to wait (`retry_after`).
    pub retry_after: Option<u64>,
    /// A permanent refusal (bad token, blocked chat): retrying does not help.
    pub fatal: bool,
    pub what: &'static str,
}

impl fmt::Display for TgError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.what)
    }
}

impl std::error::Error for TgError {}

/// The Bot API calls the host needs.
pub trait BotApi: Send + Sync + 'static {
    /// The bot's own username.
    fn get_me(&self) -> impl Future<Output = Result<String, TgError>> + Send;
    /// Long-polls for updates with `update_id >= offset`.
    fn get_updates(
        &self,
        offset: Option<i64>,
        timeout_secs: u32,
    ) -> impl Future<Output = Result<Vec<Update>, TgError>> + Send;
    /// Sends a text reply; returns the new message's id.
    fn send_message(
        &self,
        chat_id: i64,
        text: &str,
        entities: &[Entity],
    ) -> impl Future<Output = Result<i64, TgError>> + Send;
}

/// A Bot API client over HTTP/1.1. `https://` base URLs use rustls with the operating system's trusted
/// roots; `http://` ones (tests, local proxies) are plain TCP.
#[derive(Clone)]
pub struct HttpBotApi {
    base: String,
    token: String,
    request_timeout: Duration,
    /// `None` when the system has no usable trusted roots: https calls then fail permanently.
    tls: Option<TlsConnector>,
}

impl fmt::Debug for HttpBotApi {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpBotApi")
            .field("base", &self.base)
            .field("token", &"***")
            .finish_non_exhaustive()
    }
}

/// A connector over the system's trusted roots, or `None` when there are none.
fn system_tls() -> Option<TlsConnector> {
    let mut roots = RootCertStore::empty();
    let loaded = rustls_native_certs::load_native_certs();
    let (added, _) = roots.add_parsable_certificates(loaded.certs);
    if added == 0 {
        return None;
    }
    // The ring provider without post-quantum key exchange: enough for api.telegram.org, and ring is the
    // one crypto backend already in the build.
    #[allow(deprecated)]
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .ok()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Some(TlsConnector::from(Arc::new(config)))
}

impl HttpBotApi {
    #[must_use]
    pub fn new(base: &str, token: &str) -> HttpBotApi {
        let base = base.trim_end_matches('/').to_owned();
        let tls = if base.starts_with("https://") {
            system_tls()
        } else {
            None
        };
        HttpBotApi {
            base,
            token: token.to_owned(),
            request_timeout: Duration::from_secs(20),
            tls,
        }
    }

    /// One request on an open stream (HTTP/1.1, `Connection: close`); returns the parsed JSON answer.
    async fn exchange<IO>(
        io: IO,
        authority: &str,
        path: String,
        body: &Value,
    ) -> Result<Value, TgError>
    where
        IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let err = |what| TgError {
            retry_after: None,
            fatal: false,
            what,
        };
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(io))
            .await
            .map_err(|_| err("handshake failed"))?;
        let driver = tokio::spawn(async move {
            let _ = conn.await;
        });
        let req = Request::post(path)
            .header(header::HOST, authority)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONNECTION, "close")
            .body(Full::new(Bytes::from(body.to_string())))
            .map_err(|_| err("bad request"))?;
        let resp = sender
            .send_request(req)
            .await
            .map_err(|_| err("request failed"))?;
        let bytes = resp
            .into_body()
            .collect()
            .await
            .map_err(|_| err("read failed"))?
            .to_bytes();
        driver.abort();
        serde_json::from_slice::<Value>(&bytes).map_err(|_| err("bad answer"))
    }

    async fn call(&self, method: &str, body: &Value, extra: Duration) -> Result<Value, TgError> {
        let err = |what| TgError {
            retry_after: None,
            fatal: false,
            what,
        };
        let fatal = |what| TgError {
            retry_after: None,
            fatal: true,
            what,
        };
        let (secure, rest) = if let Some(r) = self.base.strip_prefix("https://") {
            (true, r)
        } else if let Some(r) = self.base.strip_prefix("http://") {
            (false, r)
        } else {
            return Err(fatal("the base URL must start with http:// or https://"));
        };
        let (authority, prefix) = rest.split_once('/').map_or((rest, ""), |(a, p)| (a, p));
        let path = if prefix.is_empty() {
            format!("/bot{}/{method}", self.token)
        } else {
            format!("/{prefix}/bot{}/{method}", self.token)
        };
        let work = async {
            let target = if secure && !authority.contains(':') {
                format!("{authority}:443")
            } else {
                authority.to_owned()
            };
            let stream = TcpStream::connect(&target)
                .await
                .map_err(|_| err("connect failed"))?;
            if secure {
                let connector = self
                    .tls
                    .as_ref()
                    .ok_or(fatal("no trusted TLS roots on this system"))?;
                let host = target.rsplit_once(':').map_or(authority, |(h, _)| h);
                let name = ServerName::try_from(host.trim_matches(['[', ']']).to_owned())
                    .map_err(|_| fatal("bad host name"))?;
                let tls = connector
                    .connect(name, stream)
                    .await
                    .map_err(|_| err("TLS handshake failed"))?;
                Self::exchange(tls, authority, path, body).await
            } else {
                Self::exchange(stream, authority, path, body).await
            }
        };
        let v = tokio::time::timeout(self.request_timeout + extra, work)
            .await
            .map_err(|_| err("timeout"))??;
        if v.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
        let code = v.get("error_code").and_then(Value::as_i64).unwrap_or(0);
        Err(TgError {
            retry_after: v.pointer("/parameters/retry_after").and_then(Value::as_u64),
            fatal: matches!(code, 401 | 403 | 404),
            what: "telegram refused the call",
        })
    }
}

impl BotApi for HttpBotApi {
    async fn get_me(&self) -> Result<String, TgError> {
        let v = self.call("getMe", &json!({}), Duration::ZERO).await?;
        v.get("username")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(TgError {
                retry_after: None,
                fatal: false,
                what: "getMe has no username",
            })
    }

    async fn get_updates(
        &self,
        offset: Option<i64>,
        timeout_secs: u32,
    ) -> Result<Vec<Update>, TgError> {
        let body =
            json!({"offset": offset, "timeout": timeout_secs, "allowed_updates": ["message"]});
        let v = self
            .call(
                "getUpdates",
                &body,
                Duration::from_secs(u64::from(timeout_secs)),
            )
            .await?;
        serde_json::from_value(v).map_err(|_| TgError {
            retry_after: None,
            fatal: false,
            what: "bad updates",
        })
    }

    async fn send_message(
        &self,
        chat_id: i64,
        text: &str,
        entities: &[Entity],
    ) -> Result<i64, TgError> {
        let body = json!({"chat_id": chat_id, "text": text, "entities": entities});
        let v = self.call("sendMessage", &body, Duration::ZERO).await?;
        v.get("message_id").and_then(Value::as_i64).ok_or(TgError {
            retry_after: None,
            fatal: false,
            what: "sendMessage has no id",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn https_to_a_closed_port_is_a_retryable_failure() {
        let api = HttpBotApi::new("https://127.0.0.1:1", "t");
        let e = api.get_me().await.unwrap_err();
        assert!(!e.fatal);
    }

    #[tokio::test]
    async fn other_schemes_are_refused_for_good() {
        let e = HttpBotApi::new("ftp://x", "t").get_me().await.unwrap_err();
        assert!(e.fatal);
    }
}
