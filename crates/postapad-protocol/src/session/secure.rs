//! L1: one Noise handshake and the encrypted frames after it, over one L0 link, as a sans-IO
//! state machine. The handshake and the frame AEAD are injected through [`NoiseHandshake`] and
//! [`NoiseChannel`] (implemented for `postapad-crypto` with the `crypto` feature).
//!
//! Contract: `docs/SESSION.md` section 2 and `docs/CRYPTO.md`. The TypeScript twin is
//! `packages/protocol/src/session/secure.ts`; its timers become [`SecureLink::next_deadline`] and
//! [`SecureLink::tick`] here, and its listeners become [`SecureAction`]s.

use std::fmt;

use super::wire::{Envelope, SESSION_FRAME_MAX, envelope_frame, envelope_handshake, open_envelope};

/// A failed Noise operation, by its stable code (for `postapad-crypto`, `CryptoError::code`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct NoiseError(pub &'static str);

impl fmt::Display for NoiseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for NoiseError {}

/// One side of a Noise handshake.
pub trait NoiseHandshake {
    /// The frame channel a finished handshake turns into.
    type Channel: NoiseChannel;
    /// Whether the handshake is complete.
    fn is_finished(&self) -> bool;
    /// Whether we write the next message.
    fn is_my_turn(&self) -> bool;
    /// Writes our next message.
    ///
    /// # Errors
    /// Any failure; it is fatal for the link.
    fn write_message(&mut self) -> Result<Vec<u8>, NoiseError>;
    /// Reads the peer's next message.
    ///
    /// # Errors
    /// Any failure; it is fatal for the link.
    fn read_message(&mut self, message: &[u8]) -> Result<(), NoiseError>;
    /// Uses up a finished handshake.
    ///
    /// # Errors
    /// Any failure; it is fatal for the link.
    fn into_secure(self) -> Result<Self::Channel, NoiseError>;
}

/// Encrypted frames after a handshake.
pub trait NoiseChannel {
    /// The peer's static public key.
    fn remote_static(&self) -> Vec<u8>;
    /// Encrypts one frame.
    ///
    /// # Errors
    /// Any failure (for example an exhausted counter); it is fatal for the link.
    fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError>;
    /// Decrypts one frame; a frame that fails (replayed, stale, damaged, wrong key) is dropped.
    ///
    /// # Errors
    /// Any failure; the channel is unchanged.
    fn open(&mut self, frame: &[u8]) -> Result<Vec<u8>, NoiseError>;
}

/// While waiting for the peer, the last handshake message is sent again this often (ms).
pub const HANDSHAKE_RESEND_MS: u64 = 1000;
/// A handshake that is not finished by then fails (ms).
pub const HANDSHAKE_TIMEOUT_MS: u64 = 15000;
/// Frames that arrive before our side finished the handshake are kept (up to this many).
pub const EARLY_FRAMES_MAX: usize = 16;

/// Where a secure link stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SecureState {
    /// The handshake runs (or we wrote its last message and wait for the peer's first frame).
    Handshaking,
    /// Authenticated; frames flow.
    Open,
    /// Over.
    Closed,
}

/// What the caller must do, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecureAction {
    /// Send these bytes (one envelope) on the link.
    Send(Vec<u8>),
    /// The link is authenticated; [`SecureLink::remote_static`] is set.
    Open,
    /// One decrypted frame (one L2 frame for the session).
    Message(Vec<u8>),
    /// The secure link is over. `close_link`: the caller closes the underlying link (false when
    /// the link reported its own close). Always the last action.
    Closed {
        /// Why (`handshake-timeout`, `handshake-failed: <code>`, `link-closed: <reason>`, a seal
        /// error code, or what the caller passed to [`SecureLink::close`]).
        reason: String,
        /// Whether the caller must close the link.
        close_link: bool,
    },
}

/// A send on a secure link that cannot go out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SecureSendError {
    /// The link is not open.
    NotOpen,
    /// The plaintext is over [`SESSION_FRAME_MAX`] bytes.
    TooLarge,
    /// Sealing failed (the link is now closed).
    Seal(NoiseError),
}

