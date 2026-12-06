// Which downloaded release may be offered: strictly newer than everything this install has run or embeds, and never
// a release that failed before. Pure. Same-version rebuilds are never offered; the floor never decreases.
import { parseSemver, compareSemver } from "../update/version";

export interface OfferContext {
  /** Highest version ever activated or embedded (`state.json` floor). */
  readonly floor: string;
  /** Version of the layer being served now. */
  readonly running: string;
  /** Version embedded in this installer. */
  readonly embedded: string;
  /** Release ids that failed (never offered again). */
  readonly failed: readonly string[];
}

export type OfferRefusal = "bad-version" | "failed" | "same" | "downgrade";

/** Null when `candidate` may be offered, else why not. */
export function offerRefusal(
  candidate: { readonly id: string; readonly version: string },
  ctx: OfferContext,
): OfferRefusal | null {
  const v = parseSemver(candidate.version);
  if (!v || v.pre.length > 0) return "bad-version";
  if (ctx.failed.includes(candidate.id)) return "failed";
  for (const other of [ctx.floor, ctx.running, ctx.embedded]) {
    const o = parseSemver(other);
    // An unreadable reference version refuses everything (fail closed).
    if (!o) return "downgrade";
    const d = compareSemver(v, o);
    if (d === 0) return "same";
    if (d < 0) return "downgrade";
  }
  return null;
}

export function isOffered(
  candidate: { readonly id: string; readonly version: string },
  ctx: OfferContext,
): boolean {
  return offerRefusal(candidate, ctx) === null;
}

/** The higher of two versions (an unreadable one loses). */
export function maxVersion(a: string, b: string): string {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x) return y ? b : a;
  if (!y) return a;
  return compareSemver(x, y) >= 0 ? a : b;
}
