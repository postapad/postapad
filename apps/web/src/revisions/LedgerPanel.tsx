// The tamper-evident history part of the history dialog: whether this device keeps a ledger, "Verify" for one note or
// the whole vault, "Copy receipt", and what the ledger does and does not prove (docs/LEDGER.md). Hidden when the
// storage has no ledger. Results are plain sentences; the codes of the report never reach the screen.
import type {
  LedgerBreakCode,
  LedgerInfo,
  LedgerProblem,
  LedgerStatus,
  VaultLedgerProblem,
} from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { getEntry } from "../notes/store";
import { t } from "../i18n";
import { getSettings, subscribeSettings } from "../settings";
import { ledgerApplyFailed, subscribeLedgerApply } from "./state";
import {
  checkLedger,
  copyReceipt,
  ledgerBackend,
  MAX_LISTED,
  receiptsOf,
  type LedgerCheck,
} from "./ledger-check";

function noteName(id: string): string {
  const e = getEntry(id);
  if (!e) return t("history.ledger.noteGone", "a note that is no longer here");
  return `“${e.untitled ? t("sidebar.untitled", "Untitled") : e.title}”`;
}

function breakText(line: number, code: LedgerBreakCode): string {
  switch (code) {
    case "unsupported-version":
      return t(
        "history.ledger.break.version",
        "Entry {line} was written by a newer version of Postapad, so the check stopped there. The entries before it are fine.",
        { line },
      );
    case "incomplete-line":
      return t(
        "history.ledger.break.incomplete",
        "The record ends in the middle of entry {line}, as if a write was cut off or the end was damaged.",
        { line },
      );
    case "empty":
      return t("history.ledger.break.empty", "The record is empty.");
    default:
      return t(
        "history.ledger.break.chain",
        "The record is broken at entry {line}: that entry, or the one before it, was changed or damaged after it was written.",
        { line },
      );
  }
}

function problemText(p: LedgerProblem | VaultLedgerProblem): string {
  switch (p.code) {
    case "revision-rewritten":
      return t(
        "history.ledger.problem.rewritten",
        "A snapshot of {note} was recorded again with different text than before: it was changed while nothing was recording.",
        { note: noteName(p.noteId) },
      );
    case "anchor-ledger-missing":
      return t(
        "history.ledger.problem.receiptLedger",
        "Receipt {n} names a record that is not here: that record was deleted, or never arrived on this device.",
        { n: p.anchor + 1 },
      );
    case "head-unreadable":
      return t(
        "history.ledger.problem.head",
        "A head saved next to a record could not be read, so it could not be compared with the record.",
      );
    case "content-mismatch":
      return t(
        "history.ledger.problem.content",
        "A snapshot of {note} has different text than when it was recorded.",
        { note: noteName(p.noteId) },
      );
    case "revision-missing":
      return t(
        "history.ledger.problem.missing",
        "A snapshot of {note} was recorded but is gone, and no removal was recorded.",
        { note: noteName(p.noteId) },
      );
    case "revision-not-recorded":
      return t(
        "history.ledger.problem.notRecorded",
        "A snapshot of {note} is stored but was never recorded (it may have been added from outside Postapad).",
        { note: noteName(p.noteId) },
      );
    case "prune-mismatch":
      return t(
        "history.ledger.problem.prune",
        "The record of a snapshot of {note} that was removed does not match what was recorded when it was saved.",
        { note: noteName(p.noteId) },
      );
    case "anchor-not-reached":
      return t(
        "history.ledger.problem.receiptCut",
        "Receipt {n} points past the end of the record: the end of the history was cut off, or the record broke before it.",
        { n: p.anchor + 1 },
      );
    case "anchor-mismatch":
      return t(
        "history.ledger.problem.receiptMismatch",
        "Receipt {n} does not match the record: the history was changed after that receipt was copied.",
        { n: p.anchor + 1 },
      );
  }
}

function infoText(i: LedgerInfo): string {
  switch (i.code) {
    case "revisions-not-checked":
      return t(
        "history.ledger.info.notChecked",
        "Because the record is broken, the stored snapshots could not be compared with it.",
      );
    case "revision-present-after-removal":
      return t(
        "history.ledger.info.afterRemoval",
        "A snapshot of {note} is still stored although its removal was recorded (for example an interrupted clean-up).",
        { note: noteName(i.noteId) },
      );
    case "unsnapshotted-edits":
      return t(
        "history.ledger.info.edits",
        "{note} has changes since its last snapshot. That is normal, not tampering.",
        { note: noteName(i.noteId) },
      );
    case "anchor-unreadable":
      return t("history.ledger.info.unreadable", "Receipt {n} could not be read and was skipped.", {
        n: i.anchor + 1,
      });
    case "anchor-other-ledger":
      return t(
        "history.ledger.info.otherLedger",
        "Receipt {n} belongs to another device's record, so it says nothing about this one.",
        { n: i.anchor + 1 },
      );
    case "disappeared-while-not-recording":
      return t(
        "history.ledger.info.disappearedCount",
        "{n} snapshot(s) or note(s) were removed while the history was not recording. Nothing recorded their removal at the time.",
        { n: 1 },
      );
  }
}

