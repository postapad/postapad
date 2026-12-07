// Pure row model of the update dialog: what every row says in each state. The dialog always shows the same rows
// (up to date or not); only the values change, so this is the single place that decides them.
import type { WebLayerError, WebLayerState } from "@postapad/core";
import { t } from "../i18n";
import {
  CHECK_EVERY_MS,
  type ReleaseMeta,
  type ShellUpdate,
  hasWebUpdate,
  isRollbackDismissed,
  type UpdatePhase,
  type UpdateState,
} from "./state";

export type Tone = "ok" | "info" | "error" | "muted";

export type RowId = "current" | "latest" | "status" | "size" | "after" | "download" | "progress";

export interface Row {
  id: RowId;
  label: string;
  value: string;
}

export type WebAction =
  "download" | "cancel" | "reload" | "reloadAnyway" | "retry" | "dismissRollback";

export interface WebModel {
  /** Line above the card; its tone colours it (green when up to date). */
  status: { tone: Tone; text: string };
  pill: { tone: Tone; text: string };
  rows: Row[];
  /** Fill of the progress bar in percent; null while the amount is not known. */
  percent: number | null;
  /** Buttons of the desktop web-layer card, in order (empty in the browser). */
  actions?: WebAction[];
  /** Roll-back notice, shown once above the card. */
  banner?: string;
  /** Notes of the offered versions (desktop web layer). */
  notes?: readonly { version: string; en: string; ko: string }[];
}

export interface ShellModel {
  pill: { tone: Tone; text: string };
  rows: { id: "current" | "latest" | "status"; label: string; value: string }[];
}

const DASH = "—";

/** "12.3 MB" / "480 KB" / "—" when unknown. */
export function formatBytes(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n < 0) return DASH;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** ISO time to "YYYY-MM-DD HH:mm" in local time; "" when it cannot be read. */
export function formatBuilt(iso: string): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "0.26.0 · 2a59932 · 2026-12-02 15:10": version, short commit and build time, whichever are known. */
export function describeRelease(version: string, meta: ReleaseMeta): string {
  return [
    version || t("update.unknown", "unknown"),
    meta.commit ? meta.commit.slice(0, 7) : "",
    formatBuilt(meta.built),
  ]
    .filter(Boolean)
    .join(" · ");
}

const PILL_TONE: Record<UpdatePhase, Tone> = {
  current: "ok",
  available: "info",
  ready: "info",
  applying: "info",
  checking: "info",
  downloading: "info",
  error: "error",
  idle: "muted",
  unsupported: "muted",
};

function pillText(phase: UpdatePhase): string {
  switch (phase) {
    case "current":
      return t("update.pill.current", "Up to date");
    case "available":
      return t("update.pill.available", "Update available");
    case "ready":
      return t("update.pill.ready", "Downloaded");
    case "applying":
      return t("update.pill.applying", "Applying");
    case "checking":
      return t("update.pill.checking", "Checking");
    case "downloading":
      return t("update.pill.downloading", "Downloading");
    case "error":
      return t("update.pill.error", "Error");
    case "unsupported":
      return t("update.pill.unsupported", "Not available");
    default:
      return t("update.pill.idle", "Not checked");
  }
}

function statusLine(s: UpdateState): { tone: Tone; text: string } {
  const running = describeRelease(s.current, s.currentMeta);
  switch (s.phase) {
    case "current":
      return {
        tone: "ok",
        text: t("update.line.current", "You are on the latest version ({release})", {
          release: running,
        }),
      };
    case "available":
      return s.downloadFailed
        ? {
            tone: "error",
            text: t(
              "update.line.downloadFailed",
              "The download stopped. Check your connection and press Download again; it continues where it stopped.",
            ),
          }
        : {
            tone: "info",
            text: t("update.line.found", "A new version is available: {release}", {
              release: describeRelease(s.next, s.nextMeta),
            }),
          };
    case "ready":
    case "applying":
      return {
        tone: "info",
        text: t("update.line.available", "A new version is ready: {release}", {
          release: describeRelease(s.next, s.nextMeta),
        }),
      };
    case "downloading":
      return { tone: "info", text: t("update.line.downloading", "Downloading the new version…") };
    case "checking":
      return { tone: "info", text: t("update.checking", "Checking for updates…") };
    case "error":
      return {
        tone: "error",
        text: t("update.line.error", "Could not check for updates. Check your connection."),
      };
    case "unsupported":
      return {
        tone: "muted",
        text: t("update.unsupported", "Updates are not available in this browser session."),
      };
    default:
      return { tone: "muted", text: t("update.line.idle", "Not checked yet.") };
  }
}

