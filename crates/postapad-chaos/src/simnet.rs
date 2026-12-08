//! In-process seeded network on a virtual clock.
//!
//! Nodes exchange byte messages. [`SimNet::send`] applies the profile's drop / duplicate /
//! reorder / delay faults; cut windows (disconnects and the outage) and explicit
//! [`SimNet::partition`]s kill both new sends and messages still in flight. Time only moves when
//! the test calls [`SimNet::advance_to`], so there is no sleeping and no dependence on machine
//! speed. Messages carry no meaning to the network: it never inspects the bytes.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

use crate::profile::Profile;
use crate::rng::Rng;
use crate::schedule::{self, Fate, Window};

pub type NodeId = u32;

/// One message handed to its receiver.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Delivery {
    pub at_ms: u64,
    pub from: NodeId,
    pub to: NodeId,
    pub bytes: Vec<u8>,
}

/// Counters, useful to assert that a seed really exercised a fault.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    pub sent: u64,
    pub delivered: u64,
    pub dropped: u64,
    pub duplicated: u64,
    pub reordered: u64,
    /// Lost because the link was cut or partitioned (at send or while in flight).
    pub cut: u64,
}

#[derive(Debug)]
struct Pending {
    d: Delivery,
    seq: u64,
}

impl PartialEq for Pending {
    fn eq(&self, o: &Self) -> bool {
        (self.d.at_ms, self.seq) == (o.d.at_ms, o.seq)
    }
}
impl Eq for Pending {}
impl PartialOrd for Pending {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Pending {
    // Reversed so the BinaryHeap pops the earliest delivery first.
    fn cmp(&self, o: &Self) -> Ordering {
        (o.d.at_ms, o.seq).cmp(&(self.d.at_ms, self.seq))
    }
}

/// The seeded network.
pub struct SimNet {
    now: u64,
    seq: u64,
    rng: Rng,
    profile: Profile,
    windows: Vec<Window>,
    partitions: BTreeSet<(NodeId, NodeId)>,
    queue: BinaryHeap<Pending>,
    /// Latest scheduled delivery per directed link, to keep non-reordered traffic FIFO.
    watermark: BTreeMap<(NodeId, NodeId), u64>,
    stats: Stats,
}

fn key(a: NodeId, b: NodeId) -> (NodeId, NodeId) {
    (a.min(b), a.max(b))
}

impl SimNet {
    #[must_use]
    pub fn new(seed: u64, profile: Profile) -> Self {
        Self {
            now: 0,
            seq: 0,
            rng: Rng::new(seed).fork(0x4e45_5400),
            windows: schedule::windows(&profile, seed),
            profile,
            partitions: BTreeSet::new(),
            queue: BinaryHeap::new(),
            watermark: BTreeMap::new(),
            stats: Stats::default(),
        }
    }

    #[must_use]
    pub fn now_ms(&self) -> u64 {
        self.now
    }

    #[must_use]
    pub fn stats(&self) -> Stats {
        self.stats
    }

    /// The scheduled cut windows, so a test can drive reconnects at `end_ms`.
    #[must_use]
    pub fn windows(&self) -> &[Window] {
        &self.windows
    }

    /// Number of cuts that have started so far. A change tells a session it was disconnected.
    #[must_use]
    pub fn epoch(&self) -> usize {
        self.windows
            .iter()
            .filter(|w| w.start_ms <= self.now)
            .count()
    }

    /// Cut the link between two nodes until [`SimNet::heal`].
    pub fn partition(&mut self, a: NodeId, b: NodeId) {
        self.partitions.insert(key(a, b));
    }

    pub fn heal(&mut self, a: NodeId, b: NodeId) {
        self.partitions.remove(&key(a, b));
    }

    pub fn heal_all(&mut self) {
        self.partitions.clear();
    }

    /// True when a message between the two nodes would currently get through.
    #[must_use]
    pub fn is_up(&self, a: NodeId, b: NodeId) -> bool {
        self.up_at(a, b, self.now)
    }

    fn up_at(&self, a: NodeId, b: NodeId, t: u64) -> bool {
        !self.partitions.contains(&key(a, b)) && !schedule::is_down(&self.windows, t)
    }

