// Web-layer updater (main process): check, download, apply, boot confirmation and rollback of signed web layers.
// Every store mutation runs in one serial queue (a promise chain), so the order of writes is explicit; no
// timer orders anything here. Fail closed: a check that is not fully verified never writes a blob or switches a layer.
import type { WebLayerError, WebLayerState } from "@postapad/core";
import {
  downloadMissing,
  getCapped,
  isAllowedWebFeed,
  planDownload,
  realSleep,
  type Sleep,
  type WebFetch,
} from "./download";
import { maxVersion, offerRefusal } from "./floor";
import {
  MAX_MANIFEST_BYTES,
  compareRelease,
  parseManifest,
  type ReleaseManifestV2,
} from "./manifest";
import { chooseLayer, shellRefusal, verifyStoredLayer, type ShellPolicy } from "./select";
import { MAX_SIG_BYTES, verifySignature } from "./signature";
import { storedSource, type EmbeddedSource, type LayerSource } from "./source";
import { addFailed, type WebLayerStateFile, type WebStore } from "./store";
import { parseSemver, compareSemver } from "../update/version";

type LogFields = Record<string, string | number | boolean | null>;

export interface WebLayerUpdaterDeps {
  readonly store: WebStore;
  readonly embedded: EmbeddedSource;
  readonly shell: ShellPolicy;
  /** Feed base URL ending in "/"; null: web-layer updates are off in this build (unpackaged without a test feed). */
  readonly feed: string | null;
  /** Loopback feeds are accepted only for an unpackaged app. */
  readonly allowLocalFeed: boolean;
  readonly fetch: WebFetch;
  readonly log: {
    info(event: string, f?: LogFields): void;
    error(event: string, f?: LogFields): void;
  };
  /** Sends the state to every app window. */
  emit(state: WebLayerState): void;
  /**
   * Flush handshake with every app window (the reload coordinator): resolves once each window flushed, closed or
   * left the app. `onWaiting` reports how many windows are still saving.
   */
  flushWindows(onWaiting: (waiting: number) => void): Promise<void>;
  /** Reloads every app window (after the pointer switched). */
  reloadWindows(): void;
  /** Milliseconds for the `?t=` cache-buster of the manifest request. */
  now?: () => number;
  sleep?: Sleep;
  /** Per manifest/signature attempt (default 10 s); 3 attempts. */
  checkTimeoutMs?: number;
  checkAttempts?: number;
  /** Per file attempt (default 30 s). */
  fileTimeoutMs?: number;
  parallel?: number;
}

export interface WebLayerUpdater {
  /** Opens the store and chooses the layer to serve. Call once before anything else. */
  init(): Promise<LayerSource>;
  /** The layer the app:// handler serves now. */
  current(): LayerSource;
  /** Layers to try for a non-navigation miss in `current()` (a window still on the old layer): previous, embedded. */
  fallbacks(): LayerSource[];
  /** Id of the layer on probation (first boot after apply); null when none. */
  probation(): string | null;
  state(): WebLayerState;
  check(): Promise<WebLayerState>;
  download(): Promise<void>;
  cancel(): Promise<void>;
  apply(): Promise<void>;
  /** The page of layer `id` rendered its shell. Clears probation and collects garbage. */
  booted(id: string | null): Promise<void>;
  /** The page of layer `id` failed to start (or the watchdog fired). Rolls back a layer on probation only. */
  bootFailed(id: string | null): Promise<void>;
  /** A blob of served layer `id` failed its hash on read: mark it failed, fall back and reload. */
  corrupt(id: string): Promise<void>;
  /** Resolves when every queued operation finished. */
  idle(): Promise<void>;
}

interface Offer {
  readonly id: string;
  readonly manifest: ReleaseManifestV2;
  readonly manifestBytes: Buffer;
}

type Inner = DistributiveOmit<WebLayerState, "running" | "rolledBack">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const isDiskError = (e: unknown): boolean => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code);
};

