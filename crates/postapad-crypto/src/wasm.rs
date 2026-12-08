//! JavaScript bindings (wasm-bindgen), published as `packages/crypto-wasm`. Every failure throws
//! an `Error` whose `message` is exactly the [`CryptoError`] code. Byte arguments and results are
//! `Uint8Array`s; classes hold secrets inside WebAssembly memory and should be `free()`d when done.

use wasm_bindgen::prelude::*;

use crate::{CryptoError, derive, frame, keys, noise};

fn js(e: CryptoError) -> JsError {
    JsError::new(e.code())
}

/// Version of the end-to-end session, bound into every handshake.
#[wasm_bindgen(js_name = sessionVersion)]
#[must_use]
pub fn session_version() -> u32 {
    noise::SESSION_VERSION
}

/// Largest plaintext one frame carries.
#[wasm_bindgen(js_name = maxPlaintextLen)]
#[must_use]
pub fn max_plaintext_len() -> u32 {
    frame::MAX_PLAINTEXT_LEN as u32
}

/// Bytes a frame adds to its plaintext.
#[wasm_bindgen(js_name = frameOverhead)]
#[must_use]
pub fn frame_overhead() -> u32 {
    frame::FRAME_OVERHEAD as u32
}

/// A new X25519 private key (32 bytes).
///
/// # Errors
/// `random`.
#[wasm_bindgen(js_name = generatePrivateKey)]
pub fn generate_private_key() -> Result<Vec<u8>, JsError> {
    keys::generate_private_key().map(Vec::from).map_err(js)
}

/// The X25519 public key of a private key.
///
/// # Errors
/// `bad-input`.
#[wasm_bindgen(js_name = publicKey)]
pub fn public_key(private_key: &[u8]) -> Result<Vec<u8>, JsError> {
    keys::public_key(private_key).map(Vec::from).map_err(js)
}

/// SPAKE2 password of a short code.
///
/// # Errors
/// `bad-input`.
#[wasm_bindgen(js_name = codePassword)]
pub fn code_password(nameplate: &str, digits: &str) -> Result<Vec<u8>, JsError> {
    derive::code_password(nameplate, digits).map_err(js)
}

/// SPAKE2 password of a QR invite (16-byte secret).
///
/// # Errors
/// `bad-input`.
#[wasm_bindgen(js_name = invitePassword)]
pub fn invite_password(nameplate: &str, secret: &[u8]) -> Result<Vec<u8>, JsError> {
    derive::invite_password(nameplate, secret).map_err(js)
}

/// Noise pre-shared key from the SPAKE2 key.
///
/// # Errors
/// `bad-input`.
#[wasm_bindgen(js_name = pakePsk)]
pub fn pake_psk(pake_key: &[u8]) -> Result<Vec<u8>, JsError> {
    derive::pake_psk(pake_key).map(Vec::from).map_err(js)
}

/// Pair key of this device and a paired device.
///
/// # Errors
/// `bad-input`, `weak-key`.
#[wasm_bindgen(js_name = pairKey)]
pub fn pair_key(local_private: &[u8], remote_public: &[u8]) -> Result<Vec<u8>, JsError> {
    derive::pair_key(local_private, remote_public)
        .map(Vec::from)
        .map_err(js)
}

/// Relay room (`pair:…`) of two paired devices on a UTC day `YYYY-MM-DD`.
///
/// # Errors
/// `bad-input`.
#[wasm_bindgen(js_name = pairRoom)]
pub fn pair_room(pair_key: &[u8], utc_day: &str) -> Result<String, JsError> {
    derive::pair_room(pair_key, utc_day).map_err(js)
}

/// Fingerprint of a public key (six groups of five digits).
///
/// # Errors
/// `bad-input`.
#[wasm_bindgen]
pub fn fingerprint(public_key: &[u8]) -> Result<String, JsError> {
    derive::fingerprint(public_key).map_err(js)
}

