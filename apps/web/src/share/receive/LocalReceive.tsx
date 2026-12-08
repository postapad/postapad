// Receiving without a relay: open a share file from disk (.zip, or an encrypted .zip.age) or scan the animated QR
// codes of another device. What arrives goes through the same checks and the same import as a bundle from a paired
// device: nothing is imported before the user says so, and an import only adds notes (a note whose id is taken by a
// different note is kept as a copy, or skipped when chosen). Nothing in the bundle is ever run, and the passphrase of
// an encrypted file lives only in this component's state: never logged, stored or put in a URL.
import { useRef, useState } from "preact/hooks";
import type { ShareConflictChoice } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { shellAllowsCamera } from "../../platform/shell-features";
import { showToast } from "../../shell/toast";
import { QrReceiverView } from "../qr/QrReceiverView";
import { ShareOpenError, decryptInWorker, loadAge } from "../ageClient";
import { deviceIdentity } from "../identity";
import { importShare, openReceived, type OpenedShare } from "./import";
import { summaryText } from "./summary";
import { appShareImportTarget } from "./target";

/** The largest file read into memory to open. */
export const MAX_SHARE_FILE_BYTES = 256 * 1024 * 1024;

type Stage =
  | { kind: "idle" }
  | { kind: "scan" }
  | { kind: "working" }
  | { kind: "locked"; bytes: Uint8Array; error: string | null }
  | {
      kind: "choose";
      bundle: Extract<OpenedShare, { ok: true }>["bundle"];
      conflicts: number;
      choice: ShareConflictChoice;
    }
  | { kind: "done"; text: string }
  | { kind: "error"; text: string };

/** What a failed open says, by the kind of failure (never the secret). */
export function openErrorText(code: string): string {
  switch (code) {
    case "wrong-key":
      return t("local.error.wrongKey", "That passphrase does not open this file.");
    case "work-factor-too-high":
      return t(
        "local.error.tooSlow",
        "This file asks for more work than this device allows to open.",
      );
    case "not-age":
    case "corrupt":
      return t("local.error.damaged", "This is not a readable encrypted Postapad file.");
    default:
      return t("local.error.open", "The file could not be opened. Nothing was changed.");
  }
}

