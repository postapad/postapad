// The loader: turns enabled, consented, integrity-checked plugins into running contributions. Nothing runs at
// activation except registration: a command, view, slot, importer or exporter is a name and a title until it is used,
// and only then does a sandboxed frame start (a view's frame when the view opens, one hidden frame for commands,
// importers and exporters). A plugin that stops is marked, never restarted on its own.
import { log } from "../debug/log";
import {
  LIMITS,
  namespacedId,
  RpcFailure,
  type HelloResult,
  type LocalizedString,
  type NewNote,
  type PluginManifest,
  type Surface,
  type ToolbarIcon,
  type ViewPlacement,
  type Theme,
} from "@postapad/plugin-api";
import { h } from "preact";
import { isSettingsDialogOpen } from "../settings/ui";
import { getPluginSettingsTarget, settingsOpenDecision } from "./settings-nav";
import { pruneToolbarOff } from "./toolbar";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { getLang, subscribeLang, t } from "../i18n";
import { registerView, type ViewContext } from "../views/registry";
import { detectDesktop } from "../platform";
import { openView } from "../views/store";
import type { WriteResult } from "../views/writeback";
import type { PluginRegistry } from "./registry";
import { checkStart } from "./start-origins";
import type { PluginAccess } from "./permissions";
import type { StoredPlugin } from "./idb";
import type { Broker } from "./broker";
import type { UserOriginChange } from "./user-origins";
import { createPluginFrame, PluginsLockedError, type PluginFrame } from "./sandbox/frame";
import type { StopReason } from "./sandbox/transport";
import { pluginsLocked } from "../embeds/frame-lock";
import { PluginViewSurface } from "./view-surface";

export type PluginStatus =
  | { state: "active" }
  /** Turned off by the user (or never enabled). */
  | { state: "off" }
  | { state: "incompatible"; reason: "host-too-old" | "host-too-new" | "malformed" }
  | { state: "needs-consent" }
  /** The plugin needs the desktop app and this is a browser tab. Nothing runs. */
  | { state: "unavailable"; reason: "desktop-only" }
  /** The stored code does not match its hashes, or is missing. Nothing runs. */
  | { state: "damaged"; reason: "integrity" | "missing-code" }
  /** A frame of the plugin ended without the host asking for it. */
  | { state: "stopped"; reason: StopReason };

export interface OpenHooks {
  onStop?(reason: StopReason): void;
  /** The outcome of every `items.apply` the plugin made through this frame. */
  report?(result: WriteResult): void;
  onReady?(hello: HelloResult): void;
}

export interface LoaderDeps {
  registry: PluginRegistry;
  broker: Broker;
  /** Frame factory (tests replace it). */
  createFrame?: typeof createPluginFrame;
  /** Creates notes for an importer's result in a new group. */
  createNotes(
    plugin: PluginManifest,
    notes: readonly NewNote[],
  ): Promise<{ group: string; ids: string[] }>;
  /** A short notice for the user (a command or import that failed). */
  notify?(message: string): void;
  /** CSS custom property names to hand plugins (read from the app's style sheets when omitted). */
  themeTokens?(): Record<string, string>;
  hostApi?: string;
  /** Whether this is the desktop app (default: detected). A plugin that needs it never runs in a browser tab. */
  desktop?: boolean;
}

interface Active {
  plugin: StoredPlugin;
  access: PluginAccess;
  /** The verified bytes of the `main` file. */
  main: Uint8Array;
  files: Map<string, Uint8Array>;
  off: (() => void)[];
  frames: Set<PluginFrame>;
  background: Promise<PluginFrame> | null;
  /** The frame behind `background` (also while it is still starting). */
  backgroundFrame: PluginFrame | null;
  /** Origins the manifest and the grant give the plugin, whatever the user chose for its slots. */
  base: ReadonlySet<string>;
  /** Live origin rebuilds run one after another. */
  rebuild: Promise<void>;
}

export const localized = (s: string | LocalizedString, lang: string = getLang()): string =>
  typeof s === "string" ? s : (s[lang] ?? s[lang.split("-")[0]!] ?? s.en);

