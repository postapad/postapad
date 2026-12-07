// Pure helpers for the update dialog: version comparison and picking the release notes between two versions.
import { parsePackageList } from "./packages";

export interface ReleaseNote {
  version: string;
  date?: string;
  en: string;
  ko: string;
}

/** What the new release ships as release.json (read from the new worker's own cache, never from the network). */
export interface ReleaseInfo {
  version: string;
  notes: ReleaseNote[];
  /** Build commit (full hash), commit time (ISO 8601) and total size in bytes; absent in older releases. */
  commit?: string;
  built?: string;
  size?: number;
  /** npm packages the release ships ("name@version", sorted); absent in older releases or when the list is invalid. */
  packages?: string[];
}

/** Numeric parts of "1.2.3" (a pre-release suffix is ignored); null when the text is not a version. */
export function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when a < b, 0 when equal, positive when a > b; unparsable versions sort lowest. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

/** Notes of every version after `current` up to and including `next`, newest first. */
export function notesBetween(
  notes: readonly ReleaseNote[],
  current: string,
  next: string,
): ReleaseNote[] {
  return notes
    .filter((n) => compareVersions(n.version, current) > 0 && compareVersions(n.version, next) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** Validates the untrusted release.json (same origin, but still data): drops malformed entries. */
export function parseReleaseInfo(raw: unknown): ReleaseInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { version?: unknown; notes?: unknown };
  if (typeof r.version !== "string" || !parseVersion(r.version) || !Array.isArray(r.notes))
    return null;
  const notes: ReleaseNote[] = [];
  for (const n of r.notes as unknown[]) {
    const o = n as Partial<ReleaseNote> | null;
    if (o && typeof o.version === "string" && typeof o.en === "string" && typeof o.ko === "string")
      notes.push({
        version: o.version,
        date: typeof o.date === "string" ? o.date : undefined,
        en: o.en,
        ko: o.ko,
      });
  }
  const o = raw as { commit?: unknown; built?: unknown; size?: unknown; packages?: unknown };
  return {
    version: r.version,
    notes,
    commit: typeof o.commit === "string" ? o.commit : undefined,
    built: typeof o.built === "string" ? o.built : undefined,
    size: typeof o.size === "number" && Number.isFinite(o.size) && o.size >= 0 ? o.size : undefined,
    packages: parsePackageList(o.packages) ?? undefined,
  };
}
