// Shared history ledger vectors (fixtures/ledger/, contract in docs/LEDGER.md section 7): every case and every
// vault case must give exactly the expected report. Reads files with Node fs, so it lives outside src/.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  appendLedgerLines,
  contentHash,
  entryHash,
  planLedgerCatchUp,
  sha256Hex,
  verifyLedger,
  verifyVault,
  type VerifyLedgerInput,
} from "../src/index";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "fixtures", "ledger");

interface Manifest {
  readonly format: string;
  readonly version: number;
  readonly cases: readonly string[];
  readonly vaultCases: readonly string[];
}
type CaseFile = VerifyLedgerInput & {
  readonly id: string;
  readonly ledger: string;
  readonly lineHashes: readonly string[];
  readonly report: unknown;
};
type VaultCaseFile = Omit<VerifyLedgerInput, "ledgerId"> & {
  readonly id: string;
  readonly ledgers: readonly {
    readonly ledgerId: string;
    readonly ledger: string;
    readonly lineHashes: readonly string[];
  }[];
  /** Optional: re-planning the catch-up over the first `from` lines of that ledger gives exactly the rest. */
  readonly catchUp?: { readonly ledgerId: string; readonly from: number; readonly atMs: number };
  readonly report: unknown;
};

/** Ledger lines of a file that ends with LF. */
const linesOf = (bytes: Uint8Array): string[] =>
  String.fromCharCode(...bytes)
    .split("\n")
    .slice(0, -1);

const readJson = (...parts: string[]): unknown =>
  JSON.parse(readFileSync(join(DIR, ...parts), "utf8"));

/** SHA-256 of every line without its LF, including an incomplete last line (with this module's hash). */
function lineHashes(bytes: Uint8Array): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i <= bytes.length; i++)
    if (i === bytes.length ? start < i : bytes[i] === 0x0a) {
      out.push(sha256Hex(bytes.subarray(start, i)));
      start = i + 1;
    }
  return out;
}

/** Only the inputs a case file gives (absent members stay absent). */
function inputsOf<T extends object>(c: T, keys: readonly string[]): Partial<T> {
  return Object.fromEntries(Object.entries(c).filter(([k]) => keys.includes(k))) as Partial<T>;
}
const INPUTS = ["revisions", "notes", "anchors", "noteIds", "unreadableHeads"];

const manifest = readJson("manifest.json") as Manifest;

describe("ledger vectors", () => {
  it("manifest is the version this verifier reads", () => {
    expect(manifest.format).toBe("postapad-ledger-vectors");
    expect(manifest.version).toBe(1);
    expect(manifest.cases.length).toBeGreaterThan(0);
    expect(manifest.vaultCases.length).toBeGreaterThan(0);
  });

  it("sha256 agrees with node:crypto across block boundaries and non-ASCII text", () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 1000, 70_000]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);
      expect(sha256Hex(bytes)).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
    for (const text of ["", "abc", "﻿한글\r\n", "👩‍💻 𝄞", "한글".normalize("NFD")])
      expect(sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    // A lone surrogate is hashed as U+FFFD, like the standard UTF-8 encoder writes it.
    expect(sha256Hex("a\uD800b")).toBe(sha256Hex("a�b"));
    expect(sha256Hex("a\uDC00")).toBe(sha256Hex("a�"));
  });

  for (const id of manifest.cases)
    it(`case ${id}`, () => {
      const c = readJson("cases", `${id}.json`) as CaseFile;
      const bytes = new Uint8Array(readFileSync(join(DIR, "cases", c.ledger)));
      expect(lineHashes(bytes)).toEqual(c.lineHashes);
      const input = { ledgerId: c.ledgerId, ...inputsOf(c, INPUTS) };
      expect(verifyLedger(bytes, input)).toEqual(c.report);
    });

  for (const id of manifest.vaultCases)
    it(`vault case ${id}`, () => {
      const c = readJson("vault", id, "case.json") as VaultCaseFile;
      const ledgers = c.ledgers.map((l) => {
        const bytes = new Uint8Array(readFileSync(join(DIR, "vault", id, l.ledger)));
        expect(lineHashes(bytes)).toEqual(l.lineHashes);
        return { ledgerId: l.ledgerId, bytes };
      });
      expect(verifyVault(ledgers, inputsOf(c, INPUTS))).toEqual(c.report);
      if (c.catchUp) {
        const { ledgerId, from, atMs } = c.catchUp;
        const all = linesOf(ledgers.find((l) => l.ledgerId === ledgerId)!.bytes);
        const before = all.slice(0, from);
        const revisions = (c.revisions ?? []).map((r) => {
          const at = (r as { at?: unknown }).at;
          expect(typeof at).toBe("number");
          return {
            noteId: r.noteId,
            revId: r.revId,
            at: at as number,
            contentSha256: contentHash(r.text),
          };
        });
        const head = { seq: from - 1, entryHash: entryHash(before.at(-1)!) };
        const planned = appendLedgerLines(head, planLedgerCatchUp(before, revisions), atMs);
        expect(planned.lines).toEqual(all.slice(from));
      }
    });
});
