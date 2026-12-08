// "Share live" dialog: how the people you share a note with may take part (the session mode) and who they are.
// "Who" comes from a pluggable list (`PeopleSource`); without one, the only choice is anyone with the link.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import type { Mode } from "@postapad/sync";
import { modeLabel } from "./policy-ui";
import "./policy-ui.css";

/** One person (contact) that can be picked. */
export interface Person {
  readonly id: string;
  readonly name: string;
}

/**
 * The seam for the people picker: anything that can list people to share with (the contacts list, when it exists).
 * The dialog shows a checkbox per person and returns the ids; it knows nothing else about them.
 */
export interface PeopleSource {
  load(): Promise<readonly Person[]>;
}

/** Who may join: whoever has the link (or room), or only the listed people. */
export type ShareWho =
  { readonly kind: "link" } | { readonly kind: "people"; readonly ids: readonly string[] };

export interface ShareLiveChoice {
  readonly mode: Mode;
  readonly who: ShareWho;
  /** "Block others' edits" from the start. */
  readonly blocked: boolean;
}

export interface ShareLiveDialogProps {
  open: boolean;
  /** Where the dialog was opened from; focus returns there. */
  opener?: HTMLElement | null;
  /** The people picker. Absent: only "anyone with the link" is offered. */
  people?: PeopleSource;
  /** Defaults for a note that is already shared (the effective policy). */
  initial?: Partial<ShareLiveChoice>;
  onStart: (choice: ShareLiveChoice) => void;
  onClose: () => void;
}

const MODES: readonly Mode[] = ["co-edit", "exclusive", "view"];

export function ShareLiveDialog({
  open,
  opener,
  people,
  initial,
  onStart,
  onClose,
}: ShareLiveDialogProps) {
  useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode>(initial?.mode ?? "co-edit");
  const [blocked, setBlocked] = useState(initial?.blocked ?? false);
  const [whoKind, setWhoKind] = useState<"link" | "people">(initial?.who?.kind ?? "link");
  const [picked, setPicked] = useState<readonly string[]>(
    initial?.who?.kind === "people" ? initial.who.ids : [],
  );
  const [list, setList] = useState<readonly Person[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  useEffect(() => {
    if (!open || !people) return;
    let live = true;
    setLoadFailed(false);
    people.load().then(
      (l) => live && setList(l),
      () => live && setLoadFailed(true),
    );
    return () => {
      live = false;
    };
  }, [open, people]);

  const close = () => {
    onClose();
    opener?.focus();
  };
  const canStart = whoKind === "link" || picked.length > 0;
  const toggle = (id: string) =>
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="share-live-dialog"
      data-backdrop="guard"
      aria-labelledby="share-live-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div class="dialog-body">
        <h2 id="share-live-title">{t("collab.share.title", "Share this note live")}</h2>
        <p class="share-live-hint">
          {t(
            "collab.share.intro",
            "People you share with see your changes as you type. Your note file only changes on your device.",
          )}
        </p>

        <fieldset class="share-live-who" data-testid="share-live-mode">
          <legend>{t("collab.share.modeLegend", "How can they take part?")}</legend>
          {MODES.map((m) => (
            <label key={m} class="share-live-option">
              <input
                type="radio"
                name="share-live-mode"
                data-testid={`share-mode-${m}`}
                checked={mode === m}
                onChange={() => setMode(m)}
              />
              <span>{modeLabel(m)}</span>
            </label>
          ))}
        </fieldset>

        <fieldset class="share-live-who" data-testid="share-live-who">
          <legend>{t("collab.share.whoLegend", "Who can join?")}</legend>
          <label class="share-live-option">
            <input
              type="radio"
              name="share-live-who"
              data-testid="share-who-link"
              checked={whoKind === "link"}
              onChange={() => setWhoKind("link")}
            />
            <span>{t("collab.share.whoLink", "Anyone with the link")}</span>
          </label>
          {people ? (
            <>
              <label class="share-live-option">
                <input
                  type="radio"
                  name="share-live-who"
                  data-testid="share-who-people"
                  checked={whoKind === "people"}
                  onChange={() => setWhoKind("people")}
                />
                <span>{t("collab.share.whoPeople", "Only people I choose")}</span>
              </label>
              {whoKind === "people" &&
                (loadFailed ? (
                  <p class="share-live-hint" role="alert">
                    {t("collab.share.peopleFailed", "The list of people could not be loaded.")}
                  </p>
                ) : list === null ? (
                  <p class="share-live-hint">{t("collab.share.peopleLoading", "Loading…")}</p>
                ) : list.length === 0 ? (
                  <p class="share-live-hint">
                    {t("collab.share.peopleNone", "There is no one to choose yet.")}
                  </p>
                ) : (
                  <ul class="share-live-people" data-testid="share-people-list">
                    {list.map((p) => (
                      <li key={p.id}>
                        <label class="share-live-option">
                          <input
                            type="checkbox"
                            data-testid="share-person"
                            checked={picked.includes(p.id)}
                            onChange={() => toggle(p.id)}
                          />
                          <span>{p.name}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                ))}
            </>
          ) : null}
        </fieldset>

        <label class="share-live-option">
          <input
            type="checkbox"
            data-testid="share-block"
            checked={blocked}
            onChange={(e) => setBlocked(e.currentTarget.checked)}
          />
          <span>{t("collab.policy.blockOthers", "Block others' edits")}</span>
        </label>

        <div class="dialog-actions">
          <button type="button" data-testid="share-cancel" onClick={close}>
            {t("dialog.cancel", "Cancel")}
          </button>
          <button
            type="button"
            data-testid="share-start"
            disabled={!canStart}
            onClick={() =>
              onStart({
                mode,
                blocked,
                who: whoKind === "link" ? { kind: "link" } : { kind: "people", ids: picked },
              })
            }
          >
            {t("collab.share.start", "Start sharing")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
