// Settings > Sharing (relays, this device's name and fingerprint) and Settings > Devices (paired devices, pairing).
// No relay exists until the user adds one, and an added relay is off until switched on. "Remove device" is the only
// thing that deletes a paired device. Relay parts are hidden on a desktop shell that cannot open relay sockets.
import { useEffect, useState } from "preact/hooks";
import { connectLocked, needsReloadFor, subscribeConnectLock } from "../../net/connect-lock";
import { relayOrigin } from "../../net/relay/origins";
import { t, useLang } from "../../i18n";
import { isComposingKey } from "../../ime-key";
import { shellAllowsRelay } from "../../platform/shell-features";
import { getSettings, setSettings, subscribeSettings } from "../../settings/store";
import { reloadApp } from "../../windows/save-all";
import { DEVICE_NAME_MAX, pairedDevices, type PairRecord, type PairVia } from "../devices-store";
import { deviceIdentity, type DeviceIdentity } from "../identity";
import {
  addRelay,
  relayHost,
  relayList,
  removeRelay,
  setRelayEnabled,
  type AddRelayResult,
} from "../relays";
import { relayTokens, RELAY_TOKEN_MAX } from "../relay-tokens";
import { defaultDeviceName } from "./default-name";
import { Fingerprint } from "./PairingDialog";
import { openPairing } from "./ui";
import "./pairing.css";

/** Re-renders when settings or the connect lock change. */
function useRelayState(): void {
  const [, bump] = useState(0);
  useEffect(() => {
    const a = subscribeSettings(() => bump((n) => n + 1));
    const b = subscribeConnectLock(() => bump((n) => n + 1));
    return () => {
      a();
      b();
    };
  }, []);
}

function addErrorText(r: Exclude<AddRelayResult, "added">): string {
  switch (r) {
    case "invalid":
      return t(
        "share.relay.invalid",
        "That address is not allowed. Use wss://host (or ws://localhost for a relay on this computer), with no password or query.",
      );
    case "duplicate":
      return t("share.relay.duplicate", "That relay is already in the list.");
    default:
      return t("share.relay.full", "The list is full. Remove a relay first.");
  }
}

/**
 * The access token of one relay. Only a relay that runs in token mode needs one. It is sealed in this device's key
 * store: never in the settings, never in the address, never exported with the settings.
 */
function RelayToken({ url, index }: { url: string; index: number }) {
  const [saved, setSaved] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState<"invalid" | "storage" | null>(null);
  useEffect(() => {
    let alive = true;
    void relayTokens()
      .has(url)
      .then(
        (v) => alive && setSaved(v),
        () => alive && setSaved(false),
      );
    return () => {
      alive = false;
    };
  }, [url]);
  const save = (): void => {
    if (draft.trim() === "") return;
    relayTokens()
      .set(url, draft)
      .then(
        (ok) => {
          if (ok) {
            setDraft("");
            setSaved(true);
            setFailed(null);
          } else setFailed("invalid");
        },
        () => setFailed("storage"),
      );
  };
  const clear = (): void => {
    relayTokens()
      .remove(url)
      .then(
        () => {
          setSaved(false);
          setFailed(null);
        },
        () => setFailed("storage"),
      );
  };
  return (
    <form
      class="share-item-token"
      data-testid={`relay-token-form-${index}`}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <input
        type="text"
        class="share-token-input"
        data-testid={`relay-token-${index}`}
        aria-label={t("share.relay.token", "Access token (only if the relay asks for one)")}
        placeholder={
          saved
            ? t("share.relay.token.saved", "A token is saved. Type a new one to replace it.")
            : t("share.relay.token.placeholder", "Access token (only if the relay asks for one)")
        }
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        maxLength={RELAY_TOKEN_MAX}
        data-1p-ignore="true"
        data-lpignore="true"
        data-bwignore="true"
        data-form-type="other"
        value={draft}
        onInput={(e) => {
          setDraft(e.currentTarget.value);
          setFailed(null);
        }}
      />
      <span class="share-item-actions">
        <button
          type="submit"
          class="btn btn--sm"
          data-testid={`relay-token-save-${index}`}
          disabled={draft.trim() === ""}
        >
          {t("share.relay.token.save", "Save token")}
        </button>
        {saved && (
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`relay-token-remove-${index}`}
            onClick={clear}
          >
            {t("share.relay.token.remove", "Forget token")}
          </button>
        )}
      </span>
      {failed && (
        <p class="settings-note ai-error" role="alert" data-testid={`relay-token-error-${index}`}>
          {failed === "invalid"
            ? t(
                "share.relay.token.invalid",
                "That is not a usable token. Use only letters, digits and symbols, with no spaces.",
              )
            : t("share.relay.token.storage", "This device could not store the token.")}
        </p>
      )}
    </form>
  );
}

