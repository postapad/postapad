//! The long-polling loop: updates in, replies out, the offset stored after each update is fully processed.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;

use crate::host::{Host, Outgoing};
use crate::telegram::{BotApi, TgError, Update};
use crate::util::random;

/// Exponential backoff with +-20 % jitter.
#[derive(Debug, Clone)]
pub struct Backoff {
    base: Duration,
    max: Duration,
    current: Duration,
}

impl Backoff {
    #[must_use]
    pub fn new(base: Duration, max: Duration) -> Backoff {
        Backoff {
            base,
            max,
            current: base,
        }
    }

    pub fn reset(&mut self) {
        self.current = self.base;
    }

    /// The delay to wait now; the next one doubles (up to the maximum).
    pub fn next_delay(&mut self) -> Duration {
        let d = self.current;
        self.current = (self.current * 2).min(self.max);
        let j = f64::from(random::<1>()[0]) / 255.0 * 0.4 + 0.8;
        d.mul_f64(j)
    }
}

/// Sleeps `d` unless shutdown comes first; returns whether to go on.
async fn pause(d: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    if *shutdown.borrow() {
        return false;
    }
    tokio::select! {
        () = tokio::time::sleep(d) => true,
        _ = shutdown.changed() => false,
    }
}

async fn send_reply<A: BotApi>(
    host: &Host,
    api: &A,
    out: &Outgoing,
    shutdown: &mut watch::Receiver<bool>,
) {
    let t = host.timing();
    let mut backoff = Backoff::new(t.backoff_base, t.backoff_max);
    for _ in 0..t.reply_attempts.max(1) {
        match api
            .send_message(out.chat_id, &out.text, &out.entities)
            .await
        {
            Ok(bot_message) => {
                if let Some(id) = &out.confirms {
                    let (chat, id) = (out.chat_id, id.clone());
                    let _ = host
                        .blocking(move |h| h.record_reply(chat, bot_message, &id))
                        .await;
                }
                return;
            }
            Err(TgError { fatal: true, .. }) => return,
            Err(e) => {
                let wait = e
                    .retry_after
                    .map_or_else(|| backoff.next_delay(), Duration::from_secs);
                if !pause(wait, shutdown).await {
                    return;
                }
            }
        }
    }
    // The stored message is kept; only the confirmation is lost.
}

async fn process<A: BotApi>(
    host: &Host,
    api: &A,
    upd: &Update,
    shutdown: &mut watch::Receiver<bool>,
) -> bool {
    let u = upd.clone();
    let Ok(Ok(outs)) = host.blocking(move |h| h.handle_update(&u)).await else {
        return false;
    };
    for out in &outs {
        send_reply(host, api, out, shutdown).await;
    }
    let id = upd.update_id;
    matches!(
        host.blocking(move |h| h.commit_offset(id)).await,
        Ok(Ok(()))
    )
}

/// Polls Telegram until `shutdown` turns true. Every network await has a timeout (inside the client) and
/// every failure backs off.
pub async fn run_poller<A: BotApi>(host: Host, api: Arc<A>, mut shutdown: watch::Receiver<bool>) {
    let t = host.timing().clone();
    let mut backoff = Backoff::new(t.backoff_base, t.backoff_max);
    while host.username().is_empty() {
        match api.get_me().await {
            Ok(name) => host.set_username(&name),
            Err(_) => {
                if !pause(backoff.next_delay(), &mut shutdown).await {
                    return;
                }
            }
        }
    }
    backoff.reset();
    let secs = host.config().poll_timeout_secs;
    loop {
        if *shutdown.borrow() {
            return;
        }
        let offset = host.next_offset();
        let res = tokio::select! {
            r = api.get_updates(offset, secs) => r,
            _ = shutdown.changed() => return,
        };
        match res {
            Ok(updates) => {
                let mut healthy = true;
                for u in &updates {
                    if !process(&host, &*api, u, &mut shutdown).await {
                        healthy = false;
                        break;
                    }
                }
                if healthy {
                    backoff.reset();
                } else if !pause(backoff.next_delay(), &mut shutdown).await {
                    return;
                }
            }
            Err(e) => {
                let wait = e
                    .retry_after
                    .map_or_else(|| backoff.next_delay(), Duration::from_secs);
                if !pause(wait, &mut shutdown).await {
                    return;
                }
            }
        }
    }
}

/// Sweeps expired items on a timer until `shutdown` turns true. The timer only decides when to clean up;
/// every read and write also drops expired items itself.
pub async fn run_sweeper(host: Host, mut shutdown: watch::Receiver<bool>) {
    let every = host.timing().sweep;
    while pause(every, &mut shutdown).await {
        // The index write waits on disk; keep it off the async workers.
        let _ = host.blocking(Host::sweep).await;
    }
}
