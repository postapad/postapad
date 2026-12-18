// "Connect to vault" > paired home: open a vault on one of your own paired computers through the relay. Pick the paired
// device, enter the invite code its owner made (Settings > Remote access on that computer) the first time, and the vault
// is remembered. Pairing alone does not open anything: the computer's server only serves devices that are members.
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n";
import { isComposingKey } from "../ime-key";
import { pairedDevices, type PairRecord } from "../share/devices-store";
import {
  forgetPeerVault,
  listPeerVaults,
  peerUrl,
  subscribePeerVaults,
  type PeerVaultRecord,
} from "../storage/peer-vaults";
import { connectErrorId, type ConnectErrorId } from "./connect-flow";
import { connectErrorText } from "./connect-messages";
import { useRemoteStatus } from "./remote-status";
import { isActiveRemote, leaveRemoteVault, switchToRemoteVault } from "./remote-switch";

const open = (r: PeerVaultRecord): Promise<void> =>
  switchToRemoteVault({ url: peerUrl(r.deviceId), vault: r.vault });

export function PairedHome({ ownName }: { ownName: string }) {
  const [devices, setDevices] = useState<PairRecord[]>([]);
  const [list, setList] = useState(listPeerVaults());
  const [device, setDevice] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState(ownName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ConnectErrorId | null>(null);
  const [found, setFound] = useState<PeerVaultRecord[] | null>(null);
  const status = useRemoteStatus();
  useEffect(() => {
    void pairedDevices()
      .list()
      .then((d) => {
        setDevices(d);
        setDevice((cur) => cur || d[0]?.deviceId || "");
      })
      .catch(() => undefined);
    return subscribePeerVaults(() => setList(listPeerVaults()));
  }, []);
  useEffect(() => {
    if (name === "") setName(ownName);
  }, [ownName, name]);

  const join = async (): Promise<void> => {
    if (busy || device === "") return;
    if (name.trim() === "") {
      setError("need-name");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const app = await import("../storage/peer-app");
      const records = await app.joinHome({
        deviceId: device,
        name: name.trim(),
        ...(code.trim() !== "" ? { code: code.trim() } : {}),
      });
      setCode("");
      setFound(records);
    } catch (e) {
      const id = connectErrorId(e);
      setError(id === "unreachable" ? "no-home" : id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="profiles-section" data-testid="connect-paired">
      <h3>{t("remote.paired.title", "A paired computer")}</h3>
      <p class="connect-hint">
        {t(
          "remote.paired.hint",
          'Open the vault of a computer you paired with, through the relay. On that computer, turn on Settings > Remote access and "Also reachable through paired devices\' relay", and make an invite code for this device.',
        )}
      </p>
      {devices.length === 0 ? (
        <p class="connect-hint" data-testid="connect-paired-none">
          {t("remote.paired.none", "No paired devices yet. Pair a device first (Share > Devices).")}
        </p>
      ) : (
        <form
          class="connect-form"
          data-testid="connect-paired-form"
          onSubmit={(e) => {
            e.preventDefault();
            void join();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && isComposingKey(e)) e.preventDefault();
          }}
        >
          <label class="connect-field">
            <span>{t("remote.paired.device", "Paired computer")}</span>
            <select
              class="field"
              data-testid="connect-paired-device"
              value={device}
              onChange={(e) => setDevice(e.currentTarget.value)}
            >
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label class="connect-field">
            <span>{t("remote.paired.code", "Invite code (first time only)")}</span>
            <input
              type="text"
              class="field"
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              data-testid="connect-paired-code"
              value={code}
              onInput={(e) => {
                setCode(e.currentTarget.value);
                setError(null);
              }}
            />
          </label>
          <label class="connect-field">
            <span>{t("remote.name", "Name of this device")}</span>
            <input
              type="text"
              class="field"
              autocomplete="off"
              data-testid="connect-paired-name"
              value={name}
              onInput={(e) => {
                setName(e.currentTarget.value);
                setError(null);
              }}
            />
          </label>
          {error !== null && (
            <p class="connect-error" role="alert" data-testid="connect-paired-error">
              {connectErrorText(error)}
            </p>
          )}
          <div class="connect-actions">
            <button
              type="submit"
              class="btn btn--primary"
              data-testid="connect-paired-join"
              disabled={busy || device === ""}
            >
              {busy
                ? t("remote.paired.joining", "Connecting…")
                : t("remote.paired.join", "Connect")}
            </button>
          </div>
        </form>
      )}
      {found !== null && found.length === 0 && (
        <p class="connect-hint">
          {t("remote.paired.empty", "That computer has no vault for this device.")}
        </p>
      )}
      {list.length > 0 && (
        <ul class="connect-vaults" data-testid="connect-paired-vaults">
          {list.map((r, i) => {
            const here =
              status.active && isActiveRemote({ url: peerUrl(r.deviceId), vault: r.vault });
            return (
              <li class="connect-vault" key={`${r.deviceId}|${r.vault}`}>
                <span class="connect-vault-name">
                  {t("remote.vaultLabel", "{vault} on {host}", {
                    vault: r.vault,
                    host: r.deviceName,
                  })}
                </span>
                {!here && (
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid={`connect-paired-open-${String(i)}`}
                    onClick={() => void open(r)}
                  >
                    {t("remote.open", "Open")}
                  </button>
                )}
                <button
                  type="button"
                  class="btn btn--sm"
                  data-testid={`connect-paired-forget-${String(i)}`}
                  onClick={() => {
                    forgetPeerVault(r.deviceId, r.vault);
                    if (here) void leaveRemoteVault();
                  }}
                >
                  {t("remote.forget", "Forget on this device…")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