const BACKGROUND_READY_MS = 10_000;

export interface ImporterInfo {
  pluginId: string;
  id: string;
  title: string;
  extensions: string[];
}
export interface ExporterInfo {
  pluginId: string;
  id: string;
  title: string;
  extension: string;
}
export interface SlotInfo {
  pluginId: string;
  id: string;
  slot: string;
  title: string;
}
/** A view of an active plugin that asks for a top-bar button (manifest `toolbar`, API 1.2). */
export interface ToolbarViewInfo {
  pluginId: string;
  viewId: string;
  /** The view's id in the app's view registry (`plugin.<pluginId>.<viewId>`). */
  id: string;
  title: string;
  placement: readonly ViewPlacement[];
  /** The top-bar icon the manifest asks for (validated); the generic plugin glyph when missing. */
  icon?: ToolbarIcon;
}
export interface SkillInfo {
  pluginId: string;
  pluginName: string;
  id: string;
  title: string;
  text: string;
}

/** Theme tokens: every custom property named in the app's own style sheets, with its computed value. */
function readTheme(): Theme {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  const names = new Set<string>();
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // a sheet from another origin: not the app's
    }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSStyleRule)) continue;
      if (!/(^|,)\s*(:root|html)\b/.test(rule.selectorText)) continue;
      for (const prop of Array.from(rule.style)) if (prop.startsWith("--")) names.add(prop);
    }
  }
  const tokens: Record<string, string> = {};
  for (const n of names) {
    const v = cs.getPropertyValue(n).trim();
    if (v !== "") tokens[n] = v;
  }
  return { scheme: cs.colorScheme.includes("dark") ? "dark" : "light", tokens };
}

export class PluginLoader {
  private readonly active = new Map<string, Active>();
  /** Plugins being loaded, with the user-origin changes that arrived before they became active. */
  private readonly loading = new Map<string, UserOriginChange[]>();
  private readonly status = new Map<string, PluginStatus>();
  private readonly listeners = new Set<() => void>();
  private offRegistry: (() => void) | null = null;
  private offUserOrigins: (() => void) | null = null;
  private offLang: (() => void) | null = null;
  private themeObserver: MutationObserver | null = null;
  private generation = 0;
  /** Syncs that have started and not finished (a registry change can start one while another is still running). */
  private syncing = 0;
  private idleWaiters: (() => void)[] = [];
  private importers: ImporterInfo[] = [];
  private exporters: ExporterInfo[] = [];
  private slots: SlotInfo[] = [];
  private skills: SkillInfo[] = [];

  constructor(private readonly deps: LoaderDeps) {}

  // ---- state

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private changed(): void {
    this.listeners.forEach((fn) => fn());
  }
  statusOf(id: string): PluginStatus {
    return this.status.get(id) ?? { state: "off" };
  }
  listImporters = (): readonly ImporterInfo[] => this.importers;
  listExporters = (): readonly ExporterInfo[] => this.exporters;
  listSlots = (): readonly SlotInfo[] => this.slots;
  listSkills = (): readonly SkillInfo[] => this.skills;
  /** Views of the active plugins that want a top-bar button. */
  listToolbarViews(): ToolbarViewInfo[] {
    const out: ToolbarViewInfo[] = [];
    for (const a of this.active.values()) {
      const m = a.plugin.manifest;
      for (const v of m.contributes.views) {
        if (v.toolbar !== true) continue;
        out.push({
          pluginId: m.id,
          viewId: v.id,
          id: namespacedId(m.id, v.id),
          title: localized(v.title),
          placement: v.placement,
          ...(v.icon ? { icon: v.icon } : {}),
        });
      }
    }
    return out;
  }

  // ---- lifecycle

