// "Share notes…": pick the notes, see what goes in, save a share bundle (.zip) or an encrypted one (.zip.age), or send
// the bundle to a paired device, lock it for paired devices only, or show it as animated QR codes for another device's
// camera. The passphrase of an encrypted file lives only in this component's state: it is
// shown, never logged and never stored, and it is dropped when the dialog closes. A bundle sent to a device travels
// inside the end-to-end encrypted session, so it needs no passphrase.
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { formatSize } from "../attachments/kinds";
import { getLabelDefs } from "../labels/store";
import { allEntries, getBackend, selectedId, visibleNotes } from "../notes/store";
import { getSettings } from "../settings";
import { showToast } from "../shell/toast";
import { saveBytes } from "../io/download";
import { readCurrentVersion } from "../update/check";
import { FormDialog } from "../sidebar/dialogs";
import { groupChoices, type GroupChoice } from "../sidebar/groups";
import { countShareBlobs, readShareBlobs, readShareNotes } from "./collect";
import { ShareEncryptError, encryptInWorker, loadAge } from "./ageClient";
import { QrSenderView } from "./qr/QrSenderView";
import {
  buildShare,
  encryptedFileName,
  passphraseLength,
  passphraseProblem,
  scopeIds,
  shareCreated,
  usedLabels,
  type ShareScope,
} from "./plan";
import { onShareRequest, type ShareRequest } from "./request";
import { pairedDevices, type PairRecord } from "./devices-store";
import { setSendPanelDevice } from "./receive/ui-state";
import { shareSessions } from "./session/app";
import type { SendJobView } from "./session/manager";
import {
  ForwardQuestion,
  PathBadge,
  SessionHostGate,
  anyRelayUsable,
  percent,
  useShareSessions,
} from "./session/ui";
import "./share.css";

type Output = "file" | "encrypted" | "forDevices" | "qr" | "device";
type PassMode = "generated" | "own";
type AgeLib = Awaited<ReturnType<typeof loadAge>>;

interface Preview {
  notes: number;
  attachments: number;
  bytes: number;
  labels: string[];
}

const encoder = new TextEncoder();

function sendStatusText(job: SendJobView): string {
  const device = job.deviceName;
  switch (job.status) {
    case "waiting":
      return t(
        "share.device.waiting",
        "Waiting for {device}. Open Postapad there and choose File > Receive from devices.",
        { device },
      );
    case "connecting":
      return t("share.device.connecting", "Connecting to {device}…", { device });
    case "sending":
      return job.total === 0
        ? t("share.device.asking", "Waiting for {device} to accept…", { device })
        : t("share.device.sending", "Sending to {device}: {percent}%", {
            device,
            percent: percent(job.done, job.total),
          });
    case "done":
      return t("share.device.sent", "Sent to {device}.", { device });
    case "canceled":
      return t("share.device.canceled", "Sending was stopped.");
    case "failed":
      switch (job.error) {
        case "declined":
          return t("share.device.declined", "{device} declined.", { device });
        case "no-path":
          return t(
            "share.device.noPath",
            "No connection to {device} could be made. Try again on the same network, or use a relay that passes data along.",
            { device },
          );
        case "forward-disabled":
          return t(
            "share.device.forwardDisabled",
            "The relay does not pass data along, and no direct connection to {device} could be made. Try again on the same network, or use another relay.",
            { device },
          );
        case "quota-exceeded":
          return t(
            "share.device.quotaExceeded",
            "The relay's data allowance is used up for now, so nothing could be passed along to {device}. Try again later or use another relay.",
            { device },
          );
        case "unreachable":
          return t(
            "share.device.unreachable",
            "{device} answers, but no connection for sending could be opened. Try again on the same network, or use a relay that passes data along.",
            { device },
          );
        case "no-relay":
          return t("share.device.noRelay", "Turn on a relay in Settings > Sharing first.");
        case "rejected":
          return t("share.device.rejected", "{device} could not take this bundle.", { device });
        default:
          return t("share.device.failed", "Sending failed. Nothing was changed on {device}.", {
            device,
          });
      }
  }
}

