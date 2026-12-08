// A stand-in for `postapad sidecar` used by the host tests: speaks the line protocol with canned behaviour.
// FAKE_EXIT_AT_START=<code> exits at once; FAKE_HANG=1 never answers anything; FAKE_OPENING=<n> sends n `opening` frames at start; FAKE_ALIVE=<n> sends n count-less `opening` frames (total 0) first; FAKE_API=<n> changes the reported protocol version; FAKE_LOCATE_PATH=<path> sets the path `$locate` answers with; FAKE_SERVE_LOG=<file> appends the params of every `$serve` to that file (one JSON line each).
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_EXIT_AT_START) process.exit(Number(process.env.FAKE_EXIT_AT_START));

if (process.env.FAKE_HANG) setInterval(() => undefined, 1000); // alive, silent, ignores a closed stdin
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const alive = Number(process.env.FAKE_ALIVE ?? 0);
for (let i = 0; i < alive; i++) out({ t: "opening", done: 0, total: 0 });
const opening = Number(process.env.FAKE_OPENING ?? 0);
for (let i = 1; i <= opening; i++) out({ t: "opening", done: i, total: opening });
const limits = {
  maxFrameBytes: 67108864,
  maxNoteBytes: 16777216,
  maxBlobBytes: 33554432,
  maxBatchItems: 1000,
  maxReadMany: 1000,
  maxInFlightPerConn: 3,
};
const ok = (id, conn, result) => out({ t: "res", id, conn, ok: true, result });

createInterface({ input: process.stdin }).on("line", (line) => {
  if (process.env.FAKE_HANG) return;
  const { id, conn, method, params } = JSON.parse(line);
  if (method === "$hello") {
    ok(id, 0, {
      sidecarApi: Number(process.env.FAKE_API ?? 1),
      version: "9.9.9",
      vault: { id: "V", name: "Fake", readOnly: false },
      capabilities: {},
      limits,
    });
    out({ t: "status", vault: "ok", watcher: "ok" });
  } else if (method === "$locate") {
    // An id of all zeros is unknown to the vault.
    if (params.id === "00000000000000000000000000")
      out({ t: "res", id, conn, ok: false, error: { code: "not-found", message: "no such note" } });
    else ok(id, 0, { path: process.env.FAKE_LOCATE_PATH ?? "a/b.md", trashed: false });
  } else if (method === "$serve") {
    if (process.env.FAKE_SERVE_LOG)
      appendFileSync(process.env.FAKE_SERVE_LOG, JSON.stringify(params) + "\n");
    ok(id, 0, { running: params.op === "start", address: null, fingerprint: null });
  } else if (method.startsWith("$")) ok(id, 0, null);
  else if (method === "verify") {
    // never answers: lets tests cancel it or crash while it is in flight; FAKE_VERIFY_PROGRESS=1
    // sends one count-less progress frame first, as a slow verify does
    if (process.env.FAKE_VERIFY_PROGRESS) out({ t: "progress", id, conn, handled: 0, total: 0 });
  } else if (method === "create" && params.text === "CRASH") process.exit(101);
  else if (method === "write") {
    out({
      t: "evt",
      cause: conn,
      event: { kind: "note", change: "updated", id: params.id, rev: "r" },
    });
    ok(id, conn, { id: params.id });
  } else if (method === "createMany") {
    out({ t: "progress", id, conn, handled: 1, total: 2 });
    ok(id, conn, []);
  } else ok(id, conn, []);
});
process.stdin.on("end", () => {
  if (!process.env.FAKE_HANG) process.exit(0);
});
