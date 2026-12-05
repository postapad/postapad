//! ULID generation and validation (FORMAT.md 4, <https://github.com/ulid/spec>). Monotonic
//! within one generator. Randomness and the clock are injected: this crate does no I/O.

use super::constants::ULID_LENGTH;

/// Crockford base32 alphabet used by ULIDs.
pub const ULID_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LENGTH: usize = 10;
const RANDOM_LENGTH: usize = ULID_LENGTH - TIME_LENGTH;
/// Largest timestamp a ULID can hold: 2^48 - 1 ms.
pub const ULID_MAX_TIME: u64 = (1 << 48) - 1;

/// True when `value` is a ULID string (case-insensitive, first char 0-7).
#[must_use]
pub fn is_ulid(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != ULID_LENGTH || !(b'0'..=b'7').contains(&b[0]) {
        return false;
    }
    b[1..]
        .iter()
        .all(|c| ULID_ALPHABET.contains(&c.to_ascii_uppercase()))
}

/// Compares two ids case-insensitively (section 4).
#[must_use]
pub fn same_ulid(a: &str, b: &str) -> bool {
    a.to_uppercase() == b.to_uppercase()
}

/// The timestamp (Unix ms) stored in a ULID, or `None` for a non-ULID.
#[must_use]
pub fn ulid_time(id: &str) -> Option<u64> {
    if !is_ulid(id) {
        return None;
    }
    let mut t = 0u64;
    for c in id.as_bytes()[..TIME_LENGTH].iter() {
        let v = ULID_ALPHABET
            .iter()
            .position(|a| *a == c.to_ascii_uppercase())?;
        t = t * 32 + v as u64;
    }
    Some(t)
}

/// Errors of `UlidGenerator::generate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UlidError {
    /// Time outside 0..2^48-1.
    TimeOutOfRange,
    /// 2^80 ids in one millisecond.
    RandomOverflow,
}

impl std::fmt::Display for UlidError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UlidError::TimeOutOfRange => f.write_str("ULID time must be in 0..2^48-1"),
            UlidError::RandomOverflow => f.write_str("ULID random part overflow"),
        }
    }
}

impl std::error::Error for UlidError {}

/// Monotonic ULID generator. Within the same millisecond (or when the clock goes backwards)
/// the previous random part is incremented by one, so ids from one generator strictly increase.
pub struct UlidGenerator<R: FnMut(&mut [u8])> {
    random: R,
    last_time: Option<u64>,
    last_random: [u8; RANDOM_LENGTH],
}

impl<R: FnMut(&mut [u8])> UlidGenerator<R> {
    /// `random` fills a byte slice with cryptographically strong random values.
    pub fn new(random: R) -> Self {
        Self {
            random,
            last_time: None,
            last_random: [0; RANDOM_LENGTH],
        }
    }

    /// A new ULID for the given time in Unix milliseconds.
    ///
    /// # Errors
    /// `TimeOutOfRange` for a time above 2^48-1; `RandomOverflow` when the random part overflows.
    pub fn generate(&mut self, time: u64) -> Result<String, UlidError> {
        if time > ULID_MAX_TIME {
            return Err(UlidError::TimeOutOfRange);
        }
        if self.last_time.is_some_and(|last| time <= last) {
            let mut i = RANDOM_LENGTH;
            loop {
                if i == 0 {
                    return Err(UlidError::RandomOverflow);
                }
                i -= 1;
                if self.last_random[i] == 31 {
                    self.last_random[i] = 0;
                } else {
                    self.last_random[i] += 1;
                    break;
                }
            }
        } else {
            let mut bytes = [0u8; RANDOM_LENGTH];
            (self.random)(&mut bytes);
            // 256 is a multiple of 32, so the low 5 bits of a uniform byte are uniform.
            for (dst, b) in self.last_random.iter_mut().zip(bytes) {
                *dst = b & 31;
            }
            self.last_time = Some(time);
        }
        let t = self.last_time.unwrap_or(time);
        let mut out = String::with_capacity(ULID_LENGTH);
        for i in (0..TIME_LENGTH).rev() {
            out.push(ULID_ALPHABET[((t >> (5 * i)) & 31) as usize] as char);
        }
        for v in self.last_random {
            out.push(ULID_ALPHABET[v as usize] as char);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates() {
        assert!(is_ulid("01JFD3Q8ZK7W2N5V9XGMRT4B6C"));
        assert!(is_ulid("01jfd3q8zk7w2n5v9xgmrt4b6c"));
        assert!(!is_ulid("81JFD3Q8ZK7W2N5V9XGMRT4B6C"));
        assert!(!is_ulid("01JFD3Q8ZK7W2N5V9XGMRT4B6I"));
        assert!(!is_ulid("01JFD3Q8ZK7W2N5V9XGMRT4B6"));
    }

    #[test]
    fn monotonic_and_time() {
        let mut g = UlidGenerator::new(|b: &mut [u8]| b.fill(7));
        let a = g.generate(1_700_000_000_000).unwrap();
        let b = g.generate(1_700_000_000_000).unwrap();
        let c = g.generate(1_699_999_999_999).unwrap();
        assert!(a < b && b < c);
        assert_eq!(ulid_time(&a), Some(1_700_000_000_000));
        assert!(is_ulid(&a));
        assert_eq!(
            g.generate(ULID_MAX_TIME + 1),
            Err(UlidError::TimeOutOfRange)
        );
    }

    #[test]
    fn random_overflow() {
        let mut g = UlidGenerator::new(|b: &mut [u8]| b.fill(31));
        g.generate(5).unwrap();
        assert_eq!(g.generate(5), Err(UlidError::RandomOverflow));
    }
}
