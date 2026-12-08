// Connect to a vault on a real `postapad serve`, edit, lose the server (offline banner), bring it back (reconnect), and
// the viewer's read-only banner. Build the binary first: `cargo build -p postapad-cli --features server` (or set
// POSTAPAD_BIN). The page is served at http://localhost and the server listens on 127.0.0.1, so the connect lock needs
// the reload step, which the test goes through like a user.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const bin =
  process.env.POSTAPAD_BIN ||
  join(root, "target", "debug", process.platform === "win32" ? "postapad.exe" : "postapad");

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };

function run(args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    execFile(bin, args, { timeout: 30_000 }, (err, out, errOut) =>
      err ? rej(new Error(`postapad ${args.join(" ")}: ${errOut || err.message}`)) : res(out),
    );
  });
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => {
        res(port);
      });
    });
  });
}

interface Server {
  dir: string;
  port: number;
  child: ChildProcess;
}

function spawnServe(dir: string): Promise<ChildProcess> {
  const child = spawn(bin, ["serve", "--data", dir], { stdio: ["ignore", "ignore", "pipe"] });
  return new Promise((res, rej) => {
    let text = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (c: string) => {
      text += c;
      if (text.includes("postapad server listening")) res(child);
    });
    child.once("exit", (code) =>
      rej(new Error(`postapad serve exited with ${String(code)}: ${text}`)),
    );
    child.once("error", rej);
  });
}

async function startServer(): Promise<Server> {
  const dir = await mkdtemp(join(tmpdir(), "postapad-e2e-server-"));
  const port = await freePort();
  await run(["serve", "init", "--data", dir, "--bind", `127.0.0.1:${port}`]);
  return { dir, port, child: await spawnServe(dir) };
}

function killServer(s: Server): Promise<void> {
  if (s.child.exitCode !== null || s.child.signalCode !== null) return Promise.resolve();
  return new Promise((res) => {
    s.child.once("exit", () => {
      res();
    });
    s.child.kill();
  });
}

async function invite(s: Server, vault: string, role: string): Promise<string> {
  const out = await run(["serve", "invite", "--data", s.dir, "--vault", vault, "--role", role]);
  const m = /Invite code: (\S+)/.exec(out);
  if (!m) throw new Error("no invite code");
  return m[1]!;
}

async function serverFingerprint(s: Server): Promise<string> {
  const info = (await (await fetch(`http://127.0.0.1:${s.port}/v1/info`)).json()) as {
    fingerprint: string;
  };
  return info.fingerprint;
}

/** Add the server, reload, compare the fingerprint, join with the code, open the vault. */
async function connect(page: Page, s: Server, code: string, vault: string): Promise<void> {
  await page.goto("/");
  await page.getByTestId("profile-chip").click();
  await page.getByTestId("cmd-remote-connect").click();
  await page.getByTestId("connect-url").fill(`http://127.0.0.1:${s.port}`);
  await page.getByTestId("connect-next").click();
  await page.getByTestId("connect-reload-now").click();
  // The dialog comes back by itself after the reload, at the fingerprint step.
  await expect(page.getByTestId("connect-fingerprint")).toHaveText(await serverFingerprint(s));
  await page.getByTestId("connect-code").fill(code);
  await page.getByTestId("connect-name").fill("e2e laptop");
  await page.getByTestId("connect-confirmed").check();
  await page.getByTestId("connect-join").click();
  await expect(page.getByTestId("connect-done")).toBeVisible();
  await page.getByTestId(`connect-open-${vault}`).click();
  await expect(page.getByTestId("profile-chip-name")).toHaveText(vault);
}

test.skip(
  !existsSync(bin),
  `no server binary at ${bin} (cargo build -p postapad-cli --features server)`,
);

test("join, edit, lose the server, see the offline banner, reconnect", async ({
  page,
  allowProblems,
}) => {
  // Closing the server's socket makes the browser log connection errors; CSP violations must still be none.
  const problems = allowProblems();
  const s = await startServer();
  const vault = `e2e${String(process.pid)}`;
  try {
    await connect(page, s, await invite(s, vault, "owner"), vault);
    await expect(page.getByTestId("remote-offline")).toHaveCount(0);

    // Edit: a new note lands on the server.
    await page.getByTestId("new-note").click();
    await expect(page.getByTestId("note-row")).toHaveCount(1);
    const id = (
      await page.evaluate(() =>
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
      )
    )[0]!;
    await page.evaluate(
      ([i, b]) =>
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
      [id, "Written through the server"],
    );

    // Kill the server: the banner appears and says editing is paused.
    await killServer(s);
    await expect(page.getByTestId("remote-offline")).toBeVisible({ timeout: 45_000 });
    await expect(page.getByTestId("remote-retry")).toBeVisible();

    // Bring it back on the same data and port; "Try now" reconnects without waiting for the backoff.
    s.child = await spawnServe(s.dir);
    await page.getByTestId("remote-retry").click();
    await expect(page.getByTestId("remote-offline")).toHaveCount(0, { timeout: 45_000 });
    await expect(
      page.getByTestId("note-row").filter({ hasText: "Written through the server" }),
    ).toHaveCount(1);

    // Leaving: forget the vault on this device. The note stays on the server.
    await page.getByTestId("profile-chip").click();
    await page.getByTestId("cmd-remote-connect").click();
    await page.getByTestId(`connect-forget-${vault}`).click();
    await page.getByTestId(`connect-forget-confirm-${vault}`).click();
    await expect(page.getByTestId("profile-chip-name")).not.toHaveText(vault);
    expect(problems.csp).toEqual([]);
  } finally {
    await killServer(s);
    await rm(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a viewer sees the read-only banner, and a used invite is explained", async ({
  page,
  allowProblems,
}) => {
  allowProblems();
  const s = await startServer();
  const vault = `e2ev${String(process.pid)}`;
  try {
    const code = await invite(s, vault, "viewer");
    await connect(page, s, code, vault);
    await expect(page.getByTestId("remote-readonly")).toBeVisible();

    // The same code again (from a fresh profile of the page) is refused with a plain message.
    await page.evaluate(() => {
      sessionStorage.clear();
    });
    await page.getByTestId("profile-chip").click();
    await page.getByTestId("cmd-remote-connect").click();
    await page.getByTestId("connect-url").fill(`http://127.0.0.1:${s.port}`);
    await page.getByTestId("connect-next").click();
    await page.getByTestId("connect-code").fill(code);
    await page.getByTestId("connect-confirmed").check();
    await page.getByTestId("connect-join").click();
    await expect(page.getByTestId("connect-error")).toBeVisible();
  } finally {
    await killServer(s);
    await rm(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
