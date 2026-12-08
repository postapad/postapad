import type { Page } from "@playwright/test";
import { expect, originStores, outsideDemo, test } from "./fixtures";

// The demo build (dist-demo, base /demo/), served by vite preview. Every test also fails on a CSP violation, a console
// error or a page error (fixtures).

const LANGS = ["en", "ko"] as const;
type Lang = (typeof LANGS)[number];

const WORDS = {
  en: { welcome: "Welcome to Postapad", plan: "Project plan", notes: "Meeting notes" },
  ko: { welcome: "Postapad에 오신 것을 환영합니다", plan: "프로젝트 계획", notes: "회의록" },
} as const;

const url = (scene: string, lang: Lang, extra = ""): string =>
  `/demo/?scene=${scene}&lang=${lang}&theme=light${extra}`;

/** One assertion per scene: the state it promises is on screen. */
const SCENE_CHECKS: Record<string, (page: Page, lang: Lang) => Promise<void>> = {
  empty: async (page) => {
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await expect(page.getByTestId("note-row")).toHaveCount(0);
  },
  editor: async (page, lang) => {
    await expect(page.locator('[data-testid="editor-pane"] .cm-content')).toContainText(
      WORDS[lang].welcome,
    );
    await expect(page.getByTestId("note-row")).toHaveCount(8);
  },
  palette: async (page) => {
    await expect(page.getByTestId("command-palette").getByRole("combobox")).toBeFocused();
  },
  panels: async (page) => {
    await expect(page.getByTestId("backlinks-panel")).toBeVisible();
    await expect(page.getByTestId("outline-panel")).toBeVisible();
    await expect(page.getByTestId("properties-panel")).toBeVisible();
  },
  board: async (page) => {
    await expect(page.getByTestId("board-card")).toHaveCount(6);
  },
  dates: async (page) => {
    await expect(page.getByTestId("date-picker")).toBeVisible();
  },
  labels: async (page) => {
    await expect(page.getByTestId("labels-dialog")).toBeVisible();
    await expect(page.getByTestId("label-name")).toHaveCount(4);
  },
  search: async (page) => {
    await expect(page.getByTestId("search-help-toggle")).toHaveAttribute("aria-expanded", "true");
  },
  settings: async (page) => {
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-style", "classic");
  },
  dashboard: async (page) => {
    await expect(page.getByTestId("dashboard")).toBeVisible();
  },
};

for (const lang of LANGS) {
  for (const [scene, check] of Object.entries(SCENE_CHECKS)) {
    // The phone fallback runs a scene at the top level on iOS, so one scene of each kind also runs on WebKit.
    const webkit = lang === "en" && (scene === "editor" || scene === "board") ? " @webkit" : "";
    test(`scene ${scene} (${lang}) shows its state and stays inside /demo/${webkit}`, async ({
      page,
      problems,
      baseURL,
    }) => {
      await page.goto(url(scene, lang));
      await check(page, lang);
      await expect(page.locator(".demo-bar")).toBeVisible(); // top level: the bar says what this is
      expect(outsideDemo(problems, baseURL!)).toEqual([]);
      // No service worker, manifest or release file is asked for or served.
      expect(problems.requests.filter((u) => /sw\.js|manifest|release\.json/.test(u))).toEqual([]);
    });
  }
}

test("the Korean scene shows Korean notes and Korean words in the app", async ({ page }) => {
  await page.goto(url("editor", "ko"));
  await expect(page.getByTestId("note-row").filter({ hasText: WORDS.ko.plan })).toBeVisible();
  await expect(page.locator(".demo-bar")).toContainText("저장되지 않습니다");
});

test("unknown parameters fall back to the defaults and are never echoed", async ({ page }) => {
  await page.goto("/demo/?scene=<img src=x onerror=alert(1)>&lang=xx&theme=pink&style=zz");
  await expect(page.locator('[data-testid="editor-pane"] .cm-content')).toContainText(
    WORDS.en.welcome,
  );
  await expect(page.locator("html")).toHaveAttribute("data-style", "cubical");
  expect(await page.content()).not.toContain("onerror=alert");
});

