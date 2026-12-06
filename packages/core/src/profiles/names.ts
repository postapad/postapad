// Every origin-shared store name that belongs to one profile (docs/STORAGE.md §7). The default profile keeps the names
// the app always used (no copy, no rename, existing data stays where it is); other profiles get `p-<ID>` / `p:<ID>:`
// markers. All names stay `postapad`-prefixed. Pure and DOM-free; apps/web asks for these names and never spells them.

import { DEFAULT_PROFILE_ID, normalizeProfileId } from "./ids";

/** BroadcastChannel that announces changes of the database `dbName` (one channel per database, never shared). */
export const storageChannelName = (dbName: string): string => `postapad:storage:${dbName}`;

export interface ProfileStoreNames {
  profileId: string;
  /** IndexedDB database (OPFS attachment folder name follows it). */
  db: string;
  /** BroadcastChannel announcing storage changes of that database. */
  storageChannel: string;
  /** Web Lock held by the one tab that may write the vault. */
  vaultLock: string;
  /** BroadcastChannel shared by the main window and note windows. */
  windowsChannel: string;
  /** Web Lock held by the window editing one note. */
  noteLockPrefix: string;
  noteLock: (noteId: string) => string;
  /** Web Lock each page holds while it lives (its id names its entries in the localStorage mirrors). */
  writerLockPrefix: string;
  /** `window.open` target name of one note window. */
  noteWindowName: (noteId: string) => string;
  /** localStorage keys. */
  pendingPrefix: string;
  pendingLabels: string;
  pendingLabelsUnmerged: string;
  boardLayout: string;
  boardOpen: string;
  viewsHideResolved: string;
  viewsResolvedOrder: string;
  groupExpanded: string;
  windowKeyPrefix: string;
  blobSweep: string;
  /** Content settings of this profile (the default profile keeps them inside the shared settings key). */
  settings: string;
  /** Every localStorage key of the profile starts with this (default: "postapad:", which is NOT exclusive). */
  lsPrefix: string;
}

/** Throws for a value that is not a profile id (callers validate user input first). */
export function profileStoreNames(profileId: string): ProfileStoreNames {
  const id = normalizeProfileId(profileId);
  if (id === null) throw new Error("Not a profile id");
  const isDefault = id === DEFAULT_PROFILE_ID;
  const ls = isDefault ? "postapad:" : `postapad:p:${id}:`;
  const dbName = isDefault ? "postapad-notes" : `postapad-p-${id}-notes`;
  return {
    profileId: id,
    db: dbName,
    storageChannel: storageChannelName(dbName),
    vaultLock: `${ls}vault`,
    windowsChannel: `${ls}windows`,
    noteLockPrefix: `${ls}note-`,
    noteLock: (n) => `${ls}note-${n.toUpperCase()}`,
    writerLockPrefix: `${ls}writer-`,
    noteWindowName: (n) =>
      isDefault ? `postapad-note-${n.toUpperCase()}` : `postapad-note-${id}-${n.toUpperCase()}`,
    pendingPrefix: `${ls}pending:`,
    pendingLabels: `${ls}pending-labels`,
    pendingLabelsUnmerged: `${ls}pending-labels-unmerged`,
    boardLayout: `${ls}board:layout`,
    boardOpen: `${ls}board:open`,
    viewsHideResolved: `${ls}views-hide-resolved`,
    viewsResolvedOrder: `${ls}views-resolved-order`,
    groupExpanded: `${ls}group-expanded`,
    windowKeyPrefix: `${ls}window:`,
    blobSweep: `${ls}blobSweep`,
    settings: isDefault ? "postapad:settings" : `${ls}settings`,
    lsPrefix: ls,
  };
}

/** Name of a non-default profile's notes database; group 1 is the profile id. Used to rediscover profiles. */
export const PROFILE_DB_PATTERN = /^postapad-p-([0-9A-HJKMNP-TV-Z]{26})-notes$/;
