// Test-only hook, compiled in only when the build sets VITE_E2E=1 (browser tests). It stands in for the editor,
// which will call saveText itself: it replaces a note's body and keeps the frontmatter bytes as they are.
import { parseNote } from "@postapad/core";
import { allEntries, getText, saveText, setPinned, startNotes } from "./store";

export interface PostapadTestHook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
  pin(id: string, pinned: boolean): Promise<void>;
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
    pin: async (id, pinned) => {
      await startNotes();
      await setPinned(id, pinned);
    },
  };
  (globalThis as unknown as { __postapadTest: PostapadTestHook }).__postapadTest = hook;
}
