import { _electron as electron, expect, test } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { generateNotes } from "../../../fixtures/perf/generate";
import { appDir } from "./support/desktop";

// Switching to a large vault that has never been indexed shows "Indexing vault… n / N" with a progress bar,
// and then the list. The bar is recorded by an init-script observer because the window reloads when the vault changes.
const COUNT = 1500;

test("opening a 1500-note vault shows an accessible progress bar, then the list", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "postapad-open-ud-"));
  const big = mkdtempSync(join(tmpdir(), "postapad-open-big-"));
  const small = mkdtempSync(join(tmpdir(), "postapad-open-small-"));
  const launch = (vault: string) =>
    electron.launch({
      args: [appDir],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: userData,
        POSTAPAD_VAULT: vault,
        // Opening a recent vault asks first; the test answers "open" (the native dialog cannot be clicked).
        POSTAPAD_TEST_CONFIRM: "ok",
      },
    });
  try {
    // Make the big folder known to the app (it becomes a recent vault), then fill it while the app is closed.
    const first = await launch(big);
    await expect((await first.firstWindow()).getByTestId("new-note")).toBeVisible({
      timeout: 60_000,
    });
    await first.close();
    for (const n of generateNotes(COUNT)) writeFileSync(join(big, n.name), n.text);

    const app = await launch(small);
    const page = await app.firstWindow();
    await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 60_000 });
    // The recorder is an init script on the whole context: it starts in every document of every window before the
    // page's own scripts, so the document that follows the vault switch is observed from its first node. What it
    // sees is sent to this test process through an exposed function, which survives reloads and does not depend on
    // storage of the start-up (data:) page or the app origin. The best observation (largest max) is kept.
    type Seen = { max: number; min: string | null; hasNow: boolean; text: string };
    let seen: Seen | null = null;
    await app.context().exposeFunction("__postapadOpeningSeen", (s: Seen) => {
      if (!seen || s.max >= seen.max) seen = s;
    });
    await app.context().addInitScript(() => {
      const send = (): void => {
        const bar = document.querySelector('[data-testid="opening-bar"] [role="progressbar"]');
        if (!bar) return;
        const text = document.querySelector('[data-testid="opening-text"]')?.textContent ?? "";
        const report = (globalThis as unknown as Record<string, unknown>).__postapadOpeningSeen as
          ((s: unknown) => Promise<void>) | undefined;
        void report?.({
          max: Number(bar.getAttribute("aria-valuemax")),
          min: bar.getAttribute("aria-valuemin"),
          hasNow: bar.getAttribute("aria-valuenow") !== null,
          text,
        });
      };
      new MutationObserver(send).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
    });
    // exposeFunction applies to documents loaded after this point; the vault switch reloads the window.
    const bigName = basename(big);
    await page.evaluate(async (name) => {
      const api = (
        globalThis as unknown as {
          postapadDesktop: {
            vault: {
              recent(): Promise<{ id: string; name: string }[]>;
              open(id: string): Promise<unknown>;
            };
          };
        }
      ).postapadDesktop;
      const target = (await api.vault.recent()).find((v) => v.name === name);
      if (!target) throw new Error("big vault is not a recent vault");
      void api.vault.open(target.id);
    }, bigName);
    // The window reloads on the new vault, then the list appears.
    await expect(page.getByTestId("note-row").first()).toBeVisible({ timeout: 180_000 });
    const got = seen as Seen | null;
    expect(got).not.toBeNull();
    expect(got!.max).toBeGreaterThanOrEqual(COUNT);
    expect(got!.min).toBe("0");
    expect(got!.hasNow).toBe(true);
    expect(got!.text).toMatch(/^Indexing vault… \d+ \/ \d+$/);
    // It asked once, as the plain question for the vault used here before (not a warning).
    const asked = readFileSync(join(userData, "test-confirm.jsonl"), "utf8").trim().split("\n");
    expect(asked.map((l) => JSON.parse(l) as unknown)).toEqual([
      { type: "question", canOpen: true },
    ]);
    await app.close();
  } finally {
    for (const d of [userData, big, small])
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
