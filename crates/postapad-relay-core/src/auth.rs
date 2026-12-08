//! Auth hook. The core asks an [`Auth`] implementation once per connection, when `hello` arrives.

use postapad_protocol::AuthToken;
use sha2::{Digest, Sha256};

/// Answer of an auth check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthDecision {
    /// Let the connection in.
    Allow,
    /// A token is needed and none was sent (`auth-required`).
    Required,
    /// The token is not accepted (`auth-failed`).
    Denied,
}

/// Decides whether a connection may use the relay. Hosts can implement it for their own schemes
/// (for example a verified signed token); the core only learns the decision.
pub trait Auth {
    /// Checks the token of a `hello` (`None` when it had none).
    fn check(&self, token: Option<&AuthToken>) -> AuthDecision;
}

/// Auth mode `public`: everyone is allowed; a token, if sent, is ignored. Rate limits still apply.
#[derive(Debug, Clone, Copy, Default)]
pub struct PublicAuth;

impl Auth for PublicAuth {
    fn check(&self, _token: Option<&AuthToken>) -> AuthDecision {
        AuthDecision::Allow
    }
}

/// Auth mode `token`: the relay stores SHA-256 hashes of the allowed tokens, never the tokens.
#[derive(Clone, Default)]
pub struct TokenAuth {
    hashes: Vec<[u8; 32]>,
}

impl std::fmt::Debug for TokenAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "TokenAuth({} hashes)", self.hashes.len())
    }
}

/// SHA-256 of a token, the form relay configuration stores.
#[must_use]
pub fn hash_token(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

impl TokenAuth {
    /// Allows tokens whose SHA-256 is one of `hashes`.
    #[must_use]
    pub fn new(hashes: Vec<[u8; 32]>) -> Self {
        Self { hashes }
    }
}

impl Auth for TokenAuth {
    fn check(&self, token: Option<&AuthToken>) -> AuthDecision {
        let Some(token) = token else {
            return AuthDecision::Required;
        };
        let got = hash_token(token.expose());
        // Look at every stored hash and every byte: no early exit that depends on the token.
        let mut hit = 0u8;
        for h in &self.hashes {
            let mut diff = 0u8;
            for (a, b) in h.iter().zip(got.iter()) {
                diff |= a ^ b;
            }
            hit |= u8::from(diff == 0);
        }
        if hit == 1 {
            AuthDecision::Allow
        } else {
            AuthDecision::Denied
        }
    }
}
