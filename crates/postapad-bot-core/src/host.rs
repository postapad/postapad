//! The bot host: pairing, queue, claims and the processing of Telegram updates. All state changes go through
//! one mutex and are written to disk before the call returns, so effects have one order (no timers decide it).

use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::command::{self, Command, Notice};
use crate::config::{BotConfig, Clock, SystemClock, Timing};
use crate::envelope::{self, MAX_ENVELOPE};
use crate::i18n::{self, Key, Lang};
use crate::state::{
    CacheNote, Device, Dup, LastNote, Msg, Pending, PendingStatus, ReplyEntry, STATE_VERSION, State,
};
use crate::telegram::{Entity, Message, Update};
use crate::util::{
    base64_decode, base64_encode, is_token_hash, new_device_id, new_ulid, random, rfc3339,
    token_hash, utf16_len, utf16_slice,
};

pub const MAX_DEVICES: usize = 10;
pub const MAX_QUEUE: usize = 1000;
pub const TTL_DAYS: u64 = 30;
pub const MAX_PENDING: usize = 20;
/// Entries the in-memory rate-limit tables may hold before stale ones are dropped.
const MAX_LIMIT_ENTRIES: usize = 20_000;
/// Sockets that have not authenticated yet: per client address and in total.
pub const MAX_PREAUTH_PER_IP: usize = 8;
pub const MAX_PREAUTH_TOTAL: usize = 256;
const DAY_MS: u64 = 86_400_000;
const HOUR_MS: u64 = 3_600_000;
const PAIR_CODE_MS: u64 = 600_000;
const DUP_MS: u64 = 48 * HOUR_MS;
const REPLY_MS: u64 = TTL_DAYS * DAY_MS;
const PAIR_CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// An API-level failure: an HTTP status and an error code of section 4.2.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    pub status: u16,
    pub code: &'static str,
    pub retry_after: Option<u64>,
}

impl ApiError {
    #[must_use]
    pub const fn new(status: u16, code: &'static str) -> ApiError {
        ApiError {
            status,
            code,
            retry_after: None,
        }
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

const BAD_REQUEST: ApiError = ApiError::new(400, "bad-request");
const UNAUTHORIZED: ApiError = ApiError::new(401, "unauthorized");
const INTERNAL: ApiError = ApiError::new(500, "internal");

/// A reply to send to Telegram.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outgoing {
    pub chat_id: i64,
    pub text: String,
    pub entities: Vec<Entity>,
    /// The queued message this reply confirms (for the reply map).
    pub confirms: Option<String>,
}

/// What streams are told.
#[derive(Debug, Clone)]
pub enum Event {
    Message { user: i64, id: String, seq: u64 },
    Gone { user: i64, ids: Vec<String> },
    Claim { user: i64, id: String },
    Choice { user: i64, id: String },
    Removed { device: String },
    Replaced { device: String, generation: u64 },
}

#[derive(Default)]
struct Runtime {
    buckets: HashMap<String, (f64, u64)>,
    windows: HashMap<String, Vec<u64>>,
    next_generation: u64,
    preauth_total: usize,
    preauth_by_ip: HashMap<String, usize>,
}

struct Inner {
    cfg: BotConfig,
    lang: Lang,
    clock: Arc<dyn Clock>,
    timing: Timing,
    state: Mutex<State>,
    store: Option<crate::store::Store>,
    rt: Mutex<Runtime>,
    events: broadcast::Sender<Event>,
    username: Mutex<String>,
}

/// The host. Cheap to clone.
#[derive(Clone)]
pub struct Host(Arc<Inner>);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Control and format characters become spaces, spaces collapse; 1 to 64 characters remain.
fn clean_name(s: &str) -> Option<String> {
    let fmt = |c: char| matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}');
    let spaced: String = s
        .chars()
        .map(|c| if c.is_control() || fmt(c) { ' ' } else { c })
        .collect();
    let name = spaced
        .split(' ')
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    (!name.is_empty() && name.chars().count() <= 64).then_some(name)
}

/// The keys of the least recently used tenth of a full limit table (a full table never resets the limits
/// of the keys that are still active).
fn oldest(by_age: &mut [(u64, String)]) -> Vec<String> {
    by_age.sort_unstable();
    by_age
        .iter()
        .take((MAX_LIMIT_ENTRIES / 10).max(1))
        .map(|(_, k)| k.clone())
        .collect()
}

impl Host {
    /// Waits until every change made so far is on disk (the writer thread applies batches in order). Call
    /// it from a blocking context; for a clean stop and for tests that restart on the same state.
    ///
    /// # Errors
    /// The state could not be written.
    pub fn flush(&self) -> ApiResult<()> {
        self.mutate(|_, _| ())
    }

    /// Opens a host with the system clock and default timing.
    ///
    /// # Errors
    /// The state file exists but cannot be read.
    pub fn new(cfg: BotConfig) -> std::io::Result<Host> {
        Host::with_parts(cfg, Arc::new(SystemClock), Timing::default())
    }

    /// Opens a host with an explicit clock and timing (tests).
    ///
    /// # Errors
    /// The state file exists but cannot be read or parsed.
    pub fn with_parts(
        cfg: BotConfig,
        clock: Arc<dyn Clock>,
        timing: Timing,
    ) -> std::io::Result<Host> {
        cfg.validate()
            .map_err(|m| std::io::Error::new(std::io::ErrorKind::InvalidInput, m))?;
        let (store, mut state) = match cfg.state_path.as_deref() {
            Some(p) => {
                let (s, st) = crate::store::Store::open(p)?;
                (Some(s), st)
            }
            None => (None, State::default()),
        };
        if state.secret.is_empty() {
            state.secret = crate::util::to_hex(&random::<32>());
        }
        state.version = STATE_VERSION;
        let (events, _) = broadcast::channel(1024);
        Ok(Host(Arc::new(Inner {
            lang: Lang::from_config(&cfg.default_language),
            username: Mutex::new(cfg.username.clone().unwrap_or_default()),
            cfg,
            clock,
            timing,
            state: Mutex::new(state),
            store,
            rt: Mutex::new(Runtime::default()),
            events,
        })))
    }

