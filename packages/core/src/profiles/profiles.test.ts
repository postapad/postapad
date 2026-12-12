import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROFILE_ID,
  PROFILE_DB_PATTERN,
  addProfile,
  beginPurge,
  cancelPurge,
  isPurging,
  purgedIds,
  type ProfileRegistry,
  checkProfileName,
  emptyRegistry,
  parseRegistry,
  profileStoreNames,
  rediscoverProfiles,
  removeProfile,
  renameProfile,
  restoreProfile,
  serializeRegistry,
  trashBlocker,
  trashProfile,
} from "../index";
import { ulid } from "../format/ulid";

const P = ulid();

describe("profile store names", () => {
  it("the default profile keeps every name the app used before profiles", () => {
    const n = profileStoreNames(DEFAULT_PROFILE_ID);
    expect(n.db).toBe("postapad-notes");
    expect(n.gitSecretsDb).toBe("postapad-git-secrets");
    expect(n.vaultLock).toBe("postapad:vault");
    expect(n.windowsChannel).toBe("postapad:windows");
    expect(n.noteLock("01abc")).toBe("postapad:note-01ABC");
    expect(n.noteWindowName("01abc")).toBe("postapad-note-01ABC");
    expect(n.aiPanelLock).toBe("postapad:ai-panel");
    expect(n.aiChatsDb).toBe("postapad-ai-chats");
    expect(n.aiDreamDb).toBe("postapad-ai-dream");
    expect(n.pluginsDb).toBe("postapad-plugins");
    expect(n.pluginNetOrigins).toBe("postapad:plugin-net");
    expect(n.aiChatsChannel).toBe("postapad:storage:postapad-ai-chats");
    expect(n.aiChatLock("abc")).toBe("postapad:ai-chat:ABC");
    expect(n.aiPanelWindowName).toBe("postapad-ai-panel");
    expect(n.paneLock("groups")).toBe("postapad:pane-groups");
    expect(n.paneWindowName("groups")).toBe("postapad-pane-groups");
    expect(n.paneWindowKeyPrefix).toBe("postapad:pane-window:");
    expect(n.pendingPrefix).toBe("postapad:pending:");
    expect(n.pendingLabels).toBe("postapad:pending-labels");
    expect(n.pendingLabelsUnmerged).toBe("postapad:pending-labels-unmerged");
    expect(n.boardLayout).toBe("postapad:board:layout");
    expect(n.boardOpen).toBe("postapad:board:open");
    expect(n.viewsHideResolved).toBe("postapad:views-hide-resolved");
    expect(n.viewsResolvedOrder).toBe("postapad:views-resolved-order");
    expect(n.groupExpanded).toBe("postapad:group-expanded");
    expect(n.sidebarFlat).toBe("postapad:sidebar-flat");
    expect(n.windowKeyPrefix).toBe("postapad:window:");
    expect(n.blobSweep).toBe("postapad:blobSweep");
    expect(n.newNotePrefix).toBe("postapad:new-note-");
    expect(n.settings).toBe("postapad:settings");
    expect(n.storageChannel).toBe("postapad:storage:postapad-notes");
  });
  it("another profile gets prefixed, distinct names", () => {
    const d = profileStoreNames(DEFAULT_PROFILE_ID);
    const n = profileStoreNames(P.toLowerCase());
    expect(n.profileId).toBe(P);
    expect(n.db).toBe(`postapad-p-${P}-notes`);
    expect(PROFILE_DB_PATTERN.exec(n.db)?.[1]).toBe(P);
    expect(n.vaultLock).toBe(`postapad:p:${P}:vault`);
    expect(n.noteWindowName("x")).toBe(`postapad-note-${P}-X`);
    expect(n.aiPanelLock).toBe(`postapad:p:${P}:ai-panel`);
    expect(n.aiChatsDb).toBe(`postapad-p-${P}-ai-chats`);
    expect(n.aiDreamDb).toBe(`postapad-p-${P}-ai-dream`);
    expect(n.pluginsDb).toBe(`postapad-p-${P}-plugins`);
    expect(n.pluginNetOrigins).toBe(`postapad:p:${P}:plugin-net`);
    expect(n.aiChatsChannel).toBe(`postapad:storage:postapad-p-${P}-ai-chats`);
    expect(n.aiChatLock("abc")).toBe(`postapad:p:${P}:ai-chat:ABC`);
    expect(n.aiPanelWindowName).toBe(`postapad-ai-panel-${P}`);
    expect(n.paneLock("groups")).toBe(`postapad:p:${P}:pane-groups`);
    expect(n.paneWindowName("groups")).toBe(`postapad-pane-${P}-groups`);
    const mine = Object.entries(n).filter(([, v]) => typeof v === "string") as [string, string][];
    for (const [k, v] of mine) {
      if (k === "profileId") continue;
      expect(v.startsWith("postapad")).toBe(true);
      expect(v).not.toBe((d as unknown as Record<string, string>)[k]);
    }
    expect(profileStoreNames(P).lsPrefix).toBe(`postapad:p:${P}:`);
  });
  it("rejects a non-profile id", () => {
    expect(() => profileStoreNames("../x")).toThrow();
  });
});

