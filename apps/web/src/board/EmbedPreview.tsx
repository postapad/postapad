// A block note embed in a sticker preview: a compact box with the embedded note's title and the start of its content,
// drawn by the shared read-only renderer (the same text the editor box and print show). Read-only; nothing is written.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { appNoteEmbedHost } from "../note-embed/app-host";
import { renderMarkdown } from "../render/dom";

export function EmbedPreview({ source, caption }: { source: string; caption: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [title, setTitle] = useState(caption);
  const [state, setState] = useState("loading");
  const [markdown, setMarkdown] = useState("");
  useEffect(() => {
    let alive = true;
    let generation = 0;
    let deps: ReadonlyMap<string, string> | null = null;
    const load = (): void => {
      const mine = ++generation;
      void appNoteEmbedHost.load(source, null).then(
        (c) => {
          if (!alive || mine !== generation) return;
          deps = c.deps;
          setTitle(c.title ?? caption);
          setState(c.reason ?? "ready");
          setMarkdown(c.reason === null ? c.markdown : "");
        },
        () => alive && setState("failed"),
      );
    };
    load();
    const off = appNoteEmbedHost.subscribe(() => {
      if (deps && appNoteEmbedHost.changed(deps)) load();
    });
    return () => {
      alive = false;
      off();
    };
  }, [source, caption]);
  // Drawn after each render: a re-render of the box would otherwise drop what was drawn by hand.
  useLayoutEffect(() => {
    body.current?.replaceChildren(
      renderMarkdown(document, markdown, appNoteEmbedHost.renderOptions(false)),
    );
  }, [markdown]);
  return (
    <div class="pv-embed" data-testid="board-embed" data-state={state}>
      <div class="pv-embed-title">{title}</div>
      <div class="pv-embed-body pr-doc" ref={body} />
    </div>
  );
}
