// "Receive from devices": while it is open this device is reachable for its paired devices (through the enabled
// relays). Every incoming bundle needs the user's Accept; what arrived lands in the inbox below, and nothing is
// imported until the user picks Import. Import never overwrites: identical notes are skipped, and a different note
// with the same id is kept as a copy (or skipped, if chosen).
import { useEffect, useRef, useState } from "preact/hooks";
import type { ShareConflictChoice } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { formatSize } from "../../attachments/kinds";
import { showToast } from "../../shell/toast";
import { loadDeviceCrypto } from "../crypto/loader";
import { pairedDevices } from "../devices-store";
import { appTransferStore, sha256, shareSessions } from "../session/app";
import {
  ForwardQuestion,
  PathBadge,
  SessionHostGate,
  anyRelayUsable,
  percent,
  useShareSessions,
} from "../session/ui";
import {
  addSummaries,
  importShare,
  newImportProgress,
  openReceived,
  type ShareImportSummary,
} from "./import";
import { discardPartial, expirePartials, listPartials, type PartialItem } from "./partials";
import { LocalReceive } from "./LocalReceive";
import { summaryText } from "./summary";
import { listInbox, readInboxBytes, removeInboxItem, type InboxItem } from "./inbox";
import { appShareImportTarget } from "./target";
import { closeReceive, receiveStartsScan, sendPanelDevice, useReceiveOpen } from "./ui-state";
import "../pairing/pairing.css";

type ItemState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "choose"; conflicts: number; choice: ShareConflictChoice }
  | { kind: "confirm-remove" }
  /** Some notes could not be stored: the bundle stays in the inbox and Retry stores what is missing. */
  | { kind: "partial"; summary: ShareImportSummary; choice: ShareConflictChoice }
  | { kind: "error"; text: string };

function InboxEntry({
  item,
  index,
  onDone,
}: {
  item: InboxItem;
  index: number;
  onDone: (summary: string | null) => void;
}) {
  const [st, setSt] = useState<ItemState>({ kind: "idle" });
  const store = appTransferStore();
  // What earlier tries of this item already stored, so Retry adds only what is missing.
  const progress = useRef(newImportProgress());
  const total = useRef<ShareImportSummary | null>(null);

  const run = async (choice: ShareConflictChoice | null): Promise<void> => {
    setSt({ kind: "busy" });
    try {
      const read = await readInboxBytes(store, item.tid, sha256);
      if (!read) {
        setSt({
          kind: "error",
          text: t(
            "receive.error.damaged",
            "This bundle is damaged on this device. Remove it and ask for it again.",
          ),
        });
        return;
      }
      const target = appShareImportTarget();
      const opened = await openReceived(read.bytes, target);
      if (!opened.ok) {
        setSt({
          kind: "error",
          text:
            opened.error === "newer-version"
              ? t("receive.error.newer", "This bundle was made by a newer version of Postapad.")
              : t(
                  "receive.error.notBundle",
                  "This is not a Postapad share bundle. Nothing was imported.",
                ),
        });
        return;
      }
      if (choice === null && opened.conflicts > 0) {
        setSt({ kind: "choose", conflicts: opened.conflicts, choice: "keep-both" });
        return;
      }
      const pass = await importShare(
        opened.bundle,
        choice ?? "keep-both",
        target,
        progress.current,
      );
      const summary = total.current ? addSummaries(total.current, pass) : pass;
      total.current = summary;
      if (pass.failed > 0) {
        // Never drop the only copy of a bundle that was not fully stored.
        setSt({ kind: "partial", summary, choice: choice ?? "keep-both" });
        return;
      }
      await removeInboxItem(store, item.tid);
      showToast(summaryText(summary));
      onDone(summaryText(summary));
    } catch (e) {
      console.warn("receive: import failed", e);
      setSt({
        kind: "error",
        text:
          progress.current.notes.size > 0 || total.current
            ? t(
                "receive.error.importLater",
                "The import stopped part way. The bundle is still here; Import again stores only what is missing.",
              )
            : t(
                "receive.error.import",
                "The bundle could not be imported. Nothing was stored and the bundle is still here.",
              ),
      });
    }
  };

  return (
    <li class="share-item" data-testid={`inbox-item-${index}`}>
      <span class="share-item-main">
        <strong data-testid={`inbox-name-${index}`}>{item.name}</strong>
        <span class="share-item-meta">
          {t("receive.inbox.from", "from {device} · {size}", {
            device: item.from,
            size: formatSize(item.size),
          })}
        </span>
        {st.kind === "choose" && (
          <span class="session-choice" data-testid={`inbox-choice-${index}`}>
            <span class="settings-note">
              {st.conflicts === 1
                ? t("receive.conflict.one", "1 note has the same id as a different note here.")
                : t(
                    "receive.conflict.many",
                    "{count} notes have the same id as different notes here.",
                    {
                      count: st.conflicts,
                    },
                  )}
            </span>
            <label class="share-radio">
              <input
                type="radio"
                name={`inbox-choice-${index}`}
                data-testid={`inbox-keep-both-${index}`}
                checked={st.choice === "keep-both"}
                onChange={() => setSt({ ...st, choice: "keep-both" })}
              />{" "}
              {t("receive.conflict.keepBoth", "Keep both (the received note gets a new id)")}
            </label>
            <label class="share-radio">
              <input
                type="radio"
                name={`inbox-choice-${index}`}
                data-testid={`inbox-skip-${index}`}
                checked={st.choice === "skip"}
                onChange={() => setSt({ ...st, choice: "skip" })}
              />{" "}
              {t("receive.conflict.skip", "Skip those notes")}
            </label>
          </span>
        )}
        {st.kind === "partial" && (
          <span class="group-form-error" role="alert" data-testid={`inbox-partial-${index}`}>
            {t(
              "receive.partial",
              "Stored: {done}. Not stored: {failed}. The bundle is still here, so nothing is lost. Free some space if storage is full, then Retry.",
              {
                done: summaryText({ ...st.summary, refused: 0, failed: 0 }),
                failed: st.summary.failed,
              },
            )}
          </span>
        )}
        {st.kind === "error" && (
          <span class="group-form-error" role="alert" data-testid={`inbox-error-${index}`}>
            {st.text}
          </span>
        )}
      </span>
      <span class="share-item-actions">
        {st.kind === "confirm-remove" ? (
          <>
            <span class="settings-note">
              {t("receive.inbox.removeAsk", "Remove without importing?")}
            </span>
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`inbox-remove-confirm-${index}`}
              onClick={() =>
                void removeInboxItem(store, item.tid).then(
                  () => onDone(null),
                  () => setSt({ kind: "idle" }),
                )
              }
            >
              {t("receive.inbox.remove", "Remove")}
            </button>
            <button type="button" class="btn btn--sm" onClick={() => setSt({ kind: "idle" })}>
              {t("receive.inbox.keep", "Keep")}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              class="btn btn--sm primary"
              data-testid={`inbox-import-${index}`}
              disabled={st.kind === "busy"}
              onClick={() =>
                void run(st.kind === "choose" || st.kind === "partial" ? st.choice : null)
              }
            >
              {st.kind === "partial"
                ? t("receive.inbox.retry", "Retry")
                : t("receive.inbox.import", "Import")}
            </button>
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`inbox-remove-${index}`}
              disabled={st.kind === "busy"}
              onClick={() => setSt({ kind: "confirm-remove" })}
            >
              {t("receive.inbox.remove", "Remove")}
            </button>
          </>
        )}
      </span>
    </li>
  );
}

