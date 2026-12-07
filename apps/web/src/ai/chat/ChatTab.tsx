// The Chat tab, shared by the docked panel and the panel's own window: it renders a `ChatViewState` and calls
// `ChatActions` (the docked panel gets the controller, the window a mirror that sends messages to the main window).
// On a phone it shows either the chat list or one chat with a Back button. Text is never innerHTML.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../../i18n";
import { isComposingKey } from "../../ime-key";
import { Composer } from "./Composer";
import { MessageView } from "./MessageView";
import { SaveDialog } from "./SaveDialog";
import type { ChatActions, ChatViewState } from "./types";
import "./chat.css";

/** A phone: a coarse pointer on a small screen, or a very narrow panel. The panel window (440 px) is not one. */
const NARROW = "((pointer: coarse) and (max-width: 700px)), (max-width: 420px)";
function useNarrow(): boolean {
  const get = (): boolean =>
    typeof matchMedia === "function" ? matchMedia(NARROW).matches : false;
  const [narrow, setNarrow] = useState(get);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const list = matchMedia(NARROW);
    const fn = (): void => setNarrow(list.matches);
    list.addEventListener("change", fn);
    fn();
    return () => list.removeEventListener("change", fn);
  }, []);
  return narrow;
}

const untitled = (): string => t("ai.chat.untitled", "New chat");

