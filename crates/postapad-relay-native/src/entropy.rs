//! Operating-system randomness for session ids, resume tokens and nameplates.

use postapad_relay_core::Entropy;

/// `getrandom`-backed [`Entropy`]. If the OS cannot give random bytes the relay must not carry on with
/// guessable tokens, so this panics (the process supervisor restarts it).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsEntropy;

impl Entropy for OsEntropy {
    fn fill(&mut self, dest: &mut [u8]) {
        getrandom::fill(dest).expect("operating system random source unavailable");
    }
}