test("nothing is kept: edits, new notes and moved cards are gone after a reload, and the origin holds nothing @webkit", async ({
  page,
  baseURL,
}) => {
  await page.goto(url("editor", "en"));
  const editor = page.locator('[data-testid="editor-pane"] .cm-content');
  await expect(editor).toContainText(WORDS.en.welcome);
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("scribble that must vanish");
  await expect(editor).toContainText("scribble that must vanish");
  await page.getByTestId("menu-file").click();
  await page.getByTestId("cmd-file.newNote").click();
  await expect(page.getByTestId("note-row")).toHaveCount(9);
  // Move a board card.
  await page.getByTestId("board-toggle").click();
  const card = page.getByTestId("board-card").first();
  const before = await card.boundingBox();
  await page.mouse.move(before!.x + 40, before!.y + 20);
  await page.mouse.down();
  await page.mouse.move(before!.x + 160, before!.y + 120, { steps: 6 });
  await page.mouse.up();
  const moved = await card.boundingBox();
  expect(moved!.x).not.toBe(before!.x);

  await page.reload();
  await expect(page.getByTestId("note-row")).toHaveCount(8);
  await expect(page.locator('[data-testid="editor-pane"] .cm-content')).not.toContainText(
    "scribble",
  );
  await page.getByTestId("board-toggle").click();
  const again = await page.getByTestId("board-card").first().boundingBox();
  // Back at the seeded place (not at the moved one); a pixel or two of settling is not a difference.
  expect(Math.abs(again!.x - before!.x)).toBeLessThan(8);
  expect(Math.abs(again!.y - before!.y)).toBeLessThan(8);
  expect(Math.abs(again!.x - moved!.x)).toBeGreaterThan(50);

  expect(await originStores(page, baseURL!)).toEqual({
    databases: [],
    localStorage: [],
    sessionStorage: [],
    workers: 0,
    caches: [],
    opfs: [],
  });
});

test("nothing that needs the network, another window or a download is reachable", async ({
  page,
}) => {
  await page.goto(url("editor", "en"));
  await expect(page.getByTestId("note-row")).toHaveCount(8);
  const ids = new Set<string>();
  const collect = async (): Promise<void> => {
    for (const item of await page.locator('[data-testid^="cmd-"]').all())
      ids.add((await item.getAttribute("data-testid"))!.slice(4));
  };
  for (const menu of await page.locator('[data-testid^="menu-"]:visible').all()) {
    await menu.click();
    await collect();
    // A submenu (Import from, Export to) shows its commands only when expanded.
    for (const sub of await page.locator('[data-testid^="submenu-"]').all()) {
      await sub.click();
      await collect();
    }
    await page.keyboard.press("Escape");
  }
  expect(ids.size).toBeGreaterThan(10);
  // Downloads, other windows and websites, the relay or the camera (device sharing, live co-editing), reloads.
  const leaks = (id: string): boolean =>
    /^(ai|git|profile|window|share|collab|plugins)\./.test(id) ||
    id.startsWith("file.export") ||
    /window/i.test(id) ||
    ["help.checkUpdates", "app.reload", "file.open.flagmark", "file.save", "file.print"].includes(
      id,
    );
  expect([...ids].filter(leaks)).toEqual([]);
  // The palette finds none of them either, by command or by name.
  await page.keyboard.press("Control+k");
  const input = page.getByTestId("command-palette").getByRole("combobox");
  for (const q of ["export", "print", "update", "profile", "window", "git", "share", "scan"]) {
    await input.fill(q);
    const rows = page.getByTestId("palette-item");
    const commands = await rows.evaluateAll((els) =>
      els.map((e) => e.getAttribute("data-command") ?? ""),
    );
    expect(commands.filter(leaks), q).toEqual([]);
    // An import names the kind of file it reads ("Notion export (.zip)…"), and it reads a local file only.
    const names = await rows.evaluateAll((els) =>
      els
        .filter((e) => !(e.getAttribute("data-command") ?? "").startsWith("file.import."))
        .map((e) => (e as HTMLElement).innerText),
    );
    expect(
      names.filter((r) => /export|print|update|profile|window|git|attach|share|\bAI\b/i.test(r)),
      q,
    ).toEqual([]);
  }
  await page.keyboard.press("Escape");
  // No profile chip, no AI or git sections in Settings.
  await expect(page.locator('[data-testid*="profile"]:visible')).toHaveCount(0);
  await page.getByTestId("menu-file").click();
  await page.getByTestId("cmd-app.settings").click();
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await expect(page.getByTestId("settings-ai")).toHaveCount(0);
  await expect(page.getByTestId("git-reload")).toHaveCount(0);
  await expect(
    page.getByTestId("settings-dialog").getByRole("heading", { name: /^(AI|Git backup|Profiles)/ }),
  ).toHaveCount(0);
});