impl fmt::Display for SecureSendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SecureSendError::NotOpen => f.write_str("not-open"),
            SecureSendError::TooLarge => f.write_str("too-large"),
            SecureSendError::Seal(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for SecureSendError {}

/// Timing of a secure link.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SecureConfig {
    /// See [`HANDSHAKE_RESEND_MS`].
    pub resend_ms: u64,
    /// See [`HANDSHAKE_TIMEOUT_MS`].
    pub timeout_ms: u64,
}

impl Default for SecureConfig {
    fn default() -> Self {
        SecureConfig {
            resend_ms: HANDSHAKE_RESEND_MS,
            timeout_ms: HANDSHAKE_TIMEOUT_MS,
        }
    }
}

struct Step {
    mine: bool,
    message: Vec<u8>,
}

/// An authenticated, encrypted pipe over one link. Handshake messages are resent while waiting
/// and answered again when the peer repeats one, so a lossy link still completes; frames are
/// opened in any order, at most once (the channel's replay window).
pub struct SecureLink<H: NoiseHandshake> {
    config: SecureConfig,
    st: SecureState,
    started: bool,
    hs: Option<H>,
    ch: Option<H::Channel>,
    /// Every handshake message so far, both directions, by step.
    steps: Vec<Step>,
    early: Vec<Vec<u8>>,
    remote: Option<Vec<u8>>,
    resend_at: u64,
    timeout_at: Option<u64>,
    actions: Vec<SecureAction>,
    dropped: u64,
}

impl<H: NoiseHandshake> SecureLink<H> {
    /// A secure link that will run `handshake`; nothing happens before [`SecureLink::start`].
    #[must_use]
    pub fn new(handshake: H, config: SecureConfig) -> Self {
        SecureLink {
            config,
            st: SecureState::Handshaking,
            started: false,
            hs: Some(handshake),
            ch: None,
            steps: Vec::new(),
            early: Vec::new(),
            remote: None,
            resend_at: 0,
            timeout_at: None,
            actions: Vec::new(),
            dropped: 0,
        }
    }

    /// Where the link stands.
    #[must_use]
    pub fn state(&self) -> SecureState {
        self.st
    }

    /// The peer's static key once the handshake finished.
    #[must_use]
    pub fn remote_static(&self) -> Option<&[u8]> {
        self.remote.as_deref()
    }

    /// Frames dropped because they did not open (replayed, stale, damaged, wrong key).
    #[must_use]
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// Actions produced since the last call, in order.
    pub fn drain(&mut self) -> Vec<SecureAction> {
        std::mem::take(&mut self.actions)
    }

    /// Starts the timers and sends the first handshake message when it is ours.
    pub fn start(&mut self, now: u64) {
        if self.st != SecureState::Handshaking || self.started {
            return;
        }
        self.started = true;
        self.timeout_at = Some(now.saturating_add(self.config.timeout_ms));
        self.resend_at = now.saturating_add(self.config.resend_ms);
        self.advance();
    }

    /// Bytes from the link.
    pub fn receive(&mut self, bytes: &[u8]) {
        if self.st == SecureState::Closed || !self.started {
            return;
        }
        match open_envelope(bytes) {
            None => {}
            Some(Envelope::Frame(frame)) => {
                if self.ch.is_some() {
                    self.open_frame(frame);
                } else if self.early.len() < EARLY_FRAMES_MAX {
                    self.early.push(frame.to_vec());
                }
            }
            Some(Envelope::Handshake { step, message }) => self.on_handshake(step, message),
        }
    }

    /// Time passed: fail a handshake that took too long, resend the last handshake message.
    pub fn tick(&mut self, now: u64) {
        if self.st != SecureState::Handshaking || !self.started {
            return;
        }
        if self.timeout_at.is_some_and(|t| now >= t) {
            self.close("handshake-timeout");
            return;
        }
        if now >= self.resend_at {
            if let Some(last) = self.steps.len().checked_sub(1)
                && self.steps[last].mine
            {
                self.send_step(last);
            }
            self.resend_at = now.saturating_add(self.config.resend_ms);
        }
    }