/**
 * Web-layer card of the desktop app. Its web layer is not updated on its own: a new one comes with the installer,
 * so the card shows what runs and points to the installer section instead of a check or a download.
 */
function desktopWebModel(s: UpdateState): WebModel {
  const pill = { tone: "muted" as const, text: t("update.pill.withApp", "Updated with the app") };
  return {
    status: {
      tone: "muted",
      text: t(
        "update.line.withApp",
        "This part is updated together with the desktop app: see the installer section below.",
      ),
    },
    pill,
    percent: null,
    rows: [
      {
        id: "current",
        label: t("update.row.current", "Current version"),
        value: describeRelease(s.current, s.currentMeta),
      },
      { id: "status", label: t("update.row.status", "Status"), value: pill.text },
      {
        id: "size",
        label: t("update.row.size", "Current size"),
        value: formatBytes(s.currentMeta.size),
      },
    ],
  };
}

function errorText(code: WebLayerError): string {
  switch (code) {
    case "bad-signature":
      return t(
        "update.desktopWeb.errorSignature",
        "This update is not signed by Postapad. Nothing was installed.",
      );
    case "bad-manifest":
      return t(
        "update.desktopWeb.errorManifest",
        "The update information is not valid. Nothing was installed.",
      );
    case "hash-mismatch":
    case "too-large":
      return t(
        "update.desktopWeb.errorHash",
        "A downloaded file did not match. Nothing was changed; try again later.",
      );
    case "disk":
      return t("update.desktopWeb.errorDisk", "Could not write the update to disk.");
    default:
      return t("update.desktopWeb.errorOffline", "Could not reach postapad.isaack.dev.");
  }
}

/** Text of the menubar badge for the desktop web layer; null when nothing is pending. */
export function webBadgeText(w: WebLayerState | null | undefined): string | null {
  if (!w) return null;
  switch (w.state) {
    case "available":
    case "needs-shell":
      return t("update.badge", "Update available");
    case "downloading": {
      const percent = w.totalBytes > 0 ? Math.floor((w.doneBytes / w.totalBytes) * 100) : 0;
      return t("update.desktopWeb.badgeUpdating", "Updating {percent}%", { percent });
    }
    case "ready":
    case "applying":
      return t("update.desktopWeb.badgeReload", "Reload to update");
    default:
      return null;
  }
}