function encryptErrorText(err: unknown): string {
  const code = err instanceof ShareEncryptError ? err.code : "";
  if (code === "weak-passphrase") return t("share.error.weak", "The passphrase is too short.");
  return t("share.error.encrypt", "The file could not be encrypted. Nothing was saved.");
}

export function ShareDialog() {
  useLang();
  const [req, setReq] = useState<ShareRequest | null>(null);
  const [scope, setScope] = useState<ShareScope>("all");
  const [group, setGroup] = useState("");
  const [choices, setChoices] = useState<GroupChoice[]>([]);
  const [withAttachments, setWithAttachments] = useState(true);
  const [output, setOutput] = useState<Output>("file");
  const [passMode, setPassMode] = useState<PassMode>("generated");
  const [generated, setGenerated] = useState("");
  const [own, setOwn] = useState("");
  const [age, setAge] = useState<AgeLib | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [devices, setDevices] = useState<PairRecord[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  // Devices whose keys lock the file (or the QR codes); the bundle then opens only on those devices.
  const [keyIds, setKeyIds] = useState<string[]>([]);
  const [qrLock, setQrLock] = useState(false);
  const [qr, setQr] = useState<{ data: Uint8Array; age: boolean } | null>(null);
  const [jobId, setJobId] = useState<number | null>(null);
  const sessions = useShareSessions();
  const job = jobId === null ? null : (sessions.jobs.find((j) => j.id === jobId) ?? null);
  const noteId = req?.noteId ?? selectedId();

  const open = req !== null;

  // A new request: start from its scope, forget everything about an earlier share (the passphrase included).
  useEffect(() => {
    onShareRequest((r) => {
      const current = r.noteId ?? selectedId();
      setScope(r.scope ?? (r.noteId !== undefined || current !== null ? "current" : "all"));
      setGroup(r.group ?? "");
      setOutput("file");
      setPassMode("generated");
      setGenerated("");
      setOwn("");
      setSaved(null);
      setError(null);
      setPreview(null);
      setJobId(null);
      setKeyIds([]);
      setQrLock(false);
      setQr(null);
      setReq(r);
      void pairedDevices()
        .list()
        .then((list) => {
          setDevices(list);
          setDeviceId(list.length === 1 ? list[0]!.deviceId : null);
          setKeyIds(list.length === 1 ? [list[0]!.deviceId] : []);
        })
        .catch(() => setDevices([]));
      void getBackend()
        .listGroups()
        .then((g) => setChoices(groupChoices(g)))
        .catch((err: unknown) => console.warn("could not read the groups", err));
    });
    return () => onShareRequest(null);
  }, []);

  // The age library is loaded, and a passphrase made, only when an encrypted output is chosen.
  const needsAge = output === "encrypted" || output === "forDevices" || (output === "qr" && qrLock);
  useEffect(() => {
    if (!open || !needsAge || age) return;
    let live = true;
    void loadAge().then(
      (lib) => live && setAge(lib),
      () => live && setError(encryptErrorText(null)),
    );
    return () => {
      live = false;
    };
  }, [open, needsAge, age]);
  useEffect(() => {
    if (open && output === "encrypted" && age && generated === "")
      setGenerated(age.generateSharePassphrase());
  }, [open, output, age, generated]);

  const ids = open
    ? scopeIds(scope, allEntries(), {
        currentId: noteId,
        shownIds: visibleNotes().map((e) => e.id),
        group,
      })
    : [];
  const idKey = ids.join(",");

  // What goes in: counts, attachment size and the labels the notes use.
  useEffect(() => {
    if (!open) return;
    const run = { live: true };
    setPreview(null);
    void (async () => {
      const b = getBackend();
      const notes = await readShareNotes(b, ids);
      const blobs = withAttachments ? await countShareBlobs(b, ids) : { count: 0, bytes: 0 };
      const text = notes.reduce((n, x) => n + encoder.encode(x.text).length, 0);
      const used = usedLabels(
        notes.map((n) => n.text),
        getLabelDefs(),
      );
      if (run.live)
        setPreview({
          notes: notes.length,
          attachments: blobs.count,
          bytes: text + blobs.bytes,
          labels: used.map((l) => l.name),
        });
    })().catch((err: unknown) => {
      console.warn("could not read the notes to share", err);
      if (run.live) setError(t("share.error.read", "The notes could not be read."));
    });
    return () => {
      run.live = false;
    };
    // `idKey` stands for `ids`.
  }, [open, idKey, withAttachments]);

  const passphrase = passMode === "generated" ? generated : own;
  const min = age?.SHARE_PASSPHRASE_MIN_CHARS ?? 12;
  const weak = output === "encrypted" && passphraseProblem(passphrase, min) !== null;
  const empty = preview !== null && preview.notes === 0;
  const sendable = output !== "device" || (deviceId !== null && anyRelayUsable());
  const lockedForDevices = output === "forDevices" || (output === "qr" && qrLock);
  const notReady =
    preview === null ||
    empty ||
    (output === "encrypted" && (!age || weak)) ||
    (lockedForDevices && (!age || keyIds.length === 0)) ||
    !sendable;
  const shown = saved !== null || job !== null || qr !== null;
  const jobActive =
    job !== null &&
    (job.status === "waiting" || job.status === "connecting" || job.status === "sending");

  // Questions about this send are answered here while the dialog shows it.
  useEffect(() => {
    setSendPanelDevice(open && job !== null && jobActive ? job.deviceId : null);
    return () => setSendPanelDevice(null);
  }, [open, job?.deviceId, jobActive]);

  const close = () => {
    // A send to a device goes on after the dialog closes; its questions then appear in the Receive dialog.
    abort.current?.abort();
    const opener = req?.opener;
    setReq(null);
    setGenerated("");
    setOwn("");
    setBusy(false);
    setQr(null);
    opener?.focus();
  };

  const save = async (): Promise<void> => {
    if (busy || notReady) return;
    setBusy(true);
    setError(null);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const b = getBackend();
      const notes = await readShareNotes(b, ids);
      const blobs = withAttachments ? await readShareBlobs(b, ids) : [];
      const built = buildShare({
        notes,
        blobs,
        labels: getLabelDefs(),
        strategy: getSettings().filenameMode,
        created: shareCreated(new Date()),
        generator: `postapad-web ${readCurrentVersion() || "dev"}`,
      });
      if (output === "device") {
        if (deviceId === null || ctl.signal.aborted) return;
        setJobId(shareSessions().send(deviceId, built.bytes, built.fileName));
        return;
      }
      let name = built.fileName;
      let bytes = built.bytes;
      if (lockedForDevices) {
        const lib = age ?? (await loadAge());
        const recipients = devices
          .filter((d) => keyIds.includes(d.deviceId))
          .map((d) => lib.ageRecipientFromPublic(d.agePublic));
        bytes = await lib.encryptShareBundle(built.bytes, { recipients });
        if (ctl.signal.aborted) return;
        if (output === "qr") {
          setQr({ data: bytes, age: true });
          return;
        }
        name = encryptedFileName(name);
      } else if (output === "qr") {
        setQr({ data: bytes, age: false });
        return;
      }
      let type = lockedForDevices ? "application/octet-stream" : "application/zip";
      if (output === "encrypted") {
        bytes = await encryptInWorker(built.bytes, passphrase, ctl.signal);
        name = encryptedFileName(name);
        type = "application/octet-stream";
      }
      if (ctl.signal.aborted) return;
      const ok = await saveBytes(name, bytes, type);
      if (ok) {
        setSaved(name);
        showToast(t("share.saved", "Saved {name}", { name }));
      }
    } catch (err) {
      if (err instanceof ShareEncryptError && err.code === "aborted") return;
      // Never the passphrase: the error text is not logged, only its kind.
      console.warn("share failed", err instanceof ShareEncryptError ? err.code : err);
      setError(
        output === "encrypted" && err instanceof ShareEncryptError
          ? encryptErrorText(err)
          : lockedForDevices
            ? t("share.error.encrypt", "The file could not be encrypted. Nothing was saved.")
            : t("share.error.save", "The file could not be saved. Nothing was lost."),
      );
    } finally {
      setBusy(false);
    }
  };

  const copy = (): void => {
    navigator.clipboard.writeText(passphrase).then(
      () => showToast(t("share.passphrase.copied", "Passphrase copied")),
      () =>
        showToast(
          t("share.passphrase.copyFailed", "Could not copy. Select the passphrase and copy it."),
        ),
    );
  };

  const scopeLabel: Record<ShareScope, string> = {
    current: t("share.scope.current", "This note"),
    shown: t("share.scope.shown", "Notes listed in the sidebar"),
    group: t("share.scope.group", "A group, with its subgroups"),
    all: t("share.scope.all", "All notes"),
  };
  const scopes: ShareScope[] = ["current", "shown", "group", "all"];

  return (
    <FormDialog
      open={open}
      testid="share-dialog"
      title={t("share.title", "Share notes")}
      confirm={
        saved !== null || qr !== null || (job !== null && !jobActive)
          ? t("share.done", "Done")
          : busy || jobActive
            ? t("share.working", "Working…")
            : output === "encrypted" || output === "forDevices"
              ? t("share.saveEncrypted", "Save encrypted file")
              : output === "device"
                ? t("share.send", "Send")
                : output === "qr"
                  ? t("share.showQr", "Show QR codes")
                  : t("share.saveFile", "Save file")
      }
      confirmDisabled={saved === null && job === null && qr === null ? busy || notReady : jobActive}
      cancelLabel={shown ? t("share.close", "Close") : undefined}
      error={error}
      onCancel={close}
      onSubmit={() => (shown ? close() : void save())}
    >
      <fieldset class="share-fieldset" disabled={busy || shown}>
        <legend>{t("share.what", "What to share")}</legend>
        {scopes.map((s) => (
          <label key={s} class="share-radio">
            <input
              type="radio"
              name="share-scope"
              data-testid={`share-scope-${s}`}
              checked={scope === s}
              disabled={s === "current" && noteId === null}
              onChange={() => setScope(s)}
            />{" "}
            {scopeLabel[s]}
          </label>
        ))}
        {scope === "group" && (
          <label class="group-field">
            <span>{t("group.target", "Group")}</span>
            <select
              class="field"
              data-testid="share-group"
              value={group}
              onChange={(e) => setGroup(e.currentTarget.value)}
            >
              {choices.map((c) => (
                <option key={c.path} value={c.path}>
                  {c.label ?? t("share.group.all", "Top level (every group)")}
                </option>
              ))}
            </select>
          </label>
        )}
        <label class="share-radio">
          <input
            type="checkbox"
            data-testid="share-attachments"
            checked={withAttachments}
            onChange={(e) => setWithAttachments(e.currentTarget.checked)}
          />{" "}
          {t("share.attachments", "Include attachments")}
        </label>
      </fieldset>

      <div class="share-summary" data-testid="share-summary" aria-live="polite">
        {preview === null ? (
          <span>{t("share.counting", "Counting…")}</span>
        ) : empty ? (
          <span>{t("share.empty", "No notes to share here.")}</span>
        ) : (
          <>
            <span data-testid="share-count-notes">
              {preview.notes === 1
                ? t("share.summary.noteOne", "1 note")
                : t("share.summary.notes", "{count} notes", { count: preview.notes })}
            </span>
            {withAttachments && (
              <span data-testid="share-count-attachments">
                {preview.attachments === 1
                  ? t("share.summary.attachmentOne", "1 attachment")
                  : t("share.summary.attachments", "{count} attachments", {
                      count: preview.attachments,
                    })}
              </span>
            )}
            <span data-testid="share-size">{formatSize(preview.bytes)}</span>
            <span data-testid="share-labels">
              {preview.labels.length === 0
                ? t("share.summary.noLabels", "No labels")
                : t("share.summary.labels", "Labels: {names}", {
                    names: preview.labels.join(", "),
                  })}
            </span>
          </>
        )}
      </div>

      <fieldset class="share-fieldset" disabled={busy || shown}>
        <legend>{t("share.how", "How")}</legend>
        <label class="share-radio">
          <input
            type="radio"
            name="share-output"
            data-testid="share-output-file"
            checked={output === "file"}
            onChange={() => setOutput("file")}
          />{" "}
          {t("share.output.file", "File (.zip)")}
        </label>
        <label class="share-radio">
          <input
            type="radio"
            name="share-output"
            data-testid="share-output-encrypted"
            checked={output === "encrypted"}
            onChange={() => setOutput("encrypted")}
          />{" "}
          {t("share.output.encrypted", "Encrypted file (.zip.age)")}
        </label>
        <label class="share-radio">
          <input
            type="radio"
            name="share-output"
            data-testid="share-output-device"
            checked={output === "device"}
            onChange={() => setOutput("device")}
          />{" "}
          {t("share.output.device", "Send to a paired device")}
        </label>
        <label class="share-radio">
          <input
            type="radio"
            name="share-output"
            data-testid="share-output-fordevices"
            checked={output === "forDevices"}
            onChange={() => setOutput("forDevices")}
          />{" "}
          {t("share.output.forDevices", "Encrypted file for paired devices only")}
        </label>
        <label class="share-radio">
          <input
            type="radio"
            name="share-output"
            data-testid="share-output-qr"
            checked={output === "qr"}
            onChange={() => {
              setOutput("qr");
              // Codes carry little data: attachments are left out unless the user asks for them again.
              setWithAttachments(false);
            }}
          />{" "}
          {t("share.output.qr", "Show as QR codes (another device scans them)")}
        </label>
      </fieldset>

      {output === "device" && (
        <fieldset class="share-fieldset" disabled={busy || job !== null}>
          <legend>{t("share.device.to", "Send to")}</legend>
          {devices.length === 0 ? (
            <p class="settings-note" data-testid="share-no-devices">
              {t(
                "share.device.none",
                "No paired devices yet. Pair one in Settings > Paired devices.",
              )}
            </p>
          ) : (
            devices.map((d, i) => (
              <label key={d.deviceId} class="share-radio">
                <input
                  type="radio"
                  name="share-device"
                  data-testid={`share-device-${i}`}
                  checked={deviceId === d.deviceId}
                  onChange={() => setDeviceId(d.deviceId)}
                />{" "}
                {d.name}
              </label>
            ))
          )}
          {devices.length > 0 && !anyRelayUsable() && (
            <p class="settings-note" data-testid="share-device-no-relay">
              {t("share.device.noRelay", "Turn on a relay in Settings > Sharing first.")}
            </p>
          )}
          {job === null && <SessionHostGate purpose="send" />}
          <p class="share-note">
            {t(
              "share.device.note",
              "The other device must have Postapad open and accept. The notes travel end-to-end encrypted.",
            )}
          </p>
        </fieldset>
      )}

      {job !== null && (
        <div
          class="share-summary"
          data-testid="share-send"
          data-status={job.status}
          aria-live="polite"
        >
          <span data-testid="share-send-status">{sendStatusText(job)}</span>
          {jobActive && <PathBadge path={job.path} testId="share-send-path" />}
          {job.status === "sending" && job.total > 0 && (
            <progress class="session-progress" max={100} value={percent(job.done, job.total)} />
          )}
          {sessions.questions
            .filter((q) => q.deviceId === job.deviceId)
            .map((q, i) => (
              <ForwardQuestion key={q.key} q={q} index={i} />
            ))}
          {job.status === "failed" &&
            (job.error === "unreachable" ||
              job.error === "quota-exceeded" ||
              job.error === "forward-disabled" ||
              job.error === "no-path") && (
              <button
                type="button"
                class="btn btn--sm"
                data-testid="share-send-retry"
                onClick={() => {
                  setJobId(null);
                  void save();
                }}
              >
                {t("share.device.retry", "Retry")}
              </button>
            )}
          {jobActive && (
            <button
              type="button"
              class="btn btn--sm"
              data-testid="share-send-cancel"
              onClick={() => shareSessions().cancel(job.id)}
            >
              {t("share.device.cancel", "Stop sending")}
            </button>
          )}
        </div>
      )}

      {output === "qr" && (
        <fieldset class="share-fieldset" disabled={busy || shown} data-testid="share-qr-options">
          <legend>{t("share.qr.options", "QR codes")}</legend>
          <label class="share-radio">
            <input
              type="checkbox"
              data-testid="share-qr-lock"
              checked={qrLock}
              disabled={devices.length === 0}
              onChange={(e) => setQrLock(e.currentTarget.checked)}
            />{" "}
            {t("share.qr.lock", "Lock for paired devices")}
          </label>
          {!qrLock && (
            <p class="share-note" data-testid="share-qr-plain-note">
              {t(
                "share.qr.plain",
                "Without a lock, anyone whose camera sees the codes can read the notes. Lock them for a paired device when others might see the screen.",
              )}
            </p>
          )}
          <p class="share-note">
            {t(
              "share.qr.size",
              "Best for a few notes. Large shares take minutes to scan; use a file or a paired device for those.",
            )}
          </p>
        </fieldset>
      )}

      {lockedForDevices && (
        <fieldset class="share-fieldset" disabled={busy || shown} data-testid="share-key-devices">
          <legend>{t("share.keys.to", "Only these devices can open it")}</legend>
          {devices.length === 0 ? (
            <p class="settings-note" data-testid="share-keys-none">
              {t(
                "share.device.none",
                "No paired devices yet. Pair one in Settings > Paired devices.",
              )}
            </p>
          ) : (
            devices.map((d, i) => (
              <label key={d.deviceId} class="share-radio">
                <input
                  type="checkbox"
                  data-testid={`share-key-device-${i}`}
                  checked={keyIds.includes(d.deviceId)}
                  onChange={(e) =>
                    setKeyIds(
                      e.currentTarget.checked
                        ? [...keyIds, d.deviceId]
                        : keyIds.filter((x) => x !== d.deviceId),
                    )
                  }
                />{" "}
                {d.name}
              </label>
            ))
          )}
          <p class="share-note">
            {t(
              "share.keys.note",
              "Postapad on those devices opens it with their own key, with no passphrase. You will not be able to open this file yourself.",
            )}
          </p>
        </fieldset>
      )}

      {qr !== null && <QrSenderView data={qr.data} age={qr.age} onClose={close} />}

      {output === "encrypted" && (
        <fieldset class="share-fieldset share-pass" disabled={busy}>
          <legend>{t("share.passphrase", "Passphrase")}</legend>
          <label class="share-radio">
            <input
              type="radio"
              name="share-pass-mode"
              data-testid="share-pass-generated"
              checked={passMode === "generated"}
              onChange={() => setPassMode("generated")}
            />{" "}
            {t("share.passphrase.generated", "Use a generated passphrase")}
          </label>
          <label class="share-radio">
            <input
              type="radio"
              name="share-pass-mode"
              data-testid="share-pass-own"
              checked={passMode === "own"}
              onChange={() => setPassMode("own")}
            />{" "}
            {t("share.passphrase.own", "Type my own")}
          </label>
          {passMode === "generated" ? (
            <div class="share-pass-row">
              <input
                class="field share-pass-field"
                type="text"
                readOnly
                spellcheck={false}
                autocomplete="off"
                data-testid="share-passphrase"
                aria-label={t("share.passphrase", "Passphrase")}
                value={generated}
              />
              <button
                type="button"
                data-testid="share-pass-copy"
                onClick={copy}
                disabled={generated === ""}
              >
                {t("share.passphrase.copy", "Copy")}
              </button>
              <button
                type="button"
                data-testid="share-pass-new"
                onClick={() => age && setGenerated(age.generateSharePassphrase())}
                disabled={!age}
              >
                {t("share.passphrase.new", "New")}
              </button>
            </div>
          ) : (
            <div class="share-pass-row">
              <input
                class="field share-pass-field"
                type="text"
                spellcheck={false}
                autocomplete="off"
                autocapitalize="off"
                data-testid="share-passphrase-own"
                aria-label={t("share.passphrase", "Passphrase")}
                value={own}
                onInput={(e) => setOwn(e.currentTarget.value)}
              />
              <span class="share-pass-count" data-testid="share-pass-count">
                {passphraseLength(own)} / {min}
              </span>
            </div>
          )}
          <p class="share-note" data-testid="share-pass-note">
            {t(
              "share.passphrase.note",
              "Postapad does not keep this passphrase. Write it down and give it to the person you share with another way. Nobody can open the file without it.",
            )}
          </p>
          {weak && passMode === "own" && (
            <p class="group-form-error" data-testid="share-pass-short">
              {t("share.passphrase.short", "Use at least {min} characters.", { min })}
            </p>
          )}
        </fieldset>
      )}

      {saved !== null && (
        <p class="share-saved" role="status" data-testid="share-saved">
          {t("share.saved.line", "Saved as {name}.", { name: saved })}
        </p>
      )}
    </FormDialog>
  );
}