    /// When [`SecureLink::tick`] next has something to do; `None` once open or closed.
    #[must_use]
    pub fn next_deadline(&self) -> Option<u64> {
        if self.st != SecureState::Handshaking || !self.started {
            return None;
        }
        Some(
            self.timeout_at
                .map_or(self.resend_at, |t| t.min(self.resend_at)),
        )
    }

    /// Encrypts one message (at most [`SESSION_FRAME_MAX`] bytes) and emits it as
    /// [`SecureAction::Send`].
    ///
    /// # Errors
    /// [`SecureSendError::NotOpen`] unless open, [`SecureSendError::TooLarge`], or
    /// [`SecureSendError::Seal`] after which the link is closed.
    pub fn send(&mut self, plaintext: &[u8]) -> Result<(), SecureSendError> {
        if self.st != SecureState::Open {
            return Err(SecureSendError::NotOpen);
        }
        let Some(ch) = self.ch.as_mut() else {
            return Err(SecureSendError::NotOpen);
        };
        if plaintext.len() > SESSION_FRAME_MAX {
            return Err(SecureSendError::TooLarge);
        }
        match ch.seal(plaintext) {
            Ok(frame) => {
                self.actions
                    .push(SecureAction::Send(envelope_frame(&frame)));
                Ok(())
            }
            Err(e) => {
                self.close(e.0);
                Err(SecureSendError::Seal(e))
            }
        }
    }

    /// Ends the link; the caller closes the underlying link.
    pub fn close(&mut self, reason: &str) {
        self.shut(reason, true);
    }

    /// The underlying link closed by itself.
    pub fn link_closed(&mut self, reason: &str) {
        self.shut(&format!("link-closed: {reason}"), false);
    }

    fn shut(&mut self, reason: &str, close_link: bool) {
        if self.st == SecureState::Closed {
            return;
        }
        self.st = SecureState::Closed;
        self.timeout_at = None;
        self.hs = None;
        self.ch = None;
        self.early.clear();
        self.actions.push(SecureAction::Closed {
            reason: reason.to_owned(),
            close_link,
        });
    }

    fn send_step(&mut self, step: usize) {
        // Steps are counted in one byte on the wire; Noise patterns have at most a few messages.
        let bytes = envelope_handshake(step as u8, &self.steps[step].message);
        self.actions.push(SecureAction::Send(bytes));
    }

    fn on_handshake(&mut self, step: u8, message: &[u8]) {
        let step = usize::from(step);
        if let Some(known) = self.steps.get(step) {
            // A repeat: the peer missed our answer. Answer again, but only to the exact same
            // message.
            let answer_mine = self.steps.get(step + 1).is_some_and(|a| a.mine);
            if !known.mine && answer_mine && known.message == message {
                self.send_step(step + 1);
            }
            return;
        }
        let Some(hs) = self.hs.as_mut() else { return };
        if step != self.steps.len() || hs.is_my_turn() {
            return;
        }
        if let Err(e) = hs.read_message(message) {
            self.close(&format!("handshake-failed: {e}"));
            return;
        }
        self.steps.push(Step {
            mine: false,
            message: message.to_vec(),
        });
        self.advance();
    }

    fn advance(&mut self) {
        let Some(hs) = self.hs.as_mut() else { return };
        while !hs.is_finished() && hs.is_my_turn() {
            match hs.write_message() {
                Ok(message) => {
                    self.steps.push(Step {
                        mine: true,
                        message,
                    });
                    let last = self.steps.len() - 1;
                    let bytes = envelope_handshake(last as u8, &self.steps[last].message);
                    self.actions.push(SecureAction::Send(bytes));
                }
                Err(e) => {
                    self.close(&format!("handshake-failed: {e}"));
                    return;
                }
            }
        }
        if !hs.is_finished() {
            return;
        }
        let Some(hs) = self.hs.take() else { return };
        match hs.into_secure() {
            Ok(ch) => {
                self.remote = Some(ch.remote_static());
                self.ch = Some(ch);
            }
            Err(e) => {
                self.close(&format!("handshake-failed: {e}"));
                return;
            }
        }
        // The side that read the last handshake message has authenticated everything. The side
        // that wrote it (for example the pairing initiator, before the pre-shared key is proven)
        // waits for the first frame that opens, and keeps resending its last message until then.
        if self.steps.last().is_some_and(|s| !s.mine) {
            self.become_open();
        }
        let early = std::mem::take(&mut self.early);
        for f in early {
            if self.st == SecureState::Closed {
                return;
            }
            self.open_frame(&f);
        }
    }

