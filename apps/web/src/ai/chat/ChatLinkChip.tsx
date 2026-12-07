// Above a note that was saved from an AI chat: "From an AI chat · Open". Opens the Chat tab on that chat; a chat that is
// not on this device (chats are not synced) says so. Shown only while AI is available.
import { useEffect, useState } from "preact/hooks";
import { noteAiChatId, parseNote } from "@postapad/core";
import { getBindingStatus, subscribeBinding } from "../../editor/binding";
import { t, useLang } from "../../i18n";
import { getText, subscribeNotes } from "../../notes/store";
import { useAiAvailable } from "../gate";
import { openChatFromNote } from "./host";

export function ChatLinkChip() {
  useLang();
  const available = useAiAvailable();
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    if (!available) return;
    let alive = true;
    let latest = 0; // an older read that finishes late is ignored
    const read = (): void => {
      const mine = ++latest;
      const noteId = getBindingStatus().id;
      if (noteId === null) {
        setId(null);
        return;
      }
      void getText(noteId)
        .then(
          (r) => alive && mine === latest && setId(noteAiChatId(parseNote(r.text).metadata.known)),
        )
        .catch(() => alive && mine === latest && setId(null));
    };
    read();
    const a = subscribeBinding(read);
    const b = subscribeNotes(read);
    return () => {
      alive = false;
      a();
      b();
    };
  }, [available]);
  if (!available || id === null) return null;
  return (
    <p class="editor-banner" data-testid="chat-link-chip">
      {t("ai.chat.fromChat", "From an AI chat")}{" "}
      <button
        type="button"
        class="btn btn--sm"
        data-testid="chat-link-open"
        onClick={() => void openChatFromNote(id)}
      >
        {t("ai.chat.openChat", "Open")}
      </button>
    </p>
  );
}
