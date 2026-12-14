// Plugin sandbox (docs/PLUGINS.md section 7): an opaque-origin srcdoc frame boots a blob: module bundle and talks to
// the app only over its MessagePort. The test plugin below is plain JavaScript (one ES module, as plugin bundles are);
// it reports what it observed through the `storage` methods, which the test hook keeps in memory.
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const PROBE_PLUGIN = String.raw`
const outcome = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ ok: false, code: e && e.code, message: String((e && e.message) || e) }));
const attempt = (fn) => { try { const v = fn(); return { ok: true, v: String(v) }; } catch (e) { return { ok: false, name: e && e.name, message: String(e && e.message) }; } };
const settle = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r({ ok: false, timeout: true }), ms))]);

export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const commands = {};
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") {
      if (d.method === "ping") port.postMessage({ id: d.id, result: {} });
      else if (d.method === "command.run" && commands[d.params.id]) {
        Promise.resolve(commands[d.params.id]()).then(() => port.postMessage({ id: d.id, result: {} }));
      } else port.postMessage({ id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  const report = (key, value) => call("storage.set", { key, value: JSON.parse(JSON.stringify(value)) });

  const preHello = await outcome(call("storage.get", { key: "x" }));
  const hello = await call("plugin.hello", { api: "1.0" });

  // Key forwarder, as the SDK does it: shortcuts only, never bare modifiers or IME composition keys.
  addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (["Control", "Alt", "AltGraph", "Meta", "Shift"].includes(e.key)) return;
    if (!(e.ctrlKey || e.altKey || e.metaKey || e.key === "Escape" || /^F([1-9]|1[0-2])$/.test(e.key))) return;
    port.postMessage({ event: "keys.forward", data: { key: e.key, code: e.code, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey } });
  });
  const input = document.createElement("input");
  input.id = "pin";
  const out = document.createElement("p");
  out.id = "out";
  out.textContent = "plugin ready";
  document.body.append(input, out);

  // Styling without inline styles: CSSOM and a constructable style sheet.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("#out { color: rgb(0, 128, 0); }");
  document.adoptedStyleSheets = [sheet];
  input.style.width = "200px";

  // A classic blob: worker (module workers are refused in an opaque origin by Chromium).
  const policy = trustedTypes.createPolicy("sdk-worker", { createScriptURL: (s) => s });
  const workerUrl = URL.createObjectURL(new Blob(["onmessage = (e) => postMessage(e.data * 2);"], { type: "text/javascript" }));
  const worker = await settle(new Promise((resolve) => {
    const w = new Worker(policy.createScriptURL(workerUrl));
    w.onmessage = (e) => resolve({ ok: true, v: e.data });
    w.onerror = () => resolve({ ok: false });
    w.postMessage(21);
  }), 5000);

  // Commands exist before the report below: a test runs them only after it saw that report.
  commands.rpc = async () => {
    await report("rpc", {
      unknown: await outcome(call("notes.teleport", {})),
      permission: await outcome(call("notes.snapshot", {})),
      badParams: await outcome(call("storage.get", { key: "" })),
      hello2: await outcome(call("plugin.hello", { api: "1.0" })),
      hello3: await outcome(call("plugin.hello", { api: "1.0" })),
      badEnvelope: await new Promise((resolve) => {
        const id = 9999;
        pending.set(id, { resolve: () => resolve("answered"), reject: (e) => resolve(e.code) });
        port.postMessage({ id, method: "storage.get", params: { key: "a" }, extra: true });
      }),
    });
  };

  commands.escape = async () => {
    const appUrl = new URL("/", document.baseURI).href;
    const img = await settle(new Promise((resolve) => {
      const i = new Image();
      i.onload = () => resolve({ ok: true });
      i.onerror = () => resolve({ ok: false });
      i.src = new URL("/icons/icon-192.png", appUrl).href;
    }), 3000);
    await report("escape", {
      fetchRemote: await outcome(fetch("https://example.com/")),
      fetchApp: await outcome(fetch(appUrl)),
      img,
      open: attempt(() => window.open("https://example.com/") === null),
      top: attempt(() => { top.location.href = appUrl + "?escaped"; }),
      innerHTML: attempt(() => { out.innerHTML = "<b>x</b>"; }),
      eval: attempt(() => eval("1 + 1")),
      dataImport: await outcome(import("data:text/javascript,export default 1")),
      // WebRTC is outside connect-src: the boot script removes it, and a child frame (fresh globals) cannot be made.
      rtc: attempt(() => new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.invalid" }] })),
      webkitRtc: attempt(() => new webkitRTCPeerConnection({ iceServers: [{ urls: "stun:stun.invalid" }] })),
      rtcType: attempt(() => typeof RTCPeerConnection + "/" + typeof RTCDataChannel),
      childFrame: attempt(() => { const f = document.createElement("iframe"); document.body.append(f); return f.contentWindow && f.contentWindow.RTCPeerConnection; }),
      childFrameNs: attempt(() => document.createElementNS("http://www.w3.org/1999/xhtml", "iframe")),
      otherDocFrame: attempt(() => document.implementation.createHTMLDocument("").createElement("iframe")),
    });
  };

  // Forwards Ctrl+Shift+P (the command palette) without any key being typed in the frame.
  commands.forward = () => {
    port.postMessage({ event: "keys.forward", data: { key: "P", code: "KeyP", ctrlKey: true, altKey: false, shiftKey: true, metaKey: false } });
  };

  commands.navigate = () => { location.href = new URL("/index.html", document.baseURI).href; };
  commands.reload = () => { location.reload(); };
  // The net page is the one frame source the page admits (for its own net frame); a plugin that goes there is stopped.
  commands.navigateNet = () => { location.href = new URL("/plugin-net.html", document.baseURI).href; };

  await report("safe", {
    preHello,
    hello,
    origin: self.origin,
    localStorage: attempt(() => localStorage.length),
    cookie: attempt(() => document.cookie),
    indexedDB: attempt(() => indexedDB.open("postapad-probe")),
    caches: attempt(() => caches.keys()),
    parentDocument: attempt(() => parent.document.title),
    css: getComputedStyle(out).color,
    worker,
  });

}
`;