test("the built files carry no service worker, manifest or release data", async ({
  request,
  page,
}) => {
  for (const f of ["sw.js", "manifest.webmanifest", "release.json"]) {
    const res = await request.get(`/demo/${f}`);
    // vite preview answers an unknown file with the app page, never with the file itself.
    expect((await res.text()).trimStart().startsWith("<!doctype html>"), f).toBe(true);
  }
  await page.goto(url("editor", "en"));
  expect(await page.locator('link[rel="manifest"]').count()).toBe(0);
  const csp = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .first()
    .getAttribute("content");
  expect(csp).toContain("connect-src 'self';");
  expect(csp).toContain("frame-src 'none'");
  expect(csp).toContain("worker-src 'none'");
});

// ---- framed ----

const HARNESS = (
  frames: string[],
): string => `<!doctype html><meta charset="utf-8"><title>harness</title>
<body>${frames
  .map(
    (src, i) =>
      `<iframe id="f${i}" sandbox="allow-scripts allow-same-origin" src="${src}" style="width:900px;height:600px"></iframe>`,
  )
  .join("")}
<script>
  window.events = [];
  window.addEventListener("message", (e) => {
    if (e.origin === location.origin && e.data && e.data.type === "postapad-demo")
      window.events.push({ from: [...document.querySelectorAll("iframe")].findIndex((f) => f.contentWindow === e.source), data: e.data });
  });
</script>`;

const events = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { events: { from: number; data: Record<string, unknown> }[] }).events,
  );

