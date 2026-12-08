export interface LockEntry {
  id: string;
  version: string;
  sha256: string;
  source: string;
}
export interface Lock {
  schema: 1;
  plugins: LockEntry[];
}
export const FIRST_PARTY_IDS: string[];
export function sha256Hex(bytes: Uint8Array): string;
export function parseLock(text: string): Lock;
export function verifyLock(lock: Lock, read: (source: string) => Uint8Array | null): string[];
export function computeLock(
  ids: string[],
  names: string[],
  read: (name: string) => Uint8Array,
): Lock;
export function trustedKeyIds(tsSource: string): string[];