/** Web-layer card of a desktop shell that updates its web layer itself (state table of the desktop update dialog). */
function layerModel(s: UpdateState, w: WebLayerState): WebModel {
  const source =
    w.running.source === "downloaded"
      ? t("update.desktopWeb.sourceDownloaded", "downloaded update")
      : t("update.desktopWeb.sourceEmbedded", "built into the installer");
  const current = `${describeRelease(w.running.version, s.currentMeta)} · ${source}`;
  let status: WebModel["status"];
  let pillText: string;
  let tone: Tone = "info";
  let percent: number | null = 0;
  let progress = DASH;
  let latest = DASH;
  let download = DASH;
  let after = DASH;
  let actions: WebAction[] = [];
  let notes: WebModel["notes"];
  switch (w.state) {
    case "idle":
    case "none":
      tone = "ok";
      pillText = t("update.pill.current", "Up to date");
      status = {
        tone: "ok",
        text: t("update.line.current", "You are on the latest version ({release})", {
          release: describeRelease(w.running.version, s.currentMeta),
        }),
      };
      percent = 100;
      progress = t("update.progress.none", "Nothing to download");
      latest = t("update.row.same", "Same as current");
      download = formatBytes(0);
      break;
    case "disabled":
      tone = "muted";
      pillText = t("update.pill.unsupported", "Not available");
      status = {
        tone: "muted",
        text: t("update.desktopOff", "Update checks are off in this development build."),
      };
      break;
    case "checking":
      pillText = t("update.pill.checking", "Checking");
      status = { tone: "info", text: t("update.checking", "Checking for updates…") };
      percent = null;
      progress = status.text;
      break;
    case "available": {
      pillText = t("update.pill.available", "Update available");
      status = {
        tone: "info",
        text: t(
          "update.desktopWeb.available",
          "Version {version} is ready to download ({size}). Your notes are not affected.",
          { version: w.version, size: formatBytes(w.downloadBytes) },
        ),
      };
      latest = describeRelease(w.version, { commit: w.commit, built: w.built, size: null });
      download = t("update.desktopWeb.downloadValue", "{size} · {count} files", {
        size: formatBytes(w.downloadBytes),
        count: w.downloadFiles,
      });
      after = formatBytes(w.totalBytes);
      actions = ["download"];
      notes = w.notes;
      break;
    }
    case "downloading": {
      pillText = t("update.pill.downloading", "Downloading");
      percent = w.totalBytes > 0 ? Math.floor((w.doneBytes / w.totalBytes) * 100) : null;
      progress = `${formatBytes(w.doneBytes)} / ${formatBytes(w.totalBytes)}`;
      status = { tone: "info", text: t("update.line.downloading", "Downloading the new version…") };
      latest = w.version;
      after = formatBytes(w.totalBytes);
      actions = ["cancel"];
      break;
    }
    case "ready":
      pillText = t("update.pill.available", "Update available");
      status = {
        tone: "info",
        text: t("update.desktopWeb.ready", "Downloaded and verified. Reload to start using it."),
      };
      latest = w.version;
      percent = 100;
      progress = t("update.progress.ready", "Downloaded, ready to reload");
      actions = ["reload"];
      break;
    case "applying":
      pillText = t("update.pill.applying", "Applying");
      status = {
        tone: "info",
        text:
          w.waiting > 0
            ? t("update.desktopWeb.saving", "Saving notes in {count} windows…", {
                count: w.waiting,
              })
            : t("update.pill.applying", "Applying"),
      };
      latest = w.version;
      percent = 100;
      if (w.waiting > 0) actions = ["reloadAnyway"];
      break;
    case "needs-shell":
      pillText = t("update.pill.available", "Update available");
      status = {
        tone: "info",
        text: t(
          "update.desktopWeb.needsShell",
          "Version {version} needs a newer desktop app. Install the new installer first.",
          { version: w.version },
        ),
      };
      latest = w.version;
      break;
    case "error":
      tone = "error";
      pillText = t("update.pill.error", "Error");
      status = { tone: "error", text: errorText(w.code) };
      actions = ["retry"];
      break;
  }
  const seen = w.rolledBack ? `${w.rolledBack.from}>${w.rolledBack.to}` : "";
  let banner: string | undefined;
  if (w.rolledBack && seen !== s.rollbackSeen && !isRollbackDismissed(w.rolledBack.from)) {
    banner = t(
      "update.desktopWeb.rolledBack",
      "Version {from} did not start, so Postapad went back to {to}. Your notes are unchanged.",
      { from: w.rolledBack.from, to: w.rolledBack.to },
    );
    actions = [...actions, "dismissRollback"];
  }
  const pill = { tone, text: pillText };
  return {
    status,
    pill,
    percent,
    actions,
    banner,
    notes,
    rows: [
      { id: "current", label: t("update.row.current", "Current version"), value: current },
      { id: "latest", label: t("update.row.latest", "Latest version"), value: latest },
      { id: "status", label: t("update.row.status", "Status"), value: pill.text },
      {
        id: "size",
        label: t("update.row.size", "Current size"),
        value: formatBytes(s.currentMeta.size),
      },
      { id: "after", label: t("update.row.after", "Size after update"), value: after },
      { id: "download", label: t("update.row.download", "Download size"), value: download },
      {
        id: "progress",
        label: t("update.row.progress", "Progress"),
        value: percent === null || progress === DASH ? progress : `${percent}% ${progress}`,
      },
    ],
  };
}

