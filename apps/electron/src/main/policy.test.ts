import { describe, expect, it } from "vitest";
import {
  decideWindowOpen,
  isDownloadAllowed,
  isFrameNavigationAllowed,
  isNavigationAllowed,
  isPermissionAllowed,
  bootDecision,
  isTrustedSender,
  requestFrameOf,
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
    expect(decideWindowOpen("app://postapad/?view=debug")).toEqual({
      action: "allow-app-window",
      kind: "debug",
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
  it("subframes load only a plugin frame's srcdoc document or the embed origins", () => {
    expect(isFrameNavigationAllowed("about:srcdoc")).toBe(true);
    // No app page in a frame: a plugin that navigates its own frame cannot load the app next to itself.
    for (const u of [
      "app://postapad/",
      "app://postapad/index.html",
      "app://postapad/?view=note",
      "about:blank",
      "about:srcdoc#x",
      "ABOUT:SRCDOC",
      "data:text/html,x",
      "blob:app://postapad/1",
      "javascript:alert(1)",
      "file:///C:/x.html",
    ])
      expect(isFrameNavigationAllowed(u), u).toBe(false);
    expect(isFrameNavigationAllowed("https://www.youtube-nocookie.com/embed/x")).toBe(true);
    expect(isFrameNavigationAllowed("https://player.vimeo.com/video/1")).toBe(true);
    expect(isFrameNavigationAllowed("https://evil.example/")).toBe(false);
    // The net frame: only when a main window's top app page starts it.
    const NETF = "app://postapad/plugin-net.html";
    const top = { url: "app://postapad/", top: true };
    expect(isFrameNavigationAllowed(NETF, top, true)).toBe(true);
    expect(isFrameNavigationAllowed(NETF, top, false)).toBe(false); // another window
    expect(isFrameNavigationAllowed(NETF)).toBe(false);
    expect(isFrameNavigationAllowed(NETF, null, true)).toBe(false);
    expect(isFrameNavigationAllowed(NETF, { url: "about:srcdoc", top: false }, true)).toBe(false); // a plugin frame
    expect(isFrameNavigationAllowed(NETF, { url: NETF, top: false }, true)).toBe(false);
    expect(isFrameNavigationAllowed(NETF, { url: "https://evil.example/", top: true }, true)).toBe(
      false,
    );
    expect(isFrameNavigationAllowed(`${NETF}?x=1`, top, true)).toBe(false);
    expect(isFrameNavigationAllowed("app://postapad/index.html", top, true)).toBe(false);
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
    for (const p of ["geolocation", "notifications", "clipboard-read", "midi", "openExternal"]) {
      expect(isPermissionAllowed(p, "app://postapad/"), p).toBe(false);
    }
  });
  it("allows the camera (video only) for the app origin and nothing else under media", () => {
    expect(isPermissionAllowed("media", "app://postapad/", ["video"])).toBe(true);
    expect(isPermissionAllowed("media", "app://postapad", ["video"])).toBe(true);
    expect(isPermissionAllowed("media", "app://postapad/", ["audio"])).toBe(false);
    expect(isPermissionAllowed("media", "app://postapad/", ["video", "audio"])).toBe(false);
    expect(isPermissionAllowed("media", "app://postapad/", ["unknown"])).toBe(false);
    expect(isPermissionAllowed("media", "app://postapad/", [])).toBe(false);
    expect(isPermissionAllowed("media", "app://postapad/")).toBe(false);
    expect(isPermissionAllowed("media", "https://player.vimeo.com/", ["video"])).toBe(false);
    expect(isPermissionAllowed("media", "https://example.com/", ["video"])).toBe(false);
    expect(isPermissionAllowed("display-capture", "app://postapad/", ["video"])).toBe(false);
  });
  describe("WebSockets in the network filter", () => {
    const appPage = { url: "app://postapad/", top: true };
    const ws = (url: string, frame?: { url: string; top: boolean } | null) =>
      shouldCancelRequest({ url, resourceType: "webSocket", referrer: "", frame });
    it("allows wss: and loopback ws: from the app page and its windows", () => {
      expect(ws("wss://relay.example.com/v1", appPage)).toBe(false);
      expect(
        ws("wss://relay.example.com/v1", { url: "app://postapad/?view=note#x", top: true }),
      ).toBe(false);
      expect(ws("ws://localhost:8787/", appPage)).toBe(false);
      expect(ws("ws://127.0.0.1:8787/", appPage)).toBe(false);
    });
    it("cancels ws: to hosts other than loopback, even from the app page", () => {
      expect(ws("ws://relay.example.com/", appPage)).toBe(true);
      expect(ws("ws://192.168.1.5:8787/", appPage)).toBe(true);
    });
    it("cancels WebSockets from an embed player frame", () => {
      const embed = { url: "https://www.youtube-nocookie.com/embed/abc", top: false };
      const vimeo = { url: "https://player.vimeo.com/video/1", top: false };
      expect(ws("wss://relay.example.com/v1", embed)).toBe(true);
      expect(ws("wss://relay.example.com/v1", vimeo)).toBe(true);
      expect(ws("ws://localhost:8787/", embed)).toBe(true);
      expect(ws("ws://127.0.0.1:8787/", vimeo)).toBe(true);
    });
    it("cancels WebSockets from a plugin's srcdoc frame", () => {
      const plugin = { url: "about:srcdoc", top: false };
      expect(ws("wss://relay.example.com/v1", plugin)).toBe(true);
      expect(ws("ws://localhost:8787/", plugin)).toBe(true);
    });
    it("cancels WebSockets when the frame is unknown or not an app document", () => {
      expect(ws("wss://relay.example.com/v1")).toBe(true);
      expect(ws("wss://relay.example.com/v1", null)).toBe(true);
      expect(ws("ws://localhost:8787/", null)).toBe(true);
      // An app page in a subframe, another app file, or another app-like origin.
      expect(ws("wss://relay.example.com/v1", { url: "app://postapad/", top: false })).toBe(true);
      expect(ws("wss://relay.example.com/v1", { url: "app://postapad/a.html", top: true })).toBe(
        true,
      );
      expect(ws("wss://relay.example.com/v1", { url: "app://evil/", top: true })).toBe(true);
      expect(ws("wss://relay.example.com/v1", { url: "about:blank", top: true })).toBe(true);
      expect(ws("wss://relay.example.com/v1", { url: "", top: true })).toBe(true);
      // The referrer is not trusted for this decision.
      expect(
        shouldCancelRequest({
          url: "wss://relay.example.com/v1",
          resourceType: "webSocket",
          referrer: "app://postapad/",
        }),
      ).toBe(true);
    });
    it("reads the requesting frame defensively", () => {
      expect(requestFrameOf({ url: "app://postapad/", parent: null })).toEqual(appPage);
      expect(requestFrameOf({ url: "about:srcdoc", parent: {} })).toEqual({
        url: "about:srcdoc",
        top: false,
      });
      expect(requestFrameOf({ url: "", parent: { url: "app://postapad/", parent: null } })).toEqual(
        {
          url: "",
          top: false,
          parentIsApp: true,
        },
      );
      expect(
        requestFrameOf({ url: "", parent: { url: "https://x.example/", parent: null } }),
      ).toEqual({
        url: "",
        top: false,
      });
      // Parents that must not count as the app page: a nested app page, a plugin frame, the net frame, another path.
      const noApp = { url: "", top: false };
      expect(
        requestFrameOf({
          url: "",
          parent: { url: "app://postapad/", parent: { url: "app://postapad/", parent: null } },
        }),
      ).toEqual(noApp);
      expect(
        requestFrameOf({
          url: "",
          parent: { url: "about:srcdoc", parent: { url: "app://postapad/", parent: null } },
        }),
      ).toEqual(noApp);
      expect(requestFrameOf({ url: "", parent: { url: "about:srcdoc", parent: null } })).toEqual(
        noApp,
      );
      expect(
        requestFrameOf({
          url: "",
          parent: { url: "app://postapad/plugin-net.html", parent: null },
        }),
      ).toEqual(noApp);
      expect(
        requestFrameOf({ url: "", parent: { url: "app://postapad/index.html", parent: null } }),
      ).toEqual(noApp);
      // A parent whose getters throw leaves the frame known (not null), without an app parent.
      const goneParent = {
        url: "",
        get parent(): unknown {
          return {
            get url(): string {
              throw new Error("Render frame was disposed");
            },
            parent: null,
          };
        },
      };
      expect(requestFrameOf(goneParent)).toEqual({ url: "", top: false });
      expect(requestFrameOf(null)).toBeNull();
      expect(requestFrameOf(undefined)).toBeNull();
      expect(requestFrameOf({})).toBeNull();
      const gone = {
        get url(): string {
          throw new Error("Render frame was disposed");
        },
      };
      expect(requestFrameOf(gone)).toBeNull();
    });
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
    // No app file is a frame's document.
    const frame = (url: string) => shouldCancelRequest({ ...base, url, resourceType: "subFrame" });
    expect(frame("app://postapad/")).toBe(true);
    expect(frame("app://postapad/index.html")).toBe(true);
    // ... but the net frame, and only from the app page, the frame itself or an unknown frame, never a plugin frame.
    const NETF = "app://postapad/plugin-net.html";
    const netFrame = (f: { url: string; top: boolean; parentIsApp?: boolean } | null) =>
      shouldCancelRequest({ ...base, url: NETF, resourceType: "subFrame", frame: f });
    expect(netFrame({ url: "app://postapad/", top: true })).toBe(false);
    expect(netFrame({ url: NETF, top: false })).toBe(false);
    expect(netFrame(null)).toBe(false);
    // The new frame while it is still its empty initial document, under the app page.
    expect(netFrame({ url: "", top: false, parentIsApp: true })).toBe(false);
    expect(netFrame({ url: "", top: false, parentIsApp: false })).toBe(true);
    expect(netFrame({ url: "", top: false })).toBe(true);
    expect(netFrame({ url: "about:srcdoc", top: false, parentIsApp: true })).toBe(true);
    expect(netFrame({ url: "about:srcdoc", top: false })).toBe(true);
    expect(netFrame({ url: "https://www.youtube-nocookie.com/embed/x", top: false })).toBe(true);
    expect(frame(`${NETF}?x=1`)).toBe(true);
    // Only the exact net frame URL passes, even from an empty frame under the app page.
    const fromEmpty = { url: "", top: false, parentIsApp: true };
    for (const url of ["app://postapad/", "app://postapad/index.html"]) {
      expect(
        shouldCancelRequest({ ...base, url, resourceType: "subFrame", frame: fromEmpty }),
      ).toBe(true);
    }
    // A plugin's net origin is not admitted here: only main's plugin filter (plugins.ts) lets those through.
    expect(shouldCancelRequest({ ...base, url: "https://a.example/x" })).toBe(true);
    expect(shouldCancelRequest({ ...base, url: "http://127.0.0.1:8080/x" })).toBe(true);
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
    expect(validateSaveFile({ ...ok, suggestedName: "a.zip.age", kind: "age" })).not.toBeNull();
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
  it("boot decision: the app page is served, the start-up screen is refused quietly, everything else is rejected", () => {
    const good = { senderUrl: "app://postapad/", isTopFrame: true, knownWindow: true, argCount: 0 };
    const start = { ...good, senderUrl: "data:text/html;charset=utf-8,%3C!doctype%20html%3E" };
    expect(bootDecision(good)).toBe("accept");
    expect(bootDecision({ ...good, senderUrl: "" })).toBe("accept");
    expect(bootDecision(start)).toBe("startup-page");
    expect(bootDecision({ ...start, isTopFrame: false })).toBe("reject");
    expect(bootDecision({ ...start, knownWindow: false })).toBe("reject");
    expect(bootDecision({ ...start, argCount: 1 })).toBe("reject");
    expect(bootDecision({ ...good, argCount: 1 })).toBe("reject");
    expect(bootDecision({ ...good, isTopFrame: false })).toBe("reject");
    expect(bootDecision({ ...good, knownWindow: false })).toBe("reject");
    expect(bootDecision({ ...good, senderUrl: "https://example.com/" })).toBe("reject");
    expect(bootDecision({ ...good, senderUrl: "data:text/html,x" })).toBe("reject");
  });
  it("sender check", () => {
    const good = { senderUrl: "app://postapad/", isTopFrame: true, knownWindow: true };
    expect(isTrustedSender(good)).toBe(true);
    expect(isTrustedSender({ ...good, senderUrl: "https://example.com/" })).toBe(false);
    expect(isTrustedSender({ ...good, isTopFrame: false })).toBe(false);
    expect(isTrustedSender({ ...good, knownWindow: false })).toBe(false);
  });
});
