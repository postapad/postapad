// Properties panel: every frontmatter field of the open note. Known fields are edited here (each edit goes
// through the note store, which rewrites only that key's lines); unknown keys and Postapad's own fields are shown
// read-only and are never changed. Everything is rendered as text nodes, never innerHTML.
import { useEffect, useRef, useState } from "preact/hooks";
import { useStaggerIn } from "../motion-content/motion";
import type { RefObject } from "preact";
import {
  NOTE_COLORS,
  NOTE_SHAPES,
  noteAiChatId,
  parseNote,
  type NoteColor,
  type NoteShape,
} from "@postapad/core";
import { PaneMenuButton } from "../shell/pane-menu";
import { t, useLang } from "../i18n";
import { canWrite, getEntry, getText, patchMetadata } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { splitForEditor } from "../editor/note-split";
import { CODE_LANGUAGES, findCodeLanguage } from "../editor/code-languages";
import { colorName, shapeName } from "../note-style/names";
import { TopicSuggest } from "../topics/TopicSuggest";
import { useAiAvailable } from "../ai/gate";
import { runCommand } from "../commands/registry";
import { buildModel, lockedKeys, patchFor, type EditableKey, type PropertiesModel } from "./fields";
import { openChatFromNote } from "../ai/chat/host";
import { isPropertiesVisible, setPropertiesVisible, subscribeProperties } from "./store";
import "./properties.css";

function useVisible(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeProperties(() => set((n) => n + 1)), []);
  return isPropertiesVisible();
}

/**
 * A text field that keeps what is being typed: a stored change that lands meanwhile (an editor save, a metadata
 * change elsewhere) updates the field only while it is not being edited. Saved on change (Enter or leaving it).
 */
function TextField(props: {
  id: string;
  value: string;
  disabled: boolean;
  placeholder?: string;
  /** Receives the input element (for add-ons that attach to it). */
  inputRef?: RefObject<HTMLInputElement>;
  onCommit: (value: string) => void;
}) {
  const own = useRef<HTMLInputElement>(null);
  const ref = props.inputRef ?? own;
  const initial = useRef(props.value); // the DOM value is managed below, not by re-rendering
  const latest = useRef(props.value);
  latest.current = props.value;
  /** The value when the field got focus, and whether the stored value changed while it had focus. */
  const atFocus = useRef<string | null>(null);
  const missed = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.ownerDocument.activeElement === el) missed.current = true;
    else if (el.value !== props.value) el.value = props.value;
  }, [props.value]);
  return (
    <input
      ref={ref}
      id={props.id}
      type="text"
      data-testid={props.id}
      defaultValue={initial.current}
      disabled={props.disabled}
      placeholder={props.placeholder}
      onFocus={(e) => {
        atFocus.current = e.currentTarget.value;
        missed.current = false;
      }}
      onBlur={(e) => {
        // Left unchanged, or the stored value moved on meanwhile: show the stored value (a change typed here is
        // already being saved and comes back the same way).
        const el = e.currentTarget;
        if (missed.current || el.value === atFocus.current) el.value = latest.current;
        atFocus.current = null;
        missed.current = false;
      }}
      onChange={(e) => props.onCommit(e.currentTarget.value)}
    />
  );
}

const keyLabel = (k: string): string => {
  switch (k) {
    case "title":
      return t("properties.key.title", "Title");
    case "topics":
      return t("properties.key.topics", "Topics");
    case "start":
      return t("properties.key.start", "Start");
    case "due":
      return t("properties.key.due", "Due");
    case "color":
      return t("properties.key.color", "Color");
    case "shape":
      return t("properties.key.shape", "Shape");
    case "pinned":
      return t("properties.key.pinned", "Pinned");
    case "archived":
      return t("properties.key.archived", "Archived");
    case "code":
      return t("properties.key.code", "Code note");
    case "source":
      return t("properties.key.source", "Source");
    default:
      return k;
  }
};

interface Loaded {
  id: string;
  rev: string;
  prefix: string;
  model: PropertiesModel;
  locked: ReadonlySet<string>;
}