    #[must_use]
    pub fn timing(&self) -> &Timing {
        &self.0.timing
    }

    #[must_use]
    pub fn config(&self) -> &BotConfig {
        &self.0.cfg
    }

    #[must_use]
    pub fn now_ms(&self) -> u64 {
        self.0.clock.now_ms()
    }

    #[must_use]
    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.0.events.subscribe()
    }

    pub fn set_username(&self, name: &str) {
        name.clone_into(&mut lock(&self.0.username));
    }

    #[must_use]
    pub fn username(&self) -> String {
        lock(&self.0.username).clone()
    }

    /// The state as it is written to disk. For tests that check it holds no plaintext.
    #[must_use]
    pub fn state_dump(&self) -> String {
        serde_json::to_string(&*lock(&self.0.state)).unwrap_or_default()
    }

    fn emit(&self, e: Event) {
        let _ = self.0.events.send(e);
    }

    /// Hands the pending file changes and the index to the writer thread (in the order the changes were
    /// made, because this runs under the state lock). The returned receiver says when they are on disk.
    #[allow(clippy::type_complexity)]
    fn submit(
        &self,
        st: &mut State,
    ) -> ApiResult<Option<std::sync::mpsc::Receiver<std::io::Result<()>>>> {
        let Some(store) = self.0.store.as_ref() else {
            st.file_writes.clear();
            st.file_deletes.clear();
            return Ok(None);
        };
        let index = serde_json::to_vec(st).map_err(|_| INTERNAL)?;
        Ok(Some(store.submit(crate::store::Batch {
            index,
            writes: std::mem::take(&mut st.file_writes),
            deletes: std::mem::take(&mut st.file_deletes),
        })))
    }

    /// Waits until a submitted batch is on disk. Never call this with the state lock held.
    #[allow(clippy::type_complexity)]
    fn flushed(rx: Option<std::sync::mpsc::Receiver<std::io::Result<()>>>) -> ApiResult<()> {
        match rx {
            None => Ok(()),
            Some(rx) => rx.recv().map_err(|_| INTERNAL)?.map_err(|_| INTERNAL),
        }
    }

    /// Runs `f` on the state (after the sweep of expired items) and writes the changes to disk. The disk
    /// wait happens after the state lock is released, so blocking I/O never holds up other readers; call
    /// this from a blocking context (see [`Host::blocking`]).
    fn mutate<R>(&self, f: impl FnOnce(&mut State, u64) -> R) -> ApiResult<R> {
        let (r, rx) = {
            let mut st = lock(&self.0.state);
            let now = self.now_ms();
            self.purge(&mut st, now);
            let r = f(&mut st, now);
            (r, self.submit(&mut st)?)
        };
        Self::flushed(rx)?;
        Ok(r)
    }

    /// Runs `f` on the state without writing it, unless the sweep changed something.
    fn read<R>(&self, f: impl FnOnce(&State, u64) -> R) -> ApiResult<R> {
        let (r, rx) = {
            let mut st = lock(&self.0.state);
            let now = self.now_ms();
            let rx = if self.purge(&mut st, now) {
                self.submit(&mut st)?
            } else {
                None
            };
            (f(&st, now), rx)
        };
        Self::flushed(rx)?;
        Ok(r)
    }

    /// Runs a call of this host on the blocking thread pool, so disk waits never stall the async runtime.
    ///
    /// # Errors
    /// `internal` when the blocking task failed.
    pub async fn blocking<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Host) -> T + Send + 'static,
    ) -> ApiResult<T> {
        let h = self.clone();
        tokio::task::spawn_blocking(move || f(&h))
            .await
            .map_err(|_| INTERNAL)
    }

    /// Drops expired messages, reply entries, duplicate keys, pairings and failure counts. Returns whether
    /// anything changed.
    fn purge(&self, st: &mut State, now: u64) -> bool {
        let mut changed = false;
        let mut deleted: Vec<String> = Vec::new();
        for (uid, u) in &mut st.users {
            let gone: Vec<String> = u
                .queue
                .iter()
                .filter(|m| m.expires_ms <= now)
                .map(|m| m.id.clone())
                .collect();
            if !gone.is_empty() {
                deleted.extend(gone.iter().cloned());
                u.queue.retain(|m| m.expires_ms > now);
                self.emit(Event::Gone {
                    user: *uid,
                    ids: gone,
                });
                changed = true;
            }
            let before = u.replies.len();
            u.replies.retain(|r| r.created_ms + REPLY_MS > now);
            changed |= before != u.replies.len();
        }
        st.file_deletes.extend(deleted);
        let n = st.dup.len() + st.pending.len();
        st.dup.retain(|_, d| d.ts + DUP_MS > now);
        st.pending.retain(|p| p.expires_ms + HOUR_MS > now);
        changed |= n != st.dup.len() + st.pending.len();
        for v in st.pair_fails.values_mut() {
            let n = v.len();
            v.retain(|t| *t + HOUR_MS > now);
            changed |= n != v.len();
        }
        st.pair_fails.retain(|_, v| !v.is_empty());
        changed
    }

    /// Sweeps expired items now (the maintenance timer calls this).
    pub fn sweep(&self) {
        let _ = self.mutate(|_, _| ());
        let now = self.now_ms();
        let mut rt = lock(&self.0.rt);
        rt.windows.retain(|_, v| {
            v.retain(|t| *t + HOUR_MS > now);
            !v.is_empty()
        });
        rt.buckets.retain(|_, (_, t)| *t + HOUR_MS > now);
    }

    // ---- rate limits ----

    /// Token bucket: `cap` tokens, one more every `refill_ms`.
    fn bucket(&self, key: &str, cap: f64, refill_ms: f64) -> ApiResult<()> {
        let now = self.now_ms();
        let mut rt = lock(&self.0.rt);
        if rt.buckets.len() >= MAX_LIMIT_ENTRIES {
            rt.buckets.retain(|_, (_, t)| *t + 600_000 > now);
            if rt.buckets.len() >= MAX_LIMIT_ENTRIES {
                let mut by_age: Vec<(u64, String)> =
                    rt.buckets.iter().map(|(k, v)| (v.1, k.clone())).collect();
                for k in oldest(&mut by_age) {
                    rt.buckets.remove(&k);
                }
            }
        }
        let e = rt.buckets.entry(key.to_owned()).or_insert((cap, now));
        #[allow(clippy::cast_precision_loss)]
        let elapsed = now.saturating_sub(e.1) as f64;
        e.0 = (e.0 + elapsed / refill_ms).min(cap);
        e.1 = now;
        if e.0 >= 1.0 {
            e.0 -= 1.0;
            Ok(())
        } else {
            let wait = ((1.0 - e.0) * refill_ms / 1000.0).ceil().max(1.0);
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            Err(ApiError {
                status: 429,
                code: "rate-limited",
                retry_after: Some(wait as u64),
            })
        }
    }

    /// At most `max` hits per `window_ms`.
    fn window(&self, key: &str, max: usize, window_ms: u64) -> ApiResult<()> {
        let now = self.now_ms();
        let mut rt = lock(&self.0.rt);
        if rt.windows.len() >= MAX_LIMIT_ENTRIES {
            rt.windows
                .retain(|_, v| v.last().is_some_and(|t| *t + window_ms > now));
            if rt.windows.len() >= MAX_LIMIT_ENTRIES {
                let mut by_age: Vec<(u64, String)> = rt
                    .windows
                    .iter()
                    .map(|(k, v)| (v.last().copied().unwrap_or(0), k.clone()))
                    .collect();
                for k in oldest(&mut by_age) {
                    rt.windows.remove(&k);
                }
            }
        }
        let hits = rt.windows.entry(key.to_owned()).or_default();
        hits.retain(|t| *t + window_ms > now);
        if hits.len() >= max {
            let wait = hits.first().map_or(1, |t| {
                (*t + window_ms).saturating_sub(now).div_ceil(1000).max(1)
            });
            return Err(ApiError {
                status: 429,
                code: "rate-limited",
                retry_after: Some(wait),
            });
        }
        hits.push(now);
        Ok(())
    }

    // ---- Telegram side ----

    /// The next `getUpdates` offset.
    #[must_use]
    pub fn next_offset(&self) -> Option<i64> {
        lock(&self.0.state).offset
    }

    /// Stores the offset after `update_id` was fully processed.
    ///
    /// # Errors
    /// The state could not be written.
    pub fn commit_offset(&self, update_id: i64) -> ApiResult<()> {
        self.mutate(|st, _| st.offset = Some(update_id + 1))
    }

    /// Notes that the bot's message `bot_message` in `chat` confirmed the queued message `message`.
    ///
    /// # Errors
    /// The state could not be written.
    pub fn record_reply(&self, chat: i64, bot_message: i64, message: &str) -> ApiResult<()> {
        self.mutate(|st, now| {
            if let Some(u) = st.users.get_mut(&chat) {
                u.replies.push(ReplyEntry {
                    chat,
                    bot_message,
                    message: message.to_owned(),
                    note: None,
                    created_ms: now,
                });
            }
        })
    }

    /// Processes one update: queues, pairs or answers. The state is on disk when this returns; the caller
    /// sends the replies and then commits the offset.
    ///
    /// # Errors
    /// The state could not be written.
    pub fn handle_update(&self, upd: &Update) -> ApiResult<Vec<Outgoing>> {
        let Some(m) = upd.message.as_ref().filter(|m| m.chat.kind == "private") else {
            return Ok(Vec::new());
        };
        if m.from.is_none() {
            return Ok(Vec::new());
        }
        let bot = self.username();
        self.mutate(|st, now| self.process(st, now, m, &bot))
    }

    fn process(&self, st: &mut State, now: u64, m: &Message, bot: &str) -> Vec<Outgoing> {
        let Some(from) = m.from.as_ref() else {
            return Vec::new();
        };
        let lang = Lang::pick(from.language_code.as_deref(), self.0.lang);
        let chat = m.chat.id;
        let say = |key: Key| vec![plain(chat, i18n::text(key, lang).to_owned())];
        let paired = self.user_allowed(from.id) && st.devices.values().any(|d| d.user == from.id);
        let Some(text) = m.text.as_deref() else {
            return if paired {
                say(Key::NotText)
            } else {
                Vec::new()
            };
        };
        let reply_code: Option<Option<String>> = m
            .reply_to_message
            .as_ref()
            .filter(|r| r.from.as_ref().is_some_and(|f| f.is_bot))
            .map(|r| {
                r.text.as_deref().and_then(|t| {
                    r.entities
                        .iter()
                        .find(|e| e.kind == "code")
                        .and_then(|e| utf16_slice(t, e.offset, e.length))
                })
            });
        let cmd = command::parse(text, reply_code.as_ref().map(Option::as_deref), bot);
        match &cmd {
            Command::Help => return say(Key::Help),
            Command::Pair { code } => return self.do_pair(st, now, m, code.as_deref(), lang),
            _ if !paired => return Vec::new(),
            Command::Unpair { arg } => {
                return self.do_unpair(st, from.id, chat, arg.as_deref(), lang);
            }
            Command::Empty => return say(Key::Empty),
            _ => {}
        }
        // A stored message.
        let dup_key = format!("{chat}:{}", m.message_id);
        if let Some(d) = st.dup.get(&dup_key) {
            // A redelivery (a crash after the state was written): confirm again, without a target line.
            let mut out = plain(chat, i18n::text(Key::Saved, lang).to_owned());
            out.confirms = Some(d.id.clone());
            return vec![out];
        }
        let Some(user) = st.users.get(&from.id) else {
            return Vec::new();
        };
        if user.queue.len() >= MAX_QUEUE {
            return say(Key::QueueFull);
        }
        let mut cmd_json = cmd.to_json();
        if let (Command::Reply { .. }, Some(rt)) = (&cmd, m.reply_to_message.as_ref())
            && let Some(e) = user
                .replies
                .iter()
                .find(|e| e.chat == chat && e.bot_message == rt.message_id)
        {
            cmd_json["ref"] = json!({"message": e.message, "note": e.note});
        }
        let id = new_ulid(now);
        let plain_msg = json!({
            "v": 1, "id": id, "source": "telegram",
            "received": rfc3339(now),
            "sent": rfc3339(u64::try_from(m.date).unwrap_or(0).saturating_mul(1000)),
            "lang": from.language_code, "text": text, "command": cmd_json,
        });
        let recipients: Vec<&Device> = st.devices.values().filter(|d| d.user == from.id).collect();
        let keys: Vec<String> = recipients.iter().map(|d| d.recipient.clone()).collect();
        let ids: Vec<String> = recipients.iter().map(|d| d.id.clone()).collect();
        let Ok(bytes) = envelope::seal(&id, plain_msg.to_string().as_bytes(), &keys) else {
            return Vec::new();
        };
        let seq = st.seqs.get(&from.id).copied().unwrap_or(0) + 1;
        st.seqs.insert(from.id, seq);
        st.dup.insert(
            dup_key,
            Dup {
                ts: now,
                id: id.clone(),
            },
        );
        st.file_writes.push((id.clone(), bytes.clone()));
        let Some(user) = st.users.get_mut(&from.id) else {
            return Vec::new();
        };
        user.queue.push(Msg {
            id: id.clone(),
            seq,
            received_ms: now,
            expires_ms: now + TTL_DAYS * DAY_MS,
            recipients: ids,
            claim: None,
            choice: None,
            size: bytes.len(),
            envelope: base64_encode(&bytes),
        });
        self.emit(Event::Message {
            user: from.id,
            id: id.clone(),
            seq,
        });
        let mut out = match (&cmd, cmd.canonical()) {
            (
                Command::Plain {
                    notice: Some(Notice::MissingTarget),
                    ..
                },
                _,
            ) => plain(
                chat,
                i18n::text(Key::SavedNoticeMissingTarget, lang).to_owned(),
            ),
            (
                Command::Plain {
                    notice: Some(Notice::BadGroup),
                    ..
                },
                _,
            ) => plain(chat, i18n::text(Key::SavedNoticeBadGroup, lang).to_owned()),
            (_, Some(line)) => {
                let head = i18n::text(Key::SavedTarget, lang);
                Outgoing {
                    chat_id: chat,
                    text: format!("{head}\n{line}"),
                    entities: vec![Entity {
                        kind: "code".to_owned(),
                        offset: utf16_len(head) + 1,
                        length: utf16_len(&line),
                    }],
                    confirms: None,
                }
            }
            _ => plain(chat, i18n::text(Key::Saved, lang).to_owned()),
        };
        out.confirms = Some(id);
        vec![out]
    }

    fn do_pair(
        &self,
        st: &mut State,
        now: u64,
        m: &Message,
        code: Option<&str>,
        lang: Lang,
    ) -> Vec<Outgoing> {
        let Some(from) = m.from.as_ref() else {
            return Vec::new();
        };
        let chat = m.chat.id;
        let say = |key: Key| vec![plain(chat, i18n::text(key, lang).to_owned())];
        let allowed = &self.0.cfg.allowed_users;
        if !allowed.is_empty() && !allowed.contains(&from.id) {
            return say(Key::PairNotAllowed);
        }
        let fails = st.pair_fails.entry(from.id).or_default();
        fails.retain(|t| *t + HOUR_MS > now);
        if fails.len() >= 5 {
            return say(Key::PairRateLimited);
        }
        let secret = st.secret.clone();
        let hit = code.and_then(|c| {
            st.pending.iter().position(|p| {
                p.code_hash == code_hash(&secret, c)
                    && p.status == PendingStatus::Pending
                    && p.expires_ms > now
            })
        });
        let Some(i) = hit else {
            st.pair_fails.entry(from.id).or_default().push(now);
            return say(Key::PairBadCode);
        };
        if st.devices.values().filter(|d| d.user == from.id).count() >= MAX_DEVICES {
            st.pending[i].status = PendingStatus::TooManyDevices;
            return say(Key::TooManyDevices);
        }
        let p = st.pending.remove(i);
        let mut id = new_device_id();
        while st.devices.contains_key(&id) {
            id = new_device_id();
        }
        st.devices.insert(
            id.clone(),
            Device {
                id,
                user: from.id,
                name: p.device_name.clone(),
                recipient: p.device_key,
                token_hash: p.token_hash,
                paired_ms: now,
            },
        );
        let name = [
            from.first_name.as_str(),
            from.last_name.as_deref().unwrap_or(""),
        ]
        .iter()
        .filter(|s| !s.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
        let user = st.users.entry(from.id).or_default();
        user.chat_id = chat;
        user.name = name;
        user.username.clone_from(&from.username);
        if user.ask.is_empty() {
            "off".clone_into(&mut user.ask);
        }
        vec![plain(
            chat,
            i18n::text(Key::PairOk, lang).replace("{}", &p.device_name),
        )]
    }

    fn do_unpair(
        &self,
        st: &mut State,
        uid: i64,
        chat: i64,
        arg: Option<&str>,
        lang: Lang,
    ) -> Vec<Outgoing> {
        let mut mine: Vec<(u64, String, String)> = st
            .devices
            .values()
            .filter(|d| d.user == uid)
            .map(|d| (d.paired_ms, d.id.clone(), d.name.clone()))
            .collect();
        mine.sort();
        let pick: Option<Vec<String>> = match arg {
            None => None,
            Some("all") => Some(mine.iter().map(|d| d.1.clone()).collect()),
            Some(a) => a
                .parse::<usize>()
                .ok()
                .and_then(|n| n.checked_sub(1).and_then(|i| mine.get(i)))
                .or_else(|| mine.iter().find(|d| d.2 == a))
                .map(|d| vec![d.1.clone()]),
        };
        let Some(ids) = pick else {
            let mut text = i18n::text(Key::UnpairList, lang).to_owned();
            for (i, d) in mine.iter().enumerate() {
                let _ = write!(text, "\n{}. {}", i + 1, d.2);
            }
            return vec![plain(chat, text)];
        };
        for id in &ids {
            self.remove_device(st, id);
        }
        vec![plain(chat, i18n::text(Key::Unpaired, lang).to_owned())]
    }

    /// Removes a device and everything only it could open (section 3.3).
    fn remove_device(&self, st: &mut State, id: &str) {
        let Some(dev) = st.devices.remove(id) else {
            return;
        };
        let uid = dev.user;
        let last = !st.devices.values().any(|d| d.user == uid);
        if let Some(u) = st.users.get_mut(&uid) {
            let mut gone = Vec::new();
            for msg in &mut u.queue {
                msg.recipients.retain(|r| r != id);
                if msg.recipients.is_empty() {
                    gone.push(msg.id.clone());
                } else if msg.claim.as_deref() == Some(id) {
                    msg.claim = None;
                    self.emit(Event::Claim {
                        user: uid,
                        id: msg.id.clone(),
                    });
                }
            }
            u.queue.retain(|m| !m.recipients.is_empty());
            st.file_deletes.extend(gone.iter().cloned());
            if !gone.is_empty() {
                self.emit(Event::Gone {
                    user: uid,
                    ids: gone,
                });
            }
        }
        if last {
            st.users.remove(&uid);
        }
        self.emit(Event::Removed {
            device: id.to_owned(),
        });
    }

    // ---- HTTP API ----

    fn find_device(st: &State, token: &str) -> Option<String> {
        let h = token_hash(token);
        st.devices
            .values()
            .find(|d| d.token_hash == h)
            .map(|d| d.id.clone())
    }

    /// Checks a bearer token (rate limit first, then lookup). Returns the device id.
    fn auth(&self, token: &str) -> ApiResult<String> {
        // Unknown tokens never reach the rate-limit table, so guessing cannot grow it.
        let id = self
            .read(|st, _| {
                Self::find_device(st, token).filter(|id| {
                    st.devices
                        .get(id)
                        .is_some_and(|d| self.user_allowed(d.user))
                })
            })?
            .ok_or(UNAUTHORIZED)?;
        self.bucket(&format!("tok:{}", token_hash(token)), 30.0, 1000.0)?;
        Ok(id)
    }

    /// Whether `token` belongs to a device or a pending pairing (before any rate-limit entry is made).
    fn known_token(&self, token: &str) -> ApiResult<()> {
        let h = token_hash(token);
        let known = self.read(|st, _| {
            st.devices.values().any(|d| d.token_hash == h)
                || st.pending.iter().any(|p| p.token_hash == h)
        })?;
        if !known {
            return Err(UNAUTHORIZED);
        }
        self.bucket(&format!("tok:{h}"), 30.0, 1000.0)
    }

    /// The allowlist applies to every use, not only to pairing.
    fn user_allowed(&self, uid: i64) -> bool {
        let a = &self.0.cfg.allowed_users;
        a.is_empty() || a.contains(&uid)
    }

    /// `GET /info`.
    ///
    /// # Errors
    /// `rate-limited`.
    pub fn info(&self, ip: &str) -> ApiResult<Value> {
        self.bucket(&format!("info:{ip}"), 10.0, 10_000.0)?;
        Ok(json!({
            "protocol": 1,
            "features": {"live": true, "ask": false, "cache": self.0.cfg.allow_cache},
            "limits": {"queue": MAX_QUEUE, "ttlDays": TTL_DAYS, "devices": MAX_DEVICES, "envelopeBytes": MAX_ENVELOPE},
        }))
    }

    /// `POST /pair`: a code for a new pairing. Returns the code (`XXXX-XXXX`) and its expiry.
    ///
    /// # Errors
    /// `bad-request`, `bad-key`, `already-paired`, `rate-limited`.
    pub fn pair_create(
        &self,
        ip: &str,
        device_key: &str,
        device_name: &str,
        hash: &str,
    ) -> ApiResult<(String, String)> {
        self.window(&format!("pair:{ip}"), 10, HOUR_MS)?;
        if !is_token_hash(hash) {
            return Err(BAD_REQUEST);
        }
        if !envelope::recipient_is_valid(device_key) {
            return Err(ApiError::new(400, "bad-key"));
        }
        let name = clean_name(device_name).ok_or(BAD_REQUEST)?;
        let show = |c: &str, expires: u64| (format!("{}-{}", &c[..4], &c[4..]), rfc3339(expires));
        self.mutate(|st, now| {
            if st.devices.values().any(|d| d.token_hash == hash) {
                return Err(ApiError::new(409, "already-paired"));
            }
            if let Some(i) = st.pending.iter().position(|p| p.token_hash == hash) {
                let p = &st.pending[i];
                if p.status == PendingStatus::Pending && p.expires_ms > now {
                    if p.device_key == device_key {
                        let c = derive_code(&st.secret, hash, p.nonce);
                        return Ok(show(&c, p.expires_ms));
                    }
                    return Err(BAD_REQUEST);
                }
                st.pending.remove(i);
            }
            let live: Vec<usize> = st
                .pending
                .iter()
                .enumerate()
                .filter(|(_, p)| p.status == PendingStatus::Pending && p.expires_ms > now)
                .map(|(i, _)| i)
                .collect();
            if live.len() >= MAX_PENDING
                && let Some(&oldest) = live.iter().min_by_key(|&&i| st.pending[i].created_ms)
            {
                st.pending[oldest].status = PendingStatus::Dropped;
            }
            let secret = st.secret.clone();
            let (code, nonce) = loop {
                let nonce = u32::from_le_bytes(random::<4>());
                let c = derive_code(&secret, hash, nonce);
                let h = code_hash(&secret, &c);
                if !st.pending.iter().any(|p| p.code_hash == h) {
                    break (c, nonce);
                }
            };
            let expires = now + PAIR_CODE_MS;
            st.pending.push(Pending {
                code_hash: code_hash(&secret, &code),
                nonce,
                token_hash: hash.to_owned(),
                device_key: device_key.to_owned(),
                device_name: name,
                created_ms: now,
                expires_ms: expires,
                status: PendingStatus::Pending,
            });
            Ok(show(&code, expires))
        })?
    }

    /// `GET /pair`.
    ///
    /// # Errors
    /// `unauthorized`, `pairing-expired`, `too-many-devices`, `rate-limited`.
    pub fn pair_status(&self, token: &str) -> ApiResult<Value> {
        self.known_token(token)?;
        let h = token_hash(token);
        let bot = self.username();
        self.read(|st, now| {
            if let Some(d) = st.devices.values().find(|d| d.token_hash == h) {
                let u = st.users.get(&d.user);
                return Ok(json!({
                    "status": "paired",
                    "bot": {"username": bot_name(&bot)},
                    "device": {"id": d.id, "name": d.name},
                    "telegram": {"name": u.map(|u| u.name.clone()), "username": u.and_then(|u| u.username.clone())},
                }));
            }
            match st.pending.iter().find(|p| p.token_hash == h) {
                None => Err(UNAUTHORIZED),
                Some(p) if p.status == PendingStatus::TooManyDevices => Err(ApiError::new(409, "too-many-devices")),
                Some(p) if p.status == PendingStatus::Dropped || p.expires_ms <= now => {
                    Err(ApiError::new(410, "pairing-expired"))
                }
                Some(p) => Ok(json!({"status": "pending", "expires": rfc3339(p.expires_ms), "bot": {"username": bot_name(&bot)}})),
            }
        })?
    }

    /// `GET /devices`.
    ///
    /// # Errors
    /// `unauthorized`, `rate-limited`.
    pub fn devices(&self, token: &str) -> ApiResult<Value> {
        let me = self.auth(token)?;
        self.read(|st, _| {
            let uid = st.devices.get(&me).map_or(0, |d| d.user);
            let mut list: Vec<&Device> = st.devices.values().filter(|d| d.user == uid).collect();
            list.sort_by(|a, b| (a.paired_ms, &a.id).cmp(&(b.paired_ms, &b.id)));
            json!({"devices": list.iter().map(|d| json!({
                "id": d.id, "name": d.name, "paired": rfc3339(d.paired_ms), "self": d.id == me,
            })).collect::<Vec<_>>()})
        })
    }

    /// `DELETE /device`: removes the device, or cancels its pending pairing.
    ///
    /// # Errors
    /// `unauthorized`, `rate-limited`.
    pub fn delete_device(&self, token: &str) -> ApiResult<()> {
        self.known_token(token)?;
        let h = token_hash(token);
        self.mutate(|st, _| {
            if let Some(id) = Self::find_device(st, token) {
                self.remove_device(st, &id);
                Ok(())
            } else if let Some(i) = st.pending.iter().position(|p| p.token_hash == h) {
                st.pending.remove(i);
                Ok(())
            } else {
                Err(UNAUTHORIZED)
            }
        })?
    }

    fn claim_json(st: &State, msg: &Msg, viewer: &str) -> Value {
        match msg.claim.as_deref().and_then(|c| st.devices.get(c)) {
            Some(d) => json!({"device": d.id, "name": d.name, "self": d.id == viewer}),
            None => Value::Null,
        }
    }

    fn item(st: &State, msg: &Msg, viewer: &str) -> Value {
        json!({
            "id": msg.id, "seq": msg.seq,
            "received": rfc3339(msg.received_ms), "expires": rfc3339(msg.expires_ms),
            "size": msg.size, "envelope": msg.envelope,
            "claim": Self::claim_json(st, msg, viewer), "choice": msg.choice,
        })
    }

    /// `GET /messages`.
    ///
    /// # Errors
    /// `unauthorized`, `bad-request`, `rate-limited`.
    pub fn messages(&self, token: &str, after: u64, limit: usize) -> ApiResult<Value> {
        if !(1..=100).contains(&limit) {
            return Err(BAD_REQUEST);
        }
        let me = self.auth(token)?;
        self.read(|st, _| {
            let Some(uid) = st.devices.get(&me).map(|d| d.user) else { return Err(UNAUTHORIZED) };
            let mine: Vec<&Msg> = st
                .users
                .get(&uid)
                .map(|u| u.queue.iter().filter(|m| m.seq > after && m.recipients.contains(&me)).collect())
                .unwrap_or_default();
            let items: Vec<Value> = mine.iter().take(limit).map(|m| Self::item(st, m, &me)).collect();
            Ok(json!({"messages": items, "more": mine.len() > limit, "latest": st.seqs.get(&uid).copied().unwrap_or(0)}))
        })?
    }

    fn batch_ids(ids: &[String]) -> ApiResult<()> {
        if ids.is_empty() || ids.len() > 100 {
            return Err(BAD_REQUEST);
        }
        Ok(())
    }

    /// `POST /claim`.
    ///
    /// # Errors
    /// `unauthorized`, `bad-request`, `rate-limited`.
    pub fn claim(&self, token: &str, ids: &[String], force: bool) -> ApiResult<Value> {
        Self::batch_ids(ids)?;
        let me = self.auth(token)?;
        self.mutate(|st, _| {
            let Some(uid) = st.devices.get(&me).map(|d| d.user) else {
                return Err(UNAUTHORIZED);
            };
            let mut results = Vec::new();
            let mut events = Vec::new();
            for id in ids {
                let held_by = st
                    .users
                    .get(&uid)
                    .and_then(|u| {
                        u.queue
                            .iter()
                            .find(|m| &m.id == id && m.recipients.contains(&me))
                    })
                    .map(|m| m.claim.clone());
                let r = match held_by {
                    None => json!({"id": id, "status": "gone"}),
                    Some(Some(other)) if other != me && !force => {
                        let name = st.devices.get(&other).map(|d| d.name.clone());
                        json!({"id": id, "status": "taken", "by": {"device": other, "name": name}})
                    }
                    Some(cur) => {
                        if cur.as_deref() != Some(me.as_str()) {
                            if let Some(m) = st
                                .users
                                .get_mut(&uid)
                                .and_then(|u| u.queue.iter_mut().find(|m| &m.id == id))
                            {
                                m.claim = Some(me.clone());
                            }
                            events.push(Event::Claim {
                                user: uid,
                                id: id.clone(),
                            });
                        }
                        json!({"id": id, "status": "claimed"})
                    }
                };
                results.push(r);
            }
            for e in events {
                self.emit(e);
            }
            Ok(json!({"results": results}))
        })?
    }

    /// `POST /release`.
    ///
    /// # Errors
    /// `unauthorized`, `bad-request`, `rate-limited`.
    pub fn release(&self, token: &str, ids: &[String]) -> ApiResult<Value> {
        Self::batch_ids(ids)?;
        let me = self.auth(token)?;
        self.mutate(|st, _| {
            let Some(uid) = st.devices.get(&me).map(|d| d.user) else {
                return Err(UNAUTHORIZED);
            };
            let mut results = Vec::new();
            for id in ids {
                let msg = st.users.get_mut(&uid).and_then(|u| {
                    u.queue
                        .iter_mut()
                        .find(|m| &m.id == id && m.recipients.contains(&me))
                });
                let status = match msg {
                    None => "gone",
                    Some(m) if m.claim.as_deref() == Some(me.as_str()) => {
                        m.claim = None;
                        self.emit(Event::Claim {
                            user: uid,
                            id: id.clone(),
                        });
                        "released"
                    }
                    Some(_) => "not-claimed",
                };
                results.push(json!({"id": id, "status": status}));
            }
            Ok(json!({"results": results}))
        })?
    }

    /// `POST /ack`. Each entry is `(id, outcome, note)`.
    ///
    /// # Errors
    /// `unauthorized`, `bad-request`, `rate-limited`.
    pub fn ack(&self, token: &str, acks: &[(String, String, Option<String>)]) -> ApiResult<Value> {
        if acks.is_empty() || acks.len() > 100 {
            return Err(BAD_REQUEST);
        }
        for (_, outcome, note) in acks {
            let ok_outcome = outcome == "placed" || outcome == "discarded";
            let ok_note = note
                .as_ref()
                .is_none_or(|n| outcome == "placed" && !n.is_empty() && n.len() <= 128);
            if !ok_outcome || !ok_note {
                return Err(BAD_REQUEST);
            }
        }
        let me = self.auth(token)?;
        self.mutate(|st, _| {
            let Some(uid) = st.devices.get(&me).map(|d| d.user) else {
                return Err(UNAUTHORIZED);
            };
            let mut results = Vec::new();
            let mut gone = Vec::new();
            for (id, outcome, note) in acks {
                let Some(user) = st.users.get_mut(&uid) else {
                    break;
                };
                let pos = user
                    .queue
                    .iter()
                    .position(|m| &m.id == id && m.recipients.contains(&me));
                let status = match pos {
                    None => "gone",
                    Some(i) if user.queue[i].claim.as_ref().is_some_and(|c| *c != me) => "taken",
                    Some(i) => {
                        user.queue.remove(i);
                        if let (Some(note), "placed") = (note, outcome.as_str()) {
                            for e in user.replies.iter_mut().filter(|e| &e.message == id) {
                                e.note = Some(note.clone());
                            }
                            user.last_note = Some(LastNote {
                                message: id.clone(),
                                note: note.clone(),
                            });
                        }
                        gone.push(id.clone());
                        "acked"
                    }
                };
                results.push(json!({"id": id, "status": status}));
            }
            st.file_deletes.extend(gone.iter().cloned());
            if !gone.is_empty() {
                self.emit(Event::Gone {
                    user: uid,
                    ids: gone,
                });
            }
            Ok(json!({"results": results}))
        })?
    }

    /// `GET /settings`.
    ///
    /// # Errors
    /// `unauthorized`, `rate-limited`.
    pub fn settings(&self, token: &str) -> ApiResult<Value> {
        let me = self.auth(token)?;
        self.read(|st, _| {
            let ask = st
                .devices
                .get(&me)
                .and_then(|d| st.users.get(&d.user))
                .map_or("off", |u| if u.ask.is_empty() { "off" } else { &u.ask });
            json!({"ask": ask})
        })
    }

    /// `PUT /settings`.
    ///
    /// # Errors
    /// `unauthorized`, `bad-request`, `cache-disabled`, `rate-limited`.
    pub fn put_settings(&self, token: &str, ask: &str) -> ApiResult<Value> {
        if !matches!(ask, "off" | "generic" | "cache") {
            return Err(BAD_REQUEST);
        }
        if ask == "cache" && !self.0.cfg.allow_cache {
            return Err(ApiError::new(403, "cache-disabled"));
        }
        if ask != "off" {
            // The inline-keyboard questions are not part of this host yet (`features.ask` is false).
            return Err(BAD_REQUEST);
        }
        let me = self.auth(token)?;
        self.mutate(|st, _| {
            let u = st
                .devices
                .get(&me)
                .map(|d| d.user)
                .and_then(|uid| st.users.get_mut(&uid))
                .ok_or(UNAUTHORIZED)?;
            ask.clone_into(&mut u.ask);
            Ok(json!({"ask": ask}))
        })?
    }

    /// `PUT /cache`.
    ///
    /// # Errors
    /// `unauthorized`, `bad-request`, `cache-disabled`, `rate-limited`.
    pub fn put_cache(&self, token: &str, notes: Vec<CacheNote>) -> ApiResult<()> {
        if !self.0.cfg.allow_cache {
            return Err(ApiError::new(403, "cache-disabled"));
        }
        if notes.len() > 50
            || notes
                .iter()
                .any(|n| n.id.is_empty() || n.title.is_empty() || n.title.chars().count() > 200)
        {
            return Err(BAD_REQUEST);
        }
        let me = self.auth(token)?;
        self.mutate(|st, _| {
            let u = st
                .devices
                .get(&me)
                .map(|d| d.user)
                .and_then(|uid| st.users.get_mut(&uid))
                .ok_or(UNAUTHORIZED)?;
            u.cache = notes;
            Ok(())
        })?
    }

    /// `DELETE /cache`.
    ///
    /// # Errors
    /// `unauthorized`, `rate-limited`.
    pub fn delete_cache(&self, token: &str) -> ApiResult<()> {
        let me = self.auth(token)?;
        self.mutate(|st, _| {
            let u = st
                .devices
                .get(&me)
                .map(|d| d.user)
                .and_then(|uid| st.users.get_mut(&uid))
                .ok_or(UNAUTHORIZED)?;
            u.cache.clear();
            Ok(())
        })?
    }

    // ---- stream support ----

    /// Authenticates a stream and registers it as the device's newest one. Returns the device id and the
    /// generation (older streams of the device are told to close).
    ///
    /// # Errors
    /// `unauthorized`, `rate-limited`.
    pub fn stream_open(&self, token: &str) -> ApiResult<(String, u64)> {
        let me = self.auth(token)?;
        let generation = {
            let mut rt = lock(&self.0.rt);
            rt.next_generation += 1;
            rt.next_generation
        };
        self.emit(Event::Replaced {
            device: me.clone(),
            generation,
        });
        Ok((me, generation))
    }

    /// The items sealed to `device` with `seq > after`, and the user's latest `seq`.
    pub fn stream_backlog(&self, device: &str, after: u64) -> ApiResult<Option<(Vec<Value>, u64)>> {
        self.read(|st, _| {
            let uid = st.devices.get(device)?.user;
            let items = st
                .users
                .get(&uid)
                .map(|u| {
                    u.queue
                        .iter()
                        .filter(|m| m.seq > after && m.recipients.iter().any(|r| r == device))
                        .map(|m| Self::item(st, m, device))
                        .collect()
                })
                .unwrap_or_default();
            Some((items, st.seqs.get(&uid).copied().unwrap_or(0)))
        })
    }

    /// The stream frame `ev` means for `device`, if any. `Err(code)` closes the stream with that code.
    pub fn stream_frame(
        &self,
        device: &str,
        my_generation: u64,
        ev: &Event,
    ) -> Result<Option<Value>, u16> {
        let st = lock(&self.0.state);
        let Some(dev) = st.devices.get(device).filter(|d| self.user_allowed(d.user)) else {
            return Err(4401);
        };
        let find = |user: i64, id: &str| -> Option<&Msg> {
            if user != dev.user {
                return None;
            }
            st.users
                .get(&user)?
                .queue
                .iter()
                .find(|m| m.id == id && m.recipients.iter().any(|r| r == device))
        };
        Ok(match ev {
            Event::Message { user, id, .. } => find(*user, id).map(|m| {
                let mut v = Self::item(&st, m, device);
                v["type"] = json!("message");
                v
            }),
            Event::Gone { user, ids } => {
                (*user == dev.user).then(|| json!({"type": "gone", "ids": ids}))
            }
            Event::Claim { user, id } => find(*user, id).map(
                |m| json!({"type": "claim", "id": id, "claim": Self::claim_json(&st, m, device)}),
            ),
            Event::Choice { user, id } => {
                find(*user, id).map(|m| json!({"type": "choice", "id": id, "choice": m.choice}))
            }
            Event::Removed { device: d } if d == device => return Err(4401),
            Event::Replaced {
                device: d,
                generation,
            } if d == device && *generation > my_generation => return Err(4409),
            _ => None,
        })
    }

    /// The envelopes queued for `device` (tests inspect what the host holds).
    #[must_use]
    pub fn queued_envelopes(&self, device: &str) -> Vec<Vec<u8>> {
        let st = lock(&self.0.state);
        st.users
            .values()
            .flat_map(|u| u.queue.iter())
            .filter(|m| m.recipients.iter().any(|r| r == device))
            .filter_map(|m| base64_decode(&m.envelope))
            .collect()
    }
}