interface Hook {
  start(code: string, o?: { background?: boolean }): Promise<number>;
  storage(i: number): Record<string, Record<string, unknown>>;
  keys(i: number): { key: string; code: string; ctrlKey: boolean }[];
  errors(i: number): string[];
  stopped(i: number): string | null;
  attached(i: number): boolean;
  hidden(i: number): boolean;
  run(i: number, id: string): Promise<string>;
  close(i: number): void;
  rawFrame(): Promise<"booted" | "silent">;
}
declare global {
  interface Window {
    __postapadPluginTest?: Hook;
  }
}

async function openApp(page: Page, url = "/"): Promise<void> {
  await page.goto(url);
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!window.__postapadPluginTest);
}

async function startProbe(page: Page, background = false): Promise<number> {
  return page.evaluate(
    ([code, bg]) => window.__postapadPluginTest!.start(code, { background: bg }),
    [PROBE_PLUGIN, background] as const,
  );
}

const storage = (page: Page, i: number) =>
  page.evaluate((n) => window.__postapadPluginTest!.storage(n), i);

/** Starts the probe and waits for its first report (it has set up its commands by then). */
async function startReady(page: Page): Promise<number> {
  const i = await startProbe(page);
  await expect.poll(async () => !!(await storage(page, i)).safe).toBe(true);
  return i;
}

