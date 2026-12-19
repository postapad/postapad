// Settings > Plugins: the installed plugins (on/off, what each may do, uninstall, remove its data) and installing one from
// a package file. A plugin never runs before the user has approved what it asks for. Uninstalling keeps a plugin's data
// until "Remove plugin data" is used; data of uninstalled plugins stays listed so it can still be removed.
import { fileSummary } from "../../debug/log-core";
import { log } from "../../debug/log";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  namespacedId,
  PERMISSION_INFO,
  pendingConsent,
  type LocalizedString,
  type Permission,
} from "@postapad/plugin-api";
import { t, useLang } from "../../i18n";
import type { StoredPlugin } from "../idb";
import { localized } from "../loader";
import {
  askDesktopNetAgain,
  deniedDesktopNet,
  desktopNetAsking,
  subscribeDesktopNetDenied,
} from "../desktop-net";
import { unavailableHere } from "../registry";
import {
  getPluginRuntime,
  originsAwaitReload,
  subscribePluginRuntime,
  type PluginRuntime,
} from "../runtime";
import { pluginsLocked } from "../../embeds/frame-lock";
import {
  getPluginSettingsTarget,
  showPluginSettings,
  subscribePluginSettings,
} from "../settings-nav";
import { isToolbarShown, setToolbarShown, subscribePluginToolbar } from "../toolbar";
import { MAX_PACKAGE_BYTES } from "./package";
import { preparePackage, type PrepareFailure, type Prepared } from "./prepare";
import "./plugins-ui.css";

export function permissionText(p: Permission): string {
  switch (p) {
    case "notes.read":
      return t("plugins.perm.notes.read", "Read the titles, tasks and labels of all your notes");
    case "notes.read.text":
      return t("plugins.perm.notes.read.text", "Read the full text of your notes");
    case "items.write":
      return t("plugins.perm.items.write", "Change tasks and labels in your notes");
    case "notes.create":
      return t(
        "plugins.perm.notes.create",
        "Create new notes (in a new group, or in a group it names)",
      );
    case "notes.append":
      return t("plugins.perm.notes.append", "Add text at the end of your existing notes");
    case "storage":
      return t("plugins.perm.storage", "Keep its own data on this device");
    case "editor.activity":
      return t("plugins.perm.editor.activity", "Know when you are typing and which note is open");
    case "ai":
      return t(
        "plugins.perm.ai",
        "Send requests to your AI provider (answers come back as suggestions)",
      );
    case "ledger.head":
      return t(
        "plugins.perm.ledger.head",
        "Read the history ledger's latest entry and add anchor records",
      );
    case "net":
      return t("plugins.perm.net", "Connect to the websites listed below");
  }
}

export function failureText(f: PrepareFailure): string {
  switch (f.kind) {
    case "package":
      return f.reason === "too-large"
        ? t("plugins.err.tooLarge", "This plugin package is too large.")
        : f.reason === "no-manifest"
          ? t(
              "plugins.err.noManifest",
              "This file has no manifest.json, so it is not a plugin package.",
            )
          : t("plugins.err.package", "This file is not a readable plugin package.");
    case "manifest":
      return t("plugins.err.manifest", "The plugin's manifest is not valid: {detail}", {
        detail: f.issues
          .slice(0, 3)
          .map((i) => `${i.path} ${i.message}`.trim())
          .join("; "),
      });
    case "bundle":
      return t("plugins.err.bundle", "The package's files do not match its manifest: {detail}", {
        detail: f.issues
          .slice(0, 3)
          .map((i) => `${i.path} ${i.message}`.trim())
          .join("; "),
      });
    case "signature":
      return f.reason === "unsupported"
        ? t(
            "plugins.err.sigUnsupported",
            "This package is signed, but this browser cannot check signatures. It was not installed.",
          )
        : t("plugins.err.sigBad", "The package's signature does not match. It was not installed.");
    case "reserved-id":
      return t(
        "plugins.err.reserved",
        "This plugin uses a name reserved for Postapad's own plugins and is not signed by Postapad.",
      );
    case "different-signer":
      return t(
        "plugins.err.signer",
        "A plugin with this name is installed from a different publisher. Uninstall it first if you want to replace it.",
      );
  }
}

const desktopOnlyText = (): string =>
  t(
    "plugins.desktopOnly",
    "This plugin needs a server you choose, which only the desktop app can allow while it runs. It is not available in the browser.",
  );

