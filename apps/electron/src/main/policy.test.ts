import { describe, expect, it } from "vitest";
import {
  decideWindowOpen,
  isDownloadAllowed,
  isFrameNavigationAllowed,
  isNavigationAllowed,
  isPermissionAllowed,
  isTrustedSender,
  shouldCancelRequest,
  validateOpenExternal,
  validateRequestEnvelope,
  validateSaveFile,
  validateUlid,
  validateVaultId,
} from "./policy";

describe("decideWindowOpen", () => {
  it("allows the app's note and attachment windows", () => {
    expect(decideWindowOpen("app://postapad/?view=note&note=01ARZ3NDEKTSV4RRFFQ69G5FAV")).toEqual({
      action: "allow-app-window",
      kind: "note",
    });
    expect(decideWindowOpen("app://postapad/?view=attachment&note=X&name=a.png").action).toBe(
      "allow-app-window",
    );
  });
  it("allows the AI panel's own window", () => {
    expect(decideWindowOpen("app://postapad/?view=ai")).toEqual({
      action: "allow-app-window",
      kind: "ai",
    });
    expect(decideWindowOpen("app://postapad/?view=pane&pane=groups")).toEqual({
      action: "allow-app-window",
      kind: "pane",
    });
    expect(decideWindowOpen("app://evil/?view=ai").action).toBe("deny");
    expect(decideWindowOpen("app://postapad/x?view=ai").action).toBe("deny");
  });
  it("sends http, https and mailto to the browser", () => {
    expect(decideWindowOpen("https://example.com/x")).toEqual({
      action: "external",
      url: "https://example.com/x",
    });
    expect(decideWindowOpen("http://example.com").action).toBe("external");
    expect(decideWindowOpen("mailto:a@b.c").action).toBe("external");
  });
  it("denies everything else", () => {
    for (const u of [
      "file:///C:/Windows",
      "javascript:alert(1)",
      "data:text/html,x",
      "blob:app://postapad/1",
      "app://postapad/other",
      "app://postapad/?view=other",
      "app://postapad/",
      "app://evil/?view=note",
      "ms-settings:",
      "",
    ]) {
      expect(decideWindowOpen(u).action, u).toBe("deny");
    }
  });
});

describe("navigation", () => {
  it("top frame stays on the app origin", () => {
    expect(isNavigationAllowed("app://postapad/?view=note")).toBe(true);
    expect(isNavigationAllowed("https://example.com")).toBe(false);
    expect(isNavigationAllowed("file:///C:/")).toBe(false);
  });
  it("top frame loads only the app page, never another app file", () => {
    expect(isNavigationAllowed("app://postapad/")).toBe(true);
    expect(isNavigationAllowed("app://postapad/?profile=work#x")).toBe(true);
    for (const u of [
      "app://postapad/font-licenses.txt",
      "app://postapad/index.html",
      "app://postapad/assets/x.js",
      "app://postapad//",
      "app://other/",
    ])
      expect(isNavigationAllowed(u), u).toBe(false);
  });
  it("subframes may also load the embed origins", () => {
    expect(isFrameNavigationAllowed("https://www.youtube-nocookie.com/embed/x")).toBe(true);
    expect(isFrameNavigationAllowed("https://player.vimeo.com/video/1")).toBe(true);
    expect(isFrameNavigationAllowed("https://evil.example/")).toBe(false);
    expect(isFrameNavigationAllowed("http://player.vimeo.com/video/1")).toBe(false);
  });
});

describe("validateOpenExternal", () => {
  it("accepts web and mail links", () => {
    expect(validateOpenExternal("https://example.com")).toBe("https://example.com");
    expect(validateOpenExternal("mailto:a@b")).toBe("mailto:a@b");
  });
  it("rejects everything else", () => {
    for (const v of [
      "file:///C:/",
      "javascript:alert(1)",
      "https://user:pw@host/",
      "ms-settings:",
      `https://example.com/${"a".repeat(8192)}`,
      "",
      "not a url",
      42,
      null,
      {},
    ]) {
      expect(validateOpenExternal(v)).toBeNull();
    }
  });
});

