// Settings > Remote access (desktop only): the open vault's embedded server, off by default. The page names a bind
// choice and a port; the desktop shell picks the address, asks before listening beyond this computer, and runs the
// owner methods (invites, members) for this computer's user, who is the vault's only owner. Hidden in the browser and
// on desktop shells without the `remoteAccess` group. No address is part of the code: the one shown comes from where
// the server listens.
import { useEffect, useState } from "preact/hooks";
import {
  DEFAULT_REMOTE_PORT,
  REMOTE_ACCESS_SHELL_API,
  REMOTE_INVITE_ROLES,
  REMOTE_INVITE_TTLS,
  REMOTE_PORT_MAX,
  REMOTE_PORT_MIN,
  type DesktopRemoteAccess,
  type RemoteAccessError,
  type RemoteAccessState,
  type RemoteAdminMethod,
  type RemoteBind,
  type RemoteInviteRole,
} from "@postapad/core";
import { t, useLang } from "../../i18n";
import { getPlatform } from "../../platform";
import { getSettings, setSettings, subscribeSettings } from "../store";
import "./remote-access.css";

/** The shell's remote access group, or null in the browser and on older shells. */
export function remoteAccessApi(): DesktopRemoteAccess | null {
  const d = getPlatform().desktop;
  if (!d || d.shellApi < REMOTE_ACCESS_SHELL_API) return null;
  return d.remoteAccess ?? null;
}

interface InviteRow {
  readonly id: string;
  readonly role: string;
  readonly expiresAt: number;
  readonly usedAt: number | null;
}

interface MemberRow {
  readonly deviceId: string;
  readonly name: string;
  readonly person: string;
  readonly role: string;
  readonly fingerprint: string;
}

interface CreatedInvite {
  readonly code: string;
  readonly expiresAt: number;
  readonly fingerprint: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

function invitesOf(v: unknown): InviteRow[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: unknown) => {
    if (x === null || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    return [
      {
        id: str(o.id),
        role: str(o.role),
        expiresAt: num(o.expiresAt),
        usedAt: typeof o.usedAt === "number" ? o.usedAt : null,
      },
    ];
  });
}

function membersOf(v: unknown): MemberRow[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: unknown) => {
    if (x === null || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    return [
      {
        deviceId: str(o.deviceId),
        name: str(o.name),
        person: str(o.person),
        role: str(o.role),
        fingerprint: str(o.fingerprint),
      },
    ];
  });
}

function bindLabel(b: RemoteBind): string {
  switch (b) {
    case "loopback":
      return t("remoteAccess.bind.loopback", "This computer only");
    case "lan":
      return t("remoteAccess.bind.lan", "All networks (LAN)");
    case "tailscale":
      return t("remoteAccess.bind.tailscale", "Tailscale address");
  }
}

function errorText(e: RemoteAccessError): string {
  switch (e) {
    case "unsupported":
      return t(
        "remoteAccess.error.unsupported",
        "This version of the desktop app cannot share a vault with other devices.",
      );
    case "no-vault":
      return t("remoteAccess.error.noVault", "Open a vault first.");
    case "port-in-use":
      return t(
        "remoteAccess.error.portInUse",
        "Another program uses that port. Choose another port and turn remote access on again.",
      );
    case "no-tailscale":
      return t(
        "remoteAccess.error.noTailscale",
        "This computer has no Tailscale address. Start Tailscale, or choose another option.",
      );
    case "declined":
      return t("remoteAccess.error.declined", "Remote access stays off.");
    case "failed":
      return t("remoteAccess.error.failed", "Remote access could not start. Try again.");
  }
}

function adminErrorText(code: string): string {
  if (code === "unavailable")
    return t(
      "remoteAccess.admin.unavailable",
      "Turn remote access on to manage invites and devices.",
    );
  if (code === "not-found")
    return t("remoteAccess.admin.notFound", "That device or invite is no longer there.");
  return t("remoteAccess.admin.failed", "That did not work. Try again.");
}

function roleLabel(role: string): string {
  if (role === "viewer") return t("remoteAccess.role.viewer", "Can view");
  if (role === "owner") return t("remoteAccess.role.owner", "Owner");
  return t("remoteAccess.role.editor", "Can edit");
}

function ttlLabel(minutes: number): string {
  if (minutes === 10) return t("remoteAccess.ttl.10m", "10 minutes");
  if (minutes === 60) return t("remoteAccess.ttl.1h", "1 hour");
  return t("remoteAccess.ttl.1d", "1 day");
}

function useRemoteState(api: DesktopRemoteAccess): RemoteAccessState | null {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  useEffect(() => {
    let alive = true;
    const off = api.onState((s) => {
      if (alive) setState(s);
    });
    api.state().then(
      (s) => {
        if (alive) setState(s);
      },
      () => undefined,
    );
    return () => {
      alive = false;
      off();
    };
  }, [api]);
  return state;
}