  /** Activates every enabled plugin and follows the registry from now on. Does nothing in safe mode. */
  async start(): Promise<void> {
    if (pluginsLocked()) return;
    this.offRegistry ??= this.deps.registry.subscribe(() => {
      void this.sync();
    });
    this.offUserOrigins ??= this.deps.registry.userOrigins.subscribe((c) => {
      this.onUserOrigin(c);
    });
    this.offLang ??= subscribeLang(() => {
      this.broadcast("locale", { locale: getLang() });
    });
    if (typeof MutationObserver !== "undefined" && !this.themeObserver) {
      this.themeObserver = new MutationObserver(() => {
        this.broadcast("theme", this.theme());
      });
      this.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-accent", "data-style", "data-contrast", "style"],
      });
    }
    await this.sync();
  }

  /** Stops everything (frames closed, contributions removed). */
  stopAll(): void {
    this.generation++;
    this.offRegistry?.();
    this.offRegistry = null;
    this.offUserOrigins?.();
    this.offUserOrigins = null;
    this.offLang?.();
    this.offLang = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    for (const id of [...this.active.keys()]) this.deactivate(id);
    this.status.clear();
    this.rebuildLists();
    this.changed();
  }

  /** Brings the running set in line with the registry: new and updated plugins start, disabled ones stop. */
  private async sync(): Promise<void> {
    this.syncing++;
    try {
      await this.syncOnce();
    } finally {
      if (--this.syncing === 0) {
        const waiting = this.idleWaiters;
        this.idleWaiters = [];
        for (const done of waiting) done();
      }
    }
  }

  /** Resolves once no sync is running any more (immediately when none is). */
  idle(): Promise<void> {
    if (this.syncing === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private async syncOnce(): Promise<void> {
    const gen = ++this.generation;
    const plugins = await this.deps.registry.list();
    if (gen !== this.generation || pluginsLocked()) return;
    const ids = new Set(plugins.map((p) => p.id));
    for (const id of [...this.active.keys()]) {
      const p = plugins.find((x) => x.id === id);
      // Updated (version or manifest changed) or disabled: stop; an enabled one is started again below.
      if (!p || !p.enabled || p.version !== this.active.get(id)!.plugin.version) {
        this.deactivate(id);
      }
    }
    for (const id of [...this.status.keys()]) if (!ids.has(id)) this.status.delete(id);
    for (const p of plugins) {
      if (gen !== this.generation) return;
      if (!p.enabled) {
        if (!this.active.has(p.id)) this.status.set(p.id, { state: "off" });
        continue;
      }
      if (!this.active.has(p.id)) await this.activate(p, gen);
    }
    this.rebuildLists();
    this.changed();
  }

  private async activate(plugin: StoredPlugin, gen: number): Promise<void> {
    const id = plugin.id;
    const check = checkStart(
      plugin.manifest,
      await this.deps.registry.grants.get(id),
      this.deps.hostApi,
      this.deps.desktop,
    );
    if (check.kind === "incompatible") {
      this.status.set(id, { state: "incompatible", reason: check.reason });
      log.warn("plugin", "not started", { id, why: "incompatible" });
      return;
    }
    if (check.kind === "unavailable") {
      this.status.set(id, { state: "unavailable", reason: "desktop-only" });
      return;
    }
    if (check.kind === "needs-consent") {
      this.status.set(id, { state: "needs-consent" });
      log.info("plugin", "not started", { id, why: "needs-consent" });
      return;
    }
    const access = check.access;
    // A user origin may change while the plugin loads (the reads below are asynchronous): changes that arrive
    // meanwhile are queued. The origin set is rebuilt from what is stored (the single source of truth) until no change
    // arrives during a rebuild, and only then does the plugin become active, in the same step, so it never runs with a
    // stale origin set and later changes go straight to the active plugin.
    const queued: UserOriginChange[] = [];
    this.loading.set(id, queued);
    const base: ReadonlySet<string> = new Set(access.net);
    try {
      const bundle = await this.deps.registry.readBundle(id);
      if (gen !== this.generation) return;
      if (!bundle.ok) {
        log.error("plugin", "not started", { id, why: "damaged", reason: bundle.reason });
        this.status.set(id, {
          state: "damaged",
          reason: bundle.reason === "missing-code" ? "missing-code" : "integrity",
        });
        return;
      }
      // Origins the user chose for the plugin's slots count as granted ones while the plugin may use `net`.
      if (access.permissions.has("net")) {
        let seen = -1;
        while (queued.length !== seen) {
          seen = queued.length;
          await this.rebuildOrigins(plugin.manifest, access, base);
          if (gen !== this.generation) return;
        }
      }
      const a: Active = {
        plugin: bundle.plugin,
        access,
        main: bundle.main,
        files: bundle.files,
        off: [],
        frames: new Set(),
        background: null,
        backgroundFrame: null,
        base,
        rebuild: Promise.resolve(),
      };
      this.active.set(id, a);
      this.register(a);
      this.status.set(id, { state: "active" });
      log.info("plugin", "active", { id, version: plugin.version });
      this.syncBackground(a);
      if (access.permissions.has("net")) this.changed();
    } finally {
      if (this.loading.get(id) === queued) this.loading.delete(id);
    }
  }

  /**
   * Sets the plugin's granted origins to its base ones plus what is stored for its slots now; an origin that is no
   * longer wanted is revoked (open sockets close).
   */
  private async rebuildOrigins(
    manifest: PluginManifest,
    access: PluginAccess,
    base: ReadonlySet<string>,
  ): Promise<void> {
    const stored = await this.deps.registry.userOrigins.list(manifest.id);
    const want = new Set(base);
    for (const slot of manifest.netUser) {
      const origin = stored[slot.id];
      if (origin !== undefined) want.add(origin);
    }
    for (const o of [...access.net]) {
      if (want.has(o)) continue;
      access.net.delete(o);
      this.deps.broker.revokeOrigin(manifest.id, o);
    }
    for (const o of want) access.net.add(o);
  }

  private deactivate(id: string): void {
    const a = this.active.get(id);
    if (!a) return;
    this.active.delete(id);
    for (const off of a.off) off();
    for (const f of [...a.frames]) f.close();
    a.frames.clear();
    this.status.set(id, { state: "off" });
  }

  /** Turns a plugin off (the registry stops it through `sync`). */
  async disable(id: string): Promise<void> {
    // Turning a plugin off is the user's act: when it is enabled again it may ask for an origin again.
    this.deps.broker.forgetDeclined(id);
    await this.deps.registry.disable(id);
  }

  /** Removes a plugin; its declined origin prompts are forgotten with it, so a later install may ask again. */
  async uninstall(id: string): Promise<boolean> {
    this.deps.broker.forgetDeclined(id);
    const done = await this.deps.registry.uninstall(id);
    if (done) pruneToolbarOff(id);
    return done;
  }

  /** The user restarts a plugin that stopped: its frames are created again the next time they are needed. */
  restart(id: string): void {
    const a = this.active.get(id);
    if (!a) return;
    const old = a.backgroundFrame;
    a.background = null;
    a.backgroundFrame = null;
    old?.close(); // no second frame beside the new one
    this.status.set(id, { state: "active" });
    this.syncBackground(a);
    this.changed();
  }

  /**
   * A plugin that asks for it (`contributes.background`) keeps its hidden frame running while it is active and may reach
   * at least one network origin (granted, or one the user chose). The frame is closed again when the last origin goes;
   * turning the plugin off or unloading it closes it with the other frames. A plugin that stopped is not started again
   * on its own: only `restart` does.
   */
  private syncBackground(a: Active): void {
    const id = a.plugin.id;
    if (this.active.get(id) !== a || a.plugin.manifest.contributes.background !== true) return;
    if (a.access.permissions.has("net") && a.access.net.size > 0) {
      if (a.background || this.status.get(id)?.state !== "active") return;
      // A failed start is shown as the plugin stopped (see `background`); only `restart` tries again.
      log.info("plugin", "background frame start", { id });
      this.background(id).catch((e: unknown) => {
        if (!(e instanceof RpcFailure && e.code === "closed")) {
          log.warn("plugin", "background frame did not run", { id, why: String(e) });
        }
      });
    } else if (a.backgroundFrame) {
      const old = a.backgroundFrame;
      a.background = null;
      a.backgroundFrame = null;
      log.info("plugin", "background frame stop", { id });
      old.close();
    }
  }

  /**
   * A user origin was set, replaced or removed: the running plugin's granted origins follow at once, what the old origin
   * allowed is revoked (open sockets close), and the connect lock's list is rewritten for the next start.
   */
  private onUserOrigin(c: UserOriginChange): void {
    // The user acted on this slot: the plugin may ask again after an earlier decline.
    this.deps.broker.forgetDeclined(c.pluginId, c.slot);
    // A browser tab never widens plugin network access while the page runs, whoever changed the origin (this tab or
    // another): what is stored applies at the next load.
    if (!(this.deps.desktop ?? detectDesktop(globalThis) !== null)) return;
    const pending = this.loading.get(c.pluginId);
    if (pending) {
      pending.push(c);
      return;
    }
    const a = this.active.get(c.pluginId);
    if (!a?.access.permissions.has("net")) return;
    if (!a.plugin.manifest.netUser.some((s) => s.id === c.slot)) return;
    this.applyUserOrigin(a);
  }

  /**
   * The origin set is rebuilt from storage, one rebuild after another, so changes that arrive close together (also
   * from another tab) end in the stored state. A plugin that stopped meanwhile is left alone.
   */
  private applyUserOrigin(a: Active): void {
    const id = a.plugin.id;
    a.rebuild = a.rebuild
      .then(async () => {
        if (this.active.get(id) !== a) return;
        await this.rebuildOrigins(a.plugin.manifest, a.access, a.base);
        if (this.active.get(id) === a) {
          this.syncBackground(a);
          this.changed();
        }
      })
      .catch(() => undefined);
  }

  /** Network origins in force for the plugins running now (the connect lock admits them at the next start). */
  netOrigins(): string[] {
    const all = new Set<string>();
    for (const a of this.active.values()) for (const o of a.access.net) all.add(o);
    return [...all].sort();
  }

  /** The origins one running plugin holds now. */
  netOriginsOf(id: string): string[] {
    return [...(this.active.get(id)?.access.net ?? [])].sort();
  }

  /** Each granted origin with the name of a running plugin that holds it (for the desktop shell's question). */
  netGrants(): { origin: string; plugin: string }[] {
    const out = new Map<string, string>();
    for (const a of this.active.values()) {
      for (const o of a.access.net) if (!out.has(o)) out.set(o, localized(a.plugin.manifest.name));
    }
    return [...out].map(([origin, plugin]) => ({ origin, plugin }));
  }

  // ---- contributions

  private register(a: Active): void {
    const m = a.plugin.manifest;
    const c = m.contributes;
    for (const cmd of c.commands) {
      const id = namespacedId(m.id, cmd.id);
      a.off.push(
        registerCommand({
          id,
          title: () => localized(cmd.title),
          run: () => this.runCommand(m.id, cmd.id),
        }),
      );
      if (cmd.menu) a.off.push(registerMenuItems(cmd.menu, [id]));
    }
    for (const view of c.views) {
      const id = namespacedId(m.id, view.id);
      a.off.push(
        registerView({
          id,
          title: () => localized(view.title),
          placement: view.placement,
          mount: (ctx: ViewContext) =>
            h(PluginViewSurface, {
              loader: this,
              pluginId: m.id,
              viewId: view.id,
              placements: view.placement,
              report: ctx.report,
              title: localized(view.title),
            }),
        }),
      );
      const open = `${id}.open`;
      a.off.push(
        registerCommand({
          id: open,
          title: () => localized(view.title),
          run: () => {
            openView(id, view.placement.includes("side") ? {} : { expanded: true });
          },
        }),
      );
      a.off.push(registerMenuItems("view", [open]));
    }
  }

  private rebuildLists(): void {
    const importers: ImporterInfo[] = [];
    const exporters: ExporterInfo[] = [];
    const slots: SlotInfo[] = [];
    const skills: SkillInfo[] = [];
    // Skill files are data: strict UTF-8, capped in size, handed on as text only.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const a of this.active.values()) {
      const m = a.plugin.manifest;
      for (const i of m.contributes.importers) {
        importers.push({
          pluginId: m.id,
          id: i.id,
          title: localized(i.title),
          extensions: i.extensions,
        });
      }
      for (const e of m.contributes.exporters) {
        exporters.push({
          pluginId: m.id,
          id: e.id,
          title: localized(e.title),
          extension: e.extension,
        });
      }
      for (const s of m.contributes.slots) {
        slots.push({ pluginId: m.id, id: s.id, slot: s.slot, title: localized(s.title) });
      }
      for (const s of m.contributes.skills) {
        const bytes = a.files.get(s.file);
        if (!bytes || bytes.byteLength > LIMITS.skillBytes) continue;
        try {
          skills.push({
            pluginId: m.id,
            pluginName: localized(m.name),
            id: s.id,
            title: localized(s.title),
            text: decoder.decode(bytes),
          });
        } catch {
          // not valid UTF-8: this skill is left out
        }
      }
    }
    this.importers = importers;
    this.exporters = exporters;
    this.slots = slots;
    this.skills = skills;
  }

  // ---- frames

  private theme(): Theme {
    return this.deps.themeTokens
      ? { scheme: readTheme().scheme, tokens: this.deps.themeTokens() }
      : readTheme();
  }

  private broadcast<E extends "theme" | "locale">(
    event: E,
    data: E extends "theme" ? Theme : { locale: string },
  ): void {
    for (const a of this.active.values()) {
      for (const f of a.frames) {
        (f.connection.emit as (e: string, d: unknown) => boolean)(event, data);
      }
    }
  }

  /**
   * Creates a frame for a surface of an active plugin, inside `container`. Throws when plugins are off in this window
   * (safe mode) or the plugin is not active.
   */
  openFrame(
    pluginId: string,
    surface: Surface,
    container: HTMLElement,
    hooks: OpenHooks = {},
    title?: string,
  ): PluginFrame {
    if (pluginsLocked()) throw new PluginsLockedError();
    const a = this.active.get(pluginId);
    if (!a) throw new Error(`plugin ${pluginId} is not active`);
    const manifest = a.plugin.manifest;
    if (surface.kind === "settings" && !manifest.contributes.settings) {
      throw new Error(`plugin ${pluginId} has no settings page`);
    }
    const session = this.deps.broker.session({
      manifest,
      permissions: a.access.permissions,
      net: a.access.net,
    });
    const create = this.deps.createFrame ?? createPluginFrame;
    const frame = create({
      manifest,
      permissions: a.access.permissions,
      net: a.access.net,
      surface,
      code: a.main,
      container,
      title: title ?? localized(manifest.name),
      locale: () => getLang(),
      theme: () => this.theme(),
      ...(this.deps.hostApi ? { hostApi: this.deps.hostApi } : {}),
      handle: async (method, params) => {
        if (method === "settings.open") {
          const what = settingsOpenDecision({
            surface: surface.kind,
            focused: document.activeElement === frame.element,
            alreadyShown: isSettingsDialogOpen() && getPluginSettingsTarget() === pluginId,
          });
          if (what === "declined") throw new RpcFailure("declined", "settings.open needs a click");
          if (what === "noop") return {};
        }
        const result = await session.handle(method, params);
        if (method === "items.apply") {
          hooks.report?.((result as { status: WriteResult }).status);
        }
        return result;
      },
      onReady: (hello) => {
        hooks.onReady?.(hello);
      },
      onStop: (reason) => {
        session.dispose();
        a.frames.delete(frame);
        if (surface.kind === "background" && a.backgroundFrame === frame) {
          a.background = null;
          a.backgroundFrame = null;
        }
        if (reason !== "closed" && this.active.get(pluginId) === a) {
          this.status.set(pluginId, { state: "stopped", reason });
          this.changed();
        }
        hooks.onStop?.(reason);
      },
    });
    a.frames.add(frame);
    session.attach((event, data) => frame.connection.emit(event, data));
    return frame;
  }

  /** Mounts a slot contribution (a strip in a host slot) of an active plugin. */
  mountSlot(
    pluginId: string,
    slotId: string,
    container: HTMLElement,
    hooks?: OpenHooks,
  ): PluginFrame {
    const slot = this.active
      .get(pluginId)
      ?.plugin.manifest.contributes.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`plugin ${pluginId} has no slot ${slotId}`);
    return this.openFrame(
      pluginId,
      { kind: "slot", id: slot.id, slot: slot.slot },
      container,
      hooks,
      localized(slot.title),
    );
  }

  /** The plugin's hidden frame (commands, importers, exporters), started on first use and ready when it says hello. */
  private background(pluginId: string): Promise<PluginFrame> {
    const a = this.active.get(pluginId);
    if (!a) return Promise.reject(new RpcFailure("unavailable", "plugin is not active"));
    if (a.background) return a.background;
    const promise = new Promise<PluginFrame>((resolve, reject) => {
      const holder = document.createElement("div");
      holder.hidden = true;
      holder.dataset.pluginHolder = pluginId;
      document.body.append(holder);
      const timer = setTimeout(() => {
        frame.close();
        // No hello in time: the plugin counts as stopped, so the user sees it and can restart it.
        if (this.active.get(pluginId) === a) {
          this.status.set(pluginId, { state: "stopped", reason: "failed" });
          this.changed();
        }
        reject(new RpcFailure("unavailable", "the plugin did not start"));
      }, BACKGROUND_READY_MS);
      const frame = this.openFrame(pluginId, { kind: "background" }, holder, {
        onReady: () => {
          clearTimeout(timer);
          resolve(frame);
        },
        onStop: (reason) => {
          clearTimeout(timer);
          holder.remove();
          reject(new RpcFailure("closed", reason));
        },
      });
      a.backgroundFrame = frame;
    });
    a.background = promise;
    promise.catch(() => {
      if (a.background === promise) {
        a.background = null;
        a.backgroundFrame = null;
      }
    });
    return promise;
  }

  // ---- running contributions

  /** Runs a plugin command (`command.run` in its hidden frame). Failures are shown as a notice. */
  async runCommand(pluginId: string, localId: string): Promise<void> {
    try {
      const frame = await this.background(pluginId);
      await frame.connection.request("command.run", { id: localId });
    } catch (e) {
      this.deps.notify?.(this.describeFailure(pluginId, e));
    }
  }

  /** Runs an importer on files; the notes it returns are created in a new group. Throws on failure. */
  async runImporter(
    pluginId: string,
    importerId: string,
    files: { name: string; bytes: Uint8Array }[],
  ): Promise<{ group: string; ids: string[] }> {
    const a = this.active.get(pluginId);
    if (!a?.plugin.manifest.permissions.includes("notes.create")) {
      throw new RpcFailure("permission", "notes.create");
    }
    if (!a.access.permissions.has("notes.create"))
      throw new RpcFailure("permission", "notes.create");
    const frame = await this.background(pluginId);
    const { notes } = await frame.connection.request("import.run", { importerId, files });
    return this.deps.createNotes(a.plugin.manifest, notes);
  }

  /** Runs an exporter on exactly the notes the user chose; returns the files the plugin made. */
  async runExporter(
    pluginId: string,
    exporterId: string,
    notes: { id: string; title: string; text: string }[],
  ): Promise<{ name: string; bytes: Uint8Array }[]> {
    // The notes carry their text, so this is a read of note text like any other: it needs the permission, granted.
    const a = this.active.get(pluginId);
    if (
      !a?.plugin.manifest.permissions.includes("notes.read.text") ||
      !a.access.permissions.has("notes.read.text")
    ) {
      throw new RpcFailure("permission", "notes.read.text");
    }
    const frame = await this.background(pluginId);
    const { files } = await frame.connection.request("export.run", { exporterId, notes });
    return files;
  }

  private describeFailure(pluginId: string, e: unknown): string {
    const name = this.active.get(pluginId)?.plugin.manifest.name;
    const label = name ? localized(name) : pluginId;
    return e instanceof RpcFailure && e.code === "permission"
      ? t("plugins.noPermission", "{name} is not allowed to do that.", { name: label })
      : t("plugins.failed", "{name} did not respond.", { name: label });
  }
}