    fn become_open(&mut self) {
        self.st = SecureState::Open;
        self.timeout_at = None;
        self.actions.push(SecureAction::Open);
    }

    fn open_frame(&mut self, frame: &[u8]) {
        let Some(ch) = self.ch.as_mut() else { return };
        let Ok(plaintext) = ch.open(frame) else {
            self.dropped += 1;
            return;
        };
        if self.st == SecureState::Handshaking {
            self.become_open();
        }
        self.actions.push(SecureAction::Message(plaintext));
    }
}

/// The Noise initiator of two paired devices: the one with the lower public key (byte order).
#[must_use]
pub fn is_initiator(local_public: &[u8], remote_public: &[u8]) -> bool {
    local_public < remote_public
}

#[cfg(feature = "crypto")]
mod crypto_impl {
    use postapad_crypto::{CryptoError, Handshake, SecureChannel};

    use super::{NoiseChannel, NoiseError, NoiseHandshake};

    fn err(e: CryptoError) -> NoiseError {
        NoiseError(e.code())
    }

    impl NoiseHandshake for Handshake {
        type Channel = SecureChannel;

        fn is_finished(&self) -> bool {
            Handshake::is_finished(self)
        }

        fn is_my_turn(&self) -> bool {
            Handshake::is_my_turn(self)
        }

        fn write_message(&mut self) -> Result<Vec<u8>, NoiseError> {
            Handshake::write_message(self).map_err(err)
        }

        fn read_message(&mut self, message: &[u8]) -> Result<(), NoiseError> {
            Handshake::read_message(self, message).map_err(err)
        }

        fn into_secure(self) -> Result<SecureChannel, NoiseError> {
            Handshake::into_secure(self).map_err(err)
        }
    }

    impl NoiseChannel for SecureChannel {
        fn remote_static(&self) -> Vec<u8> {
            SecureChannel::remote_static(self).to_vec()
        }

        fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
            SecureChannel::seal(self, plaintext).map_err(err)
        }

        fn open(&mut self, frame: &[u8]) -> Result<Vec<u8>, NoiseError> {
            SecureChannel::open(self, frame).map_err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    //! The handshake logic over a scripted two-message fake (no cryptography): lossy delivery,
    //! repeats, the writer of the last message waiting for a frame, early frames, timeout.

    use super::*;

    /// Two messages: the initiator writes step 0, the responder step 1. A frame "opens" when it
    /// starts with the byte `0xAA`.
    struct Fake {
        initiator: bool,
        step: usize,
        fail_read: bool,
    }

    struct FakeChannel;

    impl NoiseChannel for FakeChannel {
        fn remote_static(&self) -> Vec<u8> {
            vec![7; 32]
        }
        fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
            let mut out = vec![0xAA];
            out.extend_from_slice(plaintext);
            Ok(out)
        }
        fn open(&mut self, frame: &[u8]) -> Result<Vec<u8>, NoiseError> {
            match frame.split_first() {
                Some((0xAA, rest)) => Ok(rest.to_vec()),
                _ => Err(NoiseError("decrypt")),
            }
        }
    }

    impl NoiseHandshake for Fake {
        type Channel = FakeChannel;
        fn is_finished(&self) -> bool {
            self.step == 2
        }
        fn is_my_turn(&self) -> bool {
            self.step < 2 && (self.step == 0) == self.initiator
        }
        fn write_message(&mut self) -> Result<Vec<u8>, NoiseError> {
            let message = vec![u8::try_from(self.step).unwrap_or(0)];
            self.step += 1;
            Ok(message)
        }
        fn read_message(&mut self, _message: &[u8]) -> Result<(), NoiseError> {
            if self.fail_read {
                return Err(NoiseError("handshake-failed"));
            }
            self.step += 1;
            Ok(())
        }
        fn into_secure(self) -> Result<FakeChannel, NoiseError> {
            Ok(FakeChannel)
        }
    }

