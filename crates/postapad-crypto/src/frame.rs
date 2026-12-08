//! Encrypted frames after a handshake.
//!
//! Frame = `counter` (8 bytes, big-endian) ‖ ChaCha20-Poly1305 ciphertext and 16-byte tag, with
//! the counter as the AEAD nonce and the keys of the finished Noise handshake (one key per
//! direction). The sender's counter starts at 0 and only goes up, so a nonce is never reused under
//! one key; a new link or reconnection is a new handshake with new keys. The receiver accepts
//! frames in any order within a window of the last [`REPLAY_WINDOW`] counters and each counter
//! once, so frames survive loss, duplication and reordering.

use snow::StatelessTransportState;

use crate::CryptoError;
use crate::keys::KEY_LEN;
use crate::noise::HANDSHAKE_HASH_LEN;

/// Length of the counter in front of every frame.
pub const FRAME_HEADER_LEN: usize = 8;
/// Length of the authentication tag.
pub const FRAME_TAG_LEN: usize = 16;
/// Bytes a frame adds to its plaintext.
pub const FRAME_OVERHEAD: usize = FRAME_HEADER_LEN + FRAME_TAG_LEN;
/// Largest frame: the largest relay forwarder payload.
pub const MAX_FRAME_LEN: usize = 65_536;
/// Largest plaintext of one frame.
pub const MAX_PLAINTEXT_LEN: usize = MAX_FRAME_LEN - FRAME_OVERHEAD;
/// How far behind the highest opened counter a frame may be.
pub const REPLAY_WINDOW: u64 = 1024;

const WINDOW_WORDS: usize = (REPLAY_WINDOW / 64) as usize;

/// The two directions of a finished handshake.
pub struct SecureChannel {
    transport: StatelessTransportState,
    next_send: u64,
    window: ReplayWindow,
    remote_static: [u8; KEY_LEN],
    handshake_hash: [u8; HANDSHAKE_HASH_LEN],
}

impl SecureChannel {
    pub(crate) fn new(
        transport: StatelessTransportState,
        remote_static: [u8; KEY_LEN],
        handshake_hash: [u8; HANDSHAKE_HASH_LEN],
    ) -> Self {
        SecureChannel {
            transport,
            next_send: 0,
            window: ReplayWindow::default(),
            remote_static,
            handshake_hash,
        }
    }

    /// Encrypts one frame with the next counter.
    ///
    /// # Errors
    /// [`CryptoError::TooLarge`] over [`MAX_PLAINTEXT_LEN`], [`CryptoError::Exhausted`] when the
    /// counter is used up.
    pub fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if plaintext.len() > MAX_PLAINTEXT_LEN {
            return Err(CryptoError::TooLarge);
        }
        // u64::MAX is reserved (Noise forbids it as a nonce).
        if self.next_send == u64::MAX {
            return Err(CryptoError::Exhausted);
        }
        let counter = self.next_send;
        let mut frame = vec![0u8; FRAME_HEADER_LEN + plaintext.len() + FRAME_TAG_LEN];
        frame[..FRAME_HEADER_LEN].copy_from_slice(&counter.to_be_bytes());
        let n = self
            .transport
            .write_message(counter, plaintext, &mut frame[FRAME_HEADER_LEN..])
            .map_err(|_| CryptoError::TooLarge)?;
        frame.truncate(FRAME_HEADER_LEN + n);
        self.next_send += 1;
        Ok(frame)
    }

    /// Decrypts one frame from the peer. A frame that fails leaves the channel unchanged.
    ///
    /// # Errors
    /// [`CryptoError::BadFrame`] when shorter than [`FRAME_OVERHEAD`] or with the reserved
    /// counter `2^64 - 1`, [`CryptoError::TooLarge`] over [`MAX_FRAME_LEN`],
    /// [`CryptoError::Stale`] when the counter is [`REPLAY_WINDOW`] or more behind the highest
    /// opened one, [`CryptoError::Replay`] when the counter was opened already,
    /// [`CryptoError::Decrypt`] when the frame does not authenticate.
    pub fn open(&mut self, frame: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if frame.len() > MAX_FRAME_LEN {
            return Err(CryptoError::TooLarge);
        }
        if frame.len() < FRAME_OVERHEAD {
            return Err(CryptoError::BadFrame);
        }
        let (header, body) = frame.split_at(FRAME_HEADER_LEN);
        let counter = u64::from_be_bytes(header.try_into().map_err(|_| CryptoError::BadFrame)?);
        if counter == u64::MAX {
            return Err(CryptoError::BadFrame);
        }
        self.window.check(counter)?;
        let mut plaintext = vec![0u8; body.len()];
        let n = self
            .transport
            .read_message(counter, body, &mut plaintext)
            .map_err(|_| CryptoError::Decrypt)?;
        plaintext.truncate(n);
        self.window.accept(counter);
        Ok(plaintext)
    }

    /// The peer's static public key (authenticated by the handshake).
    #[must_use]
    pub fn remote_static(&self) -> [u8; KEY_LEN] {
        self.remote_static
    }

    /// The final handshake hash (equal on both sides).
    #[must_use]
    pub fn handshake_hash(&self) -> [u8; HANDSHAKE_HASH_LEN] {
        self.handshake_hash
    }

    /// Whether this side started the handshake.
    #[must_use]
    pub fn is_initiator(&self) -> bool {
        self.transport.is_initiator()
    }
}