describe("permissions and network", () => {
  it("allows clipboard write and fullscreen for the app only", () => {
    expect(isPermissionAllowed("clipboard-sanitized-write", "app://postapad/")).toBe(true);
    expect(isPermissionAllowed("fullscreen", "app://postapad/")).toBe(true);
    expect(isPermissionAllowed("fullscreen", "https://player.vimeo.com/")).toBe(true);
    expect(isPermissionAllowed("clipboard-sanitized-write", "https://player.vimeo.com/")).toBe(
      false,
    );
    for (const p of [
      "media",
      "geolocation",
      "notifications",
      "clipboard-read",
      "midi",
      "openExternal",
    ]) {
      expect(isPermissionAllowed(p, "app://postapad/"), p).toBe(false);
    }
  });
  it("cancels requests outside the allowed schemes and https main frames", () => {
    const base = { resourceType: "xhr", referrer: "app://postapad/" };
    expect(shouldCancelRequest({ ...base, url: "app://postapad/a.js" })).toBe(false);
    expect(shouldCancelRequest({ ...base, url: "blob:app://postapad/1" })).toBe(false);
    expect(shouldCancelRequest({ ...base, url: "data:text/plain,x" })).toBe(false);
    expect(shouldCancelRequest({ ...base, url: "http://example.com/" })).toBe(true);
    expect(shouldCancelRequest({ ...base, url: "ws://example.com/" })).toBe(true);
    expect(shouldCancelRequest({ ...base, url: "file:///C:/x" })).toBe(true);
    // A window's document is only the app page itself (pushState + reload cannot load another app file as a page).
    const doc = (url: string) => shouldCancelRequest({ ...base, url, resourceType: "mainFrame" });
    expect(doc("app://postapad/")).toBe(false);
    expect(doc("app://postapad/?view=note#x")).toBe(false);
    expect(doc("app://postapad/font-licenses.txt")).toBe(true);
    expect(doc("app://postapad/index.html")).toBe(true);
    expect(shouldCancelRequest({ ...base, url: "app://postapad/font-licenses.txt" })).toBe(false);
    expect(
      shouldCancelRequest({ ...base, url: "https://example.com/", resourceType: "mainFrame" }),
    ).toBe(true);
    expect(shouldCancelRequest({ ...base, url: "https://example.com/" })).toBe(true);
    expect(
      shouldCancelRequest({
        ...base,
        url: "https://player.vimeo.com/video/1",
        resourceType: "subFrame",
      }),
    ).toBe(false);
    expect(
      shouldCancelRequest({
        url: "https://f.vimeocdn.com/x",
        resourceType: "script",
        referrer: "https://player.vimeo.com/",
      }),
    ).toBe(false);
  });
  it("downloads: blob of the app or data URLs only", () => {
    expect(isDownloadAllowed("blob:app://postapad/abc")).toBe(true);
    expect(isDownloadAllowed("data:text/plain;base64,AA==", "app://postapad/")).toBe(true);
    expect(isDownloadAllowed("data:text/plain;base64,AA==")).toBe(false);
    expect(isDownloadAllowed("data:text/plain;base64,AA==", "https://example.com/")).toBe(false);
    expect(isDownloadAllowed("data:text/plain;base64,AA==", "app://evil/")).toBe(false);
    expect(isDownloadAllowed("https://example.com/x.zip")).toBe(false);
    expect(isDownloadAllowed("blob:https://example.com/abc")).toBe(false);
  });
});

describe("argument validation", () => {
  const ok = { suggestedName: "note.md", bytes: new Uint8Array(3), kind: "md" };
  it("saveFile", () => {
    expect(validateSaveFile(ok)).not.toBeNull();
    for (const name of [
      "",
      "a".repeat(201),
      ".",
      "..",
      "a/b",
      "a\\b",
      "a:b",
      "a*b",
      "a?b",
      'a"b',
      "a<b",
      "a|b",
      "a\u0000b",
      "a\nb",
    ]) {
      expect(validateSaveFile({ ...ok, suggestedName: name }), JSON.stringify(name)).toBeNull();
    }
    expect(validateSaveFile({ ...ok, kind: "exe" })).toBeNull();
    expect(validateSaveFile({ ...ok, suggestedName: "deck.tex", kind: "tex" })).not.toBeNull();
    expect(validateSaveFile({ ...ok, bytes: [1, 2] })).toBeNull();
    expect(validateSaveFile({ ...ok, extra: 1 })).toBeNull();
    expect(validateSaveFile(null)).toBeNull();
  });
  it("vault ids and note ids", () => {
    expect(validateVaultId("abc_DEF-123")).toBe("abc_DEF-123");
    for (const v of ["", "a".repeat(65), "a b", "a/b", "..", 1, undefined])
      expect(validateVaultId(v)).toBeNull();
    expect(validateUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV")).not.toBeNull();
    expect(validateUlid("01arz3ndektsv4rrffq69g5fav")).not.toBeNull();
    for (const v of ["01ARZ3NDEKTSV4RRFFQ69G5FA", "01ARZ3NDEKTSV4RRFFQ69G5FAI", "../x", 5]) {
      expect(validateUlid(v)).toBeNull();
    }
  });
  it("request envelope", () => {
    expect(validateRequestEnvelope({ id: 1, method: "get", params: {} })).not.toBeNull();
    for (const v of [
      { id: 0, method: "m", params: {} },
      { id: 1.5, method: "m", params: {} },
      { id: "1", method: "m", params: {} },
      { id: 1, method: "", params: {} },
      { id: 1, method: "m" },
      { id: 1, method: "m", params: {}, extra: true },
      null,
      "x",
    ]) {
      expect(validateRequestEnvelope(v)).toBeNull();
    }
  });
  it("sender check", () => {
    const good = { senderUrl: "app://postapad/", isTopFrame: true, knownWindow: true };
    expect(isTrustedSender(good)).toBe(true);
    expect(isTrustedSender({ ...good, senderUrl: "https://example.com/" })).toBe(false);
    expect(isTrustedSender({ ...good, isTopFrame: false })).toBe(false);
    expect(isTrustedSender({ ...good, knownWindow: false })).toBe(false);
  });
});