/// One side of a SPAKE2 run.
#[wasm_bindgen(js_name = Pake)]
pub struct WasmPake {
    inner: Option<crate::Pake>,
}

#[wasm_bindgen(js_class = Pake)]
impl WasmPake {
    /// Starts a run with fresh randomness.
    ///
    /// # Errors
    /// `bad-input`, `random`.
    pub fn start(password: &[u8]) -> Result<WasmPake, JsError> {
        Ok(WasmPake {
            inner: Some(crate::Pake::start(password).map_err(js)?),
        })
    }

    /// Deterministic start for test vectors only.
    ///
    /// # Errors
    /// `bad-input`.
    #[wasm_bindgen(js_name = startWithSeedForTests)]
    pub fn start_with_seed_for_tests(password: &[u8], seed: &[u8]) -> Result<WasmPake, JsError> {
        Ok(WasmPake {
            inner: Some(crate::Pake::start_with_seed(password, seed).map_err(js)?),
        })
    }

    /// The message to send to the peer.
    ///
    /// # Errors
    /// `bad-state` after `finish`.
    #[wasm_bindgen(getter)]
    pub fn message(&self) -> Result<Vec<u8>, JsError> {
        let inner = self
            .inner
            .as_ref()
            .ok_or_else(|| js(CryptoError::BadState))?;
        Ok(inner.message().to_vec())
    }

    /// Finishes with the peer's message; returns the 32-byte key. Usable once.
    ///
    /// # Errors
    /// `pake-failed`, `bad-state`.
    pub fn finish(&mut self, inbound: &[u8]) -> Result<Vec<u8>, JsError> {
        let inner = self.inner.take().ok_or_else(|| js(CryptoError::BadState))?;
        inner.finish(inbound).map(Vec::from).map_err(js)
    }
}

/// One side of a Noise handshake.
#[wasm_bindgen(js_name = Handshake)]
pub struct WasmHandshake {
    inner: Option<noise::Handshake>,
}

fn handshake(h: Result<noise::Handshake, CryptoError>) -> Result<WasmHandshake, JsError> {
    Ok(WasmHandshake {
        inner: Some(h.map_err(js)?),
    })
}

#[wasm_bindgen(js_class = Handshake)]
impl WasmHandshake {
    /// Pairing handshake (`XXpsk3`).
    ///
    /// # Errors
    /// `bad-input`.
    pub fn pairing(
        initiator: bool,
        local_private: &[u8],
        psk: &[u8],
    ) -> Result<WasmHandshake, JsError> {
        handshake(noise::Handshake::pairing(initiator, local_private, psk))
    }

    /// Session handshake (`KK`).
    ///
    /// # Errors
    /// `bad-input`, `weak-key`.
    pub fn session(
        initiator: bool,
        local_private: &[u8],
        remote_public: &[u8],
    ) -> Result<WasmHandshake, JsError> {
        handshake(noise::Handshake::session(
            initiator,
            local_private,
            remote_public,
        ))
    }

    /// Pairing handshake with a fixed ephemeral key, for test vectors only.
    ///
    /// # Errors
    /// `bad-input`.
    #[wasm_bindgen(js_name = pairingWithEphemeralForTests)]
    pub fn pairing_with_ephemeral_for_tests(
        initiator: bool,
        local_private: &[u8],
        psk: &[u8],
        ephemeral: &[u8],
    ) -> Result<WasmHandshake, JsError> {
        handshake(noise::Handshake::pairing_with_ephemeral(
            initiator,
            local_private,
            psk,
            ephemeral,
        ))
    }

    /// Session handshake with a fixed ephemeral key, for test vectors only.
    ///
    /// # Errors
    /// `bad-input`, `weak-key`.
    #[wasm_bindgen(js_name = sessionWithEphemeralForTests)]
    pub fn session_with_ephemeral_for_tests(
        initiator: bool,
        local_private: &[u8],
        remote_public: &[u8],
        ephemeral: &[u8],
    ) -> Result<WasmHandshake, JsError> {
        handshake(noise::Handshake::session_with_ephemeral(
            initiator,
            local_private,
            remote_public,
            ephemeral,
        ))
    }

