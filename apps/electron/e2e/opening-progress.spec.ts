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
    // The recorder is an init script: it starts in every document of this window before the page's own scripts,
    // so the document that follows the vault switch is observed from its first node. (An observer started with
    // evaluate() lives only in the current document and is gone after the reload.) What it saw is kept in
    // sessionStorage, which survives the reload; the progress bar is "seen" if any mutation batch had it.
    await page.addInitScript(() => {
      const KEY = "openingSeen";
      type Seen = { max: number; min: string | null; hasNow: boolean; text: string };
      const seen = (): void => {
        const bar = document.querySelector('[data-testid="opening-bar"] [role="progressbar"]');
        if (!bar) return;
        let prev: Seen | null = null;
        try {
          prev = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Seen | null;
        } catch {
          prev = null;
        }
        const text = document.querySelector('[data-testid="opening-text"]')?.textContent ?? "";
        const max = Number(bar.getAttribute("aria-valuemax"));
        // Keep the best observation of the bar (the largest max), so a later partial render cannot hide it.
        if (prev && prev.max > max) return;
        sessionStorage.setItem(
          KEY,
          JSON.stringify({
            max,
            min: bar.getAttribute("aria-valuemin"),
            hasNow: bar.getAttribute("aria-valuenow") !== null,
            text,
          } satisfies Seen),
        );
      };
      new MutationObserver(seen).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
    });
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
    const seen = await page.evaluate(
      () =>
        JSON.parse(sessionStorage.getItem("openingSeen") ?? "null") as {
          max: number;
          min: string;
          hasNow: boolean;
          text: string;
        } | null,
    );
    expect(seen).not.toBeNull();
    expect(seen!.max).toBeGreaterThanOrEqual(COUNT);
    expect(seen!.min).toBe("0");
    expect(seen!.hasNow).toBe(true);
    expect(seen!.text).toMatch(/^Indexing vault… \d+ \/ \d+$/);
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
