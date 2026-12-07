// Opt-in measurement of request counts and time for a big vault (never a gate):
//   POSTAPAD_PERF=1 [POSTAPAD_PERF_NOTES=10000] node scripts/vitest.mjs run packages/git-sync/test/engine-scale.perf
// A first push of N notes from one device, then a first pull on a second device, against the fake GitHub; prints the
// transport requests per kind and the time. The numbers go in docs/GIT-SYNC.md ("Limits").
import { describe, expect, it } from "vitest";
import { createNoteText } from "@postapad/core";
import { FakeGitHub } from "./support/fake-github";
import { makeDevice, ulidOf } from "./support/device";

const N = Number(process.env.POSTAPAD_PERF_NOTES ?? 10_000);
const CREATED = "2026-12-06T14:03:22+09:00";

function kinds(fake: FakeGitHub): Map<string, number> {
  const out = new Map<string, number>();
  const prefix = `/repos/${fake.owner}/${fake.name}`;
  for (const r of fake.requests) {
    const path = new URL(r.url).pathname.replace(prefix, "").replace(/\/[0-9a-f]{20,}$/, "/:sha");
    const k = `${r.method} ${path || "/"}`.replace(/\/refs?\/heads\/.+$/, "/ref/heads/:branch");
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

const fmt = (m: Map<string, number>): string =>
  [...m].map(([k, n]) => `  ${String(n).padStart(6)}  ${k}`).join("\n");

describe.skipIf(!process.env.POSTAPAD_PERF)("sync at scale (fake GitHub)", () => {
  it(`${N} notes: first push, then first pull`, async () => {
    const fake = new FakeGitHub();
    const a = makeDevice({ fake, label: "a", idStart: 1_000_000 });
    for (let i = 0; i < N; i++) {
      const id = ulidOf(i + 1);
      await a.storage.create(
        createNoteText(
          { id: id as never, created: CREATED, updated: CREATED },
          `# Note ${i}\n\nBody of note ${i}, some words to make it a little longer.\n`,
        ),
      );
    }
    let t = performance.now();
    const pushed = await a.engine.sync();
    const pushMs = performance.now() - t;
    expect(pushed.outcome).toBe("synced");
    const push = kinds(fake);
    const pushTotal = fake.requests.length;

    fake.requests.length = 0;
    const b = makeDevice({ fake, label: "b", idStart: 2_000_000 });
    t = performance.now();
    const pulled = await b.engine.sync();
    const pullMs = performance.now() - t;
    expect(pulled.outcome).toBe("synced");
    expect((await b.storage.list({ in: "notes" })).length).toBe(N);
    const pull = kinds(fake);

    process.stderr.write(
      `\n[perf] ${N} notes\nfirst push: ${pushTotal} requests, ${pushMs.toFixed(0)} ms (fake transport)\n${fmt(push)}\n` +
        `first pull: ${fake.requests.length} requests, ${pullMs.toFixed(0)} ms (fake transport)\n${fmt(pull)}\n`,
    );
  }, 600_000);
});