fn plain(chat_id: i64, text: String) -> Outgoing {
    Outgoing {
        chat_id,
        text,
        entities: Vec::new(),
        confirms: None,
    }
}

/// The hash under which a pairing code is stored: SHA-256 over the host secret and the code.
fn code_hash(secret: &str, code: &str) -> String {
    token_hash(&format!("{secret}:{code}"))
}

/// The pairing code of a pending pairing: derived from the host secret, so it can be shown again to a
/// client that repeats `POST /pair` without the host keeping the code itself.
fn derive_code(secret: &str, token_hash: &str, nonce: u32) -> String {
    let h =
        postapad_vault::sha256::sha256(format!("code:{secret}:{token_hash}:{nonce}").as_bytes());
    h.iter()
        .take(8)
        .map(|b| char::from(PAIR_CODE_ALPHABET[(b & 31) as usize]))
        .collect()
}

fn bot_name(name: &str) -> Value {
    if name.is_empty() {
        Value::Null
    } else {
        Value::String(name.to_owned())
    }
}

/// Holds one slot of the unauthenticated-socket budget; the slot is freed when this is dropped.
pub struct PreauthGuard {
    host: Host,
    ip: String,
}

impl Drop for PreauthGuard {
    fn drop(&mut self) {
        let mut rt = lock(&self.host.0.rt);
        rt.preauth_total = rt.preauth_total.saturating_sub(1);
        if let Some(n) = rt.preauth_by_ip.get_mut(&self.ip) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                rt.preauth_by_ip.remove(&self.ip);
            }
        }
    }
}