    fn link(initiator: bool) -> SecureLink<Fake> {
        SecureLink::new(
            Fake {
                initiator,
                step: 0,
                fail_read: false,
            },
            SecureConfig::default(),
        )
    }

    fn sends(actions: &[SecureAction]) -> Vec<Vec<u8>> {
        actions
            .iter()
            .filter_map(|a| match a {
                SecureAction::Send(b) => Some(b.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn lossy_handshake_completes() {
        let mut i = link(true);
        let mut r = link(false);
        i.start(0);
        r.start(0);
        let first = sends(&i.drain());
        assert_eq!(first, vec![vec![0x01, 0, 0]]);
        assert!(r.drain().is_empty());
        // Step 0 is lost; the initiator resends it after 1 s.
        assert_eq!(i.next_deadline(), Some(1000));
        i.tick(1000);
        let again = sends(&i.drain());
        assert_eq!(again, first);
        r.receive(&again[0]);
        let answer = r.drain();
        assert_eq!(answer, vec![SecureAction::Send(vec![0x01, 1, 1])]);
        // The responder wrote the last message: not open until a frame from the initiator opens.
        assert_eq!(r.state(), SecureState::Handshaking);
        // The answer is lost; a repeat of step 0 (byte for byte) is answered again.
        r.receive(&again[0]);
        assert_eq!(r.drain(), answer);
        // A changed repeat is ignored.
        r.receive(&[0x01, 0, 9]);
        assert!(r.drain().is_empty());
        // The initiator reads the last message: open at once.
        i.receive(&[0x01, 1, 1]);
        assert_eq!(i.drain(), vec![SecureAction::Open]);
        assert_eq!(i.remote_static(), Some(&[7u8; 32][..]));
        i.send(b"hi").unwrap();
        let frame = sends(&i.drain());
        r.receive(&frame[0]);
        assert_eq!(
            r.drain(),
            vec![SecureAction::Open, SecureAction::Message(b"hi".to_vec())]
        );
        assert_eq!(r.next_deadline(), None);
    }

    #[test]
    fn early_frames_wait_for_the_keys() {
        let mut r = link(false);
        r.start(0);
        r.receive(&[0x02, 0xAA, b'x']);
        r.receive(&[0x02, 0x00]);
        assert!(r.drain().is_empty());
        r.receive(&[0x01, 0, 0]);
        assert_eq!(
            r.drain(),
            vec![
                SecureAction::Send(vec![0x01, 1, 1]),
                SecureAction::Open,
                SecureAction::Message(b"x".to_vec()),
            ]
        );
        assert_eq!(r.dropped(), 1);
    }

    #[test]
    fn timeout_and_failures_close() {
        let mut i = link(true);
        i.start(0);
        i.drain();
        assert_eq!(i.send(b"x"), Err(SecureSendError::NotOpen));
        i.tick(15000);
        assert_eq!(
            i.drain(),
            vec![SecureAction::Closed {
                reason: "handshake-timeout".into(),
                close_link: true,
            }]
        );
        let mut r = SecureLink::new(
            Fake {
                initiator: false,
                step: 0,
                fail_read: true,
            },
            SecureConfig::default(),
        );
        r.start(0);
        r.receive(&[0x01, 0, 0]);
        assert_eq!(
            r.drain(),
            vec![SecureAction::Closed {
                reason: "handshake-failed: handshake-failed".into(),
                close_link: true,
            }]
        );
        let mut l = link(true);
        l.start(0);
        l.drain();
        l.link_closed("gone");
        assert_eq!(
            l.drain(),
            vec![SecureAction::Closed {
                reason: "link-closed: gone".into(),
                close_link: false,
            }]
        );
    }

    #[test]
    fn initiator_is_the_lower_key() {
        assert!(is_initiator(&[1, 2], &[1, 3]));
        assert!(!is_initiator(&[2], &[1, 9]));
        assert!(is_initiator(&[1], &[1, 0]));
        assert!(!is_initiator(&[1], &[1]));
    }
}
