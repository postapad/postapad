// The device-local mirrors of unsaved work (pending note text, pending labels) belong to one vault. The browser has
// one vault per profile, which the store names already separate. The desktop app has several vault folders but one
// localStorage, so its mirror keys carry the vault id: text typed in vault A is never recovered into vault B, and
// stays in the mirror for when A is opened again.

let scope = "";

/** Sets the vault the mirrors belong to (the desktop app, before any mirror is read or written); null clears it. */
export function setMirrorScope(vaultId: string | null): void {
  scope = vaultId === null ? "" : vaultId.replace(/[^A-Za-z0-9_-]/g, "_");
}

// A short stable hash, so two different addresses never share a scope after the readable part is flattened.
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}

/** The mirror scope of a vault on a Postapad server: pending text of another vault, or of local notes, never mixes in. */
export const remoteMirrorScope = (url: string, vault: string): string =>
  `remote-${shortHash(`${url}|${vault}`)}-${vault}`;

/** The mirror scope of a vault on a paired home computer. */
export const peerMirrorScope = (deviceId: string, vault: string): string =>
  `peer-${shortHash(`${deviceId}|${vault}`)}-${vault}`;

export const mirrorScope = (): string => scope;

/** A key prefix (ends with a separator) of the current vault's mirror. */
export const scopedPrefix = (prefix: string): string => (scope ? `${prefix}v-${scope}:` : prefix);

/** A single mirror key of the current vault. */
export const scopedKey = (key: string): string => (scope ? `${key}:v-${scope}` : key);
