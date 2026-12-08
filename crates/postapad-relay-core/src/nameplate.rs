//! Nameplates: the public numbers (1-9999) of short codes, assigned by the relay.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::config::Entropy;

const MAX_NUMBER: u16 = 9999;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    /// Usable while `now < expires`.
    expires: u64,
    /// The number may be handed out again once `now >= free_at`.
    free_at: u64,
    /// The connection that allocated it (0 when unknown).
    #[serde(default)]
    owner_conn: u64,
    /// The address key of that connection (0 when unknown).
    #[serde(default)]
    owner_ip: u64,
}

/// What a join sees when it names a nameplate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameplateStatus {
    /// Allocated and open; `remaining_ms` is the lifetime left.
    Active {
        /// Milliseconds until it expires.
        remaining_ms: u64,
    },
    /// Ran out or was closed, and the number is still reserved: `nameplate-expired`.
    Expired,
    /// Not allocated: `unknown-room`.
    Unknown,
}

/// The nameplate table. A number is reserved for a lifetime plus an equal tombstone period after it
/// ends, so a stale code cannot silently meet a newer pairing that reused the number.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Nameplates {
    entries: BTreeMap<u16, Entry>,
}

impl Nameplates {
    /// An empty table.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn is_free(&self, n: u16, now: u64) -> bool {
        self.entries.get(&n).is_none_or(|e| e.free_at <= now)
    }

    /// Numbers still open at `now` that `conn` allocated.
    #[must_use]
    pub fn open_by_conn(&self, conn: u64, now: u64) -> usize {
        self.entries
            .values()
            .filter(|e| now < e.expires && e.owner_conn == conn)
            .count()
    }

    /// Numbers still open at `now` that connections of the address key `ip` allocated.
    #[must_use]
    pub fn open_by_ip(&self, ip: u64, now: u64) -> usize {
        self.entries
            .values()
            .filter(|e| now < e.expires && e.owner_ip == ip)
            .count()
    }

    /// Allocates a free random number valid for `ttl_ms` to `owner` (connection id, address key);
    /// `None` when all 9,999 are reserved.
    pub fn allocate(
        &mut self,
        now: u64,
        ttl_ms: u64,
        owner: (u64, u64),
        rng: &mut dyn Entropy,
    ) -> Option<u16> {
        let pick = |rng: &mut dyn Entropy| {
            let mut b = [0u8; 4];
            rng.fill(&mut b);
            (u32::from_le_bytes(b) % u32::from(MAX_NUMBER)) as u16 + 1
        };
        let mut n = pick(rng);
        let mut found = self.is_free(n, now);
        for _ in 0..16 {
            if found {
                break;
            }
            n = pick(rng);
            found = self.is_free(n, now);
        }
        if !found {
            // Crowded table: scan from the random start for the next free number.
            let start = n;
            let mut c = start;
            loop {
                c = if c >= MAX_NUMBER { 1 } else { c + 1 };
                if self.is_free(c, now) {
                    n = c;
                    found = true;
                    break;
                }
                if c == start {
                    break;
                }
            }
        }
        if !found {
            return None;
        }
        let expires = now + ttl_ms;
        self.entries.insert(
            n,
            Entry {
                expires,
                free_at: expires + ttl_ms,
                owner_conn: owner.0,
                owner_ip: owner.1,
            },
        );
        Some(n)
    }

    /// The state of `n` at `now`.
    #[must_use]
    pub fn status(&self, n: u16, now: u64) -> NameplateStatus {
        match self.entries.get(&n) {
            Some(e) if now < e.expires => NameplateStatus::Active {
                remaining_ms: e.expires - now,
            },
            Some(e) if now < e.free_at => NameplateStatus::Expired,
            _ => NameplateStatus::Unknown,
        }
    }

    /// Ends the nameplate now (the code has been used). The number stays reserved for `hold_ms`
    /// (at most as long as its normal reservation), so a stale code cannot meet a newer pairing but
    /// a used number does not stay out of circulation for a whole lifetime.
    pub fn close(&mut self, n: u16, now: u64, hold_ms: u64) {
        if let Some(e) = self.entries.get_mut(&n)
            && now < e.expires
        {
            e.expires = now;
            e.free_at = (now + hold_ms).min(e.free_at);
        }
    }

    /// Forgets numbers whose reservation is over.
    pub fn sweep(&mut self, now: u64) {
        self.entries.retain(|_, e| e.free_at > now);
    }

    /// The next time [`Nameplates::sweep`] changes anything.
    #[must_use]
    pub fn next_deadline(&self) -> Option<u64> {
        self.entries.values().map(|e| e.free_at).min()
    }

    /// Numbers that cannot be handed out at `now` (open, or still reserved after they ended).
    #[must_use]
    pub fn reserved(&self, now: u64) -> usize {
        self.entries.values().filter(|e| now < e.free_at).count()
    }

    /// Number of reserved entries (active or tombstoned).
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// True when nothing is reserved.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}
