//! Randomness. Every random value starts as 32 bytes from the operating system (`getrandom`;
//! `crypto.getRandomValues` in WebAssembly), so a failing generator is an error instead of a
//! panic. [`SeedRng`] stretches one seed for the SPAKE2 scalar; with a fixed seed it gives the
//! deterministic runs that the test vectors need.

use rand_core::{CryptoRng, RngCore};
use sha2::{Digest, Sha256};

use crate::CryptoError;

/// 32 bytes from the operating system's generator.
pub(crate) fn os_seed() -> Result<[u8; 32], CryptoError> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|_| CryptoError::Random)?;
    Ok(seed)
}

/// SHA-256 in counter mode over a 32-byte seed: block `i` is
/// `SHA-256("postapad-seed-rng-v1" ‖ seed ‖ i as u64 big-endian)`. With a uniformly random
/// secret seed the output is indistinguishable from random.
pub(crate) struct SeedRng {
    seed: [u8; 32],
    counter: u64,
    block: [u8; 32],
    used: usize,
}

impl SeedRng {
    pub(crate) fn new(seed: [u8; 32]) -> Self {
        SeedRng {
            seed,
            counter: 0,
            block: [0u8; 32],
            used: 32,
        }
    }

    fn refill(&mut self) {
        let mut h = Sha256::new();
        h.update(b"postapad-seed-rng-v1");
        h.update(self.seed);
        h.update(self.counter.to_be_bytes());
        self.block.copy_from_slice(&h.finalize());
        self.counter += 1;
        self.used = 0;
    }
}

impl RngCore for SeedRng {
    fn next_u32(&mut self) -> u32 {
        let mut b = [0u8; 4];
        self.fill_bytes(&mut b);
        u32::from_le_bytes(b)
    }

    fn next_u64(&mut self) -> u64 {
        let mut b = [0u8; 8];
        self.fill_bytes(&mut b);
        u64::from_le_bytes(b)
    }

    fn fill_bytes(&mut self, dest: &mut [u8]) {
        let mut out = 0;
        while out < dest.len() {
            if self.used == self.block.len() {
                self.refill();
            }
            let n = (self.block.len() - self.used).min(dest.len() - out);
            dest[out..out + n].copy_from_slice(&self.block[self.used..self.used + n]);
            self.used += n;
            out += n;
        }
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
        self.fill_bytes(dest);
        Ok(())
    }
}

impl CryptoRng for SeedRng {}