test("a plugin boots in an opaque-origin frame, handshakes first and cannot reach app storage", async ({
  page,
}) => {
  await openApp(page);
  const i = await startReady(page);
  const safe = (await storage(page, i)).safe!;
  expect(safe.preHello).toMatchObject({ ok: false, code: "invalid" });
  expect(safe.hello).toMatchObject({
    api: "1.1",
    pluginId: "e2e-probe",
    permissions: ["storage"],
    surface: { kind: "view", id: "probe", placement: "side" },
  });
  expect(safe.origin).toBe("null");
  for (const k of ["localStorage", "indexedDB", "caches", "parentDocument"]) {
    expect(safe[k], k).toMatchObject({ ok: false });
  }
  // An opaque origin has no cookies: Chromium throws, WebKit answers with an empty string. Neither shows the app's.
  const cookie = safe.cookie as { ok: boolean; v?: string };
  expect(!cookie.ok || cookie.v === "", "cookie").toBe(true);
  expect(safe.css).toBe("rgb(0, 128, 0)");
  expect(safe.worker).toEqual({ ok: true, v: 42 });
  const frame = page.frameLocator("iframe.plugin-frame");
  await expect(frame.locator("#out")).toHaveText("plugin ready");
  expect(await page.evaluate((n) => window.__postapadPluginTest!.errors(n), i)).toEqual([]);
  // The port stays the only channel: closing removes the frame.
  await page.evaluate((n) => window.__postapadPluginTest!.close(n), i);
  expect(await page.evaluate((n) => window.__postapadPluginTest!.attached(n), i)).toBe(false);
  expect(await page.evaluate((n) => window.__postapadPluginTest!.stopped(n), i)).toBe("closed");
});

test("a plugin without a visible surface runs in one hidden background frame", async ({ page }) => {
  await openApp(page);
  const i = await startProbe(page, true);
  expect(await page.evaluate((n) => window.__postapadPluginTest!.hidden(n), i)).toBe(true);
  await expect
    .poll(async () => (await storage(page, i)).safe?.hello)
    .toMatchObject({
      surface: { kind: "background" },
    });
});

test("every request is validated: unknown method, permission, params, rate limit, envelope", async ({
  page,
}) => {
  await openApp(page);
  const i = await startReady(page);
  expect(await page.evaluate((n) => window.__postapadPluginTest!.run(n, "rpc"), i)).toBe("ok");
  const rpc = (await storage(page, i)).rpc!;
  expect(rpc.unknown).toMatchObject({ ok: false, code: "unsupported" });
  expect(rpc.permission).toMatchObject({ ok: false, code: "permission" });
  expect(rpc.badParams).toMatchObject({ ok: false, code: "invalid" });
  expect(rpc.hello2).toMatchObject({ ok: true });
  expect(rpc.hello3).toMatchObject({ ok: false, code: "rate-limited" });
  expect(rpc.badEnvelope).toBe("invalid");
});

test("escapes are blocked: network, app images, popups, top navigation, HTML and eval sinks", async ({
  page,
  allowProblems,
}) => {
  const problems = allowProblems();
  await openApp(page);
  const url = page.url();
  const i = await startReady(page);
  expect(await page.evaluate((n) => window.__postapadPluginTest!.run(n, "escape"), i)).toBe("ok");
  const esc = (await storage(page, i)).escape!;
  expect(esc.fetchRemote).toMatchObject({ ok: false });
  expect(esc.fetchApp).toMatchObject({ ok: false });
  expect(esc.img).toMatchObject({ ok: false });
  expect(esc.open).toMatchObject({ ok: true, v: "true" }); // window.open returned null
  expect(esc.top).toMatchObject({ ok: false });
  expect(esc.innerHTML).toMatchObject({ ok: false });
  expect(esc.eval).toMatchObject({ ok: false });
  expect(esc.dataImport).toMatchObject({ ok: false });
  expect(esc.rtc).toMatchObject({ ok: false });
  expect(esc.webkitRtc).toMatchObject({ ok: false });
  expect(esc.rtcType).toMatchObject({ ok: true, v: "undefined/undefined" });
  expect(esc.childFrame).toMatchObject({ ok: false });
  expect(esc.childFrameNs).toMatchObject({ ok: false });
  expect(esc.otherDocFrame).toMatchObject({ ok: false });
  expect(page.url()).toBe(url);
  // The shared fixture also sees violations raised inside the plugin frame, so "no CSP violation" in other plugin
  // tests covers the frame too.
  expect(
    problems.csp.some((v) => v.startsWith("connect-src")),
    JSON.stringify(problems.csp),
  ).toBe(true);
  // WebKit also reports the refused top navigation (made on purpose above) as an error event.
  expect(
    problems.pageErrors.filter(
      (e) => !e.startsWith("Unsafe JavaScript attempt to initiate navigation"),
    ),
  ).toEqual([]);
});

