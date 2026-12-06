import { describe, expect, it } from "vitest";
import { SidecarBackend, SidecarLink } from "../src/index";
import { FakeTransport, ID, makeHello, record } from "./fake";

function rig(limit: number) {
  const transport = new FakeTransport();
  const link = new SidecarLink(transport);
  const backend = new SidecarBackend(link, 1, makeHello({ maxInFlightPerConn: limit }), {
    gate: { sleep: () => Promise.resolve() },
  });
  // Like the host: refuse a request when `limit` are already in flight.
  const stats = { inFlight: 0, max: 0, busy: 0 };
  transport.handler = (f) => {
    if (stats.inFlight >= limit) {
      stats.busy++;
      queueMicrotask(() => transport.fail(f, "unavailable", { detail: "busy" }));
      return;
    }
    stats.inFlight++;
    stats.max = Math.max(stats.max, stats.inFlight);
    setTimeout(() => {
      stats.inFlight--;
      transport.ok(f, f.method === "read" ? record("r", "x") : []);
    }, 1);
  };
  return { transport, backend, stats };
}

describe("in-flight limiter", () => {
  it("never sends more than the connection accepts, over 600 reads", async () => {
    const { backend, stats } = rig(256);
    const got = await Promise.all(Array.from({ length: 600 }, () => backend.read(ID)));
    expect(got).toHaveLength(600);
    expect(stats.busy).toBe(0);
    expect(stats.max).toBeLessThan(256);
    expect(stats.max).toBeGreaterThan(8);
  });

  it("keeps a free slot for writes while reads are queued", async () => {
    const { transport, backend } = rig(256);
    transport.handler = null; // nothing answers: the lanes fill up
    const reads = Array.from({ length: 300 }, () => backend.read(ID).catch(() => undefined));
    const write = backend.write(ID, "t", { expectedRev: "r" }).catch(() => undefined);
    expect(transport.sent.filter((f) => f.method === "read").length).toBeLessThan(256);
    expect(transport.methods()).toContain("write");
    for (const f of [...transport.sent]) transport.ok(f, record("r", "x"));
    await Promise.all([...reads.slice(0, 1), write]);
  });

  it("retries a busy answer (another user of the connection) until it succeeds", async () => {
    const { transport, backend } = rig(256);
    let refused = 0;
    transport.handler = (f) => {
      if (refused++ < 3) queueMicrotask(() => transport.fail(f, "unavailable", { detail: "busy" }));
      else queueMicrotask(() => transport.ok(f, record("r", "x")));
    };
    expect((await backend.read(ID)).rev).toBe("r");
    expect(transport.sent).toHaveLength(4);
  });

  it("gives up after the retries and reports the busy error", async () => {
    const { transport, backend } = rig(256);
    transport.handler = (f) => {
      queueMicrotask(() => transport.fail(f, "unavailable", { detail: "busy" }));
    };
    const err = await backend.read(ID).catch((e: unknown) => e);
    expect((err as { detail?: string }).detail).toBe("busy");
    expect(transport.sent).toHaveLength(11);
  });
});