test("two demos framed on one page both become editable, report ready, and follow the theme", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1800, height: 800 });
  await page.route("**/demo-harness.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: HARNESS([url("editor", "en"), url("editor", "ko", "&style=classic")]),
    }),
  );
  await page.goto("/demo-harness.html");
  await expect
    .poll(async () => (await events(page)).filter((e) => e.data.event === "ready").length)
    .toBe(2);
  const ready = (await events(page)).filter((e) => e.data.event === "ready");
  expect(ready.map((e) => e.data.scene)).toEqual(["editor", "editor"]);

  for (const [i, lang] of [
    [0, "en"],
    [1, "ko"],
  ] as const) {
    const frame = page.frameLocator(`#f${i}`);
    const editor = frame.locator('[data-testid="editor-pane"] .cm-content');
    await expect(editor).toContainText(WORDS[lang].welcome);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(frame.locator(".demo-bar")).toHaveCount(0); // framed: the site's caption says it
    await editor.click();
    await page.keyboard.type("x");
    await expect(editor).toContainText("x");
  }
  // Each frame keeps its own data: what one typed is not in the other.
  await expect(
    page.frameLocator("#f1").locator('[data-testid="editor-pane"] .cm-content'),
  ).not.toContainText("Welcome to Postapad");

  // A theme message flips the theme of that frame only.
  await page.evaluate((origin) => {
    (document.getElementById("f0") as HTMLIFrameElement).contentWindow!.postMessage(
      { type: "postapad-demo", event: "theme", theme: "dark" },
      origin,
    );
  }, baseURL!);
  await expect(page.frameLocator("#f0").locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.frameLocator("#f1").locator("html")).toHaveAttribute("data-theme", "light");

  // A malformed message is ignored: the next well-formed one still works, the bad one changed nothing.
  await page.evaluate((origin) => {
    const w = (document.getElementById("f0") as HTMLIFrameElement).contentWindow!;
    w.postMessage({ type: "postapad-demo", event: "theme", theme: "<b>x</b>" }, origin);
    w.postMessage({ type: "other", event: "theme", theme: "light" }, origin);
    w.postMessage("theme", origin);
  }, baseURL!);
  // A well-formed message sent after them is handled after them (messages arrive in order): once its effect shows,
  // the malformed ones have been handled too and changed nothing.
  await page.evaluate((origin) => {
    (document.getElementById("f0") as HTMLIFrameElement).contentWindow!.postMessage(
      { type: "postapad-demo", event: "theme", theme: "light" },
      origin,
    );
  }, baseURL!);
  await expect(page.frameLocator("#f0").locator("html")).toHaveAttribute("data-theme", "light");

  // Escape with nothing open reaches the page around; with a dialog open it does not.
  await page
    .frameLocator("#f0")
    .getByTestId("sidebar")
    .click({ position: { x: 5, y: 400 } });
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => (await events(page)).filter((e) => e.data.event === "escape").length)
    .toBe(1);
  await page.frameLocator("#f0").locator("body").press("Control+k");
  await expect(page.frameLocator("#f0").getByTestId("command-palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.frameLocator("#f0").getByTestId("command-palette")).toBeHidden();
  // Escape again with nothing open: messages arrive in order, so when this second one is in, an Escape that closed the
  // palette would be in the list before it.
  await page
    .frameLocator("#f0")
    .getByTestId("sidebar")
    .click({ position: { x: 5, y: 400 } });
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => (await events(page)).filter((e) => e.data.event === "escape").length)
    .toBeGreaterThanOrEqual(2);
  expect((await events(page)).filter((e) => e.data.event === "escape")).toHaveLength(2);
});

test("every scene reports ready in the narrow frame of an inline figure (700px)", async ({
  page,
}) => {
  const scenes = Object.keys(SCENE_CHECKS);
  const frames = scenes.map((sc) => `${url(sc, "en")}`);
  await page.route("**/demo-harness.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: HARNESS(frames).replace(/width:860px;height:700px/g, "width:700px;height:440px"),
    }),
  );
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto("/demo-harness.html");
  await expect
    .poll(async () => (await events(page)).filter((e) => e.data.event === "ready").length, {
      timeout: 60_000,
    })
    .toBe(scenes.length);
  const ready = (await events(page))
    .filter((e) => e.data.event === "ready")
    .map((e) => e.data.scene);
  expect([...ready].sort()).toEqual([...scenes].sort());
  const board = scenes.indexOf("board");
  await expect(page.frameLocator(`#f${board}`).getByTestId("board-card")).toHaveCount(6);
});

test("the board scene fits every sticker inside the frame of an inline figure", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.route("**/demo-harness.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: HARNESS([url("board", "en")]).replace(
        /width:900px;height:600px/,
        "width:700px;height:440px",
      ),
    }),
  );
  await page.goto("/demo-harness.html");
  await expect
    .poll(async () => (await events(page)).filter((e) => e.data.event === "ready").length)
    .toBe(1);
  const frame = page.frameLocator("#f0");
  await expect(frame.getByTestId("board-card")).toHaveCount(6);
  const canvas = (await frame.getByTestId("board-canvas").boundingBox())!;
  for (const card of await frame.getByTestId("board-card").all()) {
    const box = (await card.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(canvas.x);
    expect(box.y).toBeGreaterThanOrEqual(canvas.y);
    expect(box.x + box.width).toBeLessThanOrEqual(canvas.x + canvas.width);
    expect(box.y + box.height).toBeLessThanOrEqual(canvas.y + canvas.height);
  }
});

