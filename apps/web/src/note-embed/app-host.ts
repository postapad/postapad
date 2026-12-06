// The app side of note embeds in the editor: reads the embedded notes through the notes store and flattens them with
// the core rules, so the editor box shows exactly what printing and export give (docs/FORMAT.md 6.6).
import type { NoteLinkTarget, Ulid } from "@postapad/core";
import type { EmbedContent, NoteEmbedHost } from "../editor/note-embed/host";
import { openLink, openOutside } from "../editor/open-link";
import { t } from "../i18n";
import { getLabelDefs } from "../labels/store";
import { getEntry, openNote, selectedId, subscribeNotes } from "../notes";
import { resolveLink } from "../notes";
import { showToast } from "../shell/toast";
import { flattenWithNotes, signatureOf } from "./vault";

const idOf = (source: string): { id: string; anchor: string | null } | null => {
  const m = /^!\[\[\s*([0-9A-Za-z]{26})\s*(?:#([^|\]]*))?/.exec(source);
  return m ? { id: m[1]!.toUpperCase(), anchor: m[2]?.trim() ? m[2].trim() : null } : null;
};

export const appNoteEmbedHost: NoteEmbedHost = {
  async load(source, rootId): Promise<EmbedContent> {
    const target = idOf(source);
    const key = rootId ?? "\u0000root";
    // The root is stood in for by a note whose only text is the embed: what that embed shows is what is drawn,
    // and an embed that leads back to the root is found as a loop.
    const flat = await flattenWithNotes(
      { key, id: (rootId ?? null) as Ulid | null, trashed: false, code: false, body: source },
      source,
    );
    const reason =
      flat.expanded === 0 ? (flat.skipped.find((s) => s.note === key)?.reason ?? null) : null;
    const deps = new Map(flat.deps);
    if (target) deps.set(target.id, signatureOf(target.id));
    const entry = target ? getEntry(target.id) : undefined;
    return {
      markdown: reason === null ? flat.text : "",
      reason,
      title: entry && !entry.untitled ? entry.title : null,
      deps,
    };
  },
  changed(deps) {
    for (const [id, sig] of deps) if (signatureOf(id) !== sig) return true;
    return false;
  },
  subscribe: subscribeNotes,
  rootId: selectedId,
  open(id) {
    void openNote(id).then((rec) => {
      if (!rec) showToast(t("link.missing", "No note matches this link."), undefined, 4000);
    });
  },
  renderOptions() {
    return {
      labels: getLabelDefs().map((l) => l.name),
      linkState: (target: NoteLinkTarget) => resolveLink(target).state,
      linkTitle: (target: NoteLinkTarget) => {
        if (target.kind !== "id") return null;
        const e = getEntry(target.id.toUpperCase());
        return e && !e.untitled && e.title !== "" ? e.title : null;
      },
    };
  },
  onAction(action) {
    if (action.kind === "url") openOutside(action.url);
    else if (action.kind === "note") openLink({ kind: "note", target: action.target });
  },
};
