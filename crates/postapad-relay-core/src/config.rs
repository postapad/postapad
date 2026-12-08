//! Relay configuration and the entropy source.

use postapad_protocol::consts::{
    DEDUP_WINDOW_SEC, DEFAULT_NAMEPLATE_TTL_SEC, DEFAULT_ROOM_CAPACITY, FORWARD_PAYLOAD_MAX,
    HELLO_TIMEOUT_MS, IDLE_TIMEOUT_MS, MIN_PROTOCOL_V, QUEUE_MAX_AGE_SEC, QUEUE_MAX_MSGS,
    RESUME_WINDOW_SEC, SIGNAL_BODY_MAX,
};
use postapad_protocol::message::IceServer;

/// Source of random bytes, provided by the host (`getrandom`, Web Crypto, ...). The core calls it for
/// session ids, resume tokens (these two must be unpredictable) and nameplate numbers.
pub trait Entropy {
    /// Fills `dest` with random bytes.
    fn fill(&mut self, dest: &mut [u8]);
}

/// Deterministic generator (splitmix64) for tests and simulation. **Not secure**: never use it in a
/// relay that serves real clients.
#[derive(Debug, Clone)]
pub struct SeededEntropy(u64);

impl SeededEntropy {
    /// A generator for `seed`.
    #[must_use]
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    /// Next 64 bits (also handy for test scripts).
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

impl Entropy for SeededEntropy {
    fn fill(&mut self, dest: &mut [u8]) {
        for chunk in dest.chunks_mut(8) {
            let v = self.next_u64().to_le_bytes();
            chunk.copy_from_slice(&v[..chunk.len()]);
        }
    }
}

/// Opt-in ciphertext forwarder. Absent in [`Config::forward`] means off (the default).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForwardConfig {
    /// Largest payload in bytes (at most 65,536).
    pub payload_max: u32,
    /// Bytes per room per rolling day (default 64 MiB).
    pub room_day_bytes: u64,
    /// Bytes per second per room, also the burst (default 1 MiB).
    pub room_bytes_per_sec: u32,
    /// Bytes per IP key per rolling day over all its rooms (default 256 MiB).
    pub ip_day_bytes: u64,
}

impl Default for ForwardConfig {
    fn default() -> Self {
        Self {
            payload_max: FORWARD_PAYLOAD_MAX,
            room_day_bytes: 64 * 1024 * 1024,
            room_bytes_per_sec: 1024 * 1024,
            ip_day_bytes: 256 * 1024 * 1024,
        }
    }
}