// What the plugin can reach through a window: its WebRTC constructor, "blocked:SecurityError" for a window of another
// origin, "no-window" when there is none.
const RTC_OF = String.raw`
const rtc = (w) => {
  if (!w) return "no-window";
  let C;
  try { C = w.RTCPeerConnection || w.webkitRTCPeerConnection; } catch (e) { return "blocked:" + (e && e.name); }
  if (typeof C !== "function") return "absent";
  try { new C({ iceServers: [{ urls: "stun:stun.invalid" }] }).close(); return "constructed"; } catch (e) { return "throws:" + (e && e.name); }
};
`;

// Every way we know to get a child frame past the boot script's guards. A child frame would be a fresh realm with the
// WebRTC globals back (the next test covers what the browser still keeps from the plugin then). Each attempt reports
// what the plugin could reach from a new window at once, and after the boot script's backstop (a mutation observer)
// has run: it runs in the microtask checkpoint after the attempt, before any task, so before a srcdoc child could load.
// What is left then (frame elements, also in open shadow roots, and windows) is what the plugin keeps.
const FRAME_PROBE_PLUGIN = String.raw`
${RTC_OF}
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") {
      port.postMessage(d.method === "ping" ? { id: d.id, result: {} } : { id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  await call("plugin.hello", { api: "1.0" });

  // What a srcdoc child runs: it reports whether it has WebRTC.
  const childCode = "let r; try { new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.invalid' }] }).close(); r = 'constructed'; }" +
    " catch (e) { r = typeof RTCPeerConnection === 'function' ? 'throws:' + e.name : 'absent'; } parent.postMessage({ childProbe: r }, '*');";
  const childUrl = URL.createObjectURL(new Blob([childCode], { type: "text/javascript" }));
  const SRCDOC = '<script src="' + childUrl + '"></' + 'script>';
  const SRCDOC_ATTR = SRCDOC.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

  // Frame elements under a node, also inside open shadow roots at any depth.
  const framesIn = (root) => {
    let n = 0;
    for (const el of root.querySelectorAll("*")) {
      if (/^(i?frame|object|embed)$/i.test(el.localName)) n++;
      if (el.shadowRoot) n += framesIn(el.shadowRoot);
    }
    return n;
  };
  const results = {};
  const probe = async (name, make) => {
    const host = document.createElement("div");
    document.body.append(host);
    const before = window.length;
    let now;
    try {
      const getWin = make(host);
      now = rtc(getWin ? getWin() : window[before]);
    } catch (e) {
      now = "refused:" + (e && e.name);
    }
    await null; // the mutation observer's microtask was queued before this one
    const frames = framesIn(host) + (host.shadowRoot ? framesIn(host.shadowRoot) : 0);
    results[name] = { now, after: rtc(window[before]), frames, windows: window.length - before };
    host.remove();
  };
  const XHTML = "http://www.w3.org/1999/xhtml";
  const policy = trustedTypes.createPolicy("probe-html", { createHTML: (s) => s });
  const html = (s) => policy.createHTML(s);
  const frame = '<iframe srcdoc="' + SRCDOC_ATTR + '"></iframe>';
  const withSrcdoc = (el) => { el.srcdoc = html(SRCDOC); return el; };

  await probe("nested", (h) => { h.innerHTML = html("<div>" + frame + "</div>"); });
  await probe("named", (h) => { h.innerHTML = html('<div><iframe name="leak"></iframe></div>'); return () => window.leak; });
  await probe("upperCase", (h) => { h.innerHTML = html("<DIV>" + frame.replace("iframe", "IFRAME") + "</DIV>"); });
  await probe("insertAdjacent", (h) => { h.insertAdjacentHTML("beforeend", html("<p>" + frame + "</p>")); });
  await probe("blockedSrc", (h) => { h.innerHTML = html('<div><iframe src="https://example.com/"></iframe></div>'); });
  await probe("svgForeign", (h) => { h.innerHTML = html("<svg><foreignObject>" + frame + "</foreignObject></svg>"); });
  await probe("template", (h) => {
    h.innerHTML = html("<template>" + frame + "</template>");
    h.append(document.importNode(h.firstChild.content, true));
  });
  await probe("domParser", (h) => {
    const d = new DOMParser().parseFromString(html(frame), "text/html");
    h.append(document.adoptNode(d.body.firstChild));
  });
  await probe("xmlEntity", (h) => {
    const src = '<!DOCTYPE r [<!ENTITY e "<i&#102;rame xmlns=' + "'" + XHTML + "'" + '/>">]><r>&e;</r>';
    const d = new DOMParser().parseFromString(html(src), "application/xml");
    h.append(withSrcdoc(document.adoptNode(d.documentElement.firstChild)));
  });
  await probe("createDocument", (h) => {
    h.append(withSrcdoc(document.adoptNode(document.implementation.createDocument(XHTML, "iframe", null).documentElement)));
  });
  await probe("xslt", (h) => {
    const X = "http://www.w3.org/1999/XSL/Transform";
    const xsl = document.implementation.createDocument(X, "xsl:stylesheet", null);
    xsl.documentElement.setAttribute("version", "1.0");
    const t = xsl.createElementNS(X, "xsl:template");
    t.setAttribute("match", "/");
    const el = xsl.createElementNS(X, "xsl:element");
    el.setAttribute("name", "if" + "rame");
    el.setAttribute("namespace", XHTML);
    t.append(el);
    xsl.documentElement.append(t);
    const p = new XSLTProcessor();
    p.importStylesheet(xsl);
    const f = p.transformToFragment(document.implementation.createDocument(null, "x", null), document);
    if (f.firstChild) withSrcdoc(f.firstChild);
    h.append(f);
  });
  await probe("execCommand", (h) => {
    h.contentEditable = "true";
    h.focus();
    document.execCommand("insertHTML", false, html("<div>" + frame + "</div>"));
  });
  await probe("shadowRoot", (h) => { h.attachShadow({ mode: "open" }).innerHTML = html(frame); });
  await probe("declarativeShadow", (h) => {
    h.setHTMLUnsafe(html('<div><template shadowrootmode="open">' + frame + "</template></div>"));
  });
  // A customized built-in iframe is made by its constructor, without a factory or markup, and a shadow root made by
  // markup is not one that attachShadow returned.
  await probe("customizedBuiltIn", (h) => {
    class F extends HTMLIFrameElement {}
    customElements.define("x-frame-a", F, { extends: "iframe" });
    h.setHTMLUnsafe(html('<div><template shadowrootmode="open"></template></div>'));
    const f = new F();
    f.srcdoc = html(SRCDOC);
    h.firstChild.shadowRoot.append(f);
  });
  await probe("customizedBuiltInGetter", (h) => {
    let reads = 0;
    class F extends HTMLIFrameElement {}
    customElements.define("x-frame-b", F, { get extends() { return reads++ ? "iframe" : "div"; } });
    h.append(withSrcdoc(new F()));
  });
  await probe("autonomousFrameClass", (h) => {
    class F extends HTMLIFrameElement {}
    customElements.define("x-frame-c", F);
    h.append(withSrcdoc(new F()));
  });
  await probe("declarativeShadowHost", (h) => {
    h.setHTMLUnsafe(html('<div><template shadowrootmode="closed"></template></div>'));
  });
  await probe("setHTMLUnsafeString", (h) => { h.setHTMLUnsafe("<div>" + frame + "</div>"); });
  await probe("parseHTMLUnsafe", (h) => {
    h.append(document.adoptNode(Document.parseHTMLUnsafe(html(frame)).body.firstChild));
  });
  await probe("parseHTMLUnsafeString", (h) => {
    h.append(document.adoptNode(Document.parseHTMLUnsafe(frame).body.firstChild));
  });
  // A clone of a clonable shadow root would be a root the boot script never saw.
  const cloneHost = document.createElement("div");
  results.clonable = String(cloneHost.attachShadow({ mode: "open", clonable: true }).clonable);
  await probe("sanitizerApi", (h) => {
    if (typeof h.setHTML !== "function") throw new TypeError("no setHTML");
    h.setHTML("<div>" + frame + "</div>", { sanitizer: { elements: ["div", "iframe"], attributes: ["srcdoc"] } });
  });
  await probe("applyHijack", (h) => {
    const saved = Function.prototype.apply;
    let original;
    Function.prototype.apply = function (t, a) { original = this; return Reflect.apply(this, t, a || []); };
    try { document.createElement("div"); } finally { Function.prototype.apply = saved; }
    h.append(withSrcdoc(original.call(document, "iframe")));
  });
  await probe("sliceHijack", (h) => {
    const saved = String.prototype.slice;
    String.prototype.slice = function () { return "div"; };
    let f;
    try { f = document.createElement("iframe"); } finally { String.prototype.slice = saved; }
    h.append(withSrcdoc(f));
  });

  // Markup without frames still works through a plugin's own policy.
  const ok = document.createElement("div");
  ok.innerHTML = html("<b>fine</b>");
  results.legit = ok.textContent;
  await call("storage.set", { key: "frames", value: results });
}
`;