const sizeText = (n: number): string =>
  n < 1024
    ? `${String(n)} B`
    : n < 1048576
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;

function SignatureText({ postapad, signed }: { postapad: boolean; signed: boolean }) {
  return (
    <span data-testid="plugin-signature">
      {postapad
        ? t("plugins.sig.postapad", "Signed by Postapad")
        : signed
          ? t("plugins.sig.signed", "Signed, publisher not verified")
          : t("plugins.sig.none", "Not verified")}
    </span>
  );
}

/** The permission list of a manifest; `fresh` marks what the user has not approved yet. */
function PermissionList({
  permissions,
  net,
  netUser,
  fresh,
}: {
  permissions: readonly Permission[];
  net: readonly string[];
  /** Slots for servers the user chooses (API 1.1). */
  netUser: readonly { id: string; label: string | LocalizedString }[];
  fresh: { permissions: readonly Permission[]; net: readonly string[] };
}) {
  const shown = permissions.filter((p) => p !== "storage" || permissions.length === 1);
  return (
    <ul class="plugin-perms" data-testid="plugin-permissions">
      {shown.length === 0 && <li>{t("plugins.perm.none", "No special permissions")}</li>}
      {shown.map((p) => (
        <li
          key={p}
          data-perm={p}
          class={PERMISSION_INFO[p].sensitive ? "plugin-perm-sensitive" : ""}
        >
          {permissionText(p)}
          {fresh.permissions.includes(p) && (
            <strong class="plugin-new"> {t("plugins.perm.new", "new")}</strong>
          )}
          {PERMISSION_INFO[p].sensitive && <em> {t("plugins.perm.sensitive", "(sensitive)")}</em>}
          {p === "net" && (
            <ul>
              {net.map((o) => (
                <li key={o}>
                  <code>{o}</code>
                  {fresh.net.includes(o) && (
                    <strong class="plugin-new"> {t("plugins.perm.new", "new")}</strong>
                  )}
                </li>
              ))}
              {netUser.map((slot) => (
                <li key={slot.id} data-testid={`plugin-net-user-${slot.id}`}>
                  {t("plugins.perm.netUser", "Connects to a server you choose: {label}", {
                    label: localized(slot.label),
                  })}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function contributionText(m: StoredPlugin["manifest"]): string {
  const c = m.contributes;
  const parts: string[] = [];
  if (c.views.length) parts.push(t("plugins.contrib.views", "{n} view(s)", { n: c.views.length }));
  if (c.commands.length)
    parts.push(t("plugins.contrib.commands", "{n} command(s)", { n: c.commands.length }));
  if (c.importers.length)
    parts.push(t("plugins.contrib.importers", "{n} importer(s)", { n: c.importers.length }));
  if (c.exporters.length)
    parts.push(t("plugins.contrib.exporters", "{n} exporter(s)", { n: c.exporters.length }));
  if (c.slots.length) parts.push(t("plugins.contrib.slots", "{n} panel(s)", { n: c.slots.length }));
  if (c.skills.length)
    parts.push(t("plugins.contrib.skills", "{n} AI skill(s)", { n: c.skills.length }));
  return parts.join(", ");
}

type Panel =
  | { kind: "install"; prepared: Prepared }
  | { kind: "review"; plugin: StoredPlugin; consent: Prepared["consent"] };
interface Confirm {
  kind: "uninstall" | "data";
  id: string;
}

interface View {
  plugins: StoredPlugin[];
  used: Record<string, number>;
  orphans: string[];
}

async function load(rt: PluginRuntime): Promise<View> {
  const plugins = await rt.registry.list();
  const owners = await rt.storage.owners();
  const used: Record<string, number> = {};
  for (const id of owners) used[id] = await rt.storage.used(id);
  const known = new Set(plugins.map((p) => p.id));
  return { plugins, used, orphans: owners.filter((id) => !known.has(id)) };
}

/** A plugin whose network question the user declined stays on but cannot connect: say so, and offer the question again. */
function NetDeniedHint(props: {
  pluginId: string;
  name: string;
  rt: NonNullable<ReturnType<typeof getPluginRuntime>>;
}) {
  const origins = props.rt.loader.netOriginsOf(props.pluginId);
  const denied = deniedDesktopNet(origins);
  if (denied.length === 0) return null;
  const asking = desktopNetAsking(denied);
  return (
    <div class="settings-row" data-testid={`plugin-net-denied-${props.pluginId}`}>
      <span class="settings-note">
        {t(
          "plugins.net.denied",
          "Network access was not allowed, so this plugin cannot connect. Allow it to continue.",
        )}
      </span>
      <button
        type="button"
        class="btn btn--sm"
        data-testid={`plugin-net-allow-${props.pluginId}`}
        disabled={asking}
        onClick={() => askDesktopNetAgain(denied.map((origin) => ({ origin, plugin: props.name })))}
      >
        {t("plugins.net.allow", "Allow network access")}
      </button>
    </div>
  );
}

export function PluginsSection() {
  useLang();
  const [, setStarted] = useState(0);
  // The runtime starts after the app (and after the bundled plugins are installed): show the manager once it exists.
  useEffect(() => {
    const off = subscribePluginRuntime(() => setStarted((n) => n + 1));
    setStarted((n) => n + 1); // it may have started between the render and this effect
    return off;
  }, []);
  const rt = getPluginRuntime();
  // Which plugin's settings page is shown instead of the list (a plugin row's Settings button or `settings.open`).
  const [settingsOf, setSettingsOf] = useState<string | null>(getPluginSettingsTarget());
  useEffect(() => subscribePluginSettings(() => setSettingsOf(getPluginSettingsTarget())), []);
  useEffect(() => {
    const off = subscribePluginToolbar(() => setStarted((n) => n + 1));
    return off;
  }, []);
  useEffect(() => subscribeDesktopNetDenied(() => setStarted((n) => n + 1)), []);
  const [view, setView] = useState<View>({ plugins: [], used: {}, orphans: [] });
  const [panel, setPanel] = useState<Panel | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The two extra confirmations of an install: an older version than the installed one, and deleting the data an
  // earlier plugin of another publisher left under the same name. Cleared whenever a package is opened.
  const [okOlder, setOkOlder] = useState(false);
  const [okDiscard, setOkDiscard] = useState(false);

  // Several changes can ask for a refresh at once; only the answer to the latest request may be shown.
  const refreshes = useRef(0);
  const refresh = useCallback(async () => {
    if (!rt) return;
    const mine = ++refreshes.current;
    try {
      const next = await load(rt);
      if (mine === refreshes.current) setView(next);
    } catch {
      if (mine === refreshes.current) {
        setMessage(t("plugins.perm.loadFailed", "The plugin data could not be read."));
      }
    }
  }, [rt]);
  useEffect(() => {
    if (!rt) return;
    void refresh();
    const offs = [
      rt.registry.subscribe(() => void refresh()),
      rt.loader.subscribe(() => void refresh()),
    ];
    return () => offs.forEach((off) => off());
  }, [rt, refresh]);

  if (!rt) {
    return (
      <section aria-labelledby="settings-plugins" data-testid="plugins-section">
        <h3 id="settings-plugins">{t("settings.section.plugins", "Plugins")}</h3>
        <p class="settings-note" data-testid="plugins-off">
          {pluginsLocked()
            ? t(
                "plugins.settings.safe",
                "Plugins are turned off in safe mode. Restart normally to manage them.",
              )
            : t("plugins.settings.unavailable", "Plugins are not available in this window.")}
        </p>
      </section>
    );
  }

  // Any step of a plugin action can fail (storage, a broken package, a plugin that will not start): say so, never stay silent.
  const fail = (e: unknown): void => {
    setMessage(
      t("plugins.err.unexpected", "Something went wrong with the plugin: {why}", {
        why: e instanceof Error && e.message ? e.message : String(e),
      }),
    );
  };

  const onFile = async (file: File | undefined): Promise<void> => {
    if (!file) {
      log.info("plugin", "install: no file chosen");
      return;
    }
    log.info("plugin", "install: file picked", { file: fileSummary(file.name), size: file.size });
    setMessage(null);
    if (file.size > MAX_PACKAGE_BYTES) {
      setMessage(failureText({ kind: "package", reason: "too-large" }));
      return;
    }
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const r = await preparePackage(bytes, {
        installedPlugin: (id) => rt.registry.get(id),
        grant: (id) => rt.registry.grants.get(id),
        retainedDataConflict: (id, signerKey) => rt.registry.retainedDataConflict(id, signerKey),
      });
      setOkOlder(false);
      setOkDiscard(false);
      if (r.ok) {
        log.info("plugin", "install: consent shown", { id: r.prepared.manifest.id });
        setPanel({ kind: "install", prepared: r.prepared });
      } else {
        log.warn("plugin", "install: failed", { failure: r.failure.kind });
        setMessage(failureText(r.failure));
      }
    } catch (e) {
      log.error("plugin", "install: error while reading the file", { error: e });
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const allowInstall = async (p: Prepared): Promise<void> => {
    log.info("plugin", "install: allow", { id: p.manifest.id });
    setBusy(true);
    try {
      const r = await rt.registry.install({
        ...p.input,
        allowDowngrade: p.downgrade && okOlder,
        discardRetainedData: p.retainedData && okDiscard,
      });
      if (!r.ok) {
        setMessage(
          t("plugins.err.install", "The plugin could not be installed ({kind}).", {
            kind: r.refusal.kind,
          }),
        );
        return;
      }
      await rt.registry.grants.grantAll(r.plugin.manifest);
      log.info("plugin", "install: granted", { id: r.plugin.id });
      const e = await rt.registry.enable(r.plugin.id);
      setMessage(
        e === "unavailable"
          ? `${localized(r.plugin.manifest.name)}: ${desktopOnlyText()}`
          : e === "ok"
            ? t("plugins.installed", "{name} is installed and on.", {
                name: localized(r.plugin.manifest.name),
              })
            : t("plugins.installedOff", "{name} is installed but could not be turned on ({why}).", {
                name: localized(r.plugin.manifest.name),
                why: e,
              }),
      );
      setPanel(null);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const allowReview = async (plugin: StoredPlugin): Promise<void> => {
    setBusy(true);
    try {
      await rt.registry.grants.grantAll(plugin.manifest);
      await rt.registry.enable(plugin.id);
      setPanel(null);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (p: StoredPlugin, on: boolean): Promise<void> => {
    try {
      if (!on) {
        await rt.loader.disable(p.id);
        return;
      }
      const r = await rt.registry.enable(p.id);
      if (r === "needs-consent") await openReview(p);
      else if (r === "unavailable") setMessage(desktopOnlyText());
      else if (r === "incompatible")
        setMessage(
          t("plugins.err.incompatible", "This plugin needs a different version of Postapad."),
        );
    } catch (e) {
      fail(e);
    }
  };

  const openReview = async (p: StoredPlugin): Promise<void> => {
    const grant = await rt.registry.grants.get(p.id);
    setPanel({
      kind: "review",
      plugin: p,
      consent: pendingConsent({ permissions: p.manifest.permissions, net: p.manifest.net }, grant),
    });
  };

  const doConfirm = async (c: Confirm): Promise<void> => {
    try {
      if (c.kind === "uninstall") await rt.loader.uninstall(c.id);
      else {
        await rt.registry.userOrigins.removeAll(c.id);
        await rt.storage.clear(c.id);
      }
    } catch (e) {
      fail(e);
    }
    setConfirm(null);
    await refresh();
  };

  const statusText = (p: StoredPlugin): string => {
    const s = rt.loader.statusOf(p.id);
    switch (s.state) {
      case "active":
        return t("plugins.status.on", "On");
      case "off":
        return t("plugins.status.off", "Off");
      case "needs-consent":
        return t("plugins.status.consent", "Waiting for your approval");
      case "unavailable":
        return t("plugins.status.desktopOnly", "Not available in the browser");
      case "incompatible":
        return t("plugins.status.incompatible", "Needs a different version of Postapad");
      case "damaged":
        return t("plugins.status.damaged", "Damaged: reinstall it");
      case "stopped":
        return t("plugins.status.stopped", "Stopped");
    }
  };

  const dataRow = (id: string, orphan: boolean) => {
    const n = view.used[id];
    if (n === undefined) return null;
    return confirm?.kind === "data" && confirm.id === id ? (
      <span class="plugin-confirm">
        {t("plugins.data.sure", "Delete the data of this plugin ({size})? This cannot be undone.", {
          size: sizeText(n),
        })}{" "}
        <button
          type="button"
          class="btn btn--sm"
          data-testid={`plugin-data-yes-${id}`}
          onClick={() => void doConfirm(confirm)}
        >
          {t("plugins.data.yes", "Remove data")}
        </button>{" "}
        <button type="button" class="btn btn--sm" onClick={() => setConfirm(null)}>
          {t("dialog.cancel", "Cancel")}
        </button>
      </span>
    ) : (
      <span>
        <span data-testid={`plugin-data-size-${id}`}>
          {t("plugins.data.kept", "Data kept: {size}", { size: sizeText(n) })}
        </span>{" "}
        <button
          type="button"
          class="btn btn--sm"
          data-testid={orphan ? `plugin-orphan-remove-${id}` : `plugin-remove-data-${id}`}
          onClick={() => setConfirm({ kind: "data", id })}
        >
          {t("plugins.data.remove", "Remove plugin data")}
        </button>
      </span>
    );
  };

  const settingsPlugin =
    settingsOf === null ? undefined : view.plugins.find((p) => p.id === settingsOf);
  if (settingsPlugin?.manifest.contributes.settings) {
    return <PluginSettingsPage rt={rt} plugin={settingsPlugin} />;
  }

  return (
    <section
      aria-labelledby="settings-plugins"
      data-testid="plugins-section"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void onFile(e.dataTransfer?.files[0]).catch(fail);
      }}
    >
      <h3 id="settings-plugins">{t("settings.section.plugins", "Plugins")}</h3>
      <p class="settings-note">
        {t(
          "plugins.settings.intro",
          "Plugins add views, commands and importers. Each one runs in a locked box and can only do what you approve here. Install a plugin from a file you trust.",
        )}
      </p>

      <div class="settings-row">
        <label for="plugin-install-file">{t("plugins.install.label", "Install from file")}</label>
        <input
          id="plugin-install-file"
          data-testid="plugin-install-file"
          type="file"
          accept=".postapad-plugin,.zip"
          disabled={busy}
          onChange={(e) => {
            const input = e.currentTarget;
            void onFile(input.files?.[0])
              .catch(fail)
              .then(() => {
                input.value = "";
              });
          }}
        />
      </div>

      {message && (
        <p class="settings-note" role="status" data-testid="plugins-message">
          {message}
        </p>
      )}

      {panel?.kind === "install" && (
        <div
          class="plugin-panel"
          role="group"
          aria-label={t("plugins.install.title", "Install plugin")}
          data-testid="plugin-consent"
        >
          <h4>
            {panel.prepared.installed
              ? t("plugins.install.update", "Update {name}", {
                  name: localized(panel.prepared.manifest.name),
                })
              : t("plugins.install.new", "Install {name}", {
                  name: localized(panel.prepared.manifest.name),
                })}
          </h4>
          <p>{localized(panel.prepared.manifest.description)}</p>
          <dl class="plugin-facts">
            <dt>{t("plugins.fact.publisher", "Publisher")}</dt>
            <dd>{panel.prepared.manifest.publisher}</dd>
            <dt>{t("plugins.fact.version", "Version")}</dt>
            <dd data-testid="plugin-version">
              {panel.prepared.installed
                ? `${panel.prepared.installed.version} → ${panel.prepared.manifest.version}`
                : panel.prepared.manifest.version}
            </dd>
            <dt>{t("plugins.fact.signature", "Signature")}</dt>
            <dd>
              <SignatureText
                postapad={panel.prepared.signedByPostapad}
                signed={panel.prepared.signerKey !== null}
              />
            </dd>
            <dt>{t("plugins.fact.contents", "Adds")}</dt>
            <dd>
              {contributionText(panel.prepared.manifest) ||
                t("plugins.fact.nothing", "Nothing visible")}
            </dd>
            <dt>{t("plugins.fact.size", "Size")}</dt>
            <dd>{sizeText(panel.prepared.pkg.size)}</dd>
            <dt>SHA-256</dt>
            <dd class="plugin-hash" data-testid="plugin-sha">
              {panel.prepared.pkg.sha256}
            </dd>
          </dl>
          <h5>{t("plugins.perm.title", "This plugin will be able to")}</h5>
          <PermissionList
            permissions={panel.prepared.manifest.permissions}
            net={panel.prepared.manifest.net}
            netUser={panel.prepared.manifest.netUser}
            fresh={panel.prepared.installed ? panel.prepared.consent : { permissions: [], net: [] }}
          />
          {!panel.prepared.signedByPostapad && (
            <p class="settings-note" data-testid="plugin-unverified">
              {t(
                "plugins.install.warn",
                "Postapad has not checked this plugin, and it runs as trusted code on this device. Only allow it if you trust who made it and where the file came from.",
              )}
            </p>
          )}
          {!panel.prepared.signedByPostapad &&
            (panel.prepared.manifest.permissions.includes("notes.read") ||
              panel.prepared.manifest.permissions.includes("notes.read.text")) && (
              <p class="settings-note" data-testid="plugin-leak-warning">
                {t(
                  "plugins.install.leak",
                  "This plugin can read your notes. Postapad closes its network access, but a browser cannot block every way out, so a plugin that reads your notes could still send them somewhere. Allow it only if you would trust its maker with those notes.",
                )}
              </p>
            )}
          {panel.prepared.downgrade && panel.prepared.installed && (
            <label class="settings-note" data-testid="plugin-older">
              <input
                type="checkbox"
                data-testid="plugin-older-ok"
                checked={okOlder}
                onChange={(e) => setOkOlder(e.currentTarget.checked)}
              />{" "}
              {t(
                "plugins.install.older",
                "This file is older (version {file}) than the installed one ({installed}). Install the older version anyway.",
                {
                  file: panel.prepared.manifest.version,
                  installed: panel.prepared.installed.version,
                },
              )}
            </label>
          )}
          {panel.prepared.retainedData && (
            <label class="settings-note" data-testid="plugin-retained">
              <input
                type="checkbox"
                data-testid="plugin-retained-ok"
                checked={okDiscard}
                onChange={(e) => setOkDiscard(e.currentTarget.checked)}
              />{" "}
              {t(
                "plugins.install.retained",
                "A plugin with this name from another publisher was uninstalled earlier and left saved data on this device. To install this one, that data must be deleted. Delete it and install. Your notes are not touched.",
              )}
            </label>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              data-testid="plugin-consent-cancel"
              onClick={() => setPanel(null)}
            >
              {t("dialog.cancel", "Cancel")}
            </button>
            <button
              type="button"
              class="btn btn--primary"
              data-testid="plugin-consent-allow"
              disabled={
                busy ||
                (panel.prepared.downgrade && !okOlder) ||
                (panel.prepared.retainedData && !okDiscard)
              }
              onClick={() => void allowInstall(panel.prepared)}
            >
              {t("plugins.install.allow", "Allow and install")}
            </button>
          </div>
        </div>
      )}

      {panel?.kind === "review" && (
        <div
          class="plugin-panel"
          role="group"
          aria-label={t("plugins.review.title", "Review permissions")}
          data-testid="plugin-consent"
        >
          <h4>
            {t("plugins.review.heading", "{name} needs your approval", {
              name: localized(panel.plugin.manifest.name),
            })}
          </h4>
          <PermissionList
            permissions={panel.plugin.manifest.permissions}
            net={panel.plugin.manifest.net}
            netUser={panel.plugin.manifest.netUser}
            fresh={panel.consent}
          />
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              data-testid="plugin-consent-cancel"
              onClick={() => setPanel(null)}
            >
              {t("dialog.cancel", "Cancel")}
            </button>
            <button
              type="button"
              class="btn btn--primary"
              data-testid="plugin-consent-allow"
              disabled={busy}
              onClick={() => void allowReview(panel.plugin)}
            >
              {t("plugins.review.allow", "Allow and turn on")}
            </button>
          </div>
        </div>
      )}

      {view.plugins.length === 0 && (
        <p class="settings-note" data-testid="plugins-empty">
          {t("plugins.list.empty", "No plugins installed.")}
        </p>
      )}
      <ul class="plugin-list">
        {view.plugins.map((p) => {
          const status = rt.loader.statusOf(p.id);
          const desktopOnly = unavailableHere(p.manifest);
          return (
            <li
              key={p.id}
              class="plugin-item"
              data-testid={`plugin-row-${p.id}`}
              data-state={status.state}
            >
              <div class="plugin-head">
                <strong>{localized(p.manifest.name)}</strong> <span>{p.version}</span>{" "}
                <span class="settings-note" data-testid={`plugin-status-${p.id}`}>
                  {statusText(p)}
                </span>
              </div>
              <p class="settings-note">{localized(p.manifest.description)}</p>
              {!desktopOnly && originsAwaitReload(p.id) && (
                <p class="settings-note" data-testid={`plugin-reload-${p.id}`}>
                  {t(
                    "plugins.reloadToApply",
                    "Reload to apply: its network access starts after you reload the page.",
                  )}
                </p>
              )}
              {!desktopOnly && status.state === "active" && (
                <NetDeniedHint pluginId={p.id} name={localized(p.manifest.name)} rt={rt} />
              )}
              {desktopOnly && (
                <p class="settings-note" data-testid={`plugin-desktop-only-${p.id}`}>
                  {desktopOnlyText()}
                </p>
              )}
              <p class="settings-note">
                {p.manifest.publisher} ·{" "}
                <SignatureText postapad={p.signedByPostapad} signed={p.signerKey !== null} />
              </p>
              <div class="settings-row">
                <label for={`plugin-enabled-${p.id}`}>{t("plugins.enabled", "Turned on")}</label>
                <input
                  id={`plugin-enabled-${p.id}`}
                  data-testid={`plugin-enabled-${p.id}`}
                  type="checkbox"
                  checked={p.enabled && !desktopOnly}
                  disabled={desktopOnly}
                  onChange={(e) => void toggle(p, e.currentTarget.checked)}
                />
              </div>
              {p.manifest.contributes.settings && status.state === "active" && (
                <div class="settings-row">
                  <span>{settingsTitle(p)}</span>
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid={`plugin-settings-${p.id}`}
                    onClick={() => showPluginSettings(p.id)}
                  >
                    {t("plugins.settings.open", "Settings")}
                  </button>
                </div>
              )}
              {p.manifest.contributes.views
                .filter((v) => v.toolbar === true)
                .map((v) => {
                  const key = namespacedId(p.id, v.id);
                  const inputId = `plugin-toolbar-${key}`;
                  return (
                    <div class="settings-row" key={key}>
                      <label for={inputId}>
                        {t("plugins.toolbar.show", "Show {view} in the top bar", {
                          view: localized(v.title),
                        })}
                      </label>
                      <input
                        id={inputId}
                        data-testid={`plugin-toolbar-toggle-${key}`}
                        type="checkbox"
                        checked={isToolbarShown(key)}
                        onChange={(e) => setToolbarShown(key, e.currentTarget.checked)}
                      />
                    </div>
                  );
                })}
              <PluginPermissions plugin={p} rt={rt} onReview={() => void openReview(p)} />
              <div class="plugin-actions">
                {dataRow(p.id, false)}
                {confirm?.kind === "uninstall" && confirm.id === p.id ? (
                  <span class="plugin-confirm">
                    {t("plugins.uninstall.sure", "Uninstall this plugin? Its data is kept.")}{" "}
                    <button
                      type="button"
                      class="btn btn--sm"
                      data-testid={`plugin-uninstall-yes-${p.id}`}
                      onClick={() => void doConfirm(confirm)}
                    >
                      {t("plugins.uninstall", "Uninstall")}
                    </button>{" "}
                    <button type="button" class="btn btn--sm" onClick={() => setConfirm(null)}>
                      {t("dialog.cancel", "Cancel")}
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid={`plugin-uninstall-${p.id}`}
                    onClick={() => setConfirm({ kind: "uninstall", id: p.id })}
                  >
                    {t("plugins.uninstall", "Uninstall")}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {view.orphans.length > 0 && (
        <div data-testid="plugins-orphans">
          <h4>{t("plugins.orphans.title", "Data of uninstalled plugins")}</h4>
          <ul class="plugin-list">
            {view.orphans.map((id) => (
              <li key={id} class="plugin-item" data-testid={`plugin-orphan-${id}`}>
                <code>{id}</code> {dataRow(id, true)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

const settingsTitle = (p: StoredPlugin): string => {
  const s = p.manifest.contributes.settings?.title;
  return s ? localized(s) : t("plugins.settings.page", "Plugin settings");
};

/** A plugin's own settings page (its `settings` frame) inside Settings > Plugins, with a Back button. */
function PluginSettingsPage({ rt, plugin }: { rt: PluginRuntime; plugin: StoredPlugin }) {
  useLang();
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const state = rt.loader.statusOf(plugin.id).state;
  const running = state === "active";
  useEffect(() => {
    const el = host.current;
    if (!el || !running) return;
    let leaving = false;
    let frame: { close(): void } | null = null;
    try {
      frame = rt.loader.openFrame(
        plugin.id,
        { kind: "settings" },
        el,
        {
          onStop: (reason) => {
            if (reason !== "closed") setFailed(true);
            // Closed from outside (the plugin was turned off): there is nothing to show any more.
            else if (!leaving) showPluginSettings(null);
          },
        },
        settingsTitle(plugin),
      );
      setFailed(false);
    } catch {
      setFailed(true);
    }
    return () => {
      leaving = true;
      frame?.close();
    };
  }, [rt, plugin.id, attempt, running]);
  const stopped = failed || state === "stopped";
  return (
    <section
      aria-labelledby="settings-plugin-page"
      data-testid="plugin-settings-page"
      data-plugin={plugin.id}
    >
      <div class="plugin-head">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="plugin-settings-back"
          onClick={() => showPluginSettings(null)}
        >
          {t("plugins.settings.back", "Back")}
        </button>{" "}
        <h3 id="settings-plugin-page">
          {localized(plugin.manifest.name)} · {settingsTitle(plugin)}
        </h3>
      </div>
      {stopped ? (
        <p class="settings-note" role="alert" data-testid="plugin-settings-stopped">
          {t("plugins.view.stopped", "This plugin stopped.")}{" "}
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => {
              rt.loader.restart(plugin.id);
              setFailed(false);
              setAttempt((n) => n + 1);
            }}
          >
            {t("plugins.view.restart", "Restart")}
          </button>
        </p>
      ) : !running ? (
        <p class="settings-note" data-testid="plugin-settings-off">
          {t("plugins.settings.off", "This plugin is turned off.")}
        </p>
      ) : null}
      <div ref={host} class="plugin-settings-frame" hidden={!running || stopped} />
    </section>
  );
}

/** The servers the user chose for the plugin's slots, each with a Remove button (it takes effect at once). */
function UserOriginList({ plugin, rt }: { plugin: StoredPlugin; rt: PluginRuntime }) {
  const [origins, setOrigins] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const life = { live: true };
    const load = (): void => {
      rt.registry.userOrigins.list(plugin.id).then(
        (o) => {
          if (!life.live) return;
          setFailed(false);
          setOrigins(o);
        },
        () => {
          if (life.live) setFailed(true);
        },
      );
    };
    load();
    const off = rt.registry.userOrigins.subscribe((c) => {
      if (c.pluginId === plugin.id) load();
    });
    return () => {
      life.live = false;
      off();
    };
  }, [plugin.id, rt]);
  const chosen = plugin.manifest.netUser.filter((slot) => origins[slot.id] !== undefined);
  if (failed) {
    return (
      <p class="plugin-perms" role="alert" data-testid="plugin-user-origins-error">
        {t("plugins.perm.loadFailed", "The plugin data could not be read.")}
      </p>
    );
  }
  if (chosen.length === 0) return null;
  return (
    <ul class="plugin-perms" data-testid="plugin-user-origins">
      {chosen.map((slot) => (
        <li key={slot.id} data-testid={`plugin-user-origin-${slot.id}`}>
          {localized(slot.label)}: <code>{origins[slot.id]}</code>{" "}
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`plugin-user-origin-remove-${slot.id}`}
            onClick={() => void rt.registry.userOrigins.remove(plugin.id, slot.id)}
          >
            {t("plugins.origin.remove", "Remove")}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** What the installed plugin may do now, and a way to approve what is still missing. */
function PluginPermissions({
  plugin,
  rt,
  onReview,
}: {
  plugin: StoredPlugin;
  rt: PluginRuntime;
  onReview: () => void;
}) {
  const [fresh, setFresh] = useState<Prepared["consent"]>({ permissions: [], net: [] });
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const life = { live: true };
    void (async () => {
      try {
        const grant = await rt.registry.grants.get(plugin.id);
        const c = pendingConsent(
          { permissions: plugin.manifest.permissions, net: plugin.manifest.net },
          grant,
        );
        if (life.live) {
          setFailed(false);
          setFresh(c);
        }
      } catch {
        if (life.live) setFailed(true);
      }
    })();
    return () => {
      life.live = false;
    };
  }, [plugin, rt]);
  const needs = fresh.permissions.length > 0 || fresh.net.length > 0;
  return (
    <details>
      <summary>{t("plugins.perm.summary", "Permissions")}</summary>
      <PermissionList
        permissions={plugin.manifest.permissions}
        net={plugin.manifest.net}
        netUser={plugin.manifest.netUser}
        fresh={fresh}
      />
      {failed && (
        <p class="plugin-perms" role="alert" data-testid={`plugin-perms-error-${plugin.id}`}>
          {t("plugins.perm.loadFailed", "The plugin data could not be read.")}
        </p>
      )}
      {plugin.manifest.netUser.length > 0 && <UserOriginList plugin={plugin} rt={rt} />}
      {needs && (
        <button
          type="button"
          class="btn btn--sm"
          data-testid={`plugin-review-${plugin.id}`}
          onClick={onReview}
        >
          {t("plugins.review.button", "Review and approve")}
        </button>
      )}
    </details>
  );
}