/** Every row of the web-layer card for the given state. */
export function webModel(s: UpdateState): WebModel {
  if (s.shell && s.webLayer) return layerModel(s, s.webLayer);
  if (s.shell) return desktopWebModel(s);
  const available = hasWebUpdate(s.phase);
  let percent: number | null = 0;
  let progress = DASH;
  if (s.phase === "current") {
    percent = 100;
    progress = t("update.progress.none", "Nothing to download");
  } else if (s.phase === "ready" || s.phase === "applying") {
    percent = 100;
    progress = t("update.progress.ready", "Downloaded, ready to reload");
  } else if (s.phase === "available") {
    percent = 0;
    progress = s.downloadFailed
      ? t("update.progress.stopped", "Stopped; press Download to continue")
      : t("update.progress.notYet", "Not downloaded yet");
  } else if (s.phase === "downloading") {
    percent = s.progress;
    progress = t("update.line.downloading", "Downloading the new version…");
  } else if (s.phase === "checking") {
    percent = null;
    progress = t("update.checking", "Checking for updates…");
  }
  const pill = { tone: PILL_TONE[s.phase], text: pillText(s.phase) };
  return {
    status: statusLine(s),
    pill,
    percent,
    rows: [
      {
        id: "current",
        label: t("update.row.current", "Current version"),
        value: describeRelease(s.current, s.currentMeta),
      },
      {
        id: "latest",
        label: t("update.row.latest", "Latest version"),
        value: available
          ? describeRelease(s.next, s.nextMeta)
          : s.phase === "current"
            ? t("update.row.same", "Same as current")
            : DASH,
      },
      { id: "status", label: t("update.row.status", "Status"), value: pill.text },
      {
        id: "size",
        label: t("update.row.size", "Current size"),
        value: formatBytes(s.currentMeta.size),
      },
      {
        id: "after",
        label: t("update.row.after", "Size after update"),
        value: available
          ? formatBytes(s.nextMeta.size)
          : s.phase === "current"
            ? formatBytes(s.currentMeta.size)
            : DASH,
      },
      {
        id: "download",
        label: t("update.row.download", "Download size"),
        value: available
          ? formatBytes(s.nextMeta.size)
          : s.phase === "current"
            ? formatBytes(0)
            : DASH,
      },
      {
        id: "progress",
        label: t("update.row.progress", "Progress"),
        value: percent === null || progress === DASH ? progress : `${percent}% ${progress}`,
      },
    ],
  };
}

/** Rows of the desktop installer card. */
export function shellModel(s: ShellUpdate): ShellModel {
  const available = s.phase === "available";
  const pill = { tone: PILL_TONE[s.phase], text: pillText(s.phase) };
  return {
    pill,
    rows: [
      {
        id: "current",
        label: t("update.shell.current", "Installed app version"),
        value: s.current || t("update.unknown", "unknown"),
      },
      {
        id: "latest",
        label: t("update.shell.latest", "Latest app version"),
        value: available
          ? s.next
          : s.phase === "current"
            ? t("update.row.same", "Same as current")
            : DASH,
      },
      { id: "status", label: t("update.row.status", "Status"), value: pill.text },
    ],
  };
}

/** "Checks automatically at app start and every hour." with the real interval. */
export function scheduleText(): string {
  const hours = Math.round(CHECK_EVERY_MS / 3_600_000);
  return hours === 1
    ? t("update.schedule.hourly", "Checks automatically at app start and every hour.")
    : t("update.schedule.hours", "Checks automatically at app start and every {n} hours.", {
        n: hours,
      });
}
