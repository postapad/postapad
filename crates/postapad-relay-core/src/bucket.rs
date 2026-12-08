//! Integer token bucket driven by the caller's clock.

use serde::{Deserialize, Serialize};

/// A token bucket with exact integer arithmetic (no floats: the core is deterministic).
///
/// Internally one token is `period_ms` units; the bucket gains `per_period` units per millisecond, so it
/// refills `per_period` tokens every `period_ms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bucket {
    cap: u64,
    gain: u64,
    unit: u64,
    level: u64,
    last: u64,
}

impl Bucket {
    /// A full bucket holding `burst` tokens that refills `per_period` tokens every `period_ms`.
    #[must_use]
    pub fn new(burst: u32, per_period: u32, period_ms: u64, now: u64) -> Self {
        let unit = period_ms.max(1);
        let cap = u64::from(burst.max(1)) * unit;
        Self {
            cap,
            gain: u64::from(per_period.max(1)),
            unit,
            level: cap,
            last: now,
        }
    }

    fn refill(&mut self, now: u64) {
        let dt = now.saturating_sub(self.last);
        self.last = self.last.max(now);
        self.level = self
            .level
            .saturating_add(dt.saturating_mul(self.gain))
            .min(self.cap);
    }

    /// Takes `n` tokens. On failure nothing is taken and the wait in milliseconds is returned
    /// (`u64::MAX` when `n` can never fit).
    ///
    /// # Errors
    /// The milliseconds to wait before `n` tokens will be available.
    pub fn take(&mut self, now: u64, n: u64) -> Result<(), u64> {
        self.refill(now);
        let cost = n.saturating_mul(self.unit);
        if cost > self.cap {
            return Err(u64::MAX);
        }
        if self.level >= cost {
            self.level -= cost;
            Ok(())
        } else {
            Err((cost - self.level).div_ceil(self.gain))
        }
    }

    /// True when the bucket is back at full capacity at `now` (then it carries no information and a
    /// holder may drop it).
    #[must_use]
    pub fn is_full_at(&self, now: u64) -> bool {
        let dt = now.saturating_sub(self.last);
        self.level.saturating_add(dt.saturating_mul(self.gain)) >= self.cap
    }

    /// When the bucket will be full again.
    #[must_use]
    pub fn full_at(&self) -> u64 {
        self.last + (self.cap - self.level).div_ceil(self.gain)
    }

    /// The same bucket written so that only [`Bucket::full_at`] is left: a refill without a take
    /// does not change it (a host can compare two saved forms to skip a write). Turn it back into
    /// a usable bucket with [`Bucket::until_full_at`].
    #[must_use]
    pub fn at_rest(&self) -> Self {
        Self {
            level: self.cap,
            last: self.full_at(),
            ..self.clone()
        }
    }

    /// This bucket at `now`, drained so that it is full again at `full_at` (full when that has
    /// passed). Restores a saved bucket without refilling it.
    #[must_use]
    pub fn until_full_at(mut self, full_at: u64, now: u64) -> Self {
        let missing = full_at
            .saturating_sub(now)
            .saturating_mul(self.gain)
            .min(self.cap);
        self.last = now;
        self.level = self.cap - missing;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::Bucket;

    #[test]
    fn a_bucket_at_rest_restores_to_the_same_level() {
        let mut b = Bucket::new(10, 10, 60_000, 1_000);
        for _ in 0..10 {
            b.take(1_000, 1).unwrap();
        }
        assert!(b.take(1_000, 1).is_err());
        let rest = b.at_rest();
        // A failed take refills without taking: the form at rest does not move.
        assert!(b.take(2_000, 1).is_err());
        assert_eq!(b.at_rest(), rest);
        // Restored later, it is exactly as empty as the live one, not full.
        let mut back = Bucket::new(10, 10, 60_000, 0).until_full_at(rest.full_at(), 3_000);
        let mut live = b.clone();
        assert_eq!(back.take(3_000, 1), live.take(3_000, 1));
        assert_eq!(back.full_at(), live.full_at());
        // After full_at it is full again.
        let full = Bucket::new(10, 10, 60_000, 0).until_full_at(rest.full_at(), rest.full_at());
        assert!(full.is_full_at(rest.full_at()));
    }
}
