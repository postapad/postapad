// Postapad service worker (template). vite-plugin-pwa.ts fills in the two placeholders below and emits the result
// as /sw.js. Plain classic script: no imports, no bundler, no version or commit inside.
//
// Rules (shared origin with other apps):
// - Only names prefixed "postapad-" are ever created here, and only this worker's own release caches
//   ("postapad-" + 16 hex) are ever deleted, so other postapad-* caches (e.g. future runtime caches) survive.
// - A replaced release cache is kept while a window that started before the switch is still open: such a window
//   runs the previous release, and a lazy chunk it loads later must still be found (the server may not have it).
// - Never call the global caches.match(); always open our own cache and match inside it.
// - Only same-origin GET requests under the registration scope are handled.
const CACHE_NAME = "__CACHE_NAME__";
const PRECACHE = /** @type {string[]} */ ("__PRECACHE__");
const OWN_CACHE = /^postapad-[0-9a-f]{16}$/; // matches the names vite-plugin-pwa.ts generates
const MSG = "postapad:sw";
// Bookkeeping for replaced release caches: which caches are kept and which windows may still use them.
const STATE_CACHE = "postapad-sw-state";

const scopeUrl = new URL(self.registration.scope);
const ROOT = scopeUrl.pathname; // "/" in production

let done = 0;
let phase = "idle"; // idle | preparing | ready

async function broadcast() {
  const percent = PRECACHE.length ? Math.round((done / PRECACHE.length) * 100) : 100;
  const msg = { type: MSG, state: phase, percent };
  const all = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  for (const c of all) c.postMessage(msg);
}

async function precache() {
  const cache = await caches.open(CACHE_NAME);
  phase = "preparing";
  done = 0;
  await broadcast();
  const queue = PRECACHE.slice();
  async function worker() {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      if (!(await cache.match(url))) {
        const res = await fetch(new Request(url, { cache: "reload" }));
        if (!res.ok) throw new Error("precache failed: " + url + " " + res.status);
        await cache.put(url, res);
      }
      done++;
      await broadcast();
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  phase = "ready";
  await broadcast();
}

async function isComplete() {
  if (!(await caches.has(CACHE_NAME))) return false;
  const cache = await caches.open(CACHE_NAME);
  const keys = await cache.keys();
  return keys.length >= PRECACHE.length;
}

self.addEventListener("install", (event) => {
  // The very first install has nothing to replace and activates at once. An update waits until the user accepts it
  // in the page (message "skip-waiting"), so a running session is never swapped under the user.
  event.waitUntil(
    precache().then(() => {
      if (!self.registration.active) return self.skipWaiting();
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await retireOldCaches();
      await self.clients.claim();
      if (await isComplete()) {
        phase = "ready";
        done = PRECACHE.length;
      }
      await broadcast();
    })(),
  );
});

const RETIRED_KEY = ROOT + "retired-caches";

async function readRetired() {
  try {
    if (!(await caches.has(STATE_CACHE))) return null;
    const res = await (await caches.open(STATE_CACHE)).match(RETIRED_KEY);
    const st = res ? await res.json() : null;
    return st && Array.isArray(st.caches) && Array.isArray(st.clients) ? st : null;
  } catch {
    return null;
  }
}

async function windowIds() {
  const all = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  return all.map((c) => c.id);
}

// Older release caches stay while any window that is open now (it started on an older release) remains open.
async function retireOldCaches() {
  const old = (await caches.keys()).filter((n) => OWN_CACHE.test(n) && n !== CACHE_NAME);
  const clients = await windowIds();
  if (old.length && clients.length) {
    const body = JSON.stringify({ caches: old, clients });
    await (await caches.open(STATE_CACHE)).put(RETIRED_KEY, new Response(body));
  } else {
    for (const name of old) await caches.delete(name);
    await caches.delete(STATE_CACHE);
  }
}

// Deletes the kept caches once none of the windows from before the switch is open any more.
async function pruneRetired() {
  const st = await readRetired();
  if (!st) return;
  const alive = new Set(await windowIds());
  if (st.clients.some((id) => alive.has(id))) return;
  for (const name of st.caches) {
    if (OWN_CACHE.test(name) && name !== CACHE_NAME) await caches.delete(name);
  }
  await caches.delete(STATE_CACHE);
}

async function matchRetired(request) {
  const st = await readRetired();
  if (!st) return undefined;
  for (const name of st.caches) {
    if (!OWN_CACHE.test(name) || !(await caches.has(name))) continue;
    const hit = await (await caches.open(name)).match(request, { ignoreVary: true });
    if (hit) return hit;
  }
  return undefined;
}

// Replies with this release's release.json from its own cache (also while waiting), so the page can show the notes.
// `includesPage` tells whether the asking page's entry script belongs to this release (the page already runs it,
// e.g. after a reload that fetched the new index.html while this worker was still waiting).
async function replyRelease(port, page) {
  try {
    const cache = await caches.open(CACHE_NAME);
    const res = await cache.match(ROOT + "release.json", { ignoreVary: true });
    const info = res ? await res.json() : null;
    if (info && typeof info === "object")
      info.includesPage = typeof page === "string" && PRECACHE.includes(page);
    port.postMessage(info);
  } catch {
    port.postMessage(null);
  }
}

self.addEventListener("message", (event) => {
  const d = event.data;
  if (d && d.type === MSG && d.request === "skip-waiting") {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (d && d.type === MSG && d.request === "release" && event.ports[0]) {
    event.waitUntil(replyRelease(event.ports[0], d.page));
    return;
  }
  if (!event.data || event.data.type !== MSG || event.data.request !== "status") return;
  event.waitUntil(
    (async () => {
      if (phase === "idle" && (await isComplete())) {
        phase = "ready";
        done = PRECACHE.length;
      }
      await broadcast();
      await pruneRetired(); // every page start asks for the status: a good moment to drop unused old caches
    })(),
  );
});

async function networkFirstNavigation(request) {
  try {
    return await fetch(request);
  } catch (err) {
    const cache = await caches.open(CACHE_NAME);
    const shell = await cache.match(ROOT, { ignoreVary: true });
    if (shell) return shell;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const hit = (await cache.match(request, { ignoreVary: true })) || (await matchRetired(request));
  return hit || fetch(request);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(ROOT)) return;
  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
  } else {
    event.respondWith(cacheFirst(request));
  }
});
