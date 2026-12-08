// What a live note's policy looks like in the editor: the owner's "Block others' edits" switch, read-only notices for
// guests (view-only share, blocked note, someone else is editing), and the exclusive-mode handover (ask the editor,
// the editor accepts or declines). The state machine is policy-client.ts; this file only shows it.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import type { Mode } from "@postapad/sync";
import type { PolicyClient, PolicyView } from "./policy-client";
import "./policy-ui.css";

/** The policy view of `client`, kept up to date. */
export function usePolicyView(client: PolicyClient | null): PolicyView | null {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!client) return;
    bump((n) => n + 1);
    return client.subscribe(() => bump((n) => n + 1));
  }, [client]);
  return client ? client.state() : null;
}

/** The mode in words. */
export function modeLabel(mode: Mode): string {
  switch (mode) {
    case "co-edit":
      return t("collab.share.modeCoEdit", "Everyone edits together");
    case "exclusive":
      return t("collab.share.modeExclusive", "One person edits at a time");
    case "view":
      return t("collab.share.modeView", "Only I edit, others read");
  }
}

/** Why a guest cannot type, in words; null when it can. */
export function readOnlyNotice(v: PolicyView, editorName: string | null): string | null {
  if (v.access !== "read") return null;
  if (v.blocked)
    return t(
      "collab.policy.blocked",
      "Editing is switched off for this note by its owner. You can still read it live.",
    );
  if (v.mode === "view")
    return t("collab.policy.viewOnly", "This note is shared to read only. You see changes live.");
  if (v.mode === "exclusive")
    return editorName
      ? t("collab.policy.editing", "{name} is editing this note. You see changes live.", {
          name: editorName,
        })
      : t(
          "collab.policy.editingSomeone",
          "Someone else is editing this note. You see changes live.",
        );
  return t("collab.policy.readOnly", "You can read this note but not change it.");
}

/** The owner's switch. */
export function BlockEditsToggle({ client }: { client: PolicyClient }) {
  useLang();
  const v = usePolicyView(client)!;
  if (!v.owner) return null;
  return (
    <label class="policy-block" data-testid="policy-block">
      <input
        type="checkbox"
        data-testid="policy-block-toggle"
        checked={v.blocked}
        onChange={(e) => client.setBlocked(e.currentTarget.checked)}
      />{" "}
      {t("collab.policy.blockOthers", "Block others' edits")}
    </label>
  );
}

/** The banners of the live note's policy; rendered by the editor's banner stack. */
export function PolicyBanners({ client }: { client: PolicyClient }) {
  useLang();
  const v = usePolicyView(client)!;
  const out: preact.VNode[] = [];
  const editorName = client.nameOf(v.editor);

  if (v.owner)
    out.push(
      <div key="owner" class="editor-banner policy-owner" data-testid="banner-policy-owner">
        <BlockEditsToggle client={client} />
      </div>,
    );

  const notice = readOnlyNotice(v, editorName);
  if (notice) {
    const canAsk = v.mode === "exclusive" && !v.blocked;
    const r = v.request;
    out.push(
      <p key="readonly" class="editor-banner" role="status" data-testid="banner-policy-readonly">
        {notice}{" "}
        {canAsk && r?.status === "waiting" ? (
          <>
            <span data-testid="policy-waiting">
              {t("collab.policy.waiting", "Waiting for their answer…")}
            </span>{" "}
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              data-testid="policy-cancel-ask"
              onClick={() => client.cancelTakeover()}
            >
              {t("collab.policy.cancelAsk", "Cancel")}
            </button>
          </>
        ) : canAsk ? (
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="policy-ask"
            onClick={() => client.requestTakeover()}
          >
            {t("collab.policy.ask", "Ask to edit")}
          </button>
        ) : null}
      </p>,
    );
  }

  const r = v.request;
  if (r && r.status !== "waiting")
    out.push(
      <p
        key="answer"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-policy-answer"
      >
        {r.status === "declined"
          ? t("collab.policy.declined", "They kept editing. You can ask again later.")
          : t("collab.policy.unavailable", "Couldn't ask right now. Try again in a moment.")}{" "}
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          data-testid="policy-answer-dismiss"
          onClick={() => client.cancelTakeover()}
        >
          {t("editor.dismiss", "Dismiss")}
        </button>
      </p>,
    );

  for (const a of v.asks)
    out.push(
      <div key={a.requestId} class="editor-banner" role="alert" data-testid="banner-policy-ask">
        <p>
          {t("collab.policy.asked", "{name} would like to edit this note.", { name: a.from.name })}
        </p>
        <div class="editor-banner-actions">
          <button
            type="button"
            class="btn btn--sm"
            data-testid="policy-accept"
            onClick={() => client.answer(a.requestId, true)}
          >
            {t("collab.policy.handOver", "Hand over")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="policy-decline"
            onClick={() => client.answer(a.requestId, false)}
          >
            {t("collab.policy.keepEditing", "Keep editing")}
          </button>
        </div>
      </div>,
    );

  if (v.handingOver)
    out.push(
      <p key="handing" class="editor-banner" role="status" data-testid="banner-policy-handing">
        {t("collab.policy.handing", "Handing over as soon as you finish this word…")}
      </p>,
    );

  if (v.error)
    out.push(
      <p
        key="error"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-policy-error"
      >
        {v.error === "not-owner"
          ? t("collab.policy.notOwner", "Only the owner can change this.")
          : t("collab.policy.error", "That change was not accepted.")}
      </p>,
    );

  return <>{out}</>;
}