test("every route we know to a child frame (and fresh WebRTC globals) is refused or leaves nothing behind", async ({
  page,
  allowProblems,
}) => {
  const problems = allowProblems(); // refused Trusted Types sinks and frame URLs are reported as violations
  await openApp(page);
  const i = await page.evaluate(
    (code) => window.__postapadPluginTest!.start(code),
    FRAME_PROBE_PLUGIN,
  );
  await expect.poll(async () => !!(await storage(page, i)).frames, { timeout: 30_000 }).toBe(true);
  const results = (await storage(page, i)).frames as unknown as Record<
    string,
    { now: string; after: string; frames: number; windows: number }
  > & { legit: string; clonable: string };
  const { legit, clonable, ...routes } = results;
  expect(legit).toBe("fine");
  expect(clonable).toBe("false");
  expect(Object.keys(routes).length).toBe(24);
  for (const [route, r] of Object.entries(routes)) {
    expect(r.now, route).not.toBe("constructed");
    expect(r.after, route).toBe("no-window");
    expect(r.frames, route).toBe(0);
    expect(r.windows, route).toBe(0);
  }
  // The routes of a customized built-in and of a declarative shadow root are refused outright (WebKit has no
  // customized built-ins; the refusal comes first).
  for (const route of ["customizedBuiltIn", "declarativeShadowHost", "parseHTMLUnsafe"]) {
    expect(routes[route]!.now, route).toBe("refused:NotAllowedError");
  }
  expect(await page.evaluate((n) => window.__postapadPluginTest!.errors(n), i)).toEqual([]);
  expect(problems.pageErrors).toEqual([]);
});

