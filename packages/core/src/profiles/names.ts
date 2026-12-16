// Every origin-shared store name that belongs to one profile (docs/STORAGE.md §7). The default profile keeps the names
// the app always used (no copy, no rename, existing data stays where it is); other profiles get `p-<ID>` / `p:<ID>:`
// markers. All names stay `postapad`-prefixed. Pure and DOM-free; apps/web asks for these names and never spells them.

import { DEFAULT_PROFILE_ID, normalizeProfileId } from "./ids";

/** BroadcastChannel that announces changes of the database `dbName` (one channel per database, never shared). */
export const storageChannelName = (dbName: string): string => `postapad:storage:${dbName}`;

/** Device-wide IndexedDB database of the remembered AI keys and this device's sharing keys, all sealed (shared by every profile). */
export const DEVICE_SECRETS_DB = "postapad-secrets";

/** Device-wide IndexedDB database of the paired devices and this device's name (never exported or synced). */
export const DEVICE_PAIRS_DB = "postapad-devices";

export interface ProfileStoreNames {
  profileId: string;
  /** IndexedDB database (OPFS attachment folder name follows it). */
  db: string;
  /** IndexedDB database holding the wrapped git-sync token and its non-extractable key (never exported). */
  gitSecretsDb: string;
  /** BroadcastChannel telling the profile's windows that the git token was saved or removed in one of them. */
  gitTokenChannel: string;
  /** BroadcastChannel announcing storage changes of that database. */
  storageChannel: string;
  /** Web Lock held by the one tab that may write the vault. */
  vaultLock: string;
  /** BroadcastChannel shared by the main window and note windows. */
  windowsChannel: string;
  /** Session key: Settings reopens after the next load (a reload started from Settings). */
  reopenSettings: string;
  /** Web Lock held by the window editing one note. */
  noteLockPrefix: string;
  noteLock: (noteId: string) => string;
  /** Web Lock each page holds while it lives (its id names its entries in the localStorage mirrors). */
  writerLockPrefix: string;
  /** `window.open` target name of one note window. */
  noteWindowName: (noteId: string) => string;
  /** Web Lock held by the AI panel's own window while it lives. */
  aiPanelLock: string;
  /** `window.open` target name of the AI panel's own window. */
  aiPanelWindowName: string;
  /** Web Lock held by the own window of one pane (not the AI panel) while it lives. */
  paneLock: (paneId: string) => string;
  /** `window.open` target name of the own window of one pane. */
  paneWindowName: (paneId: string) => string;
  /** localStorage key prefix of the remembered bounds of pane windows (followed by the pane id). */
  paneWindowKeyPrefix: string;
  /** IndexedDB database holding the AI chats of this profile (device only, never exported or synced). */
  aiChatsDb: string;
  /** IndexedDB database holding the Dreaming proposals of this profile (device only, never exported or synced). */
  aiDreamDb: string;
  /** BroadcastChannel announcing changes of the chats database. */
  aiChatsChannel: string;
  /** IndexedDB database holding installed plugin code, grants and plugin data (device only, never exported or synced). */
  pluginsDb: string;
  /** localStorage key: the network origins granted to enabled plugins, read by the connect lock at startup. */
  pluginNetOrigins: string;
  /** Web Lock held by the tab that runs one chat's request. */
  aiChatLock: (chatId: string) => string;
  /** localStorage keys. */
  pendingPrefix: string;
  pendingLabels: string;
  pendingLabelsUnmerged: string;
  boardLayout: string;
  boardOpen: string;
  viewsHideResolved: string;
  /** Plugin views whose top-bar button the user hid (a JSON list of view ids). */
  pluginToolbarOff: string;
  /** Device-local reminder state: when reminders were last checked and which were shown. */
  remindersState: string;
  /** Web Lock held by the one window that schedules reminders. */
  remindersLock: string;
  /** Notification tag of the reminders of this profile (a newer reminder replaces an older one of the same profile). */
  remindersTag: string;
  viewsResolvedOrder: string;
  groupExpanded: string;
  /** Sidebar "flat list" view choice. */
  sidebarFlat: string;
  windowKeyPrefix: string;
  blobSweep: string;
  /** Which notes the automatic title mode already asked about (device memory: note ids and numbers only). */
  aiTitleAsked: string;
  /** Prefix of the per-window records of a new, untouched note (followed by the window's writer id); device memory. */
  newNotePrefix: string;
  /** Content settings of this profile (the default profile keeps them inside the shared settings key). */
  settings: string;
  /** localStorage flag: this profile has a git backup, so the page may contact the GitHub API (read once at startup). */
  gitBackupFlag: string;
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
  const chatsDb = isDefault ? "postapad-ai-chats" : `postapad-p-${id}-ai-chats`;
  const dreamDb = isDefault ? "postapad-ai-dream" : `postapad-p-${id}-ai-dream`;
  return {
    profileId: id,
    db: dbName,
    gitSecretsDb: isDefault ? "postapad-git-secrets" : `postapad-p-${id}-git-secrets`,
    gitTokenChannel: `${ls}git-token`,
    storageChannel: storageChannelName(dbName),
    vaultLock: `${ls}vault`,
    windowsChannel: `${ls}windows`,
    reopenSettings: `${ls}reopen-settings`,
    noteLockPrefix: `${ls}note-`,
    noteLock: (n) => `${ls}note-${n.toUpperCase()}`,
    writerLockPrefix: `${ls}writer-`,
    noteWindowName: (n) =>
      isDefault ? `postapad-note-${n.toUpperCase()}` : `postapad-note-${id}-${n.toUpperCase()}`,
    aiPanelLock: `${ls}ai-panel`,
    aiPanelWindowName: isDefault ? "postapad-ai-panel" : `postapad-ai-panel-${id}`,
    paneLock: (p) => `${ls}pane-${p}`,
    paneWindowName: (p) => (isDefault ? `postapad-pane-${p}` : `postapad-pane-${id}-${p}`),
    paneWindowKeyPrefix: `${ls}pane-window:`,
    aiChatsDb: chatsDb,
    aiDreamDb: dreamDb,
    aiChatsChannel: storageChannelName(chatsDb),
    pluginsDb: isDefault ? "postapad-plugins" : `postapad-p-${id}-plugins`,
    pluginNetOrigins: `${ls}plugin-net`,
    aiChatLock: (c) => `${ls}ai-chat:${c.toUpperCase()}`,
    pendingPrefix: `${ls}pending:`,
    pendingLabels: `${ls}pending-labels`,
    pendingLabelsUnmerged: `${ls}pending-labels-unmerged`,
    boardLayout: `${ls}board:layout`,
    boardOpen: `${ls}board:open`,
    viewsHideResolved: `${ls}views-hide-resolved`,
    pluginToolbarOff: `${ls}plugin-toolbar-off`,
    remindersState: `${ls}reminders`,
    remindersLock: `${ls}reminders`,
    remindersTag: isDefault ? "postapad-reminders" : `postapad-p-${id}-reminders`,
    viewsResolvedOrder: `${ls}views-resolved-order`,
    groupExpanded: `${ls}group-expanded`,
    sidebarFlat: `${ls}sidebar-flat`,
    windowKeyPrefix: `${ls}window:`,
    blobSweep: `${ls}blobSweep`,
    aiTitleAsked: `${ls}ai-title-asked`,
    newNotePrefix: `${ls}new-note-`,
    settings: isDefault ? "postapad:settings" : `${ls}settings`,
    gitBackupFlag: `${ls}git-backup`,
    lsPrefix: ls,
  };
}

/** Name of a non-default profile's notes database; group 1 is the profile id. Used to rediscover profiles. */
export const PROFILE_DB_PATTERN = /^postapad-p-([0-9A-HJKMNP-TV-Z]{26})-notes$/;