export function createWebLayerUpdater(deps: WebLayerUpdaterDeps): WebLayerUpdater {
  const { store, embedded, shell, log } = deps;
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  // Without a feed or without an embedded key nothing could ever verify: the updater is off and requests nothing.
  const enabled = deps.feed !== null && shell.keys.length > 0;
  if (deps.feed !== null && !enabled) log.info("web-layer-disabled", { reason: "no-keys" });
  let served: LayerSource = embedded;
  let before: LayerSource | null = null;
  let inner: Inner = { state: enabled ? "idle" : "disabled" };
  let rolledBack: { from: string; to: string } | undefined;
  let offer: Offer | null = null;
  let downloadCtl: AbortController | null = null;
  /** A download that waits in the queue; cancel() marks it so it never starts. */
  let queuedDownload: { cancelled: boolean } | null = null;
  let checking: Promise<WebLayerState> | null = null;
  const bootedIds = new Set<string>();

  let tail: Promise<unknown> = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn);
    tail = run.catch(() => undefined);
    return run;
  }

  const running = (): WebLayerState["running"] => ({
    id: served.id,
    version: served.version,
    source: served.id === null ? "embedded" : "downloaded",
  });
  const snapshot = (): WebLayerState =>
    ({ ...inner, running: running(), ...(rolledBack ? { rolledBack } : {}) }) as WebLayerState;
  const set = (s: Inner): WebLayerState => {
    inner = s;
    const out = snapshot();
    deps.emit(out);
    return out;
  };

  /** Layers GC must keep: active, previous, and any layer newer than the served one (ready or resumable). */
  async function keepSet(st: WebLayerStateFile): Promise<string[]> {
    const keep = new Set<string>();
    if (st.active) keep.add(st.active);
    if (st.previous) keep.add(st.previous);
    for (const id of await store.layerIds()) {
      const version = id.slice(0, id.indexOf("+"));
      if (compareRelease({ version }, served) > 0 && !st.failed.includes(id)) keep.add(id);
    }
    return [...keep];
  }

  async function gcLocked(): Promise<void> {
    const st = store.state();
    const keep = await keepSet(st);
    try {
      const removed = await store.gc(keep);
      const complete = st.complete.filter((id) => keep.includes(id));
      if (complete.length !== st.complete.length) await store.writeState({ ...st, complete });
      log.info("web-layer-gc", { layers: removed.layers, blobs: removed.blobs });
    } catch (e) {
      log.error("web-layer-gc-failed", { disk: isDiskError(e) });
    }
  }

  async function writeOrLog(next: WebLayerStateFile, event: string): Promise<boolean> {
    try {
      await store.writeState(next);
      return true;
    } catch (e) {
      log.error(event, { disk: isDiskError(e) });
      return false;
    }
  }

  async function init(): Promise<LayerSource> {
    return enqueue(async () => {
      const opened = await store.open();
      if (opened.stateRule) log.error("web-layer-state-reset", { rule: opened.stateRule });
      const st = store.state();
      let next: WebLayerStateFile = {
        ...st,
        floor: { version: maxVersion(st.floor.version, embedded.version) },
      };
      served = embedded;
      if (st.active !== null) {
        const check = await verifyStoredLayer(store, st.active, st.failed, shell);
        const choice = chooseLayer(embedded, check);
        if (choice.serve === "stored" && check.ok) {
          served = storedSource(store, check.id, check.manifest, check.manifestBytes);
        } else {
          if (!check.ok) log.error("web-layer-invalid", { id: st.active, rule: check.rule });
          else log.info("web-layer-embedded-wins", { id: st.active, reason: choice.reason });
          next = { ...next, active: null, probation: null, previous: null };
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(st))
        await writeOrLog(next, "web-layer-state-write-failed");
      if (store.state().probation === null) await gcLocked();
      log.info("web-layer-serving", { id: served.id, version: served.version });
      return served;
    });
  }

  function offerNotes(m: ReleaseManifestV2): { version: string; en: string; ko: string }[] {
    const from = parseSemver(served.version);
    const to = parseSemver(m.version);
    if (!to) return [];
    return m.notes
      .filter((n) => {
        const v = parseSemver(n.version);
        return v !== null && compareSemver(v, to) <= 0 && (!from || compareSemver(v, from) > 0);
      })
      .map((n) => ({ version: n.version, en: n.en, ko: n.ko }));
  }

  async function offerState(o: Offer): Promise<Inner> {
    const plan = await planDownload(o.manifest, store, embedded);
    if (plan.fetch.length === 0 && plan.copy.length === 0) {
      const st = store.state();
      if (!st.complete.includes(o.id))
        await store.writeState({ ...st, complete: [...st.complete, o.id] });
      return { state: "ready", version: o.manifest.version };
    }
    return {
      state: "available",
      version: o.manifest.version,
      built: o.manifest.built,
      commit: o.manifest.commit,
      notes: offerNotes(o.manifest),
      downloadBytes: plan.fetchBytes,
      downloadFiles: plan.fetch.length,
      totalBytes: plan.totalBytes,
    };
  }

  async function runCheck(): Promise<WebLayerState> {
    const feed = deps.feed;
    if (feed === null || !enabled) return set({ state: "disabled" });
    if (!isAllowedWebFeed(feed, deps.allowLocalFeed)) {
      log.error("web-feed-refused", {});
      return set({ state: "error", code: "feed-refused" });
    }
    set({ state: "checking" });
    const fail = (code: WebLayerError, f: LogFields = {}): WebLayerState => {
      log.error("web-check-failed", { code, ...f });
      offer = null;
      return set({ state: "error", code });
    };
    const opts = {
      sleep,
      timeoutMs: deps.checkTimeoutMs ?? 10_000,
      attempts: deps.checkAttempts ?? 3,
    };
    const fetchPair = () => {
      const t = String(now());
      return Promise.all([
        getCapped(
          deps.fetch,
          `${new URL("release.json", feed).href}?t=${t}`,
          MAX_MANIFEST_BYTES,
          opts,
        ),
        getCapped(
          deps.fetch,
          `${new URL("release.json.sig", feed).href}?t=${t}`,
          MAX_SIG_BYTES,
          opts,
        ),
      ]);
    };
    // The two files are fetched in parallel, so during a deploy they can come from two releases. A signature that
    // matches no key is therefore fetched once more (both files) before it counts as bad.
    for (let pass = 0; ; pass++) {
      const [m, s] = await fetchPair();
      if (!m.ok) return fail(m.code === "cancelled" ? "offline" : m.code, { file: "manifest" });
      if (!s.ok && s.status === 404) {
        offer = null;
        log.info("web-unsigned", {});
        return set({ state: "none" });
      }
      if (!s.ok) return fail(s.code === "cancelled" ? "offline" : s.code, { file: "sig" });
      // 2. Signature before parsing: nothing from unverified bytes is used.
      const sig = verifySignature(m.bytes, s.bytes, shell.keys);
      if (sig.ok) return verifiedCheck(m.bytes, s.bytes, sig.keyId, fail);
      if (sig.rule !== "no-key-matches" || pass > 0)
        return fail("bad-signature", { rule: sig.rule });
      log.info("web-check-refetch", { rule: sig.rule });
    }
  }

  async function verifiedCheck(
    manifestBytes: Buffer,
    sigBytes: Buffer,
    keyId: string,
    fail: (code: WebLayerError, f?: LogFields) => WebLayerState,
  ): Promise<WebLayerState> {
    // 3. Manifest rules.
    const parsed = parseManifest(manifestBytes);
    if (!parsed.ok) return fail("bad-manifest", { rule: parsed.rule });
    const { manifest, id } = parsed;
    // 4. Strictly newer than floor, running and embedded; never a failed id.
    const st = store.state();
    const refusal = offerRefusal(
      { id, version: manifest.version },
      {
        floor: st.floor.version,
        running: served.version,
        embedded: embedded.version,
        failed: st.failed,
      },
    );
    if (refusal) {
      offer = null;
      log.info("web-check", { result: "none", reason: refusal, version: manifest.version });
      return set({ state: "none" });
    }
    // 5. Shell policy: installer required, never downloaded.
    const needs = shellRefusal(manifest, shell);
    if (needs) {
      offer = null;
      log.info("web-check", { result: "needs-shell", reason: needs, version: manifest.version });
      return set({ state: "needs-shell", version: manifest.version, minShell: manifest.minShell });
    }
    // 6. Keep the verified bytes (incomplete layer) and size the download.
    try {
      await store.putLayer(id, { manifest: manifestBytes, sig: sigBytes });
      offer = { id, manifest, manifestBytes: manifestBytes };
      const next = await offerState(offer);
      log.info("web-check", { result: next.state, version: manifest.version, keyId });
      return set(next);
    } catch (e) {
      return fail("disk", { disk: isDiskError(e) });
    }
  }

  async function runDownload(o: Offer): Promise<void> {
    const ctl = new AbortController();
    downloadCtl = ctl;
    try {
      let lastPercent = -1;
      const result = await downloadMissing(o.manifest, store, {
        feed: deps.feed ?? "",
        fetch: deps.fetch,
        embedded,
        signal: ctl.signal,
        sleep,
        timeoutMs: deps.fileTimeoutMs,
        parallel: deps.parallel,
        onProgress: (doneBytes, totalBytes) => {
          const percent = totalBytes === 0 ? 100 : Math.floor((doneBytes * 100) / totalBytes);
          if (percent === lastPercent) return;
          lastPercent = percent;
          set({ state: "downloading", version: o.manifest.version, doneBytes, totalBytes });
        },
      });
      if (result.ok) {
        const st = store.state();
        const complete = st.complete.includes(o.id) ? st.complete : [...st.complete, o.id];
        try {
          await store.writeState({ ...st, complete });
        } catch (e) {
          log.error("web-download-failed", { code: "disk", disk: isDiskError(e) });
          set({ state: "error", code: "disk" });
          return;
        }
        log.info("web-download", {
          result: "ready",
          fetched: result.fetched,
          copied: result.copied,
        });
        set({ state: "ready", version: o.manifest.version });
        return;
      }
      if (result.code === "cancelled") {
        log.info("web-download", { result: "cancelled" });
        set(await offerState(o));
        return;
      }
      log.error("web-download-failed", { code: result.code });
      set({ state: "error", code: result.code });
    } catch (e) {
      log.error("web-download-failed", { code: "disk", disk: isDiskError(e) });
      set({ state: "error", code: "disk" });
    } finally {
      downloadCtl = null;
    }
  }

  /**
   * Same order as apply: every window saves first while the failing layer still serves (open pages keep loading its
   * lazy chunks), then the pointer switches and is written, then every window reloads. Runs in the queue.
   */
  async function rollbackLocked(id: string, reason: string): Promise<void> {
    await deps.flushWindows(() => undefined);
    const st = store.state();
    const fromVersion = served.id === id ? served.version : id.slice(0, id.indexOf("+"));
    let target: LayerSource = embedded;
    let active: string | null = null;
    if (st.previous !== null && st.previous !== id) {
      const check = await verifyStoredLayer(store, st.previous, [...st.failed, id], shell);
      if (chooseLayer(embedded, check).serve === "stored" && check.ok) {
        target = storedSource(store, check.id, check.manifest, check.manifestBytes);
        active = check.id;
      }
    }
    const next: WebLayerStateFile = {
      ...st,
      active,
      previous: null,
      probation: null,
      complete: st.complete.filter((c) => c !== id),
      failed: addFailed(st.failed, id),
    };
    // The serving decision switches even when the write fails: the broken layer must not be served again.
    await writeOrLog(next, "web-layer-state-write-failed");
    // Until the reload, a page still on the failed layer may ask for one of its lazy chunks: it stays a fallback
    // (every read is hash-checked; navigations never fall back).
    before = served;
    served = target;
    rolledBack = { from: fromVersion, to: target.version };
    if (offer?.id === id) offer = null;
    log.error("web-layer-rollback", { from: id, to: target.id, reason });
    set(inner.state === "applying" ? { state: "idle" } : inner);
    deps.reloadWindows();
  }

  return {
    init,
    current: () => served,
    fallbacks: () =>
      [before, embedded].filter(
        (s, i, all): s is LayerSource => s !== null && s !== served && all.indexOf(s) === i,
      ),
    probation: () => store.state().probation,
    state: snapshot,
    check() {
      if (!enabled) return Promise.resolve(set({ state: "disabled" }));
      if (inner.state === "downloading" || inner.state === "applying")
        return Promise.resolve(snapshot());
      checking ??= enqueue(runCheck).finally(() => {
        checking = null;
      });
      return checking;
    },
    async download() {
      const o = offer;
      if (!o || (inner.state !== "available" && inner.state !== "error")) return;
      const job = { cancelled: false };
      queuedDownload = job;
      set({ state: "downloading", version: o.manifest.version, doneBytes: 0, totalBytes: 0 });
      await enqueue(async () => {
        if (queuedDownload === job) queuedDownload = null;
        const stillShown = inner.state === "downloading" && inner.version === o.manifest.version;
        if (offer !== o) {
          if (stillShown) set({ state: "idle" });
          return;
        }
        if (job.cancelled) {
          log.info("web-download", { result: "cancelled" });
          try {
            set(await offerState(o));
          } catch (e) {
            log.error("web-download-failed", { code: "disk", disk: isDiskError(e) });
            set({ state: "error", code: "disk" });
          }
          return;
        }
        await runDownload(o);
      });
    },
    cancel() {
      if (queuedDownload) queuedDownload.cancelled = true;
      downloadCtl?.abort();
      return Promise.resolve();
    },
    apply() {
      return enqueue(async () => {
        const o = offer;
        if (!o || inner.state !== "ready") return;
        const st = store.state();
        // Re-check: another window may have switched, and the store may have changed since the download.
        const refusal = offerRefusal(
          { id: o.id, version: o.manifest.version },
          {
            floor: st.floor.version,
            running: served.version,
            embedded: embedded.version,
            failed: st.failed,
          },
        );
        const check = await verifyStoredLayer(store, o.id, st.failed, shell);
        if (refusal || !st.complete.includes(o.id) || !check.ok) {
          log.error("web-apply-refused", {
            reason: refusal ?? (check.ok ? "incomplete" : check.rule),
          });
          offer = null;
          set({ state: "none" });
          return;
        }
        set({ state: "applying", version: o.manifest.version, waiting: 0 });
        await deps.flushWindows((waiting) => {
          set({ state: "applying", version: o.manifest.version, waiting });
        });
        const next: WebLayerStateFile = {
          ...st,
          previous: served.id,
          active: o.id,
          probation: o.id,
          floor: { version: maxVersion(st.floor.version, o.manifest.version) },
        };
        try {
          await store.writeState(next);
        } catch (e) {
          log.error("web-apply-failed", { code: "disk", disk: isDiskError(e) });
          set({ state: "error", code: "disk" });
          return;
        }
        before = served;
        served = storedSource(store, check.id, check.manifest, check.manifestBytes);
        offer = null;
        rolledBack = undefined;
        log.info("web-layer-applied", { id: o.id, previous: next.previous });
        set({ state: "idle" });
        deps.reloadWindows();
      });
    },
    booted(id) {
      if (id !== null) bootedIds.add(id);
      return enqueue(async () => {
        const st = store.state();
        if (id === null || st.probation !== id) return;
        if (await writeOrLog({ ...st, probation: null }, "web-layer-state-write-failed")) {
          log.info("web-layer-booted", { id });
          await gcLocked();
        }
      });
    },
    bootFailed(id) {
      if (id === null || bootedIds.has(id)) return Promise.resolve();
      // A pending download must not hold the rollback back; it resumes later.
      if (store.state().probation === id) downloadCtl?.abort();
      return enqueue(async () => {
        if (bootedIds.has(id) || store.state().probation !== id) return;
        await rollbackLocked(id, "boot-failed");
      });
    },
    corrupt(id) {
      if (served.id !== id) return Promise.resolve();
      downloadCtl?.abort();
      return enqueue(async () => {
        if (served.id !== id) return;
        await rollbackLocked(id, "corrupt-blob");
      });
    },
    idle: () => tail.then(() => undefined),
  };
}