export function RemoteAccessSection() {
  useLang();
  const api = remoteAccessApi();
  if (api === null) return null;
  return (
    <section aria-labelledby="settings-remote" data-testid="settings-remote">
      <h3 id="settings-remote">{t("settings.section.remote", "Remote access")}</h3>
      <RemoteAccessBody api={api} />
    </section>
  );
}

function RemoteAccessBody({ api }: { api: DesktopRemoteAccess }) {
  const state = useRemoteState(api);
  const [draftBind, setBind] = useState<RemoteBind>("loopback");
  const [draftPort, setPort] = useState(String(DEFAULT_REMOTE_PORT));
  const [busy, setBusy] = useState(false);
  // The fields show what main reports (the stored choice) until the user edits them. Derived on every render, not copied
  // by an effect: a deferred effect from an earlier render could otherwise overwrite a port typed just before it ran.
  const [edited, setEdited] = useState(false);
  const bind = edited || state === null ? draftBind : state.config.bind;
  const port = edited || state === null ? draftPort : String(state.config.port);
  if (state === null) return null;
  if (!state.available) {
    return (
      <p class="settings-note" data-testid="remote-unavailable">
        {errorText("unsupported")}
      </p>
    );
  }
  const portNum = Number(port);
  const portOk =
    Number.isSafeInteger(portNum) && portNum >= REMOTE_PORT_MIN && portNum <= REMOTE_PORT_MAX;
  const toggle = async (on: boolean): Promise<void> => {
    if (on && !portOk) return;
    setBusy(true);
    try {
      await (on ? api.start({ bind, port: portNum }) : api.stop());
      setEdited(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p class="settings-note">
        {t(
          "remoteAccess.intro",
          "Let your other devices open and edit this vault while Postapad runs here. Only devices you invite can join, and every connection is encrypted. Off by default.",
        )}
      </p>
      <div class="settings-row">
        <label for="remote-on">{t("remoteAccess.on", "Let invited devices connect")}</label>
        <input
          id="remote-on"
          type="checkbox"
          data-testid="remote-on"
          checked={state.running}
          disabled={busy || (!state.running && !portOk)}
          onChange={(e) => void toggle(e.currentTarget.checked)}
        />
      </div>
      <div class="settings-row">
        <label for="remote-bind">{t("remoteAccess.bind", "Listen on")}</label>
        <select
          id="remote-bind"
          data-testid="remote-bind"
          value={bind}
          disabled={busy || state.running}
          onChange={(e) => {
            setBind(e.currentTarget.value as RemoteBind);
            setPort(port);
            setEdited(true);
          }}
        >
          {(["loopback", "lan", "tailscale"] as const).map((b) => (
            <option key={b} value={b}>
              {bindLabel(b)}
            </option>
          ))}
        </select>
      </div>
      {bind !== "loopback" && (
        <p class="settings-note remote-warning" role="note" data-testid="remote-bind-warning">
          {t(
            "remoteAccess.bind.warning",
            "This listens beyond this computer: anyone who can reach it can try to connect, and Postapad asks you first. Devices other than this computer connect only over HTTPS, so put HTTPS in front (for example a reverse proxy). For Tailscale, 'This computer only' with 'tailscale serve' is simpler.",
          )}
        </p>
      )}
      <div class="settings-row">
        <label for="remote-port">{t("remoteAccess.port", "Port")}</label>
        <input
          id="remote-port"
          type="number"
          inputMode="numeric"
          min={REMOTE_PORT_MIN}
          max={REMOTE_PORT_MAX}
          data-testid="remote-port"
          value={port}
          disabled={busy || state.running}
          onInput={(e) => {
            setBind(bind);
            setPort(e.currentTarget.value);
            setEdited(true);
          }}
        />
      </div>
      {!portOk && (
        <p class="settings-note" role="alert">
          {t("remoteAccess.port.invalid", "Use a port from 1024 to 65535.")}
        </p>
      )}
      {state.running && (
        <p class="settings-note">{t("remoteAccess.stopping", "Turn it off to change these.")}</p>
      )}
      {state.error !== null && (
        <p class="settings-note" role="alert" data-testid="remote-error">
          {errorText(state.error)}
        </p>
      )}
      {state.running && (
        <dl class="remote-facts" data-testid="remote-facts">
          <dt>{t("remoteAccess.address", "Listening on")}</dt>
          <dd>
            <code data-testid="remote-address">{state.address ?? ""}</code>
          </dd>
          <dt>{t("remoteAccess.fingerprint", "Fingerprint")}</dt>
          <dd>
            <code class="pair-fingerprint" data-testid="remote-fingerprint">
              {state.fingerprint ?? ""}
            </code>
          </dd>
        </dl>
      )}
      <TailscaleGuide
        port={state.running ? state.config.port : portOk ? portNum : DEFAULT_REMOTE_PORT}
      />
      {api.peer && <RelayToggle />}
      {state.running && <Invites api={api} fingerprint={state.fingerprint ?? ""} />}
      {state.running && <Members api={api} />}
    </>
  );
}

/** "Also reachable through paired devices' relay": the opt-in exception to listening only while a dialog is open. */
function RelayToggle() {
  const [on, setOn] = useState(getSettings().remoteAccess.viaRelay);
  useEffect(() => subscribeSettings(() => setOn(getSettings().remoteAccess.viaRelay)), []);
  return (
    <>
      <div class="settings-row">
        <label for="remote-relay">
          {t("remoteAccess.relay", "Also reachable through paired devices' relay")}
        </label>
        <input
          id="remote-relay"
          type="checkbox"
          data-testid="remote-relay"
          checked={on}
          onChange={(e) => setSettings({ remoteAccess: { viaRelay: e.currentTarget.checked } })}
        />
      </div>
      <p class="settings-note">
        {t(
          "remoteAccess.relay.note",
          "While Postapad runs here, it stays in the relay rooms of your paired devices (off by default). A paired device still has to be a member: invite it above first. Pairing alone gives no access.",
        )}
      </p>
    </>
  );
}

function TailscaleGuide({ port }: { port: number }) {
  const command = `tailscale serve --bg ${String(port)}`;
  return (
    <details class="remote-tailscale" data-testid="remote-tailscale">
      <summary>{t("remoteAccess.tailscale.title", "Reach this vault through Tailscale")}</summary>
      <p class="settings-note">
        {t(
          "remoteAccess.tailscale.step1",
          "Keep 'This computer only', turn remote access on, then run this command in a terminal on this computer (HTTPS must be enabled for your tailnet):",
        )}
      </p>
      <div class="remote-command">
        <code data-testid="remote-tailscale-command">{command}</code>
        <button type="button" onClick={() => void navigator.clipboard.writeText(command)}>
          {t("remoteAccess.copy", "Copy")}
        </button>
      </div>
      <p class="settings-note">
        {t(
          "remoteAccess.tailscale.step2",
          "Your other devices then connect to https://<this computer's name>.<your tailnet>.ts.net (Tailscale shows the exact address). Compare the fingerprint when a device joins. 'tailscale serve reset' turns it off again.",
        )}
      </p>
    </details>
  );
}

function useAdmin(api: DesktopRemoteAccess) {
  const [error, setError] = useState<string | null>(null);
  const run = async (
    method: RemoteAdminMethod,
    params: Record<string, unknown> = {},
  ): Promise<unknown> => {
    const r = await api.admin(method, params);
    if (r.ok) {
      setError(null);
      return r.value;
    }
    setError(adminErrorText(r.code));
    return undefined;
  };
  return { error, run };
}

function Invites({ api, fingerprint }: { api: DesktopRemoteAccess; fingerprint: string }) {
  const { error, run } = useAdmin(api);
  const [, bump] = useState(0);
  useEffect(() => subscribeSettings(() => bump((n) => n + 1)), []);
  const prefs = getSettings().remoteAccess;
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const [list, setList] = useState<InviteRow[]>([]);
  const refresh = async (): Promise<void> => {
    setList(invitesOf(await run("invites.list")));
  };
  useEffect(() => {
    void refresh();
    // Only on mount: later changes come from this panel's own actions.
  }, []);
  const create = async (): Promise<void> => {
    const v = await run("invites.create", {
      role: prefs.inviteRole,
      ttlMinutes: prefs.inviteTtlMinutes,
    });
    if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      setCreated({
        code: str(o.code),
        expiresAt: num(o.expiresAt),
        fingerprint: str(o.fingerprint),
      });
    }
    await refresh();
  };
  const now = Date.now();
  return (
    <div class="remote-block" data-testid="remote-invites">
      <h4>{t("remoteAccess.invites", "Invite a device")}</h4>
      <div class="settings-row">
        <label for="remote-invite-role">{t("remoteAccess.invite.role", "The device")}</label>
        <select
          id="remote-invite-role"
          data-testid="remote-invite-role"
          value={prefs.inviteRole}
          onChange={(e) =>
            setSettings({
              remoteAccess: { inviteRole: e.currentTarget.value as RemoteInviteRole },
            })
          }
        >
          {REMOTE_INVITE_ROLES.map((r) => (
            <option key={r} value={r}>
              {roleLabel(r)}
            </option>
          ))}
        </select>
      </div>
      <div class="settings-row">
        <label for="remote-invite-ttl">{t("remoteAccess.invite.ttl", "Code valid for")}</label>
        <select
          id="remote-invite-ttl"
          data-testid="remote-invite-ttl"
          value={String(prefs.inviteTtlMinutes)}
          onChange={(e) =>
            setSettings({ remoteAccess: { inviteTtlMinutes: Number(e.currentTarget.value) } })
          }
        >
          {REMOTE_INVITE_TTLS.map((m) => (
            <option key={m} value={String(m)}>
              {ttlLabel(m)}
            </option>
          ))}
        </select>
      </div>
      <button type="button" data-testid="remote-invite-create" onClick={() => void create()}>
        {t("remoteAccess.invite.create", "Create invite code")}
      </button>
      {created !== null && (
        <div class="remote-code" role="status" data-testid="remote-invite-created">
          <p>
            {t(
              "remoteAccess.invite.once",
              "Give this code, with the address and the fingerprint, to the person joining. It is shown only now and works once.",
            )}
          </p>
          <div class="remote-command">
            <code data-testid="remote-invite-code">{created.code}</code>
            <button type="button" onClick={() => void navigator.clipboard.writeText(created.code)}>
              {t("remoteAccess.copy", "Copy")}
            </button>
          </div>
          <p class="settings-note">
            {t("remoteAccess.fingerprint", "Fingerprint")}:{" "}
            <code class="pair-fingerprint">{created.fingerprint || fingerprint}</code>
          </p>
          <button type="button" onClick={() => setCreated(null)}>
            {t("remoteAccess.invite.hide", "Hide code")}
          </button>
        </div>
      )}
      {list.length > 0 && (
        <ul class="remote-list" data-testid="remote-invite-list">
          {list.map((inv) => {
            const status =
              inv.usedAt !== null
                ? t("remoteAccess.invite.used", "Used")
                : inv.expiresAt <= now
                  ? t("remoteAccess.invite.expired", "Expired")
                  : t("remoteAccess.invite.waiting", "Waiting");
            return (
              <li key={inv.id} data-testid="remote-invite-row">
                <span>
                  {roleLabel(inv.role)} · {status}
                </span>
                {inv.usedAt === null && inv.expiresAt > now && (
                  <button
                    type="button"
                    data-testid="remote-invite-revoke"
                    onClick={() => void run("invites.revoke", { id: inv.id }).then(() => refresh())}
                  >
                    {t("remoteAccess.invite.revoke", "Cancel invite")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error !== null && (
        <p class="settings-note" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Members({ api }: { api: DesktopRemoteAccess }) {
  const { error, run } = useAdmin(api);
  const [list, setList] = useState<MemberRow[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const refresh = async (): Promise<void> => {
    setList(membersOf(await run("members.list")));
  };
  useEffect(() => {
    void refresh();
    // Only on mount; the refresh button and this panel's actions load it again.
  }, []);
  return (
    <div class="remote-block" data-testid="remote-members">
      <h4>{t("remoteAccess.members", "Devices with access")}</h4>
      {list.length === 0 ? (
        <p class="settings-note">{t("remoteAccess.members.none", "No device has joined yet.")}</p>
      ) : (
        <ul class="remote-list">
          {list.map((m) => (
            <li key={m.deviceId} data-testid="remote-member-row">
              <span>
                {m.person ? `${m.name} (${m.person})` : m.name}{" "}
                <code class="pair-fingerprint">{m.fingerprint}</code>
              </span>
              <select
                aria-label={t("remoteAccess.member.role", "Access")}
                data-testid="remote-member-role"
                value={m.role}
                onChange={(e) =>
                  void run("members.setRole", {
                    deviceId: m.deviceId,
                    role: e.currentTarget.value,
                  }).then(() => refresh())
                }
              >
                {m.role === "owner" && <option value="owner">{roleLabel("owner")}</option>}
                {REMOTE_INVITE_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roleLabel(r)}
                  </option>
                ))}
              </select>
              {confirming === m.deviceId ? (
                <button
                  type="button"
                  data-testid="remote-member-remove-confirm"
                  onClick={() => {
                    setConfirming(null);
                    void run("members.remove", { deviceId: m.deviceId }).then(() => refresh());
                  }}
                >
                  {t("remoteAccess.member.removeConfirm", "Remove now")}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="remote-member-remove"
                  onClick={() => setConfirming(m.deviceId)}
                >
                  {t("remoteAccess.member.remove", "Remove access")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <button type="button" data-testid="remote-members-refresh" onClick={() => void refresh()}>
        {t("remoteAccess.members.refresh", "Refresh")}
      </button>
      {error !== null && (
        <p class="settings-note" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
