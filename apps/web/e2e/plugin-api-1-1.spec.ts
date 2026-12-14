// Plugin API 1.1 through the real runtime: a note written into a group the user confirms, idempotent retries, appends
// (one undo step in an open note) and the device-only store.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const PLUGIN = String.raw`
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  const keep = (key, value) => call("storage.set", { key, value });
  const code = (e) => (e && e.code) || "failed";
  const run = {
    async create() {
      const note = { title: "Inbox item", body: "---\nnot frontmatter\r\n한글 본문" };
      try {
        const first = await call("notes.create", { notes: [note], group: "Inbox E2E", createGroup: true, key: "c:1" });
        const again = await call("notes.create", { notes: [note], group: "Inbox E2E", createGroup: true, key: "c:1" });
        await keep("created", { ids: first.ids, group: first.group, repeated: again.repeated === true, sameIds: again.ids[0] === first.ids[0] });
      } catch (e) {
        await keep("created", { error: code(e) });
      }
    },
    async append() {
      const { ids } = await call("storage.get", { key: "created" }).then((r) => r.value);
      const a = await call("notes.append", { noteId: ids[0], text: "added 안녕\n---", key: "a:" + Date.now() });
      await keep("appended", a.status);
    },
    async appendTwice() {
      const { ids } = await call("storage.get", { key: "created" }).then((r) => r.value);
      const p = { noteId: ids[0], text: "once only", key: "a:fixed" };
      const first = await call("notes.append", p);
      const again = await call("notes.append", p);
      await keep("appendedTwice", { first: first.status, repeated: again.repeated === true });
    },
    async origin() {
      const out = {};
      const ask = async (name, origin) => {
        try { out[name] = (await call("net.requestOrigin", { slot: "host", origin })).origin; }
        catch (e) { out[name] = code(e); }
      };
      await ask("path", "https://inbox.example.com/api");
      await ask("insecure", "http://inbox.example.com");
      await ask("accepted", "https://inbox.example.com");
      out.current = (await call("net.userOrigin", { slot: "host" })).origin;
      await keep("origin", out);
    },
    async device() {
      try {
        await call("storage.set", { key: "token", value: "secret-1", scope: "device" });
        const dev = await call("storage.get", { key: "token", scope: "device" });
        const vault = await call("storage.get", { key: "token" });
        await keep("device", { device: dev.value, vault: vault.value });
      } catch (e) {
        await keep("device", { error: code(e), message: String(e && e.message) });
      }
    },
  };
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") {
      if (d.method === "ping") port.postMessage({ id: d.id, result: {} });
      else if (d.method === "command.run" && run[d.params.id]) {
        run[d.params.id]().then(
          () => port.postMessage({ id: d.id, result: {} }),
          () => port.postMessage({ id: d.id, error: { code: "failed" } }));
      } else port.postMessage({ id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  await call("plugin.hello", { api: "1.1" });
}
`;

interface Hook {
  install(
    source: string,
    o?: {
      command?: string | string[];
      permissions?: string[];
      api?: string;
      netUser?: { id: string; label: string }[];
    },
  ): Promise<string>;
  enable(id: string): Promise<string>;
  status(id: string): Promise<string>;
  data(id: string, key: string): Promise<unknown>;
  runCommand(id: string, local: string): Promise<void>;
  noteText(id: string): Promise<string>;
  openNote(id: string): Promise<void>;
}
type W = { __postapadPlugins: Hook };

async function start(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!(window as unknown as Partial<W>).__postapadPlugins);
  const id = await page.evaluate(
    (src) =>
      (window as unknown as W).__postapadPlugins.install(src, {
        api: "1.1",
        command: ["create", "append", "appendTwice", "device", "origin"],
        netUser: [{ id: "host", label: "Inbox host" }],
        permissions: ["notes.create", "notes.append", "net"],
      }),
    PLUGIN,
  );
  expect(await page.evaluate((i) => (window as unknown as W).__postapadPlugins.enable(i), id)).toBe(
    "ok",
  );
  await expect
    .poll(() => page.evaluate((i) => (window as unknown as W).__postapadPlugins.status(i), id))
    .toBe("active");
  return id;
}

const run = (page: Page, id: string, command: string) =>
  page.evaluate(
    ([i, c]) => (window as unknown as W).__postapadPlugins.runCommand(i!, c!),
    [id, command],
  );
const data = (page: Page, id: string, key: string) =>
  page.evaluate(([i, k]) => (window as unknown as W).__postapadPlugins.data(i!, k!), [id, key]);
const text = (page: Page, noteId: string) =>
  page.evaluate((n) => (window as unknown as W).__postapadPlugins.noteText(n), noteId);

test("a new group is made only after the app's dialog; the body is never read as frontmatter; a repeat writes nothing", async ({
  page,
}) => {
  const id = await start(page);
  const done = run(page, id, "create");
  const dialog = page.getByTestId("plugin-group-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Inbox E2E");
  await page.getByTestId("plugin-group-accept").click();
  await done;
  const created = (await data(page, id, "created")) as {
    ids: string[];
    group: string;
    repeated: boolean;
    sameIds: boolean;
  };
  expect(created).toMatchObject({ group: "Inbox E2E", repeated: true, sameIds: true });
  expect(created.ids).toHaveLength(1);
  const body = await text(page, created.ids[0]!);
  expect(body.endsWith("---\nnot frontmatter\r\n한글 본문")).toBe(true);
  expect(body.startsWith("---\n")).toBe(true);
});

test("declining the dialog answers declined and creates nothing", async ({ page }) => {
  const id = await start(page);
  const done = run(page, id, "create");
  await expect(page.getByTestId("plugin-group-dialog")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await done;
  expect(await data(page, id, "created")).toEqual({ error: "declined" });
});

test("an append adds one block at the end and a repeated key adds nothing", async ({ page }) => {
  const id = await start(page);
  const created = run(page, id, "create");
  await page.getByTestId("plugin-group-accept").click();
  await created;
  const { ids } = (await data(page, id, "created")) as { ids: string[] };
  const before = await text(page, ids[0]!);
  await run(page, id, "appendTwice");
  expect(await data(page, id, "appendedTwice")).toEqual({ first: "ok", repeated: true });
  const after = await text(page, ids[0]!);
  expect(after.length).toBeGreaterThan(before.length);
  expect(after.match(/once only/g)).toHaveLength(1);
  expect(after.endsWith("한글 본문\n\nonce only\n")).toBe(true);
});

test("an append to the open note is one undo step", async ({ page }) => {
  const id = await start(page);
  const created = run(page, id, "create");
  await page.getByTestId("plugin-group-accept").click();
  await created;
  const { ids } = (await data(page, id, "created")) as { ids: string[] };
  await page.evaluate((n) => (window as unknown as W).__postapadPlugins.openNote(n), ids[0]!);
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  const before = await text(page, ids[0]!);
  await run(page, id, "append");
  await expect.poll(() => text(page, ids[0]!)).toContain("added 안녕");
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.press("Control+z");
  await expect.poll(() => text(page, ids[0]!)).not.toContain("added 안녕");
  // Every save keeps the `updated` key current; nothing else may differ from before the append.
  const noUpdated = (x: string): string => x.replace(/^updated: .*$/m, "");
  expect(noUpdated(await text(page, ids[0]!))).toBe(noUpdated(before));
});

test("the device store keeps a value apart from the vault store", async ({ page }) => {
  const id = await start(page);
  await run(page, id, "device");
  expect(await data(page, id, "device")).toEqual({ device: "secret-1", vault: null });
  // Not in the plugin's plain data.
  const plain = await page.evaluate(
    async (i) => JSON.stringify(await (window as unknown as W).__postapadPlugins.data(i, "token")),
    id,
  );
  expect(plain).toBe("null");
});

test("a server the user chooses: refused shapes, the app's dialog, and the origin is kept", async ({
  page,
}) => {
  const id = await start(page);
  const done = run(page, id, "origin");
  const dialog = page.getByTestId("plugin-origin-dialog");
  await expect(dialog).toBeVisible();
  // Only the accepted shape reaches the dialog, with the exact origin.
  await expect(page.getByTestId("plugin-origin-value")).toHaveText("https://inbox.example.com");
  await expect(dialog).toContainText("Inbox host");
  await page.getByTestId("plugin-origin-accept").click();
  await done;
  expect(await data(page, id, "origin")).toEqual({
    path: "invalid",
    insecure: "invalid",
    accepted: "https://inbox.example.com",
    current: "https://inbox.example.com",
  });
});

test("declining the server dialog stores nothing", async ({ page }) => {
  const id = await start(page);
  const done = run(page, id, "origin");
  await expect(page.getByTestId("plugin-origin-dialog")).toBeVisible();
  await page.getByTestId("plugin-origin-decline").click();
  await done;
  expect(await data(page, id, "origin")).toEqual({
    path: "invalid",
    insecure: "invalid",
    accepted: "declined",
    current: null,
  });
});