test("attachments work in the demo and are gone with the page", async ({
  page,
  baseURL,
  problems,
}) => {
  await page.goto(url("editor", "en"));
  const editor = page.locator('[data-testid="editor-pane"] .cm-content');
  await expect(editor).toContainText(WORDS.en.welcome);
  await editor.click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("attach-file").click();
  await (
    await chooser
  ).setFiles({
    name: "bytes.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.from([0, 1, 2, 3, 250, 251]),
  });
  await expect(editor).toContainText("![[bytes.bin]]");
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.attachments").click();
  await expect(
    page.getByTestId("attachment-row-name").filter({ hasText: "bytes.bin" }),
  ).toBeVisible();
  // The file stayed in the page: no request carried it anywhere, and the origin holds nothing.
  expect(outsideDemo(problems, baseURL!)).toEqual([]);
  expect(await originStores(page, baseURL!)).toEqual({
    databases: [],
    localStorage: [],
    sessionStorage: [],
    workers: 0,
    caches: [],
    opfs: [],
  });
  await page.goto(url("editor", "en"));
  await expect(editor).toContainText(WORDS.en.welcome);
  await expect(editor).not.toContainText("bytes.bin");
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.attachments").click();
  await expect(page.getByTestId("attachment-row")).toHaveCount(0);
});

test("a page on another origin that frames the demo hears nothing and cannot change it", async ({
  page,
  baseURL,
  problems,
}) => {
  // `localhost` and `127.0.0.1` are two origins: the harness is served from the first, the demo from the second.
  const demo = new URL(baseURL!);
  const outer = `http://localhost:${demo.port}`;
  await page.route(`${outer}/demo-harness.html`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: HARNESS([`${baseURL}${url("editor", "en")}`]).replace(
        "e.origin === location.origin &&",
        "",
      ),
    }),
  );
  await page.goto(`${outer}/demo-harness.html`);
  const frame = page.frameLocator("#f0");
  const editor = frame.locator('[data-testid="editor-pane"] .cm-content');
  await expect(editor).toContainText(WORDS.en.welcome);
  await expect(frame.locator("html")).toHaveAttribute("data-theme", "light");
  const framed = page.frames().find((f) => f.url().startsWith(`${baseURL}/demo/`))!;
  // A probe that listens after the demo's own listeners: when it has seen a message or a key, the demo has handled it.
  await framed.evaluate(() => {
    const w = window as unknown as { seen: string[] };
    w.seen = [];
    window.addEventListener("message", () => w.seen.push("message"));
    window.addEventListener("keydown", (e) => e.key === "Escape" && w.seen.push("escape"));
  });
  await page.evaluate((origin) => {
    const w = (document.getElementById("f0") as HTMLIFrameElement).contentWindow!;
    w.postMessage({ type: "postapad-demo", event: "theme", theme: "dark" }, origin);
  }, baseURL!);
  await expect
    .poll(() => framed.evaluate(() => (window as unknown as { seen: string[] }).seen))
    .toContain("message");
  await expect(frame.locator("html")).toHaveAttribute("data-theme", "light");
  // Escape with nothing open would reach a same-origin page around; this one hears nothing.
  await frame.getByTestId("sidebar").click({ position: { x: 5, y: 400 } });
  await page.keyboard.press("Escape");
  await expect
    .poll(() => framed.evaluate(() => (window as unknown as { seen: string[] }).seen))
    .toContain("escape");
  expect(await page.evaluate(() => (window as unknown as { events: unknown[] }).events)).toEqual(
    [],
  );
  // The demo's own files are all it asked for; the harness is the only thing that came from the other origin.
  expect(outsideDemo(problems, baseURL!).filter((u) => !u.startsWith(outer))).toEqual([]);
});