function ageText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return t("receive.age.minutes", "{count} min ago", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("receive.age.hours", "{count} h ago", { count: hours });
  return t("receive.age.days", "{count} days ago", { count: Math.round(hours / 24) });
}

function PartialEntry({
  item,
  index,
  onGone,
}: {
  item: PartialItem;
  index: number;
  onGone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <li class="share-item" data-testid={`partial-item-${index}`}>
      <span class="share-item-main">
        <strong>{item.name}</strong>
        <span class="share-item-meta" data-testid={`partial-meta-${index}`}>
          {t("receive.partial.meta", "from {device} · {got} of {size} · started {age}", {
            device: item.from,
            got: formatSize(item.received),
            size: formatSize(item.size),
            age: ageText(Date.now() - item.startedAt),
          })}
        </span>
      </span>
      <span class="share-item-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid={`partial-discard-${index}`}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            // Cancel through the manager so a live sender is told; the partial's chunks are deleted either way.
            void shareSessions()
              .cancelIncoming(item.tid)
              .catch(() => discardPartial(appTransferStore(), item.tid))
              .finally(onGone);
          }}
        >
          {t("receive.partial.discard", "Discard")}
        </button>
      </span>
    </li>
  );
}

function listenText(listen: string): string {
  switch (listen) {
    case "on":
      return t(
        "receive.listen.on",
        "Waiting for your paired devices. Keep this window open while they send.",
      );
    case "elsewhere":
      return t("receive.listen.elsewhere", "Another Postapad window on this device is receiving.");
    case "no-relay":
      return t(
        "receive.listen.noRelay",
        "Turn on a relay in Settings > Sharing to receive from paired devices.",
      );
    default:
      return "";
  }
}

