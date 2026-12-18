// "Connect to vault": add a Postapad server, compare its fingerprint, join with an invite, then open the vault. Also lists
// the vaults this device joined, to open one or forget it (forgetting removes only this device's record; the vault and
// its notes stay on the server). "Paired home" (remote access through the relay) is a later addition: the dialog takes
// its first choice from `CONNECT_KINDS`: a server address, or a paired home computer reached through the relay.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { isComposingKey } from "../ime-key";
import { pairedDevices } from "../share/devices-store";
import { flushAll } from "../update/check";
import { closeNoteWindows } from "../windows/registry";
import { addServer, listRemoteVaults, subscribeRemoteVaults } from "../storage/remote-vaults";
import type { RemoteVaultRecord } from "../storage/remote-vaults";
import { PairedHome } from "./PairedHome";
import { ConnectFlow, type ConnectDeps, type ConnectState } from "./connect-flow";
import { connectErrorText } from "./connect-messages";
import { remoteVaultParts, useRemoteStatus } from "./remote-status";
import { forgetVault, isActiveRemote, switchToRemoteVault } from "./remote-switch";
import "./remote.css";

/** The ways to reach a vault: a server address, or a paired home computer (through the relay). */
export const CONNECT_KINDS = ["server", "paired"] as const;

const DRAFT_KEY = "postapad:connect-draft";

let open = false;
const openListeners = new Set<() => void>();
export const isConnectOpen = (): boolean => open;
export function setConnectOpen(v: boolean): void {
  if (open === v) return;
  open = v;
  openListeners.forEach((fn) => {
    fn();
  });
}
function useConnectOpen(): boolean {
  const [v, setV] = useState(open);
  useEffect(() => {
    const fn = (): void => setV(open);
    openListeners.add(fn);
    fn();
    return () => {
      openListeners.delete(fn);
    };
  }, []);
  return v;
}

function readDraft(): string | null {
  try {
    return sessionStorage.getItem(DRAFT_KEY);
  } catch {
    return null;
  }
}
function writeDraft(url: string | null): void {
  try {
    if (url === null) sessionStorage.removeItem(DRAFT_KEY);
    else sessionStorage.setItem(DRAFT_KEY, url);
  } catch {
    /* the dialog then starts over after the reload */
  }
}

/** What the dialog needs from the app, with the heavy remote code loaded on first use. */
export async function appConnectDeps(): Promise<ConnectDeps> {
  const app = await import("../storage/remote-app");
  return {
    addServer: (raw) => addServer(raw),
    serverNeedsReload: app.serverNeedsReload,
    probeServer: app.probeServer,
    joinServerVault: app.joinServerVault,
    reload: async () => {
      await flushAll();
      await closeNoteWindows();
      location.reload();
    },
    readDraft,
    writeDraft,
    defaultName: () => "",
  };
}

export const vaultLabel = (r: Pick<RemoteVaultRecord, "url" | "vault">): string => {
  const p = remoteVaultParts(r.url, r.vault);
  return t("remote.vaultLabel", "{vault} on {host}", p);
};

/** Opens the dialog again after the reload that admitted a new server address. */
export function ConnectResume() {
  useEffect(() => {
    if (readDraft() !== null) setConnectOpen(true);
  }, []);
  return null;
}

const guardEnter = (e: KeyboardEvent): void => {
  if (e.key === "Enter" && isComposingKey(e)) e.preventDefault();
};

function useFlow(active: boolean): { flow: ConnectFlow | null; s: ConnectState | null } {
  const [flow, setFlow] = useState<ConnectFlow | null>(null);
  const [, bump] = useState(0);
  useEffect(() => {
    if (!active) {
      setFlow(null);
      return;
    }
    let live = true;
    let off: (() => void) | null = null;
    void appConnectDeps().then(async (deps) => {
      if (!live) return;
      const f = new ConnectFlow(deps);
      off = f.subscribe(() => bump((n) => n + 1));
      setFlow(f);
      void pairedDevices()
        .ownName()
        .then((n) => {
          if (live && n && f.state.name === "") f.setName(n);
        })
        .catch(() => undefined);
      await f.resume();
    });
    return () => {
      live = false;
      off?.();
    };
  }, [active]);
  return { flow, s: flow?.state ?? null };
}

