// Test-only hook, compiled in only when the build sets VITE_E2E=1 (browser tests). It stands in for the editor,
// which will call saveText itself: it replaces a note's body and keeps the frontmatter bytes as they are.
import { parseNote, updateMetadata } from "@postapad/core";
import { allEntries, getText, saveText, setPinned, startNotes } from "./store";

export interface PostapadTestHook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
  pin(id: string, pinned: boolean): Promise<void>;
  /** Stored rev of a note. */
  rev(id: string): Promise<string>;
  /** Metadata write that bypasses the store actions (as another writer would; works in a read-only tab). */
  rawPin(id: string, pinned: boolean): Promise<void>;
}

export function installTestHook(): void {
  const hook: PostapadTestHook = {
    async setBody(id, body) {
      await startNotes();
      const { text, rev } = await getText(id);
      const s = parseNote(text).source;
      const fm = s.frontmatter ? s.frontmatter.open + s.frontmatter.yaml + s.frontmatter.close : "";
      await saveText(id, s.bom + fm + body, rev);
    },
    ids: () => allEntries().map((e) => e.id),
    text: async (id) => {
      await startNotes();
      return (await getText(id)).text;
    },
    rev: async (id) => {
      await startNotes();
      return (await getText(id)).rev;
    },
    rawPin: async (id, pinned) => {
      await startNotes();
      const { text, rev } = await getText(id);
      await saveText(id, updateMetadata(text, { pinned: pinned ? true : null }), rev);
    },
    pin: async (id, pinned) => {
      await startNotes();
      await setPinned(id, pinned);
    },
  };
  (globalThis as unknown as { __postapadTest: PostapadTestHook }).__postapadTest = hook;
}