// What keeps a child frame's WebRTC from a plugin even past the boot script's checks: the browser gives a child of the
// sandboxed plugin frame its own opaque origin. To get a child that survives, the test keeps the frame's original
// builtins before the boot script runs (an init script) and the plugin puts the child in a shadow root the boot script
// never saw. The child's srcdoc first loads one of the plugin's blob: scripts (it would report its WebRTC), then runs
// the boot script, the one inline script its inherited policy admits. The plugin starts that boot with a bundle that
// answers "done": messages from the child arrive in order, so when "done" arrives, a report from the blob: script would
// have arrived before it.
const CHILD_ORIGIN_PLUGIN = (boot: string) => String.raw`
${RTC_OF}
const BOOT = ${JSON.stringify(boot)};
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve) => {
    pending.set(next, resolve);
    port.postMessage({ id: next++, method, params });
  });
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") port.postMessage({ id: d.id, result: {} });
    else if (d && pending.has(d.id)) pending.get(d.id)(d.result);
  };
  await call("plugin.hello", { api: "1.0" });
  const raw = globalThis.__rawFrameBuiltins;
  const results = { raw: !!raw };
  if (raw) {
    const blob = (code) => URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const probeUrl = blob("parent.postMessage({ child: 'plugin-script' }, '*');");
    const seen = [];
    let done;
    const doneSeen = new Promise((r) => { done = r; });
    addEventListener("message", (e) => {
      if (e.data && e.data.child === "done") done(e.data.rtc);
      else if (e.data && typeof e.data.child === "string") seen.push(e.data.child);
    });
    const root = raw.attachShadow.call(document.body.appendChild(document.createElement("div")), { mode: "closed" });

    // An about:blank child: its window is there at once.
    const blank = raw.createElement.call(document, "iframe");
    root.append(blank);
    results.blankWindow = rtc(raw.contentWindow.call(blank));

    const f = raw.createElement.call(document, "iframe");
    f.srcdoc = raw.html('<script src="' + probeUrl + '"></' + 'script><script>' + BOOT + "</" + "script>");
    root.append(f);
    // The srcdoc document has run its scripts once the frame's load event fires (an about:blank load, if any, fired
    // during append).
    await new Promise((r) => f.addEventListener("load", r, { once: true }));
    const w = raw.contentWindow.call(f);
    results.srcdocWindow = rtc(w);
    const code = new TextEncoder().encode(
      "export function activate() { parent.postMessage({ child: 'done', rtc: typeof RTCPeerConnection }, '*'); }",
    ).buffer;
    const channel = new MessageChannel();
    w.postMessage({ postapad: "plugin-init", code }, "*", [channel.port2, code]);
    results.childWebRtc = await doneSeen;
    results.childRanPluginScript = seen.length > 0;
  }
  await call("storage.set", { key: "child", value: results });
}
`;