export function LocalReceive({ startScan = false }: { startScan?: boolean }) {
  useLang();
  const [stage, setStage] = useState<Stage>(
    startScan && shellAllowsCamera() ? { kind: "scan" } : { kind: "idle" },
  );
  const [phrase, setPhrase] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);

  const reset = (): void => {
    abort.current?.abort();
    abort.current = null;
    setPhrase("");
    setStage({ kind: "idle" });
  };

  /** Plain bundle bytes: check them and import, or ask about same-id notes first. */
  const proceed = async (plain: Uint8Array, choice: ShareConflictChoice | null): Promise<void> => {
    setStage({ kind: "working" });
    try {
      const target = appShareImportTarget();
      const opened = await openReceived(plain, target);
      if (!opened.ok) {
        setStage({
          kind: "error",
          text:
            opened.error === "newer-version"
              ? t("receive.error.newer", "This bundle was made by a newer version of Postapad.")
              : opened.error === "plain-zip"
                ? t(
                    "local.error.plainZip",
                    "This zip is not a Postapad share bundle. Use File > Import for other zip files.",
                  )
                : t(
                    "receive.error.notBundle",
                    "This is not a Postapad share bundle. Nothing was imported.",
                  ),
        });
        return;
      }
      if (choice === null && opened.conflicts > 0) {
        setStage({
          kind: "choose",
          bundle: opened.bundle,
          conflicts: opened.conflicts,
          choice: "keep-both",
        });
        return;
      }
      const text = summaryText(await importShare(opened.bundle, choice ?? "keep-both", target));
      showToast(text);
      setStage({ kind: "done", text });
    } catch (e) {
      console.warn("receive: import failed", e);
      setStage({
        kind: "error",
        text: t(
          "receive.error.importFile",
          "The bundle could not be imported. Nothing was changed.",
        ),
      });
    }
  };

  /** Bytes from a file or from the QR codes: unlock when encrypted, then proceed. */
  const accept = async (bytes: Uint8Array): Promise<void> => {
    setStage({ kind: "working" });
    try {
      const age = await loadAge();
      if (!age.isAgeFile(bytes)) {
        await proceed(bytes, null);
        return;
      }
      const header = age.inspectShareAge(bytes);
      if (header.kind === "passphrase") {
        setStage({ kind: "locked", bytes, error: null });
        return;
      }
      // Locked for paired devices: this device's own key opens it when this device was one of them.
      const keys = await deviceIdentity().loadKeys();
      if (!keys) {
        setStage({
          kind: "error",
          text: t("local.error.noDeviceKey", "This file was locked for another device."),
        });
        return;
      }
      const ctl = new AbortController();
      abort.current = ctl;
      try {
        const plain = await decryptInWorker(
          bytes,
          { identity: age.ageIdentityFromPrivate(keys.agePrivate) },
          ctl.signal,
        );
        await proceed(plain, null);
      } catch (e) {
        if (e instanceof ShareOpenError && e.code === "aborted") return;
        setStage({
          kind: "error",
          text:
            e instanceof ShareOpenError && e.code === "wrong-key"
              ? t("local.error.otherDevice", "This file was locked for another device.")
              : openErrorText(e instanceof ShareOpenError ? e.code : "failed"),
        });
      }
    } catch (e) {
      console.warn("receive: could not read the file", e instanceof Error ? e.name : "error");
      setStage({ kind: "error", text: openErrorText("failed") });
    }
  };

  const unlock = async (bytes: Uint8Array): Promise<void> => {
    if (phrase === "") return;
    const ctl = new AbortController();
    abort.current = ctl;
    setStage({ kind: "working" });
    try {
      const plain = await decryptInWorker(bytes, { passphrase: phrase }, ctl.signal);
      setPhrase("");
      await proceed(plain, null);
    } catch (e) {
      if (e instanceof ShareOpenError && e.code === "aborted") return;
      const code = e instanceof ShareOpenError ? e.code : "failed";
      // A wrong passphrase may be tried again; anything else ends here.
      if (code === "wrong-key") setStage({ kind: "locked", bytes, error: openErrorText(code) });
      else setStage({ kind: "error", text: openErrorText(code) });
    }
  };

  const onPick = async (e: Event): Promise<void> => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > MAX_SHARE_FILE_BYTES) {
      setStage({
        kind: "error",
        text: t("local.error.tooBig", "This file is too large to open here."),
      });
      return;
    }
    await accept(new Uint8Array(await file.arrayBuffer()));
  };

  return (
    <section class="session-section" data-testid="local-receive" data-stage={stage.kind}>
      <h3>{t("local.title", "Without a relay")}</h3>
      {(stage.kind === "idle" || stage.kind === "done" || stage.kind === "error") && (
        <div class="dialog-actions">
          <button
            type="button"
            class="btn"
            data-testid="local-open-file"
            onClick={() => picker.current?.click()}
          >
            {t("local.openFile", "Open a share file…")}
          </button>
          {shellAllowsCamera() && (
            <button
              type="button"
              class="btn"
              data-testid="local-scan"
              onClick={() => setStage({ kind: "scan" })}
            >
              {t("local.scan", "Scan QR codes")}
            </button>
          )}
        </div>
      )}
      <input
        ref={picker}
        type="file"
        accept=".zip,.age,application/zip"
        hidden
        data-testid="local-file-input"
        onChange={(e) => void onPick(e)}
      />

      {stage.kind === "scan" && (
        <QrReceiverView onResult={(data) => void accept(data)} onClose={reset} />
      )}
      {stage.kind === "working" && (
        <p class="settings-note" role="status" data-testid="local-working">
          {t("local.working", "Opening…")}
        </p>
      )}
      {stage.kind === "locked" && (
        <form
          class="session-question"
          onSubmit={(e) => {
            e.preventDefault();
            void unlock(stage.bytes);
          }}
        >
          <label for="local-passphrase">{t("local.passphrase", "Passphrase for this file")}</label>
          <input
            id="local-passphrase"
            data-testid="local-passphrase"
            type="password"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            value={phrase}
            onInput={(e) => setPhrase(e.currentTarget.value)}
          />
          {stage.error && (
            <span class="group-form-error" role="alert" data-testid="local-pass-error">
              {stage.error}
            </span>
          )}
          <div class="dialog-actions">
            <button type="button" class="btn" data-testid="local-pass-cancel" onClick={reset}>
              {t("local.cancel", "Cancel")}
            </button>
            <button
              type="submit"
              class="btn primary"
              data-testid="local-pass-open"
              disabled={phrase === ""}
            >
              {t("local.unlock", "Open")}
            </button>
          </div>
        </form>
      )}
      {stage.kind === "choose" && (
        <div class="session-choice" data-testid="local-choice">
          <span class="settings-note">
            {stage.conflicts === 1
              ? t("receive.conflict.one", "1 note has the same id as a different note here.")
              : t(
                  "receive.conflict.many",
                  "{count} notes have the same id as different notes here.",
                  {
                    count: stage.conflicts,
                  },
                )}
          </span>
          <label class="share-radio">
            <input
              type="radio"
              name="local-choice"
              data-testid="local-keep-both"
              checked={stage.choice === "keep-both"}
              onChange={() => setStage({ ...stage, choice: "keep-both" })}
            />{" "}
            {t("receive.conflict.keepBoth", "Keep both (the received note gets a new id)")}
          </label>
          <label class="share-radio">
            <input
              type="radio"
              name="local-choice"
              data-testid="local-skip"
              checked={stage.choice === "skip"}
              onChange={() => setStage({ ...stage, choice: "skip" })}
            />{" "}
            {t("receive.conflict.skip", "Skip those notes")}
          </label>
          <div class="dialog-actions">
            <button type="button" class="btn" data-testid="local-choice-cancel" onClick={reset}>
              {t("local.cancel", "Cancel")}
            </button>
            <button
              type="button"
              class="btn primary"
              data-testid="local-import"
              onClick={() => {
                const c = stage.choice;
                void (async () => {
                  setStage({ kind: "working" });
                  try {
                    const text = summaryText(
                      await importShare(stage.bundle, c, appShareImportTarget()),
                    );
                    showToast(text);
                    setStage({ kind: "done", text });
                  } catch (e) {
                    console.warn("receive: import failed", e);
                    setStage({
                      kind: "error",
                      text: t(
                        "receive.error.importFile",
                        "The bundle could not be imported. Nothing was changed.",
                      ),
                    });
                  }
                })();
              }}
            >
              {t("receive.inbox.import", "Import")}
            </button>
          </div>
        </div>
      )}
      {stage.kind === "done" && (
        <p class="share-saved" role="status" data-testid="local-done">
          {stage.text}
        </p>
      )}
      {stage.kind === "error" && (
        <p class="group-form-error" role="alert" data-testid="local-error">
          {stage.text}
        </p>
      )}
    </section>
  );
}
