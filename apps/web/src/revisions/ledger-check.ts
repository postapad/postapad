// Checking the history ledger from the app (docs/LEDGER.md): reads what the check needs from the storage backend,
// runs the core verifier and copies receipts. Everything is optional: a backend without the ledger calls (or a
// sidecar that does not offer them yet) simply has no ledger UI.
import {
  isStorageError,
  parseReceipt,
  receiptLine,
  verifyLedger,
  type LedgerReport,
  type LedgerRevisionInput,
  type LedgerNoteInput,
  type LedgerStatus,
  type StorageBackend,
  type VaultLedgerReport,
} from "@postapad/core";
import { connectedGitAnchors, type GitAnchors } from "./git-anchors";
import { revisionBackend } from "./state";

/** What the folder vault's sidecar offers: it verifies its own ledger files and answers with the vault report. */
export interface LedgerVerifier {
  ledgerVerify(options?: { anchors?: string[]; noteIds?: string[] }): Promise<unknown>;
}

type LedgerBackend = StorageBackend & {
  ledgerStatus(): Promise<LedgerStatus>;
  /** Browser storage: the ledger file itself, verified here. */
  readLedger?(): Promise<{ ledgerId: string; text: string }>;
} & Partial<LedgerVerifier>;

/**
 * The backend, when it can report a ledger and either read it or verify it itself; else `null` (the ledger UI stays
 * hidden).
 */
export function ledgerBackend(): LedgerBackend | null {
  const b: (StorageBackend & Partial<LedgerBackend>) | null = revisionBackend();
  if (b?.capabilities.ledger !== true || !b.ledgerStatus || !(b.readLedger || b.ledgerVerify))
    return null;
  return b as LedgerBackend;
}

export const ledgerSupported = (): boolean => ledgerBackend() !== null;

export type LedgerCheck =
  | {
      readonly kind: "no-ledger";
      /** Receipts or repository heads that name a record that is not here (it was deleted, or never arrived). */
      readonly missingAnchors?: number;
    }
  | {
      readonly kind: "checked";
      readonly report: LedgerReport;
      /** Revisions compared with the ledger. */
      readonly revisions: number;
      /** Readable receipts of this ledger that the user pasted (each was compared). */
      readonly receipts: number;
      /** Heads of this ledger found in the connected git repository (each was compared). */
      readonly gitAnchors: number;
      /** Git sync is connected, but its repository could not be read: the outside copies were not compared. */
      readonly gitFailed: boolean;
    }
  | {
      /** A folder vault: every ledger of the vault, verified by the sidecar. */
      readonly kind: "vault";
      readonly report: VaultLedgerReport;
      readonly receipts: number;
      readonly gitAnchors: number;
      readonly gitFailed: boolean;
    };

/** How many of these receipt lines are readable and name one of `ledgerIds`: the ones a check really compared. */
export function countReceiptsFor(lines: readonly string[], ledgerIds: readonly string[]): number {
  return lines.filter((l) => {
    const r = parseReceipt(l);
    return r !== null && ledgerIds.includes(r.ledgerId);
  }).length;
}

/** Receipt lines out of pasted text: one per non-empty line. */
export const receiptsOf = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");

/**
 * Verifies this device's ledger against the revisions and note texts now stored. `noteId`: only that note's
 * revisions and text are compared (the chain and the receipts always cover the whole ledger).
 */
export async function checkLedger(noteId: string | null, pasted: string): Promise<LedgerCheck> {
  const b = ledgerBackend();
  if (!b) return { kind: "no-ledger" };
  // A folder vault's sidecar verifies every device's ledger of the vault at once; prefer it to this device's file.
  if (b.ledgerVerify) return checkWithSidecar(b as LedgerBackend & LedgerVerifier, noteId, pasted);
  if (!b.readLedger) return { kind: "no-ledger" };
  const status = await b.ledgerStatus();
  if (status.ledgerId === null) return { kind: "no-ledger" };
  let stored;
  try {
    stored = await b.readLedger();
  } catch (err) {
    if (isStorageError(err, "not-found")) return { kind: "no-ledger" };
    throw err;
  }
  const ids =
    noteId !== null
      ? [noteId.toUpperCase()]
      : [...(await b.list()), ...(await b.list({ in: "trash" }))].map((n) => n.id);
  const revisions: LedgerRevisionInput[] = [];
  const notes: LedgerNoteInput[] = [];
  for (const id of ids) {
    const [history, rec] = await Promise.all([b.listRevisions(id), b.read(id)]);
    notes.push({ noteId: id, text: rec.text });
    const texts = await Promise.all(history.revisions.map((r) => b.readRevision(id, r.id)));
    for (const r of texts) revisions.push({ noteId: id, revId: r.id, text: r.text });
  }
  const pastedReceipts = receiptsOf(pasted);
  const git = await gitAnchorsNotPasted([stored.ledgerId], pastedReceipts);
  const report = verifyLedger(stored.text, {
    ledgerId: stored.ledgerId,
    revisions,
    notes,
    anchors: [...pastedReceipts, ...git.anchors],
    ...(noteId !== null ? { noteIds: [noteId.toUpperCase()] } : {}),
  });
  const mine = [stored.ledgerId];
  return {
    kind: "checked",
    report,
    revisions: revisions.length,
    receipts: countReceiptsFor(pastedReceipts, mine),
    gitAnchors: countReceiptsFor(git.anchors, mine),
    gitFailed: git.failed,
  };
}

