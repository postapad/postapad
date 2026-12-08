// Runs the real wasm core behind the shim. Skipped when relay-cf/pkg has not been built
// (build it with relay-cf/build/build.sh).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RelayDOBase } from "../src/relay-do.js";
import { FakePlatform } from "./fakes.js";

const pkg = fileURLToPath(new URL("../pkg/", import.meta.url));
const built = existsSync(`${pkg}postapad_relay_cf_bg.wasm`);

describe.skipIf(!built)("relay shim with the real core", () => {
  it("pairs two sockets through the Durable Object, across a simulated hibernation", async () => {
    const glue = (await import(
      /* @vite-ignore */ `${pkg}postapad_relay_cf.js`
    )) as typeof import("../pkg/postapad_relay_cf.js");
    glue.initSync({
      module: new WebAssembly.Module(readFileSync(`${pkg}postapad_relay_cf_bg.wasm`)),
    });
    const p = new FakePlatform();
    const deps = p.deps((c, t, s) => new glue.RelayHost(c, t, s));
    const req = (ip: string) =>
      new Request("https://relay.invalid/", {
        headers: { Upgrade: "websocket", "x-postapad-ip": ip },
      });
    const j = (s: unknown) => JSON.parse(s as string) as Record<string, string>;

    let o = new RelayDOBase(p.state(), {}, deps);
    await o.fetch(req("203.0.113.5"));
    await o.fetch(req("198.51.100.9"));
    const [a, b] = p.sockets as [(typeof p.sockets)[0], (typeof p.sockets)[0]];
    const hello = '{"t":"hello","v":1,"client":"test/1"}';

    await o.flush();
    o = new RelayDOBase(p.state(), {}, deps);
    await o.webSocketMessage(a, hello);
    expect(j(a.sent[0])["t"]).toBe("welcome");
    await o.flush();
    o = new RelayDOBase(p.state(), {}, deps);
    await o.webSocketMessage(a, '{"t":"allocate","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3"}');
    const room = `nameplate:${j(a.sent[1])["nameplate"]}`;
    await o.flush();
    o = new RelayDOBase(p.state(), {}, deps);
    await o.webSocketMessage(a, `{"t":"join","id":"01JEX4Q8M3AB7CDEFGHJKMNPQR","room":"${room}"}`);
    await o.webSocketMessage(b, hello);
    await o.webSocketMessage(b, `{"t":"join","id":"01JEX4Q8M4AB7CDEFGHJKMNPQR","room":"${room}"}`);
    await o.flush();
    o = new RelayDOBase(p.state(), {}, deps);
    await o.webSocketMessage(
      a,
      `{"t":"signal","id":"01JEX4Q8M5ZZZZZZZZZZZZZZZZ","room":"${room}","body":"c3Bha2U="}`,
    );
    expect(j(b.sent.at(-1))["t"]).toBe("signal");
    expect(p.alarm).not.toBeNull();
  });
});
