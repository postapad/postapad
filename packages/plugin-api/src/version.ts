// Plugin API version (docs/PLUGINS.md section 8). `major.minor`: minor bumps only add methods, fields,
// events and permissions; a major bump may remove or change them.

/** The API version this package describes and a host built from it speaks. */
export const PLUGIN_API = "1.0";

/** The only manifest format version defined so far. */
export const MANIFEST_VERSION = 1;

export interface ApiVersion {
  major: number;
  minor: number;
}

const API_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;

/** Parses `"major.minor"` (no leading zeros, each part at most 4 digits); null when malformed. */
export function parseApiVersion(value: unknown): ApiVersion | null {
  if (typeof value !== "string") return null;
  const m = API_RE.exec(value);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

export type ApiCompatibility =
  | { ok: true }
  | {
      ok: false;
      /** `host-too-old`: needs a newer Postapad; `host-too-new`: the plugin needs an update. */
      reason: "host-too-old" | "host-too-new" | "malformed";
    };

/**
 * Whether a host speaking `host` can run a plugin that declares `required` (manifest `api`):
 * same major and host minor >= required minor.
 */
export function checkApiCompatibility(
  required: unknown,
  host: string = PLUGIN_API,
): ApiCompatibility {
  const need = parseApiVersion(required);
  const have = parseApiVersion(host);
  if (!need || !have) return { ok: false, reason: "malformed" };
  if (need.major > have.major) return { ok: false, reason: "host-too-old" };
  if (need.major < have.major) return { ok: false, reason: "host-too-new" };
  if (need.minor > have.minor) return { ok: false, reason: "host-too-old" };
  return { ok: true };
}

/** Methods, events and permissions record the API version that introduced them (`"1.0"`, …). */
export function isAvailableIn(since: string, host: string = PLUGIN_API): boolean {
  return checkApiCompatibility(since, host).ok;
}
