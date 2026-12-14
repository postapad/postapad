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
// - An update downloads nothing but its release.json until the user presses Download in the page (message
//   "download"). A release that starts before its files are all downloaded (all windows were closed, or the page
//   already runs it) keeps the previous release's cache as its offline fallback until its own cache is complete.
const CACHE_NAME = "__CACHE_NAME__";
const PRECACHE = /** @type {string[]} */ ("__PRECACHE__");
const OWN_CACHE = /^postapad-[0-9a-f]{16}$/; // matches the names vite-plugin-pwa.ts generates
const MSG = "postapad:sw";
// Bookkeeping for replaced release caches: which caches are kept and which windows may still use them.
const STATE_CACHE = "postapad-sw-state";

const scopeUrl = new URL(self.registration.scope);
const ROOT = scopeUrl.pathname; // "/" in production

// Written into a release cache once every file of the release is in it. Never requested by a page.
const COMPLETE_KEY = ROOT + "postapad-sw-complete";

let done = 0;
let phase = "idle"; // idle | preparing | ready | failed
/** The running download (one at a time; a second request joins it). */
let job = null;
/**
 * Whether the progress belongs to a waiting update (the update dialog) or to the running release (offline badge).
 * Taken from the request: the page sends "download" only to the waiting worker and "status" only to the active one
 * (a worker cannot compare itself with registration.active: `self` is its global scope, not its ServiceWorker).
 */
let forUpdate = false;

async function broadcast() {
  const percent = PRECACHE.length ? Math.round((done / PRECACHE.length) * 100) : 100;
  const msg = { type: MSG, state: phase, percent, update: forUpdate };
  const all = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  for (const c of all) c.postMessage(msg);
}

async function fetchInto(cache, url) {
  const res = await fetch(new Request(url, { cache: "reload" }));
  if (!res.ok) throw new Error("precache failed: " + url + " " + res.status);
  await cache.put(url, res);
}

// Downloads every file of this release that its cache does not have yet (so a stopped download resumes).
async function precache() {
  const cache = await caches.open(CACHE_NAME);
  phase = "preparing";
  done = 0;
  await broadcast();
  const queue = PRECACHE.slice();
  async function worker() {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      if (!(await cache.match(url))) await fetchInto(cache, url);
      done++;
      await broadcast();
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  await cache.put(COMPLETE_KEY, new Response("1"));
  phase = "ready";
  await broadcast();
}

/**
 * Starts the download, or joins the one that runs. A failed download is reported and can be started again.
 * `update`: this worker waits (the user pressed Download); false: it is the active worker finishing its own files.
 */
function download(update) {
  if (!job) {
    forUpdate = update;
    job = precache()
      .then(async () => {
        // The running release is now complete offline: older caches can go (kept for windows still using them).
        // `forUpdate`, not `update`: a status request turns a download that outlived its waiting phase into this.
        if (!forUpdate) await retireOldCaches();
      })
      .catch(async () => {
        phase = "failed";
        await broadcast();
      })
      .finally(() => {
        job = null;
      });
  }
  return job;
}

async function isComplete(name = CACHE_NAME) {
  if (!(await caches.has(name))) return false;
  return !!(await (await caches.open(name)).match(COMPLETE_KEY));
}

self.addEventListener("install", (event) => {
  // The very first install has nothing to replace: it downloads everything and activates at once. An update fetches
  // only its release.json (version, notes, size for the dialog) and waits: its files are downloaded when the user
  // presses Download, and it takes over only when the user presses Reload now ("skip-waiting"), so a running session
  // is never swapped under the user.
  event.waitUntil(
    (async () => {
      if (self.registration.active) {
        const cache = await caches.open(CACHE_NAME);
        if (!(await cache.match(ROOT + "release.json")))
          await fetchInto(cache, ROOT + "release.json");
        return;
      }
      forUpdate = false;
      await precache();
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // A release that is not fully downloaded keeps the previous caches as its offline fallback; they are retired
      // when its own download completes (the page asks for it with "status").
      forUpdate = false;
      if (await isComplete()) {
        await retireOldCaches();
        phase = "ready";
        done = PRECACHE.length;
      }
      await self.clients.claim();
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

// Other release caches that still exist: kept for windows from before a switch, or as the offline fallback of a
// release that is not fully downloaded. Complete ones first.
async function otherCaches() {
  const names = (await caches.keys()).filter((n) => OWN_CACHE.test(n) && n !== CACHE_NAME);
  const complete = [];
  const partial = [];
  for (const name of names) ((await isComplete(name)) ? complete : partial).push(name);
  return complete.concat(partial);
}

async function matchOther(request) {
  for (const name of await otherCaches()) {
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
    if (info && typeof info === "object") {
      info.includesPage = typeof page === "string" && PRECACHE.includes(page);
      info.downloaded = await isComplete();
    }
    port.postMessage(info);
  } catch {
    port.postMessage(null);
  }
}

self.addEventListener("message", (event) => {
  const d = event.data;
  if (d && d.type === MSG && d.request === "skip-waiting") {
    // A release that takes over has all its files first (the page asks to skip waiting only when the user pressed
    // Reload now after Download, or when the page already runs this release). Activating one that has only its
    // release.json left Chromium unable to activate it at all at times, so finish its download before switching.
    event.waitUntil(
      (async () => {
        if (!(await isComplete())) await download(true);
        await self.skipWaiting();
      })(),
    );
    return;
  }
  if (d && d.type === MSG && d.request === "release" && event.ports[0]) {
    event.waitUntil(replyRelease(event.ports[0], d.page));
    return;
  }
  if (d && d.type === MSG && d.request === "download") {
    // The user pressed Download in the update dialog: fetch this waiting release's files.
    event.waitUntil(download(true));
    return;
  }
  if (!event.data || event.data.type !== MSG || event.data.request !== "status") return;
  event.waitUntil(
    (async () => {
      // Only the active worker is asked for its status.
      forUpdate = false;
      if (job) {
        await broadcast();
        return;
      }
      if (await isComplete()) {
        phase = "ready";
        done = PRECACHE.length;
        await broadcast();
        await pruneRetired(); // every page start asks for the status: a good moment to drop unused old caches
      } else {
        // The running release is not fully downloaded (it started before the user downloaded it): finish it, so it
        // works offline. The page already runs it, so this is no update the user has not accepted.
        await download(false);
      }
    })(),
  );
});

async function networkFirstNavigation(request) {
  try {
    return await fetch(request);
  } catch (err) {
    // Offline: this release's page, or, while it is not fully downloaded, the previous release's page (whose files
    // are in its cache, see cacheFirst).
    const own = await (await caches.open(CACHE_NAME)).match(ROOT, { ignoreVary: true });
    if (own && (await isComplete())) return own;
    const other = await matchOther(new Request(ROOT));
    const shell = other || own;
    if (shell) return shell;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const hit = (await cache.match(request, { ignoreVary: true })) || (await matchOther(request));
  return hit || fetch(request);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(ROOT)) return;
  if (request.mode === "navigate" && url.pathname === ROOT + "plugin-net.html") {
    // The net frame page (csp.ts NET_FRAME_FILE): from the cache, and never the offline app-shell fallback, which would
    // run the app inside its own hidden frame. A miss is a network error, not the shell.
    event.respondWith(cacheFirst(request));
  } else if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
  } else {
    event.respondWith(cacheFirst(request));
  }
});

// A reminder notification was clicked: bring a Postapad window forward (or open one).
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: false }).then((all) => {
      const win = all[0];
      if (win && "focus" in win) return win.focus();
      return self.clients.openWindow(ROOT);
    }),
  );
});