/** "AI chat · Open": only while AI is available and the key holds a valid chat id (the parsed one is opened). */
function AiChatRow({ value }: { value: string }) {
  const available = useAiAvailable();
  const line = value.split(/\s+/).join(" ");
  const id = noteAiChatId(
    parseNote(["---", `ai-chat: ${line}`, "---", ""].join("\n")).metadata.known,
  );
  if (!available || id === null) return null;
  return (
    <div class="properties-row properties-row--raw" data-testid="properties-ai-chat">
      <span class="properties-key">{t("properties.aiChat", "AI chat")}</span>
      <span class="properties-value">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="properties-open-chat"
          onClick={() => void openChatFromNote(id)}
        >
          {t("ai.chat.openChat", "Open")}
        </button>
      </span>
    </div>
  );
}

/** "Suggest a title with AI" next to the Title field; there only while AI is available. */
function TitleSuggestButton() {
  const available = useAiAvailable();
  if (!available) return null;
  return (
    <button
      type="button"
      class="btn btn--sm properties-ai"
      data-testid="prop-title-ai"
      onClick={() => void runCommand("ai.title")}
    >
      {t("properties.title.ai", "Make a fitting title")}
    </button>
  );
}

export function PropertiesPanel() {
  useLang();
  const visible = useVisible();
  const state = useNotes();
  const id = state.selectedId;
  const entry = id !== null ? getEntry(id) : undefined;
  const rev = entry?.rev ?? "";
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const topicsInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLElement>(null);
  useStaggerIn(root, ".properties-row", id ?? ""); // cubical motion: fields fade in on open / another note

  useEffect(() => {
    if (!visible || id === null) return;
    let alive = true;
    void getText(id).then(
      (r) => {
        if (!alive) return;
        const { prefix } = splitForEditor(r.text);
        setLoaded({
          id,
          rev: r.rev,
          prefix,
          model: buildModel(prefix),
          locked: lockedKeys(prefix),
        });
      },
      () => undefined, // gone meanwhile: the list follows the store
    );
    return () => {
      alive = false;
    };
  }, [visible, id, rev]);

  if (!visible) return null;
  const data = loaded?.id === id ? loaded : null;
  const editable =
    id !== null && entry !== undefined && canWrite() && !entry.readOnly && entry.trashedAt === null;

  const save = (key: EditableKey, value: string | boolean) => {
    if (id === null) return;
    setError(null);
    patchMetadata(id, patchFor(key, value)).catch(() =>
      setError(t("properties.error", "This change could not be saved.")),
    );
  };

  const field = (key: EditableKey, d: Loaded) => {
    const v = d.model.values[key];
    const fid = `prop-${key}`;
    const off = !editable || d.locked.has(key);
    const k = `${d.id}:${d.rev}:${key}`;
    let control;
    if (key === "pinned" || key === "archived") {
      control = (
        <input
          key={k}
          id={fid}
          type="checkbox"
          data-testid={fid}
          defaultChecked={v === true}
          disabled={off}
          onChange={(e) => save(key, e.currentTarget.checked)}
        />
      );
    } else if (key === "code") {
      const raw = String(v);
      const known = findCodeLanguage(raw);
      const selected = raw === "" || raw === "true" ? raw : known ? known.id : raw;
      control = (
        <select
          key={k}
          id={fid}
          data-testid={fid}
          value={selected}
          disabled={off}
          title={t(
            "properties.code.desc",
            "Treat the whole note as source code: monospace, no Markdown, no labels or links",
          )}
          aria-describedby="prop-code-desc"
          onChange={(e) => save(key, e.currentTarget.value)}
        >
          <option value="">{t("properties.code.off", "Off (Markdown note)")}</option>
          <option value="true">{t("properties.code.plain", "Code, no highlighting")}</option>
          {CODE_LANGUAGES.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
          {raw !== "" && raw !== "true" && !known && (
            <option value={raw}>
              {t("properties.code.other", "{name} (not highlighted)", { name: raw })}
            </option>
          )}
        </select>
      );
    } else if (key === "start" || key === "due") {
      // A date is picked here; a date with a time of day is shown as written and changed with "Set due date�".
      const raw = String(v);
      const plain = raw === "" || raw.length === 10;
      control = plain ? (
        <input
          key={k}
          id={fid}
          type="date"
          data-testid={fid}
          defaultValue={raw}
          disabled={off}
          onChange={(e) => save(key, e.currentTarget.value)}
        />
      ) : (
        <input key={k} id={fid} type="text" data-testid={fid} value={raw} readOnly disabled={off} />
      );
    } else if (key === "color" || key === "shape") {
      const options: readonly string[] = key === "color" ? NOTE_COLORS : NOTE_SHAPES;
      control = (
        <select
          key={k}
          id={fid}
          data-testid={fid}
          value={String(v)}
          disabled={off}
          onChange={(e) => save(key, e.currentTarget.value)}
        >
          {options.map((o) => (
            <option key={o} value={o}>
              {key === "color" ? colorName(o as NoteColor) : shapeName(o as NoteShape)}
            </option>
          ))}
        </select>
      );
    } else {
      // Keyed by note only (not by revision): a save landing while the user types must not replace the field.
      control = (
        <TextField
          key={`${d.id}:${key}`}
          id={fid}
          value={String(v)}
          disabled={off}
          inputRef={key === "topics" ? topicsInput : undefined}
          placeholder={
            key === "topics" ? t("properties.topics.hint", "Comma separated") : undefined
          }
          onCommit={(value) => save(key, value)}
        />
      );
    }
    return (
      <div
        class={`properties-row${typeof v === "boolean" ? " properties-row--check" : ""}`}
        key={key}
      >
        <label for={fid}>{keyLabel(key)}</label>
        {control}
        {key === "title" && !off && <TitleSuggestButton />}
        {key === "code" && (
          <p class="properties-hint" id="prop-code-desc">
            {t(
              "properties.code.desc",
              "Treat the whole note as source code: monospace, no Markdown, no labels or links",
            )}
          </p>
        )}
        {key === "topics" && !off && (
          <TopicSuggest key={`${d.id}:topics`} input={topicsInput} noteId={d.id} id={fid} />
        )}
      </div>
    );
  };

  const readOnlyRow = (key: string, value: string, n: number) =>
    key === "ai-chat" ? (
      <AiChatRow key={`${n}:${key}`} value={value} />
    ) : (
      <div
        class="properties-row properties-row--raw"
        key={`${n}:${key}`}
        data-testid="properties-raw"
      >
        <span class="properties-key">{key}</span>
        <pre class="properties-value">{value}</pre>
      </div>
    );

  return (
    <aside
      ref={root}
      class="properties-panel"
      data-testid="properties-panel"
      aria-label={t("properties.title", "Properties")}
    >
      <div class="properties-head dock-head">
        <h2 class="properties-title">{t("properties.title", "Properties")}</h2>
        <PaneMenuButton pane="properties" />
        <button
          type="button"
          class="btn btn--ghost btn--sm dock-close"
          data-testid="properties-close"
          aria-label={t("properties.close", "Close properties")}
          onClick={() => setPropertiesVisible(false)}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {id === null || data === null ? (
        <p class="properties-empty" data-testid="properties-empty">
          {t("properties.none", "Select a note to see its properties.")}
        </p>
      ) : (
        <div class="properties-body">
          {data.model.state === "invalid" ? (
            <>
              <p class="properties-note" data-testid="properties-invalid">
                {t(
                  "properties.invalid",
                  "The frontmatter is not valid YAML, so it cannot be edited here. It is kept unchanged and shown at the top of the note.",
                )}
              </p>
              <pre class="properties-value">{data.model.rawBlock}</pre>
            </>
          ) : (
            <>
              {(
                [
                  "title",
                  "topics",
                  "start",
                  "due",
                  "color",
                  "shape",
                  "pinned",
                  "archived",
                  "code",
                  "source",
                ] as const
              ).map((k) => field(k, data))}
              {data.model.info.length > 0 && (
                <h3 class="properties-sub">{t("properties.info", "Managed by Postapad")}</h3>
              )}
              {data.model.info.map((r, i) => readOnlyRow(r.key, r.value, i))}
              {data.model.other.length > 0 && (
                <h3 class="properties-sub">{t("properties.other", "Other fields (read-only)")}</h3>
              )}
              {data.model.other.map((r, i) => readOnlyRow(r.key, r.value, i))}
            </>
          )}
          {error && (
            <p class="properties-note" role="alert" data-testid="properties-error">
              {error}
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
