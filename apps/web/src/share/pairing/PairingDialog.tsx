// "Pair a device": show a code, enter a code, show or scan a QR invite, or swap key cards face to face (no network).
// Relay features are offered only while a relay is turned on and the shell allows relay sockets; scanning only where
// the shell allows the camera. The camera and the relay are asked for only after the person picks a flow, and the
// first connection to a relay host in a session asks "Connect to <host>?" first.
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { shellAllowsCamera, shellAllowsRelay } from "../../platform/shell-features";
import { reloadApp } from "../../windows/save-all";
import type { PairRecord } from "../devices-store";
import { deviceIdentity } from "../identity";
import { startScanner, type Scanner } from "../qr/scanner";
import { drawQr } from "../qr/render";
import {
  addRelay,
  confirmHost,
  hostConfirmed,
  relayHost,
  relayList,
  setRelayEnabled,
} from "../relays";
import { appPairingDeps, relayAdmitted } from "./app";
import { decodeInvite, decodeKeyCard, parseCode, qrKind, type KeyCard } from "./codes";
import { PairingError, type PairingErrorCode } from "./engine";
import {
  acceptKeyCard,
  enterCode,
  ownKeyCardText,
  replacePairedDevice,
  scanInvite,
  showCode,
  showInvite,
  type PairingAttempt,
  type Shown,
} from "./service";
import { closePairing, setPairMode, usePairingState, type PairMode } from "./ui";
import "./pairing.css";

// ---- shared pieces ---------------------------------------------------------------------------

/** The relays this page may contact right now. */
export function usableRelays(): string[] {
  if (!shellAllowsRelay()) return [];
  return relayList()
    .filter((r) => r.enabled && relayAdmitted(r.url))
    .map((r) => r.url);
}

function errorText(code: PairingErrorCode): string {
  switch (code) {
    case "wrong-code":
      return t(
        "pair.error.wrongCode",
        "The code did not match. Nothing was paired. Start again with a new code.",
      );
    case "unknown-code":
      return t(
        "pair.error.unknownCode",
        "That code is not known to the relay. It may have been typed wrong, already used, or run out.",
      );
    case "unreachable":
      return t(
        "pair.error.unreachable",
        "The relay could not be reached. Check the address and your connection.",
      );
    case "refused":
      return t("pair.error.refused", "The relay refused the request.");
    case "needs-token":
      return t(
        "pair.error.needsToken",
        "This relay needs an access token. Add it next to the relay in Settings, then start again.",
      );
    case "relay-busy":
      return t(
        "pair.error.relayBusy",
        "The relay is busy right now, or it has already given this device as many codes as it allows. Wait a minute and try again.",
      );
    case "device-conflict":
      return t(
        "pair.error.conflict",
        "A different device with the same identity is already paired. Nothing was changed.",
      );
    case "relay-not-enabled":
      return t(
        "pair.error.relayNotEnabled",
        "That relay is not turned on for this page yet. Turn it on in Settings, then reload.",
      );
    case "timeout":
      return t("pair.error.timeout", "Nobody answered in time. Start again.");
    case "peer-left":
      return t("pair.error.peerLeft", "The other device left before pairing finished.");
    case "cancelled":
      return t("pair.error.cancelled", "Pairing was cancelled.");
    default:
      return t("pair.error.generic", "Pairing did not work. Start again.");
  }
}

type View =
  | { phase: "starting" }
  | { phase: "shown"; shown: Shown }
  | { phase: "working" }
  | { phase: "done"; record: PairRecord }
  | { phase: "error"; code: PairingErrorCode; conflict?: PairingError["conflict"] };