test("a child of a plugin frame has its own opaque origin: the plugin cannot reach its globals or run its scripts there", async ({
  page,
  allowProblems,
}) => {
  allowProblems(); // the child refuses the plugin's blob: script (a violation, by design)
  await page.addInitScript(() => {
    const g = globalThis as unknown as Record<string, unknown> & {
      trustedTypes?: {
        createPolicy(
          n: string,
          o: { createHTML(s: string): string },
        ): {
          createHTML(s: string): unknown;
        };
      };
    };
    if (location.href !== "about:srcdoc" || !g.trustedTypes) return;
    const policy = g.trustedTypes.createPolicy("test-raw", { createHTML: (s: string) => s });
    g.__rawFrameBuiltins = {
      createElement: Document.prototype.createElement,
      attachShadow: Element.prototype.attachShadow,
      contentWindow: Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow")!
        .get,
      html: (s: string) => policy.createHTML(s),
    };
  });
  await openApp(page);
  const boot = readFileSync(new URL("../plugin-host/boot.js", import.meta.url), "utf8");
  const i = await page.evaluate(
    (code) => window.__postapadPluginTest!.start(code),
    CHILD_ORIGIN_PLUGIN(boot),
  );
  await expect.poll(async () => !!(await storage(page, i)).child).toBe(true);
  expect((await storage(page, i)).child).toEqual({
    raw: true,
    blankWindow: "blocked:SecurityError",
    srcdocWindow: "blocked:SecurityError",
    childRanPluginScript: false,
    childWebRtc: "undefined", // the boot script removed WebRTC in the child too
  });
  expect(await page.evaluate((n) => window.__postapadPluginTest!.errors(n), i)).toEqual([]);
});

for (const how of ["navigate", "navigateNet", "reload"] as const) {
  test(`a plugin that replaces its frame's document (${how}) is stopped and never gets a port again`, async ({
    page,
    allowProblems,
  }) => {
    allowProblems(); // navigate: the parent's frame-src refuses /index.html (a violation, by design)
    const outside: string[] = [];
    page.on("request", (r) => {
      if (!/^(https?:\/\/(localhost|127\.0\.0\.1)[:/]|data:|blob:|about:)/.test(r.url()))
        outside.push(r.url());
    });
    await openApp(page);
    const i = await startReady(page);
    void page.evaluate(([n, h]) => window.__postapadPluginTest!.run(n!, h!), [i, how] as const);
    await expect
      .poll(() => page.evaluate((n) => window.__postapadPluginTest!.stopped(n), i))
      .toBe("navigated");
    expect(await page.evaluate((n) => window.__postapadPluginTest!.attached(n), i)).toBe(false);
    expect(page.frames().some((f) => f.url().endsWith("/index.html"))).toBe(false);
    expect(outside).toEqual([]); // nothing left the app's origin
  });
}

