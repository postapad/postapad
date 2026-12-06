// Semantic versions of the desktop app and of its release tags (`v<semver>`). Pure, unit-tested.

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Pre-release identifiers (`1.0.0-beta.2` → ["beta", "2"]); empty for a normal release. */
  readonly pre: readonly string[];
}

const NUM = "(0|[1-9]\\d{0,8})";
const IDENT = "[0-9A-Za-z-]+";
const SEMVER_RE = new RegExp(
  `^${NUM}\\.${NUM}\\.${NUM}(?:-(${IDENT}(?:\\.${IDENT})*))?(?:\\+${IDENT}(?:\\.${IDENT})*)?$`,
);
const MAX_LENGTH = 64;

export function parseSemver(value: unknown): SemVer | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) return null;
  const m = SEMVER_RE.exec(value);
  if (!m) return null;
  const pre = m[4] ? m[4].split(".") : [];
  // Numeric pre-release identifiers must not have leading zeros (semver 2.0.0, item 9).
  if (pre.some((p) => /^\d+$/.test(p) && p.length > 1 && p.startsWith("0"))) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre };
}

/** A release tag of the desktop app: `v` followed by a semantic version, nothing else. */
export function parseReleaseTag(tag: unknown): SemVer | null {
  if (typeof tag !== "string" || !tag.startsWith("v")) return null;
  return parseSemver(tag.slice(1));
}

export function formatSemver(v: SemVer): string {
  return `${v.major}.${v.minor}.${v.patch}${v.pre.length > 0 ? `-${v.pre.join(".")}` : ""}`;
}

function comparePre(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length; // a normal release is higher
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return Math.sign(d);
    } else if (xn !== yn) {
      return xn ? -1 : 1; // numeric identifiers sort before alphanumeric ones
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return Math.sign(a.length - b.length);
}

/** Semver precedence: negative when a < b, 0 when equal (build metadata ignored), positive when a > b. */
export function compareSemver(a: SemVer, b: SemVer): number {
  return (
    Math.sign(a.major - b.major) ||
    Math.sign(a.minor - b.minor) ||
    Math.sign(a.patch - b.patch) ||
    comparePre(a.pre, b.pre)
  );
}