    /// Queue a message from `from` to `to` at the current virtual time.
    pub fn send(&mut self, from: NodeId, to: NodeId, bytes: &[u8]) {
        self.stats.sent += 1;
        let fate = schedule::decide(&self.profile, &mut self.rng);
        if !self.up_at(from, to, self.now) {
            self.stats.cut += 1;
            return;
        }
        match fate {
            Fate::Drop => self.stats.dropped += 1,
            Fate::Deliver {
                delay_ms,
                copies,
                reordered,
            } => {
                let mut at = self.now + delay_ms;
                let wm = self.watermark.entry((from, to)).or_insert(0);
                if reordered {
                    self.stats.reordered += 1;
                } else {
                    at = at.max(*wm);
                    *wm = at;
                }
                if copies > 1 {
                    self.stats.duplicated += 1;
                }
                for _ in 0..copies {
                    self.seq += 1;
                    self.queue.push(Pending {
                        d: Delivery {
                            at_ms: at,
                            from,
                            to,
                            bytes: bytes.to_vec(),
                        },
                        seq: self.seq,
                    });
                }
            }
        }
    }

    /// Move the clock to `t_ms` (never backwards) and return everything delivered on the way, in
    /// delivery order. Messages whose link is down at their delivery time are lost.
    pub fn advance_to(&mut self, t_ms: u64) -> Vec<Delivery> {
        let target = t_ms.max(self.now);
        let mut out = Vec::new();
        while self.queue.peek().is_some_and(|p| p.d.at_ms <= target) {
            let Some(p) = self.queue.pop() else { break };
            if self.up_at(p.d.from, p.d.to, p.d.at_ms) {
                self.stats.delivered += 1;
                out.push(p.d);
            } else {
                self.stats.cut += 1;
            }
        }
        self.now = target;
        out
    }

    pub fn advance(&mut self, dt_ms: u64) -> Vec<Delivery> {
        self.advance_to(self.now.saturating_add(dt_ms))
    }

    /// Time of the next scheduled delivery, if any.
    #[must_use]
    pub fn next_delivery_ms(&self) -> Option<u64> {
        self.queue.peek().map(|p| p.d.at_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(seed: u64) -> (Vec<Delivery>, Stats) {
        let mut net = SimNet::new(seed, Profile::standard());
        let mut got = Vec::new();
        for i in 0..2000u32 {
            net.send(1, 2, &i.to_be_bytes());
            got.extend(net.advance(50));
        }
        got.extend(net.advance(600_000));
        (got, net.stats())
    }

    #[test]
    fn same_seed_same_outcome() {
        for seed in 0..8 {
            assert_eq!(run(seed), run(seed));
        }
        assert_ne!(run(1).0, run(2).0);
    }

    #[test]
    fn standard_profile_exercises_every_fault() {
        let (_, s) = run(5);
        assert!(
            s.dropped > 0 && s.duplicated > 0 && s.reordered > 0 && s.cut > 0,
            "{s:?}"
        );
    }

    #[test]
    fn clean_net_is_fifo_and_lossless() {
        let mut net = SimNet::new(1, Profile::clean());
        for i in 0..100u8 {
            net.send(1, 2, &[i]);
        }
        let got = net.advance(0);
        assert_eq!(got.len(), 100);
        assert!(
            got.iter()
                .enumerate()
                .all(|(i, d)| d.bytes == [u8::try_from(i).unwrap()])
        );
    }

    #[test]
    fn partition_kills_in_flight_and_heal_restores() {
        let mut p = Profile::clean();
        p.latency_ms = (100, 100);
        let mut net = SimNet::new(1, p);
        net.send(1, 2, &[1]);
        net.partition(2, 1);
        assert!(net.advance(200).is_empty());
        assert_eq!(net.stats().cut, 1);
        net.send(1, 2, &[2]);
        assert_eq!(net.stats().cut, 2);
        net.heal(1, 2);
        net.send(1, 2, &[3]);
        let got = net.advance(200);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].bytes, [3]);
    }

    #[test]
    fn outage_window_blocks_then_reconnects() {
        let mut p = Profile::clean();
        p.outage = Some((1_000, 5_000));
        let mut net = SimNet::new(1, p);
        net.advance_to(1_500);
        assert_eq!(net.epoch(), 1);
        assert!(!net.is_up(1, 2));
        net.advance_to(6_000);
        assert!(net.is_up(1, 2));
    }
}