function RelayReload() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div class="ai-reload" data-testid="relay-reload">
      <p role="status">
        {t(
          "share.relay.reload",
          "A relay you turned on is not reachable until this app reloads once. Everything you have open, in every window, is saved automatically before the reload.",
        )}
      </p>
      {failed && (
        <p class="settings-note ai-error" role="alert">
          {t("app.reload.failed", "A save failed, so the app was not reloaded.")}
        </p>
      )}
      <div class="ai-reload-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="relay-reload-button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setFailed(false);
            reloadApp("settings-sharing").catch(() => {
              setBusy(false);
              setFailed(true);
            });
          }}
        >
          {t("share.relay.reload.now", "Reload now")}
        </button>
      </div>
    </div>
  );
}

function RelaysBlock() {
  useRelayState();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const list = relayList();
  const reloadNeeded = list.some((r) => {
    const o = r.enabled ? relayOrigin(r.url) : null;
    return o !== null && connectLocked() && needsReloadFor(o);
  });
  const add = (): void => {
    const r = addRelay(text);
    if (r === "added") {
      setText("");
      setError(null);
    } else setError(addErrorText(r));
  };
  return (
    <>
      <h4 id="settings-relays">{t("share.relays", "Relays")}</h4>
      <p class="settings-note">
        {t(
          "share.relays.note",
          "A relay only helps two of your devices find each other. It cannot read what they send. Postapad has no relay of its own: add one you trust, and nothing connects until you turn it on.",
        )}
      </p>
      {list.length === 0 ? (
        <p class="settings-note" data-testid="relay-empty">
          {t("share.relays.empty", "No relay yet.")}
        </p>
      ) : (
        <ul class="share-list" data-testid="relay-list">
          {list.map((r, i) => (
            <li class="share-item" key={r.url} data-testid={`relay-item-${i}`}>
              <span class="share-item-main">
                <strong>{relayHost(r.url)}</strong>
                <span class="share-item-meta">{r.url}</span>
              </span>
              <span class="share-item-actions">
                <label>
                  <input
                    type="checkbox"
                    data-testid={`relay-enabled-${i}`}
                    checked={r.enabled}
                    onChange={(e) => setRelayEnabled(r.url, e.currentTarget.checked)}
                  />{" "}
                  {t("share.relay.on", "On")}
                </label>
                <button
                  type="button"
                  class="btn btn--sm"
                  data-testid={`relay-remove-${i}`}
                  onClick={() => removeRelay(r.url)}
                >
                  {t("share.relay.remove", "Remove")}
                </button>
              </span>
              <RelayToken url={r.url} index={i} />
            </li>
          ))}
        </ul>
      )}
      {reloadNeeded && <RelayReload />}
      <form
        class="share-add"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <input
          type="text"
          data-testid="relay-url"
          aria-label={t("share.relay.address", "Relay address")}
          placeholder="wss://relay.example.com"
          autocomplete="off"
          spellcheck={false}
          value={text}
          onInput={(e) => {
            setText(e.currentTarget.value);
            setError(null);
          }}
        />
        <button type="submit" class="btn" data-testid="relay-add" disabled={text.trim() === ""}>
          {t("share.relay.add", "Add relay")}
        </button>
      </form>
      {error && (
        <p class="settings-note ai-error" role="alert" data-testid="relay-error">
          {error}
        </p>
      )}
    </>
  );
}

function OwnDevice() {
  const devices = pairedDevices();
  const [name, setName] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [identity, setIdentity] = useState<DeviceIdentity | null>(null);
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      void devices.ownName().then((n) => {
        if (!alive) return;
        setName(n);
        setDraft(n ?? "");
      });
      void deviceIdentity()
        .load()
        .then(
          (i) => alive && setIdentity(i),
          () => undefined,
        );
    };
    load();
    const off = devices.subscribe(load);
    return () => {
      alive = false;
      off();
    };
  }, []);
  const save = (): void => {
    if (draft.trim() === (name ?? "")) return;
    void devices.setOwnName(draft).then((n) => {
      setName(n);
      setDraft(n ?? "");
    });
  };
  return (
    <>
      <h4>{t("share.thisDevice", "This device")}</h4>
      <div class="settings-row">
        <label for="share-own-name">{t("share.ownName", "Name shown to paired devices")}</label>
        <input
          id="share-own-name"
          data-testid="share-own-name"
          type="text"
          maxLength={DEVICE_NAME_MAX}
          placeholder={defaultDeviceName()}
          value={draft}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isComposingKey(e)) save();
          }}
        />
      </div>
      <p class="settings-note" data-testid="share-own-fingerprint-row">
        {identity ? (
          <>
            {t("share.ownFingerprint", "Fingerprint:")}{" "}
            <Fingerprint noisePublic={identity.noisePublic} testId="share-own-fingerprint" />
          </>
        ) : (
          t(
            "share.noIdentity",
            "This device gets its keys when you pair the first device. Nothing is created before that.",
          )
        )}
      </p>
    </>
  );
}

/** The Sharing section of Settings. */
export function SharingSettingsSection() {
  useLang();
  return (
    <section aria-labelledby="settings-sharing" data-testid="settings-sharing">
      <h3 id="settings-sharing">{t("settings.section.sharing", "Sharing")}</h3>
      {shellAllowsRelay() ? (
        <RelaysBlock />
      ) : (
        <p class="settings-note" data-testid="relay-unavailable">
          {t(
            "share.relays.unavailable",
            "This version of the desktop app cannot connect to a relay. Update the desktop app to pair with a code.",
          )}
        </p>
      )}
      {shellAllowsRelay() && <ReceiveToggle />}
      <OwnDevice />
    </section>
  );
}

