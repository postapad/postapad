// Pure row model of the update dialog: what every row says in each state. The dialog always shows the same rows
// (up to date or not); only the values change, so this is the single place that decides them.
import { t } from "../i18n";
import {
  CHECK_EVERY_MS,
  type ReleaseMeta,
  type ShellUpdate,
  hasWebUpdate,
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

export interface WebModel {
  /** Line above the card; its tone colours it (green when up to date). */
  status: { tone: Tone; text: string };
  pill: { tone: Tone; text: string };
  rows: Row[];
  /** Fill of the progress bar in percent; null while the amount is not known. */
  percent: number | null;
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

/** Every row of the web-layer card for the given state. */
export function webModel(s: UpdateState): WebModel {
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