/// Relay settings. `Default` gives the limits of PROTOCOL.md section 9.
#[derive(Debug, Clone)]
pub struct Config {
    /// Largest signal body in bytes (at most 16,384).
    pub signal_body: u32,
    /// Seats per room (at least 2).
    pub room_capacity: u32,
    /// Messages per second per connection.
    pub msg_rate: u32,
    /// Message burst per connection.
    pub msg_burst: u32,
    /// A connection silent for this long is closed.
    pub idle_ms: u64,
    /// A connection without `hello` after this long is closed.
    pub hello_timeout_ms: u64,
    /// How long a lost connection's seat is held.
    pub resume_ms: u64,
    /// How long replies are remembered for repeated ids.
    pub dedup_ms: u64,
    /// Queued signals per away seat.
    pub queue_max_msgs: usize,
    /// Longest time a signal waits in a queue.
    pub queue_max_age_ms: u64,
    /// Lifetime of an allocated nameplate (also how long a used or expired number stays reserved).
    pub nameplate_ttl_ms: u64,
    /// How long a number stays reserved after its code was used (`close-nameplate`).
    pub nameplate_closed_hold_ms: u64,
    /// Session (`pair:`) rooms per relay instance.
    pub max_rooms: usize,
    /// Pairing (`nameplate:`) rooms per relay instance, counted apart so neither kind starves the other.
    pub max_pairing_rooms: usize,
    /// Rooms one connection may sit in.
    pub max_rooms_per_conn: usize,
    /// Pairing rooms one connection may sit in.
    pub max_pairing_rooms_per_conn: usize,
    /// Seats (connected or held) all connections of one IP key may hold.
    pub max_seats_per_ip: u32,
    /// Pairing seats one IP key may hold.
    pub max_pairing_seats_per_ip: u32,
    /// Nameplates one connection may have open at once.
    pub max_nameplates_per_conn: u32,
    /// Nameplates one IP key may have open at once.
    pub max_nameplates_per_ip: u32,
    /// Signals queued for away seats, over the whole relay.
    pub max_queued_total: usize,
    /// Concurrent connections per IP key.
    pub max_sockets_per_ip: u32,
    /// `allocate` per IP key per minute.
    pub allocate_per_min: u32,
    /// `allocate` over all IP keys together per minute, applied only while at least
    /// [`Config::allocate_total_from_reserved`] numbers are reserved: many addresses together cannot
    /// fill the nameplate table, and while it is mostly empty a few addresses cannot use the shared
    /// budget up for everyone.
    pub allocate_total_per_min: u32,
    /// How many of the 9,999 nameplate numbers must be reserved before
    /// [`Config::allocate_total_per_min`] applies (0: always).
    pub allocate_total_from_reserved: u32,
    /// `join` per IP key per minute.
    pub joins_per_min: u32,
    /// ICE servers advertised in `welcome` (empty by default: no built-in servers).
    pub ice: Vec<IceServer>,
    /// The forwarder, or `None` for off.
    pub forward: Option<ForwardConfig>,
    /// Oldest client protocol version accepted.
    pub min_client_v: u32,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            signal_body: SIGNAL_BODY_MAX,
            room_capacity: DEFAULT_ROOM_CAPACITY,
            msg_rate: 20,
            msg_burst: 60,
            idle_ms: u64::from(IDLE_TIMEOUT_MS),
            hello_timeout_ms: u64::from(HELLO_TIMEOUT_MS),
            resume_ms: u64::from(RESUME_WINDOW_SEC) * 1000,
            dedup_ms: u64::from(DEDUP_WINDOW_SEC) * 1000,
            queue_max_msgs: QUEUE_MAX_MSGS as usize,
            queue_max_age_ms: u64::from(QUEUE_MAX_AGE_SEC) * 1000,
            nameplate_ttl_ms: u64::from(DEFAULT_NAMEPLATE_TTL_SEC) * 1000,
            nameplate_closed_hold_ms: 60_000,
            max_rooms: 10_000,
            max_pairing_rooms: 2_000,
            max_rooms_per_conn: 32,
            max_pairing_rooms_per_conn: 2,
            max_seats_per_ip: 128,
            max_pairing_seats_per_ip: 16,
            max_nameplates_per_conn: 4,
            max_nameplates_per_ip: 8,
            max_queued_total: 4_096,
            max_sockets_per_ip: 8,
            allocate_per_min: 10,
            allocate_total_per_min: 120,
            allocate_total_from_reserved: 5_000,
            joins_per_min: 30,
            ice: Vec::new(),
            forward: None,
            min_client_v: MIN_PROTOCOL_V,
        }
    }
}

impl Config {
    /// Clamps values to what the protocol allows, so `welcome` is always valid.
    pub(crate) fn sanitized(mut self) -> Self {
        self.signal_body = self.signal_body.clamp(1, SIGNAL_BODY_MAX);
        self.room_capacity = self.room_capacity.max(2);
        self.msg_rate = self.msg_rate.max(1);
        self.msg_burst = self.msg_burst.max(1);
        self.idle_ms = self.idle_ms.max(1000);
        self.hello_timeout_ms = self.hello_timeout_ms.max(1);
        self.resume_ms = self.resume_ms.max(1000);
        self.dedup_ms = self.dedup_ms.max(1);
        self.queue_max_msgs = self.queue_max_msgs.max(1);
        self.nameplate_ttl_ms = self.nameplate_ttl_ms.max(1000);
        self.nameplate_closed_hold_ms = self.nameplate_closed_hold_ms.max(1000);
        self.max_rooms_per_conn = self.max_rooms_per_conn.max(1);
        self.max_pairing_rooms_per_conn = self.max_pairing_rooms_per_conn.max(1);
        self.max_seats_per_ip = self.max_seats_per_ip.max(1);
        self.max_pairing_seats_per_ip = self.max_pairing_seats_per_ip.max(1);
        self.max_nameplates_per_conn = self.max_nameplates_per_conn.max(1);
        self.max_nameplates_per_ip = self.max_nameplates_per_ip.max(1);
        self.allocate_total_per_min = self.allocate_total_per_min.max(1);
        self.min_client_v = self.min_client_v.max(MIN_PROTOCOL_V);
        if let Some(f) = &mut self.forward {
            f.payload_max = f.payload_max.clamp(1, FORWARD_PAYLOAD_MAX);
            f.room_bytes_per_sec = f.room_bytes_per_sec.max(f.payload_max);
            f.ip_day_bytes = f.ip_day_bytes.max(u64::from(f.payload_max));
        }
        self
    }
}