/** "Receive while the app is open": off by default; on keeps a relay connection while the app runs. */
function ReceiveToggle() {
  useRelayState();
  const on = getSettings().share.receive;
  return (
    <div class="settings-row" data-testid="share-receive-row">
      <label class="share-radio">
        <input
          type="checkbox"
          data-testid="share-receive-always"
          checked={on}
          onChange={(e) => setSettings({ share: { receive: e.currentTarget.checked } })}
        />{" "}
        {t("share.receive.always", "Receive while the app is open")}
      </label>
      <p class="settings-note">
        {t(
          "share.receive.note",
          "Keeps a connection to your enabled relays while Postapad is open, so paired devices can send to this one at any time. You still accept each transfer. When off, this device is reachable only while File > Receive from devices is open.",
        )}
      </p>
    </div>
  );
}

function viaText(via: PairVia): string {
  return via === "code"
    ? t("share.via.code", "paired with a code")
    : via === "qr-invite"
      ? t("share.via.invite", "paired with a QR code")
      : t("share.via.mutual", "paired face to face");
}

function DeviceItem({ record, index }: { record: PairRecord; index: number }) {
  const devices = pairedDevices();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(record.name);
  const [confirming, setConfirming] = useState(false);
  const rename = (): void => {
    setRenaming(false);
    if (draft.trim() === "" || draft.trim() === record.name) return;
    // Saving the same device id replaces its record; everything but the name stays as it was.
    void devices.save({ ...record, name: draft });
  };
  return (
    <li class="share-item" data-testid={`device-item-${index}`}>
      <span class="share-item-main">
        {renaming ? (
          <span class="share-rename">
            <input
              type="text"
              data-testid={`device-rename-input-${index}`}
              aria-label={t("share.device.renameLabel", "Device name")}
              maxLength={DEVICE_NAME_MAX}
              value={draft}
              autofocus
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isComposingKey(e)) rename();
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setRenaming(false);
                  setDraft(record.name);
                }
              }}
            />
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`device-rename-save-${index}`}
              onClick={rename}
            >
              {t("share.device.save", "Save")}
            </button>
          </span>
        ) : (
          <strong data-testid={`device-name-${index}`}>{record.name}</strong>
        )}
        <span class="share-item-meta">
          {viaText(record.via)}
          {" · "}
          {record.lastSeen === null
            ? t("share.device.neverSeen", "not connected yet")
            : t("share.device.lastSeen", "last seen {when}", {
                when: new Date(record.lastSeen).toLocaleString(),
              })}
        </span>
        <Fingerprint noisePublic={record.noisePublic} testId={`device-fingerprint-${index}`} />
      </span>
      <span class="share-item-actions">
        {confirming ? (
          <>
            <span class="settings-note">
              {t("share.device.removeAsk", "Remove this device? It will no longer be paired.")}
            </span>
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`device-remove-confirm-${index}`}
              onClick={() => void devices.remove(record.deviceId)}
            >
              {t("share.device.remove", "Remove device")}
            </button>
            <button type="button" class="btn btn--sm" onClick={() => setConfirming(false)}>
              {t("share.device.keep", "Keep")}
            </button>
          </>
        ) : (
          <>
            {!renaming && (
              <button
                type="button"
                class="btn btn--sm"
                data-testid={`device-rename-${index}`}
                onClick={() => {
                  setDraft(record.name);
                  setRenaming(true);
                }}
              >
                {t("share.device.rename", "Rename")}
              </button>
            )}
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`device-remove-${index}`}
              onClick={() => setConfirming(true)}
            >
              {t("share.device.remove", "Remove device")}
            </button>
          </>
        )}
      </span>
    </li>
  );
}

/** The Devices section of Settings. */
export function DevicesSettingsSection() {
  useLang();
  const devices = pairedDevices();
  const [list, setList] = useState<PairRecord[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      void devices.list().then((l) => alive && setList(l));
    };
    load();
    const off = devices.subscribe(load);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return (
    <section aria-labelledby="settings-devices" data-testid="settings-devices">
      <h3 id="settings-devices">{t("settings.section.devices", "Paired devices")}</h3>
      {list !== null && list.length === 0 && (
        <p class="settings-note" data-testid="devices-empty">
          {t("share.devices.empty", "No paired devices yet.")}
        </p>
      )}
      {list !== null && list.length > 0 && (
        <ul class="share-list" data-testid="devices-list">
          {list.map((r, i) => (
            <DeviceItem key={r.deviceId} record={r} index={i} />
          ))}
        </ul>
      )}
      <div class="dialog-actions">
        <button type="button" class="btn" data-testid="pair-open" onClick={() => openPairing()}>
          {t("share.devices.pair", "Pair a device…")}
        </button>
      </div>
    </section>
  );
}
