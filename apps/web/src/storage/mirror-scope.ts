// The device-local mirrors of unsaved work (pending note text, pending labels) belong to one vault. The browser has
// one vault per profile, which the store names already separate. The desktop app has several vault folders but one
// localStorage, so its mirror keys carry the vault id: text typed in vault A is never recovered into vault B, and
// stays in the mirror for when A is opened again.

let scope = "";

/** Sets the vault the mirrors belong to (the desktop app, before any mirror is read or written); null clears it. */
export function setMirrorScope(vaultId: string | null): void {
  scope = vaultId === null ? "" : vaultId.replace(/[^A-Za-z0-9_-]/g, "_");
}

export const mirrorScope = (): string => scope;

/** A key prefix (ends with a separator) of the current vault's mirror. */
export const scopedPrefix = (prefix: string): string => (scope ? `${prefix}v-${scope}:` : prefix);

/** A single mirror key of the current vault. */
export const scopedKey = (key: string): string => (scope ? `${key}:v-${scope}` : key);
