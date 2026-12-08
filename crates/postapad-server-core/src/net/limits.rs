//! Per-address limits before authentication: open connections per address and in total, and invite
//! attempts per address and hour. Addresses live only in memory and are never logged.
//!
//! An address here is a limit key ([`limit_key`]): an IPv4 address, or the /64 network of an IPv6
//! address (one home or phone usually gets a whole /64, so counting single IPv6 addresses would let
//! one client pass every limit by changing its address).
//!
//! Two kinds of slot: a TCP slot for a connection that has not become a WebSocket yet (an HTTP
//! request in progress), and a WebSocket slot for an open link. Both kinds are bounded per address
//! and in total, so slow or idle HTTP connections cannot use up the server's sockets either.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv6Addr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::Shared;

const HOUR: Duration = Duration::from_secs(3600);

/// The key an address is counted under: IPv4 as is (also when written as IPv6), IPv6 by its /64.
#[must_use]
pub(crate) fn limit_key(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(Ipv6Addr::from(u128::from(v6) & !u128::from(u64::MAX))),
        },
    }
}

#[derive(Default)]
struct Counter {
    open: HashMap<IpAddr, u32>,
    total: u32,
}

impl Counter {
    /// Takes one slot for `key` (`None`: no per-address limit, only the total).
    fn take(&mut self, key: Option<IpAddr>, per_key: u32, total: u32) -> bool {
        let n = key.and_then(|k| self.open.get(&k).copied()).unwrap_or(0);
        if self.total >= total || (key.is_some() && n >= per_key) {
            return false;
        }
        self.total += 1;
        if let Some(k) = key {
            self.open.insert(k, n + 1);
        }
        true
    }

    fn release(&mut self, key: Option<IpAddr>) {
        self.total = self.total.saturating_sub(1);
        if let Some(k) = key
            && let Some(n) = self.open.get_mut(&k)
        {
            *n = n.saturating_sub(1);
            if *n == 0 {
                self.open.remove(&k);
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Limits {
    ws: Counter,
    tcp: Counter,
    invites: HashMap<Who, VecDeque<Instant>>,
}

/// Whose invite attempts are counted: a client address, or a relayed device by its key (relayed
/// devices all reach the server from this computer, so they must not share one address's budget).
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) enum Who {
    Addr(IpAddr),
    Peer(String),
}

/// One open WebSocket link; releases its slot when dropped.
pub(crate) struct ConnSlot {
    shared: Arc<Shared>,
    key: IpAddr,
}

impl Drop for ConnSlot {
    fn drop(&mut self) {
        let mut l = self
            .shared
            .limits
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        l.ws.release(Some(self.key));
    }
}

/// Takes a WebSocket slot for the client address `ip`, or `None` when the address or the server is
/// at its limit.
pub(crate) fn take_slot(shared: &Arc<Shared>, ip: IpAddr) -> Option<ConnSlot> {
    let c = &shared.config.limits;
    let key = limit_key(ip);
    let taken = shared
        .limits
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .ws
        .take(Some(key), c.max_connections_per_ip, c.max_connections);
    taken.then(|| ConnSlot {
        shared: shared.clone(),
        key,
    })
}

/// One accepted TCP connection that is not (yet) a WebSocket; releases its slot when dropped.
pub(crate) struct TcpSlot {
    shared: Arc<Shared>,
    key: Option<IpAddr>,
}

impl Drop for TcpSlot {
    fn drop(&mut self) {
        let mut l = self
            .shared
            .limits
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        l.tcp.release(self.key);
    }
}

/// Takes a slot for a TCP connection from `peer` before its HTTP request is read. A trusted proxy
/// carries many clients, so only the total limit applies to it.
pub(crate) fn take_tcp_slot(shared: &Arc<Shared>, peer: IpAddr) -> Option<TcpSlot> {
    let c = &shared.config.limits;
    let key = (!shared.is_trusted_proxy(peer)).then(|| limit_key(peer));
    let taken = shared
        .limits
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .tcp
        .take(key, c.max_connections_per_ip, c.max_connections);
    taken.then(|| TcpSlot {
        shared: shared.clone(),
        key,
    })
}

/// Counts one invite attempt for the client address `ip`; false when the address used up its
/// attempts this hour.
pub(crate) fn invite_attempt(shared: &Shared, ip: IpAddr) -> bool {
    invite_attempt_by(shared, Who::Addr(limit_key(ip)))
}

/// Counts one invite attempt of a relayed device (its Noise key, lower-case hex).
pub(crate) fn peer_invite_attempt(shared: &Shared, key: &str) -> bool {
    invite_attempt_by(shared, Who::Peer(key.to_string()))
}

fn invite_attempt_by(shared: &Shared, who: Who) -> bool {
    let max = shared.config.limits.invite_attempts_per_hour as usize;
    let now = Instant::now();
    let mut l = shared
        .limits
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    // Forget old entries of every address, so the map cannot grow without bound.
    l.invites.retain(|_, q| {
        while q.front().is_some_and(|t| now.duration_since(*t) >= HOUR) {
            q.pop_front();
        }
        !q.is_empty()
    });
    let q = l.invites.entry(who).or_default();
    if q.len() >= max {
        return false;
    }
    q.push_back(now);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipv6_addresses_count_per_64_and_mapped_ipv4_as_ipv4() {
        let k = |s: &str| limit_key(s.parse().unwrap());
        assert_eq!(k("2001:db8:1:2:aaaa::1"), k("2001:db8:1:2:bbbb::2"));
        assert_ne!(k("2001:db8:1:2::1"), k("2001:db8:1:3::1"));
        assert_eq!(k("::ffff:192.0.2.7"), k("192.0.2.7"));
        assert_eq!(k("192.0.2.7").to_string(), "192.0.2.7");
        assert_eq!(k("2001:db8:1:2:3:4:5:6").to_string(), "2001:db8:1:2::");
    }

    #[test]
    fn relayed_devices_have_their_own_invite_budget() {
        let tmp = tempfile::tempdir().unwrap();
        let data = crate::data::DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
        let config = crate::config::parse(
            "[limits]
invite_attempts_per_hour = 2
",
        )
        .unwrap();
        let server = super::super::Server::with_config(data, config).unwrap();
        let shared = &server.shared;
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        assert!(peer_invite_attempt(shared, &a));
        assert!(peer_invite_attempt(shared, &a));
        assert!(!peer_invite_attempt(shared, &a));
        // Another device, and the loopback address itself, are not affected.
        assert!(peer_invite_attempt(shared, &b));
        let lo = "127.0.0.1".parse().unwrap();
        assert!(invite_attempt(shared, lo));
        assert!(invite_attempt(shared, lo));
        assert!(!invite_attempt(shared, lo));
    }

    #[test]
    fn counters_bound_each_key_and_the_total() {
        let mut c = Counter::default();
        let a = Some(limit_key("10.0.0.1".parse().unwrap()));
        let b = Some(limit_key("10.0.0.2".parse().unwrap()));
        assert!(c.take(a, 2, 3));
        assert!(c.take(a, 2, 3));
        assert!(!c.take(a, 2, 3));
        assert!(c.take(b, 2, 3));
        // The total is reached, also for an address with room and for an unkeyed (proxy) slot.
        assert!(!c.take(b, 2, 3));
        assert!(!c.take(None, 2, 3));
        c.release(a);
        assert!(c.take(None, 2, 3));
        c.release(None);
        c.release(a);
        c.release(b);
        assert_eq!((c.total, c.open.len()), (0, 0));
    }
}