impl Host {
    /// Reserves a slot for a socket that has not authenticated yet; `None` when the address or the host
    /// already has too many.
    #[must_use]
    pub fn preauth_enter(&self, ip: &str) -> Option<PreauthGuard> {
        let mut rt = lock(&self.0.rt);
        let per_ip = rt.preauth_by_ip.get(ip).copied().unwrap_or(0);
        if per_ip >= MAX_PREAUTH_PER_IP || rt.preauth_total >= MAX_PREAUTH_TOTAL {
            return None;
        }
        rt.preauth_total += 1;
        *rt.preauth_by_ip.entry(ip.to_owned()).or_default() += 1;
        Some(PreauthGuard {
            host: self.clone(),
            ip: ip.to_owned(),
        })
    }

    /// Sockets that have not authenticated yet (tests).
    #[must_use]
    pub fn preauth_count(&self) -> usize {
        lock(&self.0.rt).preauth_total
    }
}

impl Host {
    /// Entries in the in-memory rate-limit tables (tests).
    #[must_use]
    pub fn limit_entries(&self) -> usize {
        let rt = lock(&self.0.rt);
        rt.buckets.len() + rt.windows.len()
    }

    /// Makes every later write to disk fail (tests of the error paths).
    #[doc(hidden)]
    pub fn break_storage_for_test(&self) {
        if let Some(s) = &self.0.store {
            s.break_for_test();
        }
    }
}