describe("profile registry", () => {
  it("empty or missing text gives the default profile only", () => {
    for (const t of [null, undefined, ""]) {
      const r = parseRegistry(t);
      expect(r.corrupt).toBe(false);
      expect(r.registry.profiles.map((p) => p.id)).toEqual([DEFAULT_PROFILE_ID]);
    }
  });
  it("corrupt text is reported and yields default-only", () => {
    for (const t of ["{oops", "[1]", '{"v":1}', "42"]) {
      const r = parseRegistry(t);
      expect(r.corrupt).toBe(true);
      expect(r.registry).toEqual(emptyRegistry());
    }
  });
  it("round-trips and keeps unknown fields", () => {
    const text = JSON.stringify({
      v: 1,
      last: P,
      future: { a: 1 },
      profiles: [
        { id: "default", name: null, color: "blue", createdAt: 0, trashedAt: null },
        { id: P, name: "Work", color: "green", createdAt: 5, trashedAt: null, vaultPath: "/x" },
      ],
    });
    const { registry, corrupt } = parseRegistry(text);
    expect(corrupt).toBe(false);
    expect(registry.last).toBe(P);
    expect(registry.future).toEqual({ a: 1 });
    expect(registry.profiles[1]!.vaultPath).toBe("/x");
    expect(parseRegistry(serializeRegistry(registry)).registry).toEqual(registry);
  });
  it("adds a missing default, drops bad and duplicate entries, never trashes default", () => {
    const text = JSON.stringify({
      v: 1,
      last: "nope",
      profiles: [
        { id: P, name: "A", color: "zzz", createdAt: "x", trashedAt: 9 },
        { id: P, name: "dup" },
        { id: "bad id" },
        7,
        { id: "default", trashedAt: 5 },
      ],
    });
    const { registry } = parseRegistry(text);
    expect(registry.profiles.map((p) => p.id)).toEqual([P, "default"]);
    expect(registry.profiles[0]).toMatchObject({ color: "blue", createdAt: 0, trashedAt: 9 });
    expect(registry.profiles[1]!.trashedAt).toBeNull();
    expect(registry.last).toBe("default");
  });
  it("name rules: trim, length, control chars, NFC and case clash among non-trashed", () => {
    let r = emptyRegistry();
    expect(checkProfileName(r, "  ")).toBe("empty");
    expect(checkProfileName(r, "a".repeat(41))).toBe("too-long");
    expect(checkProfileName(r, "a".repeat(40))).toBeNull();
    expect(checkProfileName(r, "a\nb")).toBe("control");
    r = addProfile(r, P, "  Café ", "green", 1);
    expect(r.profiles[1]!.name).toBe("Café");
    expect(checkProfileName(r, "café")).toBe("taken");
    expect(checkProfileName(r, "CAFÉ")).toBe("taken");
    expect(checkProfileName(r, "CAFÉ", P)).toBeNull();
    r = trashProfile(r, P, 2);
    expect(checkProfileName(r, "Café")).toBeNull();
  });
  it("rename, trash, restore", () => {
    let r = addProfile(emptyRegistry(), P, "Work", "green", 1);
    r = renameProfile(r, P, "Job", "rose");
    expect(r.profiles[1]).toMatchObject({ name: "Job", color: "rose" });
    r = { ...r, last: P };
    r = trashProfile(r, P, 7);
    expect(r.last).toBe("default");
    expect(r.profiles[1]!.trashedAt).toBe(7);
    expect(() => trashProfile(r, "default", 1)).toThrow();
    r = restoreProfile(r, P);
    expect(r.profiles[1]!.trashedAt).toBeNull();
  });
  it("removes only a trashed non-default profile", () => {
    let r = addProfile(emptyRegistry(), P, "Work", "green", 1);
    expect(() => removeProfile(r, P)).toThrow();
    expect(() => removeProfile(r, "default")).toThrow();
    r = trashProfile(r, P, 2);
    expect(removeProfile(r, P).profiles.map((p) => p.id)).toEqual(["default"]);
    expect(removeProfile(r, "01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(r);
  });
  it("trash blockers", () => {
    const r = addProfile(emptyRegistry(), P, "Work", "green", 1);
    expect(trashBlocker(r, "default", P, false)).toBe("default");
    expect(trashBlocker(r, P, P, false)).toBe("active");
    expect(trashBlocker(r, P, "default", true)).toBe("locked");
    expect(trashBlocker(r, P, "default", false)).toBeNull();
  });
  it("rediscovers profiles whose database exists without an entry", () => {
    const r = emptyRegistry();
    const out = rediscoverProfiles(
      r,
      ["postapad-notes", `postapad-p-${P}-notes`, "postapad-p-x-notes"],
      3,
    );
    expect(out.profiles.map((p) => p.id)).toEqual(["default", P]);
    expect(out.profiles[1]!.name).toBe("Recovered profile 1");
    expect(rediscoverProfiles(out, [`postapad-p-${P}-notes`], 4)).toBe(out);
  });
});

describe("purging", () => {
  const trashed = (): ProfileRegistry =>
    trashProfile(addProfile(emptyRegistry(), P, "Work", "green", 1), P, 2);
  it("marks only a trashed profile, blocks restore, and can be cancelled", () => {
    expect(() => beginPurge(addProfile(emptyRegistry(), P, "Work", "green", 1), P)).toThrow();
    const r = beginPurge(trashed(), P);
    expect(isPurging(r.profiles[1]!)).toBe(true);
    expect(beginPurge(r, P)).toBe(r);
    expect(() => restoreProfile(r, P)).toThrow(/being deleted/);
    expect(isPurging(cancelPurge(r, P).profiles[1]!)).toBe(false);
  });
  it("remembers a removed id so rediscovery skips it", () => {
    const r = removeProfile(beginPurge(trashed(), P), P);
    expect(purgedIds(r)).toEqual([P]);
    expect(rediscoverProfiles(r, [`postapad-p-${P}-notes`], 5)).toBe(r);
    expect(purgedIds(parseRegistry(serializeRegistry(r)).registry)).toEqual([P]);
  });
});