/// Sliding replay window: `top` is the highest accepted counter plus one (0 = none yet); bit `i`
/// of `seen` marks counter `top - 1 - i` as accepted.
#[derive(Default)]
struct ReplayWindow {
    top: u64,
    seen: [u64; WINDOW_WORDS],
}

impl ReplayWindow {
    fn bit(&self, age: u64) -> bool {
        let age = usize::try_from(age).unwrap_or(usize::MAX);
        (self.seen[age / 64] >> (age % 64)) & 1 == 1
    }

    fn set(&mut self, age: u64) {
        let age = usize::try_from(age).unwrap_or(usize::MAX);
        self.seen[age / 64] |= 1 << (age % 64);
    }

    fn check(&self, counter: u64) -> Result<(), CryptoError> {
        if self.top == 0 || counter >= self.top {
            return Ok(());
        }
        let age = self.top - 1 - counter;
        if age >= REPLAY_WINDOW {
            Err(CryptoError::Stale)
        } else if self.bit(age) {
            Err(CryptoError::Replay)
        } else {
            Ok(())
        }
    }

    /// Records `counter`, which [`ReplayWindow::check`] accepted.
    fn accept(&mut self, counter: u64) {
        if counter < self.top {
            self.set(self.top - 1 - counter);
            return;
        }
        let shift = counter + 1 - self.top;
        if self.top == 0 || shift >= REPLAY_WINDOW {
            self.seen = [0; WINDOW_WORDS];
        } else {
            self.shift_up(usize::try_from(shift).unwrap_or(usize::MAX));
        }
        self.top = counter + 1;
        self.set(0);
    }

    /// Moves every mark `shift` (< window) bits towards older ages.
    fn shift_up(&mut self, shift: usize) {
        let words = shift / 64;
        let bits = shift % 64;
        for i in (0..WINDOW_WORDS).rev() {
            let mut v = 0;
            if i >= words {
                v = self.seen[i - words] << bits;
                if bits > 0 && i > words {
                    v |= self.seen[i - words - 1] >> (64 - bits);
                }
            }
            self.seen[i] = v;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accept(w: &mut ReplayWindow, c: u64) -> Result<(), CryptoError> {
        w.check(c)?;
        w.accept(c);
        Ok(())
    }

    #[test]
    fn window_orders_and_replays() {
        let mut w = ReplayWindow::default();
        assert_eq!(accept(&mut w, 5), Ok(()));
        assert_eq!(accept(&mut w, 2), Ok(()));
        assert_eq!(accept(&mut w, 2), Err(CryptoError::Replay));
        assert_eq!(accept(&mut w, 5), Err(CryptoError::Replay));
        assert_eq!(accept(&mut w, 0), Ok(()));
        assert_eq!(accept(&mut w, 70), Ok(()));
        assert_eq!(accept(&mut w, 2), Err(CryptoError::Replay));
        assert_eq!(accept(&mut w, 3), Ok(()));
        assert_eq!(accept(&mut w, 1093), Ok(()));
        // 1093 - 70 = 1023: still inside, already seen.
        assert_eq!(accept(&mut w, 70), Err(CryptoError::Replay));
        assert_eq!(accept(&mut w, 69), Err(CryptoError::Stale));
        assert_eq!(accept(&mut w, 71), Ok(()));
        assert_eq!(accept(&mut w, 5000), Ok(()));
        assert_eq!(accept(&mut w, 1093), Err(CryptoError::Stale));
        assert_eq!(accept(&mut w, 4999), Ok(()));
    }
}