function ModelPicker({
  state,
  act,
  disabled,
}: {
  state: ChatViewState;
  act: ChatActions;
  disabled: boolean;
}) {
  const open = state.open!;
  const [shown, setShown] = useState(false);
  const [model, setModel] = useState(open.chat.model ?? "");
  useEffect(() => setModel(open.chat.model ?? ""), [open.chat.id, open.chat.model]);
  const pid = open.chat.providerId ?? "";
  const target = state.targets.find((x) => x.providerId === pid);
  const label =
    target && open.chat.model
      ? `${target.name} · ${open.chat.model}`
      : t("ai.chat.chooseModel", "Choose a model");
  const commit = (providerId: string, m: string): void => {
    if (providerId !== "" && m.trim() !== "") act.setTarget(open.chat.id, providerId, m.trim());
  };
  return (
    <div class="chat-picker">
      <button
        type="button"
        class="btn btn--sm btn--ghost chat-picker-btn"
        data-testid="chat-model"
        aria-expanded={shown}
        disabled={disabled}
        onClick={() => {
          setShown(!shown);
          if (!shown && pid !== "") act.loadModels(pid);
        }}
      >
        {label}
      </button>
      {shown && (
        <div class="chat-picker-pop menu-pop" data-testid="chat-model-pop">
          <label class="ai-field">
            <span>{t("ai.chat.provider", "Provider")}</span>
            <select
              data-testid="chat-provider"
              value={pid}
              onChange={(e) => {
                const p = state.targets.find((x) => x.providerId === e.currentTarget.value);
                act.loadModels(e.currentTarget.value);
                const first = p?.models[0] ?? "";
                setModel(first);
                commit(e.currentTarget.value, first);
              }}
            >
              {pid === "" && <option value="">{t("ai.chat.chooseModel", "Choose a model")}</option>}
              {state.targets.map((x) => (
                <option key={x.providerId} value={x.providerId}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <label class="ai-field">
            <span>{t("ai.chat.model", "Model")}</span>
            <input
              type="text"
              list="chat-models"
              data-testid="chat-model-input"
              autocomplete="off"
              spellcheck={false}
              value={model}
              onInput={(e) => setModel(e.currentTarget.value)}
              onChange={(e) => commit(pid, e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isComposingKey(e)) {
                  e.preventDefault();
                  commit(pid, model);
                  setShown(false);
                }
              }}
            />
            <datalist id="chat-models">
              {(target?.models ?? []).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="chat-model-settings"
            disabled={pid === ""}
            onClick={() => act.openModelSettings(pid, open.chat.model)}
          >
            {t("ai.chat.modelSettings", "Model settings...")}
          </button>
        </div>
      )}
    </div>
  );
}

function ChatList({
  state,
  act,
  onPick,
  onDeleted,
}: {
  state: ChatViewState;
  act: ChatActions;
  onPick: () => void;
  onDeleted: () => void;
}) {
  return (
    <div class="chat-list" data-testid="chat-list">
      <button
        type="button"
        class="btn btn--sm"
        data-testid="chat-new"
        onClick={() => {
          act.newChat();
          onPick();
        }}
      >
        {t("ai.chat.new", "New chat")}
      </button>
      <ul class="chat-list-items">
        {state.list.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              class="chat-list-item"
              data-testid="chat-list-item"
              aria-current={state.open?.chat.id === c.id}
              onClick={() => {
                act.view(c.id);
                onPick();
              }}
            >
              <span class="chat-list-title">{c.title || untitled()}</span>
              <span class="chat-list-meta">{c.model ?? ""}</span>
            </button>
          </li>
        ))}
      </ul>
      {state.large && (
        <p class="chat-note" data-testid="chat-large">
          {t(
            "ai.chat.large",
            "Your chats take a lot of space on this device. You can delete old ones.",
          )}
        </p>
      )}
      <button
        type="button"
        class="btn btn--sm btn--ghost"
        data-testid="chat-deleted-open"
        onClick={onDeleted}
      >
        {t("ai.chat.deleted", "Deleted chats")} ({state.trashed.length})
      </button>
    </div>
  );
}

function DeletedChats({
  state,
  act,
  onBack,
}: {
  state: ChatViewState;
  act: ChatActions;
  onBack: () => void;
}) {
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <div class="chat-list" data-testid="chat-deleted">
      <div class="chat-row">
        <button type="button" class="btn btn--sm btn--ghost" onClick={onBack}>
          {t("ai.chat.back", "Back")}
        </button>
        <strong>{t("ai.chat.deleted", "Deleted chats")}</strong>
      </div>
      {state.trashed.length === 0 && (
        <p class="chat-note">{t("ai.chat.deletedEmpty", "No deleted chats.")}</p>
      )}
      <ul class="chat-list-items">
        {state.trashed.map((c) => (
          <li key={c.id} class="chat-row" data-testid="chat-deleted-item">
            <span class="chat-list-title">{c.title || untitled()}</span>
            {confirm === c.id ? (
              <>
                <button
                  type="button"
                  class="btn btn--sm"
                  data-testid="chat-purge-confirm"
                  onClick={() => {
                    act.purge(c.id);
                    setConfirm(null);
                  }}
                >
                  {t("ai.chat.deleteForever.confirm", "Delete forever")}
                </button>
                <button
                  type="button"
                  class="btn btn--sm btn--ghost"
                  onClick={() => setConfirm(null)}
                >
                  {t("dialog.cancel", "Cancel")}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  class="btn btn--sm"
                  data-testid="chat-restore"
                  onClick={() => act.restore(c.id)}
                >
                  {t("ai.chat.restore", "Restore")}
                </button>
                <button
                  type="button"
                  class="btn btn--sm btn--ghost"
                  data-testid="chat-purge"
                  onClick={() => setConfirm(c.id)}
                >
                  {t("ai.chat.deleteForever", "Delete forever...")}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      {state.trashed.length > 0 &&
        (confirm === "all" ? (
          <div class="chat-row">
            <button
              type="button"
              class="btn btn--sm"
              data-testid="chat-empty-confirm"
              onClick={() => {
                act.emptyTrash();
                setConfirm(null);
              }}
            >
              {t("ai.chat.emptyTrash.confirm", "Delete all forever")}
            </button>
            <button type="button" class="btn btn--sm btn--ghost" onClick={() => setConfirm(null)}>
              {t("dialog.cancel", "Cancel")}
            </button>
          </div>
        ) : (
          <button
            type="button"
            class="btn btn--sm btn--ghost"
            data-testid="chat-empty"
            onClick={() => setConfirm("all")}
          >
            {t("ai.chat.emptyTrash", "Empty deleted chats...")}
          </button>
        ))}
    </div>
  );
}

export function ChatTab({
  state,
  act,
  disabled = false,
}: {
  state: ChatViewState;
  act: ChatActions;
  disabled?: boolean;
}) {
  const narrow = useNarrow();
  const [screen, setScreen] = useState<"chat" | "list" | "deleted">(narrow ? "list" : "chat");
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const open = state.open;

  // A chat is always there on a wide screen: the newest one, or a fresh one.
  useEffect(() => {
    if (state.ready && open === null && screen === "chat" && !narrow) act.newChat();
  }, [state.ready, open === null, screen, narrow]);
  useEffect(() => {
    if (narrow && open === null && screen === "chat") setScreen("list");
  }, [narrow]);

  const streamLen = open?.messages.reduce(
    (n, m) => n + m.text.length + (m.thinking?.length ?? 0),
    0,
  );
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [open?.messages.length, streamLen, open?.chat.id]);

  if (!state.ready) return <div class="chat-tab" data-testid="chat-tab" />;

  if (screen === "deleted")
    return (
      <div class="chat-tab" data-testid="chat-tab">
        <DeletedChats state={state} act={act} onBack={() => setScreen(narrow ? "list" : "chat")} />
      </div>
    );
  if (screen === "list" || open === null)
    return (
      <div class="chat-tab" data-testid="chat-tab">
        <ChatList
          state={state}
          act={act}
          onPick={() => setScreen("chat")}
          onDeleted={() => setScreen("deleted")}
        />
      </div>
    );

  const target = state.targets.find((x) => x.providerId === open.chat.providerId);
  const hasTarget = target !== undefined && open.chat.model !== null && open.chat.model !== "";
  const lastSeq = open.messages[open.messages.length - 1]?.seq ?? 0;
  const title = open.chat.title || untitled();
  return (
    <div class="chat-tab" data-testid="chat-tab">
      <div class="chat-head">
        {narrow && (
          <button
            type="button"
            class="btn btn--sm btn--ghost"
            data-testid="chat-back"
            onClick={() => setScreen("list")}
          >
            {t("ai.chat.back", "Back")}
          </button>
        )}
        {renaming !== null ? (
          <input
            type="text"
            class="chat-rename"
            data-testid="chat-rename-input"
            value={renaming}
            autoFocus
            onInput={(e) => setRenaming(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (isComposingKey(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                act.rename(open.chat.id, renaming);
                setRenaming(null);
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setRenaming(null);
              }
            }}
            onBlur={() => setRenaming(null)}
          />
        ) : (
          <button
            type="button"
            class="btn btn--sm btn--ghost chat-switch"
            data-testid="chat-switch"
            onClick={() => setScreen("list")}
          >
            <span class="chat-title" data-testid="chat-title">
              {title}
            </span>{" "}
            ▾
          </button>
        )}
        <span class="ai-spacer" />
        <ModelPicker state={state} act={act} disabled={disabled} />
        <div class="chat-menu">
          <button
            type="button"
            class="btn btn--sm btn--ghost btn--icon"
            data-testid="chat-menu"
            aria-haspopup="menu"
            aria-expanded={menu}
            aria-label={t("ai.chat.menu", "Chat menu")}
            onClick={() => setMenu(!menu)}
          >
            ⋯
          </button>
          {menu && (
            <div class="chat-menu-pop menu-pop" role="menu" data-testid="chat-menu-pop">
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                data-testid="chat-rename"
                onClick={() => {
                  setMenu(false);
                  setRenaming(open.chat.title);
                }}
              >
                <span class="menu-label">{t("ai.chat.rename", "Rename")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                data-testid="chat-save"
                disabled={open.messages.length === 0}
                onClick={() => {
                  setMenu(false);
                  setSaving(true);
                }}
              >
                <span class="menu-label">{t("ai.chat.saveAsNote", "Save as note...")}</span>
              </button>
              {narrow && state.exploreOn && (
                <label class="menu-item">
                  <input
                    type="checkbox"
                    checked={open.chat.explore}
                    disabled={!target?.exploreOk}
                    onChange={(e) => act.setExplore(open.chat.id, e.currentTarget.checked)}
                  />{" "}
                  {t("ai.chat.explore", "Search my notes")}
                </label>
              )}
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                data-testid="chat-delete"
                onClick={() => {
                  setMenu(false);
                  act.trash(open.chat.id);
                  if (narrow) setScreen("list");
                }}
              >
                <span class="menu-label">{t("ai.chat.delete", "Delete")}</span>
              </button>
            </div>
          )}
        </div>
      </div>
      {!narrow && state.exploreOn && (
        <label class="chat-explore">
          <input
            type="checkbox"
            data-testid="chat-explore"
            checked={open.chat.explore}
            disabled={!target?.exploreOk || disabled}
            onChange={(e) => act.setExplore(open.chat.id, e.currentTarget.checked)}
          />{" "}
          {t("ai.chat.explore", "Search my notes")}
          {target && !target.exploreOk && (
            <span class="chat-note">
              {" "}
              {t("ai.chat.exploreNo", "This provider cannot use note tools.")}
            </span>
          )}
        </label>
      )}
      <div
        class="chat-messages"
        data-testid="chat-messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {open.messages.length === 0 ? (
          <p class="ai-disclosure" data-testid="chat-empty-note">
            {t(
              "ai.chat.disclosure",
              "Only what you type, attach, or let it search is sent to {provider}.",
              { provider: target?.name ?? t("ai.chat.theProvider", "your provider") },
            )}
          </p>
        ) : (
          <ul class="chat-msgs">
            {open.messages.map((m) => (
              <MessageView
                key={m.seq}
                m={m}
                last={m.seq === lastSeq}
                act={act}
                canInsert={state.canInsert}
                busy={open.answering}
              />
            ))}
          </ul>
        )}
      </div>
      <Composer
        open={open}
        act={act}
        hasTarget={hasTarget}
        disabled={disabled}
        webOn={state.webOn}
        webMode={target?.webMode ?? null}
      />
      {saving && (
        <SaveDialog
          open={open}
          summary={state.summary}
          act={act}
          onClose={() => setSaving(false)}
        />
      )}
    </div>
  );
}