/** Git anchors the user did not paste as well (the same receipt twice would count twice). */
async function gitAnchorsNotPasted(
  ledgerIds: readonly string[] | undefined,
  pasted: readonly string[],
): Promise<GitAnchors> {
  const have = new Set(pasted);
  const git = await connectedGitAnchors(ledgerIds);
  return { anchors: git.anchors.filter((a) => !have.has(a)), failed: git.failed };
}

const isArray = (v: unknown): v is unknown[] => Array.isArray(v);

/** The vault report of the sidecar, when it has the shape of docs/LEDGER.md 6.6. */
export function asVaultReport(v: unknown): VaultLedgerReport | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  if (
    typeof r.ok !== "boolean" ||
    !isArray(r.ledgers) ||
    !isArray(r.broken) ||
    !isArray(r.problems) ||
    !isArray(r.info)
  )
    return null;
  return r as unknown as VaultLedgerReport;
}

/** Folder vault: the sidecar verifies every ledger file of the vault; git heads and pasted receipts go along. */
async function checkWithSidecar(
  b: LedgerVerifier,
  noteId: string | null,
  pasted: string,
): Promise<LedgerCheck> {
  const pastedReceipts = receiptsOf(pasted);
  const git = await gitAnchorsNotPasted(undefined, pastedReceipts);
  const answer = await b.ledgerVerify({
    anchors: [...pastedReceipts, ...git.anchors],
    ...(noteId !== null ? { noteIds: [noteId.toUpperCase()] } : {}),
  });
  const report = asVaultReport(answer);
  if (!report) throw new Error("the sidecar's ledger report has an unexpected shape");
  if (report.ledgers.length === 0) {
    // Every ledger file is gone: a receipt or repository head that names one is a warning of its own.
    const missingAnchors = report.problems.filter(
      (p) => (p as { code?: unknown }).code === "anchor-ledger-missing",
    ).length;
    return missingAnchors > 0 ? { kind: "no-ledger", missingAnchors } : { kind: "no-ledger" };
  }
  const ids = report.ledgers.map((l) => l.ledgerId);
  return {
    kind: "vault",
    report,
    receipts: countReceiptsFor(pastedReceipts, ids),
    gitAnchors: countReceiptsFor(git.anchors, ids),
    gitFailed: git.failed,
  };
}

/** The receipt line of this device's ledger head, or `null` while there is no ledger. */
export async function currentReceipt(): Promise<string | null> {
  const b = ledgerBackend();
  if (!b) return null;
  const s = await b.ledgerStatus();
  if (s.ledgerId === null || s.head === null || s.headAt === null) return null;
  return receiptLine(s.ledgerId, s.head, s.headAt);
}

/** Copies the receipt to the clipboard. `"none"`: no ledger yet; `"failed"`: the clipboard refused. */
export async function copyReceipt(): Promise<"copied" | "none" | "failed"> {
  const line = await currentReceipt();
  if (line === null) return "none";
  try {
    await navigator.clipboard.writeText(line);
    return "copied";
  } catch {
    return "failed";
  }
}

/** The most result lines shown at once; the rest is summarised as "and n more". */
export const MAX_LISTED = 20;

/** The first `MAX_LISTED` items and how many were left out. */
export function capLines<T>(items: readonly T[]): { shown: T[]; more: number } {
  return { shown: items.slice(0, MAX_LISTED), more: Math.max(0, items.length - MAX_LISTED) };
}