/** Runs a pairing attempt for as long as the view is mounted; leaving the view cancels it. */
function useAttempt(start: () => PairingAttempt | null, key: string) {
  const [view, setView] = useState<View>({ phase: "starting" });
  const [round, setRound] = useState(0);
  useEffect(() => {
    setView({ phase: "starting" });
    const a = start();
    if (!a) {
      setView({ phase: "error", code: "protocol" });
      return;
    }
    let alive = true;
    a.shown.then(
      (s) => {
        if (alive)
          setView((v) =>
            v.phase === "starting" ? (s ? { phase: "shown", shown: s } : { phase: "working" }) : v,
          );
      },
      () => undefined,
    );
    a.done.then(
      (record) => alive && setView({ phase: "done", record }),
      (e: unknown) =>
        alive &&
        setView(
          e instanceof PairingError
            ? { phase: "error", code: e.code, conflict: e.conflict }
            : { phase: "error", code: "protocol" },
        ),
    );
    return () => {
      alive = false;
      a.cancel();
    };
  }, [key, round]);
  return { view, retry: () => setRound((r) => r + 1) };
}

export function Fingerprint({ noisePublic, testId }: { noisePublic: Uint8Array; testId: string }) {
  const [fp, setFp] = useState("");
  useEffect(() => {
    let alive = true;
    deviceIdentity()
      .fingerprint(noisePublic)
      .then(
        (v) => alive && setFp(v),
        () => undefined,
      );
    return () => {
      alive = false;
    };
  }, [noisePublic]);
  return (
    <code class="pair-fingerprint" data-testid={testId}>
      {fp}
    </code>
  );
}

function Done({ record }: { record: PairRecord }) {
  return (
    <div class="pair-done" data-testid="pair-done" role="status">
      <p>
        <strong data-testid="pair-done-name">{record.name}</strong>{" "}
        {t("pair.done", "is now paired with this device.")}
      </p>
      <p class="settings-note">
        {t(
          "pair.done.fingerprint",
          "If you want to be sure it is the right device, its fingerprint should read the same on both screens:",
        )}
      </p>
      <Fingerprint noisePublic={record.noisePublic} testId="pair-done-fingerprint" />
      <div class="dialog-actions">
        <button type="button" class="btn" data-testid="pair-done-close" onClick={closePairing}>
          {t("pair.close", "Close")}
        </button>
      </div>
    </div>
  );
}

/**
 * A new pairing claims the id or key of a device that is already paired. The paired device stays unless the user
 * explicitly picks the replacement; the default keeps it.
 */
function ConflictPrompt({ conflict }: { conflict: NonNullable<PairingError["conflict"]> }) {
  const [state, setState] = useState<"ask" | "saving" | PairRecord | "failed">("ask");
  const replace = (): void => {
    setState("saving");
    replacePairedDevice(appPairingDeps(), conflict).then(
      (r) => setState(r),
      () => setState("failed"),
    );
  };
  if (typeof state === "object") return <Done record={state} />;
  return (
    <div class="pair-error" role="alert" data-testid="pair-conflict">
      <p>
        {t(
          "pair.conflict.text",
          "A device that says it is {name} has a different key from the {name} you paired before. Nothing was changed.",
          { name: conflict.existing.name },
        )}
      </p>
      <p class="settings-note">{t("pair.conflict.kept", "Paired already (kept):")}</p>
      <p>
        <strong>{conflict.existing.name}</strong>{" "}
        <Fingerprint noisePublic={conflict.existing.noisePublic} testId="pair-conflict-old-fp" />
      </p>
      <p class="settings-note">{t("pair.conflict.new", "The new device:")}</p>
      <p>
        <strong>{conflict.incoming.name}</strong>{" "}
        <Fingerprint noisePublic={conflict.incoming.noisePublic} testId="pair-conflict-new-fp" />
      </p>
      {state === "failed" && (
        <p class="group-form-error">
          {t("pair.conflict.failed", "The device could not be replaced.")}
        </p>
      )}
      <div class="dialog-actions">
        <button
          type="button"
          class="btn primary"
          data-testid="pair-conflict-keep"
          autofocus
          onClick={closePairing}
        >
          {t("pair.conflict.keep", "Keep the paired device")}
        </button>
        <button
          type="button"
          class="btn"
          data-testid="pair-conflict-replace"
          disabled={state === "saving"}
          onClick={replace}
        >
          {t("pair.conflict.replace", "Replace it with the new device")}
        </button>
      </div>
    </div>
  );
}