export function ReceiveDialog() {
  useLang();
  const open = useReceiveOpen();
  const s = useShareSessions();
  const ref = useRef<HTMLDialogElement>(null);
  const [inbox, setInbox] = useState<InboxItem[] | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [partials, setPartials] = useState<PartialItem[]>([]);
  const runningKey = s.receiving.map((r) => r.tid).join(",");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  // Listening while the dialog is open.
  useEffect(() => {
    if (!open) return;
    const m = shareSessions();
    m.setReceiveWindowOpen(true);
    return () => m.setReceiveWindowOpen(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const run = { live: true };
    void (async () => {
      const store = appTransferStore();
      const running = new Set(
        shareSessions()
          .getState()
          .receiving.map((r) => r.tid),
      );
      await expirePartials(store, Date.now(), running);
      const records = await store.list();
      if (!records.length) {
        if (run.live) {
          setInbox([]);
          setPartials([]);
        }
        return;
      }
      const [pairs, crypto] = await Promise.all([pairedDevices().list(), loadDeviceCrypto()]);
      const fp = (k: Uint8Array): string => crypto.fingerprint(k);
      const items = await listInbox(store, pairs, fp);
      const left = await listPartials(store, pairs, fp, running);
      if (run.live) {
        setInbox(items);
        setPartials(left);
      }
    })().catch((e: unknown) => {
      console.warn("receive: could not read the inbox", e);
      if (run.live) setInbox([]);
    });
    return () => {
      run.live = false;
    };
  }, [open, s.inboxVersion, reload, runningKey]);

  const m = shareSessions();
  // Questions for a send shown in the Share dialog are answered there; those for a live note, beside the live note.
  const questions = s.questions.filter((q) => q.deviceId !== sendPanelDevice() && !q.live);

  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="receive-dialog"
      data-backdrop="guard"
      aria-labelledby="receive-title"
      onCancel={(e) => {
        e.preventDefault();
        closeReceive();
      }}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="receive-title">{t("receive.title", "Receive from devices")}</h2>
          {!anyRelayUsable() ? (
            <p class="settings-note" data-testid="receive-no-relay">
              {listenText("no-relay")}
            </p>
          ) : (
            <>
              <SessionHostGate purpose="receive" />
              {s.listen !== "off" && (
                <p class="settings-note" data-testid="receive-listen" data-state={s.listen}>
                  {listenText(s.listen)}
                </p>
              )}
            </>
          )}

          {questions.map((q, i) => (
            <ForwardQuestion key={q.key} q={q} index={i} />
          ))}

          {s.offers.length > 0 && (
            <section class="session-section" data-testid="receive-offers">
              {s.offers.map((o, i) => (
                <div class="session-question" key={o.key} data-testid={`receive-offer-${i}`}>
                  <p>
                    {t("receive.offer", "{device} wants to send {name} ({size}).", {
                      device: o.deviceName,
                      name: o.name,
                      size: formatSize(o.size),
                    })}
                  </p>
                  <div class="dialog-actions">
                    <button
                      type="button"
                      class="btn"
                      data-testid={`receive-decline-${i}`}
                      onClick={() => m.answerOffer(o.key, false)}
                    >
                      {t("receive.decline", "Decline")}
                    </button>
                    <button
                      type="button"
                      class="btn primary"
                      data-testid={`receive-accept-${i}`}
                      onClick={() => m.answerOffer(o.key, true)}
                    >
                      {t("receive.accept", "Accept")}
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {s.receiving.length > 0 && (
            <section class="session-section" data-testid="receive-progress">
              {s.receiving.map((r, i) => (
                <div key={r.tid} data-testid={`receiving-${i}`}>
                  <span>
                    {t("receive.receiving", "Receiving {name} from {device}", {
                      name: r.name,
                      device: r.deviceName,
                    })}
                  </span>
                  <PathBadge path={r.path} testId={`receiving-path-${i}`} />
                  <progress class="session-progress" max={100} value={percent(r.done, r.total)} />
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid={`receiving-cancel-${i}`}
                    onClick={() => void m.cancelIncoming(r.tid)}
                  >
                    {t("receive.cancel", "Cancel")}
                  </button>
                </div>
              ))}
            </section>
          )}

          <section class="session-section" data-testid="inbox">
            <h3>{t("receive.inbox", "Received")}</h3>
            {inbox !== null && inbox.length === 0 && (
              <p class="settings-note" data-testid="inbox-empty">
                {t("receive.inbox.empty", "Nothing received yet.")}
              </p>
            )}
            {inbox !== null && inbox.length > 0 && (
              <ul class="share-list" data-testid="inbox-list">
                {inbox.map((item, i) => (
                  <InboxEntry
                    key={item.tid}
                    item={item}
                    index={i}
                    onDone={(summary) => {
                      setStatus(summary);
                      setReload((n) => n + 1);
                    }}
                  />
                ))}
              </ul>
            )}
            {status !== null && (
              <p class="share-saved" role="status" data-testid="receive-status">
                {status}
              </p>
            )}
          </section>

          <LocalReceive startScan={receiveStartsScan()} />
          {partials.length > 0 && (
            <section class="session-section" data-testid="partials">
              <h3>{t("receive.partials", "Unfinished transfers")}</h3>
              <p class="settings-note">
                {t(
                  "receive.partials.note",
                  "These bundles never fully arrived and take up space on this device. Discarding one loses none of your notes; the sender can send it again. Unfinished transfers are removed by themselves after 7 days.",
                )}
              </p>
              <ul class="share-list" data-testid="partials-list">
                {partials.map((p, i) => (
                  <PartialEntry
                    key={p.tid}
                    item={p}
                    index={i}
                    onGone={() => setReload((n) => n + 1)}
                  />
                ))}
              </ul>
            </section>
          )}

          <div class="dialog-actions">
            <button type="button" class="btn" data-testid="receive-close" onClick={closeReceive}>
              {t("receive.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
