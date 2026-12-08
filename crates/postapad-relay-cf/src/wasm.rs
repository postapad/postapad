//! wasm-bindgen surface. A thin layer: every rule is in `host.rs` and the core.
//!
//! Calls that produce actions store them and return how many there are; the caller reads them with
//! `out_*(i)`. That keeps the interface to plain numbers, strings and byte arrays, with no `js-sys`.

// The host passes the clock and connection ids as JavaScript numbers (f64). Both are far below 2^53
// and never negative, so the casts are exact.
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss
)]

use postapad_relay_core::Entropy;
use wasm_bindgen::prelude::*;

use crate::{Action, Host, build_auth, parse_config};

#[wasm_bindgen]
extern "C" {
    /// `crypto.getRandomValues` of the Workers runtime.
    #[wasm_bindgen(js_namespace = crypto, js_name = getRandomValues)]
    fn get_random_values(buf: &mut [u8]);
}

struct WebCryptoEntropy;

impl Entropy for WebCryptoEntropy {
    fn fill(&mut self, dest: &mut [u8]) {
        // The API takes at most 65,536 bytes per call; the core asks for a few bytes at a time.
        for chunk in dest.chunks_mut(65_536) {
            get_random_values(chunk);
        }
    }
}

/// The relay as seen from the Durable Object.
#[wasm_bindgen]
pub struct RelayHost {
    host: Host<WebCryptoEntropy>,
    out: Vec<Action>,
}

#[wasm_bindgen]
impl RelayHost {
    /// `config_json`: the settings document; `token_hashes`: SHA-256 hashes in hex (token mode);
    /// `snapshot`: the string `snapshot()` returned earlier, if any. Errors never contain secrets.
    ///
    /// # Errors
    /// Invalid settings, token hashes or snapshot.
    // wasm-bindgen cannot take `Option<&str>` by reference here; the owned string is the interface.
    #[allow(clippy::needless_pass_by_value)]
    #[wasm_bindgen(constructor)]
    pub fn new(
        config_json: &str,
        token_hashes: &str,
        snapshot: Option<String>,
    ) -> Result<RelayHost, JsError> {
        let (cfg, token) = parse_config(config_json).map_err(|e| JsError::new(&e.to_string()))?;
        let auth = build_auth(token, token_hashes).map_err(|e| JsError::new(&e.to_string()))?;
        let host = Host::new(cfg, auth, WebCryptoEntropy, snapshot.as_deref())
            .map_err(|e| JsError::new(&e.to_string()))?;
        Ok(Self {
            host,
            out: Vec::new(),
        })
    }

    /// What must survive a restart, as JSON (see `Host::snapshot`).
    pub fn snapshot(&self) -> String {
        self.host.snapshot()
    }

    /// After building from a snapshot: restored connections count as just seen at `now` until
    /// `restore_seen` says otherwise.
    pub fn rebase(&mut self, now: f64) {
        self.host.rebase(now as u64);
    }

    /// Coarse activity mark of `conn` for its socket attachment, or -1 for an unknown connection.
    pub fn seen_mark(&self, conn: f64) -> f64 {
        self.host.seen_mark(conn as u64).map_or(-1.0, |t| t as f64)
    }

    /// After `rebase`: the opening time and activity mark kept in the socket attachment of `conn`.
    pub fn restore_seen(&mut self, now: f64, conn: f64, opened: f64, mark: f64) {
        self.host
            .restore_seen(now as u64, conn as u64, opened as u64, mark as u64);
    }

    /// Ids of the connections the core knows.
    pub fn conns(&self) -> Vec<f64> {
        self.host.conns().into_iter().map(|c| c as f64).collect()
    }

    /// Next alarm time in ms, or -1 for none.
    pub fn deadline(&self) -> f64 {
        self.host.deadline().map_or(-1.0, |t| t as f64)
    }

    /// New connection; returns its id. Read the actions with `out_*`.
    pub fn open(&mut self, now: f64, ip: &str) -> f64 {
        let (id, out) = self.host.open(now as u64, ip);
        self.out = out;
        id as f64
    }

    /// Text frame; returns the number of actions.
    pub fn text(&mut self, now: f64, conn: f64, text: &str) -> usize {
        self.out = self.host.text(now as u64, conn as u64, text);
        self.out.len()
    }

    /// Binary frame; returns the number of actions.
    pub fn binary(&mut self, now: f64, conn: f64, bytes: &[u8]) -> usize {
        self.out = self.host.binary(now as u64, conn as u64, bytes);
        self.out.len()
    }

    /// Socket closed; returns the number of actions.
    pub fn closed(&mut self, now: f64, conn: f64) -> usize {
        self.out = self.host.closed(now as u64, conn as u64);
        self.out.len()
    }

    /// Alarm; returns the number of actions.
    pub fn tick(&mut self, now: f64) -> usize {
        self.out = self.host.tick(now as u64);
        self.out.len()
    }

    /// Number of actions of the last call.
    pub fn out_len(&self) -> usize {
        self.out.len()
    }

    /// 0 = send text, 1 = send binary, 2 = close; 255 = no such action.
    pub fn out_kind(&self, i: usize) -> u8 {
        match self.out.get(i) {
            Some(Action::Send { .. }) => 0,
            Some(Action::Forward { .. }) => 1,
            Some(Action::Close { .. }) => 2,
            None => 255,
        }
    }

    /// Target connection of action `i`.
    pub fn out_conn(&self, i: usize) -> f64 {
        match self.out.get(i) {
            Some(
                Action::Send { conn, .. }
                | Action::Forward { conn, .. }
                | Action::Close { conn, .. },
            ) => *conn as f64,
            None => -1.0,
        }
    }

    /// Text of a send action (empty otherwise).
    pub fn out_text(&self, i: usize) -> String {
        match self.out.get(i) {
            Some(Action::Send { text, .. }) => text.clone(),
            _ => String::new(),
        }
    }

    /// Bytes of a binary action (empty otherwise).
    pub fn out_bytes(&self, i: usize) -> Vec<u8> {
        match self.out.get(i) {
            Some(Action::Forward { frame, .. }) => frame.clone(),
            _ => Vec::new(),
        }
    }

    /// WebSocket close code of a close action (0 otherwise).
    pub fn out_code(&self, i: usize) -> u16 {
        match self.out.get(i) {
            Some(Action::Close { code, .. }) => *code,
            _ => 0,
        }
    }
}