function Failure({ code, onRetry }: { code: PairingErrorCode; onRetry?: () => void }) {
  return (
    <div class="pair-error" role="alert" data-testid="pair-error" data-code={code}>
      <p>{errorText(code)}</p>
      {onRetry && (
        <div class="dialog-actions">
          <button type="button" class="btn" data-testid="pair-retry" onClick={onRetry}>
            {t("pair.retry", "Try again")}
          </button>
        </div>
      )}
    </div>
  );
}

/** The black-and-white code another device scans. */
function StaticQr({ text, testId }: { text: string; testId: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) drawQr(ref.current, text, 480);
  }, [text]);
  return (
    <canvas
      ref={ref}
      class="qr-canvas pair-qr"
      data-testid={testId}
      data-qr-text={import.meta.env.VITE_E2E ? text : undefined}
      role="img"
      aria-label={t("pair.qr.label", "QR code for the other device to scan")}
    />
  );
}

/** Camera view that reports each text it reads. The camera starts when this mounts and stops when it unmounts. */
function ScanBox({ onText }: { onText: (text: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<"denied" | "unsupported" | "failed" | null>(null);
  const [starting, setStarting] = useState(true);
  const sink = useRef(onText);
  sink.current = onText;
  useEffect(() => {
    let scanner: Scanner | null = null;
    let alive = true;
    const video = videoRef.current;
    if (video)
      startScanner({
        video,
        onText: (text) => sink.current(text),
        onError: () => alive && setProblem("failed"),
      }).then(
        (s) => {
          if (alive) {
            scanner = s;
            setStarting(false);
          } else s.stop();
        },
        (err: unknown) => {
          if (!alive) return;
          const name = err instanceof DOMException ? err.name : "";
          setStarting(false);
          setProblem(
            name === "NotAllowedError" || name === "SecurityError"
              ? "denied"
              : name === "NotFoundError" ||
                  (err instanceof Error && err.message === "camera-unsupported")
                ? "unsupported"
                : "failed",
          );
        },
      );
    // End-to-end tests have no camera: they hand a scanned text over as an event.
    const feed = (e: Event): void => sink.current((e as CustomEvent<string>).detail);
    if (import.meta.env.VITE_E2E) window.addEventListener("postapad:test-scan", feed);
    return () => {
      alive = false;
      scanner?.stop();
      if (import.meta.env.VITE_E2E) window.removeEventListener("postapad:test-scan", feed);
    };
  }, []);
  return (
    <div
      class="qr-view"
      data-testid="pair-scan"
      data-phase={problem ?? (starting ? "starting" : "scanning")}
    >
      <video ref={videoRef} class="qr-video" data-testid="pair-video" playsInline muted />
      <p class={problem ? "qr-error" : "qr-status"} role="status">
        {problem === "denied"
          ? t(
              "pair.scan.denied",
              "Camera access was not allowed. Allow it in the browser's site settings and try again.",
            )
          : problem === "unsupported"
            ? t("pair.scan.unsupported", "This device has no camera that the page can use.")
            : problem === "failed"
              ? t("pair.scan.failed", "The camera could not be started.")
              : starting
                ? t("pair.scan.starting", "Starting the camera…")
                : t("pair.scan.point", "Point the camera at the other device's QR code.")}
      </p>
    </div>
  );
}

/** Asks once per host and session before the first request to a relay (the page contacts nothing before this). */
function HostGate({ url, children }: { url: string; children: ComponentChildren }) {
  const [, bump] = useState(0);
  if (hostConfirmed(url)) return <>{children}</>;
  return (
    <div class="pair-gate" data-testid="pair-gate">
      <p>
        {t("pair.gate", "Pairing connects to the relay {host} to meet the other device. Connect?", {
          host: relayHost(url),
        })}
      </p>
      <div class="dialog-actions">
        <button
          type="button"
          class="btn"
          data-testid="pair-gate-cancel"
          onClick={() => setPairMode("menu")}
        >
          {t("pair.cancel", "Cancel")}
        </button>
        <button
          type="button"
          class="btn primary"
          data-testid="pair-gate-connect"
          onClick={() => {
            confirmHost(url);
            bump((n) => n + 1);
          }}
        >
          {t("pair.gate.connect", "Connect")}
        </button>
      </div>
    </div>
  );
}

/** Picks which enabled relay to use when there is more than one. */
function useRelayChoice() {
  const relays = usableRelays();
  const [picked, setPicked] = useState(0);
  const url = relays[Math.min(picked, relays.length - 1)] ?? null;
  const picker =
    relays.length > 1 ? (
      <div class="settings-row">
        <label for="pair-relay">{t("pair.relay", "Relay")}</label>
        <select
          id="pair-relay"
          data-testid="pair-relay"
          value={String(picked)}
          onChange={(e) => setPicked(Number(e.currentTarget.value))}
        >
          {relays.map((r, i) => (
            <option key={r} value={String(i)}>
              {relayHost(r)}
            </option>
          ))}
        </select>
      </div>
    ) : null;
  return { url, picker };
}

// ---- flows -----------------------------------------------------------------------------------

function AttemptBody({
  view,
  retry,
  shownBody,
  workingText,
}: {
  view: View;
  retry: () => void;
  shownBody?: (s: Shown) => ComponentChildren;
  workingText: string;
}) {
  if (view.phase === "done") return <Done record={view.record} />;
  if (view.phase === "error") {
    if (view.conflict) return <ConflictPrompt conflict={view.conflict} />;
    return <Failure code={view.code} onRetry={retry} />;
  }
  if (view.phase === "shown" && shownBody) return <>{shownBody(view.shown)}</>;
  return (
    <p class="qr-status" role="status" data-testid="pair-working">
      {view.phase === "starting" ? t("pair.connecting", "Connecting to the relay…") : workingText}
    </p>
  );
}

function ShowCodeView({ url }: { url: string }) {
  const { view, retry } = useAttempt(() => showCode(appPairingDeps(), url), url);
  return (
    <AttemptBody
      view={view}
      retry={retry}
      workingText={t("pair.working", "Pairing…")}
      shownBody={(s) =>
        s.kind === "code" && (
          <div class="pair-show" data-testid="pair-show-code">
            <p>{t("pair.code.show", "On the other device, choose Enter a code and type:")}</p>
            <p class="pair-code" data-testid="pair-code" aria-live="polite">
              {s.code}
            </p>
            <p class="settings-note">
              {t("pair.code.wait", "Waiting for the other device. The code works once.")}
            </p>
          </div>
        )
      }
    />
  );
}

function EnterCodeView({ url }: { url: string }) {
  const [text, setText] = useState("");
  const [submitted, setSubmitted] = useState<string | null>(null);
  if (submitted === null)
    return (
      <form
        class="pair-enter"
        onSubmit={(e) => {
          e.preventDefault();
          if (parseCode(text)) setSubmitted(text);
        }}
      >
        <label for="pair-code-input">
          {t("pair.code.enter", "Type the code shown on the other device")}
        </label>
        <input
          id="pair-code-input"
          data-testid="pair-code-input"
          type="text"
          inputMode="numeric"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          placeholder="12-345 678"
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <div class="dialog-actions">
          <button
            type="submit"
            class="btn primary"
            data-testid="pair-code-submit"
            disabled={parseCode(text) === null}
          >
            {t("pair.code.pair", "Pair")}
          </button>
        </div>
      </form>
    );
  return <EnterCodeRun url={url} text={submitted} back={() => setSubmitted(null)} />;
}

function EnterCodeRun({ url, text, back }: { url: string; text: string; back: () => void }) {
  const { view } = useAttempt(() => enterCode(appPairingDeps(), url, text), `${url}|${text}`);
  // A code allows one attempt, so "try again" goes back to typing a new one.
  return <AttemptBody view={view} retry={back} workingText={t("pair.working", "Pairing…")} />;
}

function ShowInviteView({ url }: { url: string }) {
  const { view, retry } = useAttempt(() => showInvite(appPairingDeps(), url), url);
  return (
    <AttemptBody
      view={view}
      retry={retry}
      workingText={t("pair.working", "Pairing…")}
      shownBody={(s) =>
        s.kind === "invite" && (
          <div class="pair-show" data-testid="pair-show-invite">
            <p>
              {t(
                "pair.invite.show",
                "On the other device, choose Scan a QR code and point its camera here.",
              )}
            </p>
            <StaticQr text={s.invite} testId="pair-invite-qr" />
            <p class="settings-note">
              {t("pair.invite.wait", "Waiting for the other device. The code works once.")}
            </p>
          </div>
        )
      }
    />
  );
}

function InviteRun({ text, onRetry }: { text: string; onRetry: () => void }) {
  // An invite works once, so "try again" goes back to scanning a new one.
  const { view } = useAttempt(() => scanInvite(appPairingDeps(), text), text);
  return <AttemptBody view={view} retry={onRetry} workingText={t("pair.working", "Pairing…")} />;
}

/** An invite names a relay this page does not contact yet: adding it and reloading is the only way (the page's network lock cannot be widened). */
function AddRelayPrompt({ relay }: { relay: string }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = (): void => {
    addRelay(relay);
    setRelayEnabled(relay, true);
    setBusy(true);
    setFailed(false);
    reloadApp("settings-sharing").catch(() => {
      setBusy(false);
      setFailed(true);
    });
  };
  return (
    <div class="pair-gate" data-testid="pair-add-relay">
      <p>
        {t(
          "pair.addRelay",
          "This invite meets on the relay {host}, which this device does not use yet. Add it and turn it on? The app reloads once (everything open is saved first); then scan the code again.",
          { host: relayHost(relay) },
        )}
      </p>
      {failed && (
        <p class="qr-error" role="alert">
          {t("app.reload.failed", "A save failed, so the app was not reloaded.")}
        </p>
      )}
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={() => setPairMode("menu")}>
          {t("pair.cancel", "Cancel")}
        </button>
        <button
          type="button"
          class="btn primary"
          data-testid="pair-add-relay-go"
          disabled={busy}
          onClick={go}
        >
          {t("pair.addRelay.go", "Add relay and reload")}
        </button>
      </div>
    </div>
  );
}

function KeyCardPrompt({ card, onCancel }: { card: KeyCard; onCancel: () => void }) {
  const [state, setState] = useState<
    "ask" | "saving" | PairRecord | PairingErrorCode | NonNullable<PairingError["conflict"]>
  >("ask");
  const save = (): void => {
    setState("saving");
    acceptKeyCard(appPairingDeps(), card).then(
      (r) => setState(r),
      (e: unknown) => setState(e instanceof PairingError ? (e.conflict ?? e.code) : "protocol"),
    );
  };
  if (typeof state === "object" && "incoming" in state) return <ConflictPrompt conflict={state} />;
  if (typeof state === "object") return <Done record={state} />;
  if (state !== "ask" && state !== "saving") return <Failure code={state} onRetry={onCancel} />;
  return (
    <div class="pair-card" data-testid="pair-card">
      <p>
        {t(
          "pair.card.found",
          "Found {name}. If you want to be sure, this fingerprint should read the same on its screen:",
          {
            name: card.name,
          },
        )}
      </p>
      <Fingerprint noisePublic={card.noisePublic} testId="pair-card-fingerprint" />
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={onCancel}>
          {t("pair.card.again", "Scan again")}
        </button>
        <button
          type="button"
          class="btn primary"
          data-testid="pair-card-add"
          disabled={state === "saving"}
          onClick={save}
        >
          {t("pair.card.add", "Add this device")}
        </button>
      </div>
    </div>
  );
}

function ScanView() {
  const [text, setText] = useState<string | null>(null);
  const [card, setCard] = useState<KeyCard | null>(null);
  const [ignored, setIgnored] = useState(false);
  const onText = (raw: string): void => {
    if (text !== null || card !== null) return;
    const kind = qrKind(raw);
    if (kind === "invite") setText(raw.trim());
    else if (kind === "key-card") {
      const c = decodeKeyCard(raw);
      if (c) setCard(c);
      else setIgnored(true);
    } else setIgnored(true);
  };
  if (card) return <KeyCardPrompt card={card} onCancel={() => setCard(null)} />;
  if (text !== null) {
    const invite = decodeInvite(text);
    if (!invite) return <Failure code="protocol" onRetry={() => setText(null)} />;
    if (!shellAllowsRelay())
      return <Failure code="relay-not-enabled" onRetry={() => setText(null)} />;
    if (!relayAdmitted(invite.relay)) return <AddRelayPrompt relay={invite.relay} />;
    return (
      <HostGate url={invite.relay}>
        <InviteRun text={text} onRetry={() => setText(null)} />
      </HostGate>
    );
  }
  return (
    <>
      <ScanBox onText={onText} />
      {ignored && (
        <p class="settings-note" role="status" data-testid="pair-scan-ignored">
          {t("pair.scan.ignored", "That is not a Postapad pairing code.")}
        </p>
      )}
    </>
  );
}

function MutualView() {
  const [own, setOwn] = useState<{ text: string; noisePublic: Uint8Array } | null>(null);
  const [failed, setFailed] = useState(false);
  const [card, setCard] = useState<KeyCard | null>(null);
  const [ignored, setIgnored] = useState(false);
  useEffect(() => {
    let alive = true;
    const deps = appPairingDeps();
    // In order: making the key card creates this device's keys on first use, so loading them only afterwards
    // finds them (loading in parallel could read "no keys yet" and leave the dialog empty).
    ownKeyCardText(deps)
      .then(async (text) => ({ text, id: await deps.identity.load() }))
      .then(
        ({ text, id }) => {
          if (!alive) return;
          if (id) setOwn({ text, noisePublic: id.noisePublic });
          else setFailed(true);
        },
        () => alive && setFailed(true),
      );
    return () => {
      alive = false;
    };
  }, []);
  if (failed) return <Failure code="protocol" />;
  return (
    <div class="pair-mutual" data-testid="pair-mutual">
      <p>
        {t(
          "pair.mutual.intro",
          "Both devices show a code and scan the other's, so no network is needed. Do this on both.",
        )}
      </p>
      {own && (
        <div class="pair-show">
          <StaticQr text={own.text} testId="pair-key-qr" />
          <p class="settings-note">{t("pair.mutual.yours", "This device's fingerprint:")}</p>
          <Fingerprint noisePublic={own.noisePublic} testId="pair-own-fingerprint" />
        </div>
      )}
      {shellAllowsCamera() ? (
        card ? (
          <KeyCardPrompt card={card} onCancel={() => setCard(null)} />
        ) : (
          <>
            <ScanBox
              onText={(raw) => {
                const c = qrKind(raw) === "key-card" ? decodeKeyCard(raw) : null;
                if (c) setCard(c);
                else setIgnored(true);
              }}
            />
            {ignored && (
              <p class="settings-note" role="status">
                {t("pair.mutual.ignored", "That is not a device key code.")}
              </p>
            )}
          </>
        )
      ) : (
        <p class="settings-note">
          {t(
            "pair.mutual.noCamera",
            "This version of the desktop app cannot use the camera, so it can only show its code.",
          )}
        </p>
      )}
    </div>
  );
}

// ---- dialog ----------------------------------------------------------------------------------

function MenuView() {
  const relays = usableRelays();
  const relayOk = relays.length > 0;
  const camera = shellAllowsCamera();
  const relayAllowed = shellAllowsRelay();
  const go = (mode: PairMode, id: string, label: string, hint: string, enabled = true) => (
    <li>
      <button
        type="button"
        class="btn pair-option"
        data-testid={id}
        disabled={!enabled}
        onClick={() => setPairMode(mode)}
      >
        <span class="pair-option-title">{label}</span>
        <span class="pair-option-hint">{hint}</span>
      </button>
    </li>
  );
  return (
    <>
      <ul class="pair-options" data-testid="pair-menu">
        {relayAllowed &&
          go(
            "show-code",
            "pair-opt-show-code",
            t("pair.opt.showCode", "Show a code"),
            t("pair.opt.showCode.hint", "The other device types it."),
            relayOk,
          )}
        {relayAllowed &&
          go(
            "enter-code",
            "pair-opt-enter-code",
            t("pair.opt.enterCode", "Enter a code"),
            t("pair.opt.enterCode.hint", "Type the code the other device shows."),
            relayOk,
          )}
        {relayAllowed &&
          go(
            "show-invite",
            "pair-opt-show-invite",
            t("pair.opt.showInvite", "Show a QR code"),
            t("pair.opt.showInvite.hint", "The other device scans it."),
            relayOk,
          )}
        {relayAllowed &&
          camera &&
          go(
            "scan",
            "pair-opt-scan",
            t("pair.opt.scan", "Scan a QR code"),
            t("pair.opt.scan.hint", "Scan the code the other device shows."),
            relayOk,
          )}
        {go(
          "mutual",
          "pair-opt-mutual",
          t("pair.opt.mutual", "Swap codes face to face"),
          t("pair.opt.mutual.hint", "Both devices scan each other. No network."),
        )}
      </ul>
      {relayAllowed && !relayOk && (
        <p class="settings-note" data-testid="pair-no-relay">
          {t(
            "pair.noRelay",
            "To pair with a code or a QR code, add a relay in Settings under Sharing and turn it on. Swapping codes face to face needs no relay.",
          )}
        </p>
      )}
    </>
  );
}

function titleFor(mode: PairMode): string {
  switch (mode) {
    case "show-code":
      return t("pair.opt.showCode", "Show a code");
    case "enter-code":
      return t("pair.opt.enterCode", "Enter a code");
    case "show-invite":
      return t("pair.opt.showInvite", "Show a QR code");
    case "scan":
      return t("pair.opt.scan", "Scan a QR code");
    case "mutual":
      return t("pair.opt.mutual", "Swap codes face to face");
    default:
      return t("pair.title", "Pair a device");
  }
}

function RelayFlow({ mode }: { mode: "show-code" | "enter-code" | "show-invite" }) {
  const { url, picker } = useRelayChoice();
  if (!url)
    return (
      <p class="settings-note" role="status">
        {t("pair.noRelay.short", "Turn on a relay in Settings under Sharing first.")}
      </p>
    );
  return (
    <>
      {picker}
      <HostGate url={url}>
        {mode === "show-code" ? (
          <ShowCodeView url={url} />
        ) : mode === "enter-code" ? (
          <EnterCodeView url={url} />
        ) : (
          <ShowInviteView url={url} />
        )}
      </HostGate>
    </>
  );
}

export function PairingDialog() {
  useLang();
  const { open, mode } = usePairingState();
  const ref = useRef<HTMLDialogElement>(null);
  // A layout effect, so the native dialog closes in the same task as the click that closed it: a key pressed right
  // after (Escape for the Settings dialog below) must not reach a pairing dialog that is already empty.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="dialog pair-dialog"
      data-testid="pair-dialog"
      aria-labelledby="pair-title"
      onClose={closePairing}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="pair-title" tabIndex={-1} autofocus>
            {titleFor(mode)}
          </h2>
          {mode === "menu" && <MenuView />}
          {(mode === "show-code" || mode === "enter-code" || mode === "show-invite") && (
            <RelayFlow mode={mode} />
          )}
          {mode === "scan" && <ScanView />}
          {mode === "mutual" && <MutualView />}
          <div class="dialog-actions">
            {mode !== "menu" && (
              <button
                type="button"
                class="btn"
                data-testid="pair-back"
                onClick={() => setPairMode("menu")}
              >
                {t("pair.back", "Back")}
              </button>
            )}
            <button type="button" class="btn" data-testid="pair-close" onClick={closePairing}>
              {t("pair.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