/** The info lines, with the removals found after a pause counted in one line instead of listed one by one. */
function infoLines(info: readonly LedgerInfo[]): string[] {
  const gone = info.filter((i) => i.code === "disappeared-while-not-recording").length;
  return [
    ...info.filter((i) => i.code !== "disappeared-while-not-recording").map(infoText),
    ...(gone > 0
      ? [
          t(
            "history.ledger.info.disappearedCount",
            "{n} snapshot(s) or note(s) were removed while the history was not recording. Nothing recorded their removal at the time.",
            { n: gone },
          ),
        ]
      : []),
  ];
}

function Result({ check }: { check: LedgerCheck }) {
  if (check.kind === "no-ledger")
    return (
      <p
        class="history-message history-warn"
        role="status"
        data-testid="ledger-result"
        data-ok="false"
      >
        {check.missingAnchors
          ? t(
              "history.ledger.noneMissing",
              "{n} receipt(s) name a record that is not here any more. Its file was deleted or never arrived, so nothing can be checked against it.",
              { n: check.missingAnchors },
            )
          : t(
              "history.ledger.none",
              "This device has no record yet. Turn on “Tamper-evident history” in Settings; from then on every snapshot is recorded.",
            )}
      </p>
    );
  if (check.kind === "vault") return <VaultResult check={check} />;
  const { report } = check;
  const problems = report.problems.map(problemText);
  const lines = [
    ...(report.brokenAt ? [breakText(report.brokenAt.line, report.brokenAt.code)] : []),
    ...problems,
  ];
  const info = infoLines(report.info);
  const newer = report.chain === "unsupported";
  const outside = check.receipts + check.gitAnchors;
  return (
    <div
      data-testid="ledger-result"
      data-ok={report.ok ? "true" : "false"}
      data-outside={outside > 0 ? "true" : "false"}
    >
      <p class={report.ok ? "history-message" : "history-message history-warn"} role="status">
        {report.ok
          ? report.verified <= 1
            ? t(
                "history.ledger.okEmpty",
                "Nothing has been recorded yet, so there was nothing to check. The record fills as you save snapshots.",
              )
            : outside > 0
              ? t(
                  "history.ledger.ok",
                  "No sign of tampering. The record of {entries} entries is unbroken and matches the {revisions} snapshots stored now.",
                  { entries: report.verified, revisions: check.revisions },
                )
              : t(
                  "history.ledger.okInside",
                  "Consistent, but only checked against this device. The record of {entries} entries is unbroken and matches the {revisions} snapshots stored now. Nothing kept outside this device was compared with it, so someone with full access to the device could have rewritten both. Copy a receipt and keep it elsewhere.",
                  { entries: report.verified, revisions: check.revisions },
                )
          : newer && report.problems.length === 0
            ? t(
                "history.ledger.partial",
                "The part of the record this version understands is intact, but the check could not cover all of it.",
              )
            : t("history.ledger.bad", "The history does not match its record.")}
        {report.ok && report.verified > 1 && (
          <Agreements receipts={check.receipts} git={check.gitAnchors} />
        )}
        <GitNote failed={check.gitFailed} />
      </p>
      {lines.length > 0 && (
        <ul class="history-ledger-list">
          {lines.slice(0, MAX_LISTED).map((l, i) => (
            <li key={i}>{l}</li>
          ))}
          {lines.length > MAX_LISTED && (
            <li>{t("history.ledger.more", "…and {n} more.", { n: lines.length - MAX_LISTED })}</li>
          )}
        </ul>
      )}
      {info.length > 0 && (
        <ul class="history-ledger-list history-hint">
          {info.slice(0, MAX_LISTED).map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Said when git sync is connected but its repository could not be read: the saved heads were not compared. */
function GitNote({ failed }: { failed: boolean }) {
  if (!failed) return null;
  return (
    <>
      {" "}
      <span data-testid="ledger-git-failed">
        {t(
          "history.ledger.gitFailed",
          "The connected repository could not be read, so the heads saved there were not compared.",
        )}
      </span>
    </>
  );
}

/** What else a passing check agreed with: pasted receipts and heads committed to the connected repository. */
function Agreements({ receipts, git }: { receipts: number; git: number }) {
  return (
    <>
      {receipts > 0 && (
        <>
          {" "}
          {t("history.ledger.okReceipts", "It also agrees with the {n} receipt(s) you pasted.", {
            n: receipts,
          })}
        </>
      )}
      {git > 0 && (
        <>
          {" "}
          {t(
            "history.ledger.okGit",
            "It also agrees with the {n} earlier head(s) saved in the connected repository.",
            { n: git },
          )}
        </>
      )}
    </>
  );
}

/** A folder vault: one sentence for all the ledgers of the vault, then what the sidecar found. */
function VaultResult({ check }: { check: Extract<LedgerCheck, { kind: "vault" }> }) {
  const { report } = check;
  const lines = [
    ...report.ledgers.flatMap((l) => [
      ...(l.report.brokenAt ? [breakText(l.report.brokenAt.line, l.report.brokenAt.code)] : []),
      ...l.report.problems.map(problemText),
    ]),
    ...report.problems.map(problemText),
  ];
  const info = infoLines([...report.info, ...report.ledgers.flatMap((l) => l.report.info)]);
  const outside = check.receipts + check.gitAnchors;
  const empty = report.ledgers.every((l) => l.report.verified <= 1);
  return (
    <div
      data-testid="ledger-result"
      data-ok={report.ok ? "true" : "false"}
      data-outside={outside > 0 ? "true" : "false"}
    >
      <p class={report.ok ? "history-message" : "history-message history-warn"} role="status">
        {report.ok
          ? empty
            ? t(
                "history.ledger.okEmpty",
                "Nothing has been recorded yet, so there was nothing to check. The record fills as you save snapshots.",
              )
            : outside > 0
              ? t(
                  "history.ledger.okVault",
                  "No sign of tampering. The {n} record(s) kept for this vault are unbroken and match the snapshots stored now.",
                  { n: report.ledgers.length },
                )
              : t(
                  "history.ledger.okVaultInside",
                  "Consistent, but only checked against this device. The {n} record(s) kept for this vault are unbroken and match the snapshots stored now. Nothing kept outside this device was compared with them, so someone with full access to the vault folder could have rewritten both. Copy a receipt and keep it elsewhere.",
                  { n: report.ledgers.length },
                )
          : t("history.ledger.bad", "The history does not match its record.")}
        {report.ok && !empty && <Agreements receipts={check.receipts} git={check.gitAnchors} />}
        <GitNote failed={check.gitFailed} />
      </p>
      {lines.length > 0 && (
        <ul class="history-ledger-list">
          {lines.slice(0, MAX_LISTED).map((l, i) => (
            <li key={i}>{l}</li>
          ))}
          {lines.length > MAX_LISTED && (
            <li>{t("history.ledger.more", "…and {n} more.", { n: lines.length - MAX_LISTED })}</li>
          )}
        </ul>
      )}
      {info.length > 0 && (
        <ul class="history-ledger-list history-hint">
          {info.slice(0, MAX_LISTED).map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** `noteId`: the note whose snapshots "Verify this note" compares; `null`: the whole-vault view only. */
export function LedgerPanel({ noteId }: { noteId: string | null }) {
  const [wanted, setWanted] = useState(getSettings().tamperEvidentHistory);
  useEffect(() => subscribeSettings(() => setWanted(getSettings().tamperEvidentHistory)), []);
  const [status, setStatus] = useState<LedgerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<LedgerCheck | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [applyFailed, setApplyFailed] = useState(ledgerApplyFailed());
  useEffect(() => subscribeLedgerApply(() => setApplyFailed(ledgerApplyFailed())), []);
  const backend = ledgerBackend();

  useEffect(() => {
    const b = ledgerBackend();
    if (!b) return;
    let alive = true;
    const load = () =>
      b.ledgerStatus().then(
        (s) => alive && setStatus(s),
        (err: unknown) => console.warn("could not read the ledger state", err),
      );
    void load();
    const off = b.watch((e) => {
      if (e.kind === "revision" || e.kind === "reset") void load();
    });
    return () => {
      alive = false;
      off();
    };
  }, [wanted]);

  if (!backend) return null;

  const verify = async (scope: string | null) => {
    setBusy(true);
    setMessage(null);
    setCheck(null);
    try {
      setCheck(await checkLedger(scope, pasted));
    } catch (err) {
      console.warn("could not verify the history", err);
      setMessage(t("history.ledger.failed", "The check could not run. Nothing was changed."));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    const r = await copyReceipt();
    setMessage(
      r === "copied"
        ? t(
            "history.ledger.copied",
            "Receipt copied. Keep it somewhere outside this device (a message to yourself, an e-mail, a printout).",
          )
        : r === "none"
          ? t("history.ledger.noReceipt", "There is no record to copy a receipt of yet.")
          : t("history.ledger.copyFailed", "The receipt could not be copied."),
    );
  };

  const on = status?.enabled === true;
  const hasLedger = status !== null && status.ledgerId !== null;
  const receiptCount = receiptsOf(pasted).length;

  return (
    <section class="history-ledger" data-testid="ledger-panel" aria-labelledby="ledger-title">
      <h3 id="ledger-title">{t("history.ledger.title", "Tamper-evident history")}</h3>
      <p class="history-hint" data-testid="ledger-status">
        {on
          ? t(
              "history.ledger.on",
              "On: every snapshot, restore and removal on this device is recorded in a chained record.",
            )
          : hasLedger
            ? t(
                "history.ledger.paused",
                "Off: nothing new is recorded, but the existing record is kept and can be checked.",
              )
            : t(
                "history.ledger.off",
                "Off. Turn it on in Settings to record snapshots in a chained record that shows later changes.",
              )}
      </p>
      {applyFailed && (
        <p class="history-message history-warn" role="status" data-testid="ledger-apply-failed">
          {t(
            "history.ledger.applyFailed",
            "The tamper-evident history could not be switched as you asked, for example because its record file is damaged. Snapshots keep working, but new ones may not be recorded. Verify the history to see what is wrong.",
          )}
        </p>
      )}
      <div class="history-actions">
        {noteId !== null && (
          <button
            type="button"
            class="btn btn--sm"
            data-testid="ledger-verify-note"
            disabled={busy || !hasLedger}
            onClick={() => void verify(noteId)}
          >
            {t("history.ledger.verifyNote", "Verify this note")}
          </button>
        )}
        <button
          type="button"
          class="btn btn--sm"
          data-testid="ledger-verify-vault"
          disabled={busy || !hasLedger}
          onClick={() => void verify(null)}
        >
          {t("history.ledger.verifyVault", "Verify all history")}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="ledger-copy"
          disabled={busy || !hasLedger}
          onClick={() => void copy()}
        >
          {t("history.ledger.copy", "Copy receipt")}
        </button>
      </div>
      {message && (
        <p class="history-message" role="status" data-testid="ledger-message">
          {message}
        </p>
      )}
      {check && <Result check={check} />}
      <details class="history-ledger-more">
        <summary>{t("history.ledger.receipts", "Check against receipts")}</summary>
        <label class="history-hint" for="ledger-receipts">
          {t(
            "history.ledger.receipts.note",
            "Paste receipts you copied earlier, one per line. The check then also shows whether the history was changed or cut off after each receipt.",
          )}
        </label>
        <textarea
          id="ledger-receipts"
          class="history-ledger-receipts"
          data-testid="ledger-receipts"
          rows={3}
          spellcheck={false}
          value={pasted}
          onInput={(e) => setPasted(e.currentTarget.value)}
        />
        {receiptCount > 0 && (
          <p class="history-hint">
            {t("history.ledger.receipts.count", "{n} receipt(s) will be used.", {
              n: receiptCount,
            })}
          </p>
        )}
      </details>
      <details class="history-ledger-limits" data-testid="ledger-limits">
        <summary>{t("history.ledger.limits", "What this does and does not prove")}</summary>
        <ul class="history-hint">
          <li>
            {t(
              "history.ledger.limits.does",
              "It shows whether the recorded history was edited, reordered or shortened after it was recorded, as far as a receipt or a copy of the record kept elsewhere can tell.",
            )}
          </li>
          <li>
            {t(
              "history.ledger.limits.device",
              "Without a receipt kept outside this device, someone with full access to the device could rewrite the whole record, or cut off its end, together with the snapshots, and the check would still pass. Copy a receipt now and then and keep it somewhere else.",
            )}
          </li>
          <li>
            {t(
              "history.ledger.limits.clock",
              "The times come from this device's clock and prove nothing. Only the order of entries counts.",
            )}
          </li>
          <li>
            {t(
              "history.ledger.limits.snapshots",
              "It covers snapshots, not every keystroke. Text typed since the last snapshot is shown as changes since the last snapshot, not as tampering.",
            )}
          </li>
          <li>
            {t(
              "history.ledger.limits.author",
              "It shows that the history is unchanged, not who wrote it. Snapshots recorded when you turned this on are marked as recorded late: the record proves nothing about them before that moment.",
            )}
          </li>
        </ul>
      </details>
    </section>
  );
}