function JoinedList() {
  const [list, setList] = useState(listRemoteVaults());
  const [forgetting, setForgetting] = useState<string | null>(null);
  const status = useRemoteStatus();
  useEffect(() => subscribeRemoteVaults(() => setList(listRemoteVaults())), []);
  if (list.length === 0) return null;
  return (
    <section class="profiles-section" data-testid="connect-joined">
      <h3>{t("remote.joined", "Vaults on your servers")}</h3>
      <ul class="connect-vaults">
        {list.map((r, i) => {
          const key = `${r.url}|${r.vault}`;
          const here = status.active && isActiveRemote(r);
          return (
            <li class="connect-vault" key={key} data-testid={`connect-vault-${String(i)}`}>
              <span class="connect-vault-name">{vaultLabel(r)}</span>
              {forgetting === key ? (
                <>
                  <span class="connect-hint">
                    {t(
                      "remote.forget.note",
                      "This device forgets the vault. Nothing is deleted on the server.",
                    )}
                  </span>
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    data-testid={`connect-forget-confirm-${String(i)}`}
                    onClick={() => void forgetVault(r)}
                  >
                    {t("remote.forget.confirm", "Forget")}
                  </button>
                  <button type="button" class="btn btn--sm" onClick={() => setForgetting(null)}>
                    {t("dialog.cancel", "Cancel")}
                  </button>
                </>
              ) : (
                <>
                  {!here && (
                    <button
                      type="button"
                      class="btn btn--sm"
                      data-testid={`connect-open-${String(i)}`}
                      onClick={() => void switchToRemoteVault(r)}
                    >
                      {t("remote.open", "Open")}
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid={`connect-forget-${String(i)}`}
                    onClick={() => setForgetting(key)}
                  >
                    {t("remote.forget", "Forget on this device…")}
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Body({ flow, s }: { flow: ConnectFlow; s: ConnectState }) {
  const err = s.error !== null && (
    <p class="connect-error" role="alert" data-testid="connect-error">
      {connectErrorText(s.error)}
    </p>
  );
  if (s.step === "reload") {
    return (
      <div class="connect-form" data-testid="connect-reload">
        <p>
          {t(
            "remote.reload.text",
            "To keep your notes private, the app only contacts a server it knew when the page loaded. Reload the app once to let it contact {url}. Then this window comes back here.",
            { url: s.url ?? "" },
          )}
        </p>
        <div class="connect-actions">
          <button type="button" class="btn" onClick={() => flow.restart()}>
            {t("remote.back", "Back")}
          </button>
          <button
            type="button"
            class="btn btn--primary"
            data-testid="connect-reload-now"
            disabled={s.busy}
            onClick={() => void flow.reload()}
          >
            {t("remote.reload", "Reload now")}
          </button>
        </div>
      </div>
    );
  }
  if (s.step === "verify") {
    return (
      <form
        class="connect-form"
        data-testid="connect-verify"
        onSubmit={(e) => {
          e.preventDefault();
          void flow.submitJoin();
        }}
        onKeyDown={guardEnter}
      >
        <p>{t("remote.verify.intro", "This server says its fingerprint is:")}</p>
        <div class="connect-fingerprint" data-testid="connect-fingerprint">
          {s.fingerprint}
        </div>
        <p class="connect-hint">
          {t(
            "remote.verify.why",
            "Compare it with the fingerprint that came with your invite. If they differ, you are not talking to the server you were invited to: stop here.",
          )}
        </p>
        <label class="connect-field">
          <span>{t("remote.verify.expected", "Fingerprint from your invite (optional)")}</span>
          <input
            type="text"
            class="field"
            autocomplete="off"
            spellcheck={false}
            data-testid="connect-expected"
            value={s.expected}
            onInput={(e) => flow.setExpected(e.currentTarget.value)}
          />
          <span class="connect-hint">
            {t(
              "remote.verify.expectedHint",
              "Paste it and the app compares it for you. Otherwise tick the box below after comparing by eye.",
            )}
          </span>
        </label>
        <label class="profile-check">
          <input
            type="checkbox"
            data-testid="connect-confirmed"
            checked={s.confirmed}
            onChange={(e) => flow.setConfirmed(e.currentTarget.checked)}
          />
          {t("remote.verify.confirmed", "I compared it and it is the same.")}
        </label>
        <label class="connect-field">
          <span>{t("remote.code", "Invite code")}</span>
          <input
            type="text"
            class="field"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            data-testid="connect-code"
            value={s.code}
            onInput={(e) => flow.setCode(e.currentTarget.value)}
          />
        </label>
        <label class="connect-field">
          <span>{t("remote.name", "Name of this device")}</span>
          <input
            type="text"
            class="field"
            autocomplete="off"
            data-testid="connect-name"
            value={s.name}
            onInput={(e) => flow.setName(e.currentTarget.value)}
          />
          <span class="connect-hint">
            {t("remote.nameHint", "The server's member list shows this name.")}
          </span>
        </label>
        {err}
        <div class="connect-actions">
          <button type="button" class="btn" onClick={() => flow.restart()}>
            {t("remote.back", "Back")}
          </button>
          <button
            type="submit"
            class="btn btn--primary"
            data-testid="connect-join"
            disabled={s.busy}
          >
            {s.busy ? t("remote.joining", "Joining…") : t("remote.join", "Join")}
          </button>
        </div>
      </form>
    );
  }
  if (s.step === "done") {
    return (
      <div class="connect-form" data-testid="connect-done">
        <p>
          {t("remote.done", "Joined. You can open the vault now; it is also in the profile menu.")}
        </p>
        <ul class="connect-vaults">
          {s.joined.map((r, i) => (
            <li class="connect-vault" key={r.vault}>
              <span class="connect-vault-name">{vaultLabel(r)}</span>
              <button
                type="button"
                class="btn btn--sm btn--primary"
                data-testid={`connect-open-${String(i)}`}
                onClick={() => void switchToRemoteVault(r)}
              >
                {t("remote.open", "Open")}
              </button>
            </li>
          ))}
        </ul>
        <div class="connect-actions">
          <button type="button" class="btn" onClick={() => setConnectOpen(false)}>
            {t("dialog.close", "Close")}
          </button>
        </div>
      </div>
    );
  }
  return (
    <form
      class="connect-form"
      data-testid="connect-address"
      onSubmit={(e) => {
        e.preventDefault();
        void flow.submitAddress();
      }}
      onKeyDown={guardEnter}
    >
      <label class="connect-field">
        <span>{t("remote.address", "Server address")}</span>
        <input
          type="text"
          class="field"
          inputMode="url"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          placeholder="https://notes.example.com"
          data-testid="connect-url"
          value={s.address}
          ref={(el) => el?.focus()}
          onInput={(e) => flow.setAddress(e.currentTarget.value)}
        />
        <span class="connect-hint">
          {t(
            "remote.address.hint",
            "The address of your own Postapad server, from whoever runs it.",
          )}
        </span>
      </label>
      {err}
      <div class="connect-actions">
        <button
          type="submit"
          class="btn btn--primary"
          data-testid="connect-next"
          disabled={s.busy || s.address.trim() === ""}
        >
          {s.busy ? t("remote.checking", "Checking…") : t("remote.next", "Next")}
        </button>
      </div>
    </form>
  );
}

export function ConnectVaultDialog() {
  useLang();
  const isOpen = useConnectOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const { flow, s } = useFlow(isOpen);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (isOpen && !el.open) el.showModal();
    if (!isOpen && el.open) el.close();
  }, [isOpen]);

  return (
    <dialog
      ref={ref}
      class="dialog connect-dialog"
      data-testid="connect-dialog"
      data-backdrop="guard"
      aria-labelledby="connect-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        setConnectOpen(false);
      }}
    >
      {isOpen && (
        <div class="dialog-body">
          <h2 id="connect-dialog-title">{t("remote.title", "Connect to vault")}</h2>
          <p class="dialog-note">
            {t(
              "remote.note",
              "Open notes kept on a Postapad server you or your team run. Your notes on this device stay as they are.",
            )}
          </p>
          {flow && s && s.step !== "done" && <JoinedList />}
          {flow && s ? <Body flow={flow} s={s} /> : null}
          {s?.step === "address" && <PairedHome ownName={s.name} />}
          {s?.step !== "done" && s?.step !== "verify" && (
            <div class="connect-actions">
              <button
                type="button"
                class="btn"
                data-testid="connect-close"
                onClick={() => setConnectOpen(false)}
              >
                {t("dialog.close", "Close")}
              </button>
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}
