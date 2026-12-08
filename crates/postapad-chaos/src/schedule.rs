//! Seeded fault decisions shared by [`crate::SimNet`] and the proxy.

use crate::profile::Profile;
use crate::rng::Rng;

/// A half-open interval `[start_ms, end_ms)` in which the link is down.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// What happens to one message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fate {
    Drop,
    Deliver {
        delay_ms: u64,
        /// 1, or 2 when duplicated.
        copies: u8,
        /// A reordered message does not keep FIFO order with its neighbours.
        reordered: bool,
    },
}

/// The sorted cut windows for a seed: periodic disconnects up to the horizon plus the outage.
#[must_use]
pub fn windows(profile: &Profile, seed: u64) -> Vec<Window> {
    let mut rng = Rng::new(seed).fork(0x5749_4e44);
    let mut out = Vec::new();
    if let Some((lo, hi)) = profile.disconnect_every_ms {
        let mut t = 0u64;
        loop {
            t = t.saturating_add(rng.range(lo, hi));
            if t >= profile.horizon_ms {
                break;
            }
            let len = rng.range(profile.disconnect_for_ms.0, profile.disconnect_for_ms.1);
            out.push(Window {
                start_ms: t,
                end_ms: t.saturating_add(len),
            });
            t = t.saturating_add(len);
        }
    }
    if let Some((at, len)) = profile.outage {
        out.push(Window {
            start_ms: at,
            end_ms: at.saturating_add(len),
        });
    }
    out.sort_by_key(|w| (w.start_ms, w.end_ms));
    out
}

/// True when `t_ms` lies inside any window.
#[must_use]
pub fn is_down(windows: &[Window], t_ms: u64) -> bool {
    windows
        .iter()
        .any(|w| w.start_ms <= t_ms && t_ms < w.end_ms)
}

/// Decide the fate of one data message. Always consumes the same number of draws.
pub fn decide(profile: &Profile, rng: &mut Rng) -> Fate {
    let lost = rng.chance(profile.loss);
    let dup = rng.chance(profile.dup);
    let reordered = rng.chance(profile.reorder);
    let base = rng.range(profile.latency_ms.0, profile.latency_ms.1);
    let jitter = rng.range(0, profile.jitter_ms);
    let extra = rng.range(profile.reorder_extra_ms.0, profile.reorder_extra_ms.1);
    if lost {
        return Fate::Drop;
    }
    Fate::Deliver {
        delay_ms: base + jitter + if reordered { extra } else { 0 },
        copies: if dup { 2 } else { 1 },
        reordered,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_are_reproducible_and_sorted() {
        let p = Profile::standard();
        let a = windows(&p, 42);
        assert_eq!(a, windows(&p, 42));
        assert_ne!(a, windows(&p, 43));
        assert!(a.windows(2).all(|w| w[0].start_ms <= w[1].start_ms));
        assert!(
            a.iter()
                .any(|w| w.start_ms == 30_000 && w.end_ms == 120_000)
        );
    }

    #[test]
    fn clean_profile_never_faults() {
        let p = Profile::clean();
        let mut r = Rng::new(9);
        for _ in 0..1000 {
            assert_eq!(
                decide(&p, &mut r),
                Fate::Deliver {
                    delay_ms: 0,
                    copies: 1,
                    reordered: false
                }
            );
        }
        assert!(windows(&p, 9).is_empty());
    }
}