    fn live(&mut self) -> Result<&mut noise::Handshake, JsError> {
        self.inner.as_mut().ok_or_else(|| js(CryptoError::BadState))
    }

    /// Writes our next handshake message.
    ///
    /// # Errors
    /// `bad-state`, `handshake-failed`.
    #[wasm_bindgen(js_name = writeMessage)]
    pub fn write_message(&mut self) -> Result<Vec<u8>, JsError> {
        self.live()?.write_message().map_err(js)
    }

    /// Reads the peer's next handshake message.
    ///
    /// # Errors
    /// `bad-state`, `handshake-failed`, `weak-key`.
    #[wasm_bindgen(js_name = readMessage)]
    pub fn read_message(&mut self, message: &[u8]) -> Result<(), JsError> {
        self.live()?.read_message(message).map_err(js)
    }

    /// Whether the handshake is complete.
    #[wasm_bindgen(getter, js_name = isFinished)]
    #[must_use]
    pub fn is_finished(&self) -> bool {
        self.inner
            .as_ref()
            .is_some_and(noise::Handshake::is_finished)
    }

    /// Whether we write the next message.
    #[wasm_bindgen(getter, js_name = isMyTurn)]
    #[must_use]
    pub fn is_my_turn(&self) -> bool {
        self.inner
            .as_ref()
            .is_some_and(noise::Handshake::is_my_turn)
    }

    /// The peer's static public key once known (authenticated only when finished).
    #[wasm_bindgen(getter, js_name = remoteStatic)]
    #[must_use]
    pub fn remote_static(&self) -> Option<Vec<u8>> {
        self.inner.as_ref()?.remote_static().map(Vec::from)
    }

    /// The handshake hash so far.
    #[wasm_bindgen(getter, js_name = handshakeHash)]
    #[must_use]
    pub fn handshake_hash(&self) -> Option<Vec<u8>> {
        self.inner.as_ref()?.handshake_hash().map(Vec::from)
    }

    /// Turns the finished handshake into a frame channel; this object is used up.
    ///
    /// # Errors
    /// `bad-state`.
    #[wasm_bindgen(js_name = intoSecure)]
    pub fn take_secure(&mut self) -> Result<WasmSecureChannel, JsError> {
        let inner = self.inner.take().ok_or_else(|| js(CryptoError::BadState))?;
        Ok(WasmSecureChannel {
            inner: inner.into_secure().map_err(js)?,
        })
    }
}

/// Encrypted frames after a handshake.
#[wasm_bindgen(js_name = SecureChannel)]
pub struct WasmSecureChannel {
    inner: crate::SecureChannel,
}

#[wasm_bindgen(js_class = SecureChannel)]
impl WasmSecureChannel {
    /// Encrypts one frame.
    ///
    /// # Errors
    /// `too-large`, `exhausted`.
    pub fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.seal(plaintext).map_err(js)
    }

    /// Decrypts one frame from the peer.
    ///
    /// # Errors
    /// `bad-frame`, `too-large`, `stale`, `replay`, `decrypt`.
    pub fn open(&mut self, frame: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.open(frame).map_err(js)
    }

    /// The peer's static public key.
    #[wasm_bindgen(getter, js_name = remoteStatic)]
    #[must_use]
    pub fn remote_static(&self) -> Vec<u8> {
        self.inner.remote_static().to_vec()
    }

    /// The final handshake hash.
    #[wasm_bindgen(getter, js_name = handshakeHash)]
    #[must_use]
    pub fn handshake_hash(&self) -> Vec<u8> {
        self.inner.handshake_hash().to_vec()
    }

    /// Whether this side started the handshake.
    #[wasm_bindgen(getter, js_name = isInitiator)]
    #[must_use]
    pub fn is_initiator(&self) -> bool {
        self.inner.is_initiator()
    }
}