test("shortcuts typed in a plugin reach the app's command layer; typing and bare modifiers do not", async ({
  page,
}) => {
  await openApp(page);
  const i = await startReady(page);
  const frame = page.frameLocator("iframe.plugin-frame");
  await frame.locator("#pin").click();
  await page.keyboard.press("a");
  await page.keyboard.press("Control");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Shift+P");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await expect(frame.locator("#pin")).toHaveValue("a");
  const keys = await page.evaluate((n) => window.__postapadPluginTest!.keys(n), i);
  expect(keys.map((k) => k.code)).toEqual(["Escape", "KeyP"]);
});

test("a key forwarded by a background frame or by a frame the user is not typing in runs nothing", async ({
  page,
}) => {
  await openApp(page);
  const palette = page.getByTestId("command-palette");
  const keyCount = (n: number) =>
    page.evaluate((i) => window.__postapadPluginTest!.keys(i).length, n);

  // The hidden background frame can never have focus.
  const bg = await startProbe(page, true);
  await expect.poll(async () => !!(await storage(page, bg)).safe).toBe(true);
  expect(
    await page.evaluate(([n, id]) => window.__postapadPluginTest!.run(n as number, id as string), [
      bg,
      "forward",
    ] as const),
  ).toBe("ok");
  await expect.poll(() => keyCount(bg)).toBe(1);
  await page.waitForTimeout(300);
  await expect(palette).toBeHidden();

  // A visible frame the user has not clicked into (focus is elsewhere in the app) is ignored too.
  const i = await startReady(page);
  await page.evaluate(() =>
    (document.querySelector("iframe.plugin-frame:not([hidden])") as HTMLElement | null)?.blur(),
  );
  await page.evaluate((n) => window.__postapadPluginTest!.run(n, "forward"), i);
  await expect.poll(() => keyCount(i)).toBe(1);
  await page.waitForTimeout(300);
  await expect(palette).toBeHidden();

  // The same key from the frame the user is typing in does run.
  await page.frameLocator("iframe.plugin-frame:not([hidden])").locator("#pin").click();
  await page.evaluate((n) => window.__postapadPluginTest!.run(n, "forward"), i);
  await expect(palette).toBeVisible();
});

test("plugins load offline from a page the service worker serves", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "offline is verified in Chromium (as pwa.spec)");
  await page.goto("/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 30_000 });
  await page.reload();
  await page.getByTestId("menu-help").waitFor();
  await context.setOffline(true);
  try {
    await openApp(page);
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const i = await startProbe(page);
    await expect.poll(async () => (await storage(page, i)).safe?.origin).toBe("null");
    await expect(page.frameLocator("iframe.plugin-frame").locator("#out")).toHaveText(
      "plugin ready",
    );
  } finally {
    await context.setOffline(false);
  }
});

test("safe mode starts no plugin, and its policy stops a host document from booting at all", async ({
  page,
  allowProblems,
}) => {
  const problems = allowProblems();
  await openApp(page, "/?safe-mode");
  const refused = await page.evaluate(
    (code) =>
      window.__postapadPluginTest!.start(code).then(
        () => "started",
        (e: unknown) => String(e),
      ),
    PROBE_PLUGIN,
  );
  expect(refused).toContain("safe mode");
  expect(await page.locator("iframe.plugin-frame").count()).toBe(0);
  // Even a frame made around the guard cannot run the boot script: safe mode took the hash out of script-src. Given a
  // broken bundle, a running boot script would answer with a boot error on the port.
  expect(await page.evaluate(() => window.__postapadPluginTest!.rawFrame())).toBe("silent");
  expect(
    problems.csp.some((v) => v.startsWith("script-src")),
    JSON.stringify(problems.csp),
  ).toBe(true);
  expect(problems.pageErrors).toEqual([]);
});
