// Pure formatting of the facts the About dialog shows (no DOM, no t()): easy to test.
import type { DesktopInfo } from "@postapad/core";
import { SOURCE_URL } from "./constants";

export interface BuildFacts {
  /** The release version from the index.html meta tag; "" in the dev server. */
  readonly version: string;
  /** ISO time from the meta tag; "" when unknown. */
  readonly built: string;
  /** Full commit sha from the meta tag; "" when unknown. */
  readonly commit: string;
}

export interface CommitLink {
  readonly short: string;
  readonly url: string;
}

const SHA = /^[0-9a-f]{7,64}$/i;

/** First 7 characters of a sha, or null when it is not one ("unknown", ""). */
export function shortCommit(sha: string): string | null {
  return SHA.test(sha) ? sha.slice(0, 7).toLowerCase() : null;
}

export function commitLink(sha: string): CommitLink | null {
  const short = shortCommit(sha);
  return short ? { short, url: `${SOURCE_URL}/commit/${sha.toLowerCase()}` } : null;
}

/** "2026-12-07T11:40:12+09:00" -> "2026-12-07 11:40 +09:00"; "" when it is not an ISO time. */
export function formatBuildTime(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(
    iso,
  );
  if (!m) return "";
  const zone = m[3] === undefined ? "" : m[3] === "Z" ? " UTC" : ` ${m[3]}`;
  return `${m[1]} ${m[2]}${zone}`;
}

/** The version to show: the release version, or "dev" for the dev server. */
export function displayVersion(version: string): string {
  return version === "" ? "dev" : version;
}

export interface DesktopFacts {
  readonly shell: string;
  readonly engine: string;
  readonly electron: string;
  readonly system: string;
}

/** Desktop-only rows from the shell's info(). The storage engine is "-" when no sidecar is running. */
export function desktopFacts(info: DesktopInfo): DesktopFacts {
  return {
    shell: info.shell,
    engine: info.sidecar ?? "-",
    electron: info.electron,
    system: `${info.os} / ${info.arch}`,
  };
}
