// Inline AI suggestions: the model the editor draws from (inlineFor), the job store carrying suggestions, and the
// editor field + accept transaction on a real EditorState (no DOM): the text never changes before an accept, an accept
// is one undo step with exact line endings, and a composition only maps the decorations.
import { EditorState, type Extension } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { keymap, type EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import {
  AiError,
  acceptInBody,
  noteBody,
  textEditDraft,
  textHash,
  suggestionFromDraft,
  type AiChatRequest,
  type AiJob,
  type AiSuggestion,
} from "@postapad/core";
import { docText, documentFor } from "../src/editor/doc-text";
import { refreshEffect, type PreviewCtx } from "../src/editor/cm-extensions";
import {
  refreshSuggestionEffect,
  shownSuggestion,
  storedToPos,
  suggestionExtension,
  suggestionTransaction,
  type SuggestionHost,
} from "../src/editor/suggestion-extension";
import { inlineFor, pendingTextEdit } from "../src/ai/suggest/suggestions";
import { createJobStore, type NewJob } from "../src/ai/jobs";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const NOTE = `---\r\nid: ${ID}\r\n---\r\n안녕 hello\r\nsecond line\r\n`;
const BODY_AT = NOTE.indexOf("안녕");

function job(over: Partial<AiJob>): AiJob {
  return {
    id: "job-1",
    seq: 1,
    skillId: "s",
    providerId: "p",
    model: "m",
    noteId: ID,
    state: "done",
    text: "",
    thinking: "",
    sent: null,
    error: null,
    suggestion: null,
    decision: null,
    ...over,
  };
}

/** A job suggesting "hello" -> `insert` in NOTE. */
function helloJob(insert: string, over: Partial<AiJob> = {}): AiJob {
  const at = NOTE.indexOf("hello") - BODY_AT;
  const draft = textEditDraft(NOTE, ID, [{ from: at, to: at + 5, insert }]);
  return job({ suggestion: suggestionFromDraft(draft, over.id ?? "job-1"), ...over });
}

describe("storedToPos", () => {
  it("counts a CRLF pair as one position and refuses the middle of one", () => {
    const t = "a\r\nb\r\nc";
    expect(storedToPos(t, 0)).toBe(0);
    expect(storedToPos(t, 3)).toBe(2);
    expect(storedToPos(t, 6)).toBe(4);
    expect(storedToPos(t, 2)).toBeNull();
    expect(storedToPos(t, 99)).toBeNull();
    expect(storedToPos("x\ry", 2)).toBe(2);
  });
});

describe("inlineFor", () => {
  it("shows the newest waiting text edit of the open note in editor positions", () => {
    const view = NOTE.replace(/\r\n/g, "\n");
    const s = inlineFor(NOTE, ID, [helloJob("world")]);
    expect(s?.stale).toBe(false);
    const c = s!.changes[0]!;
    expect(view.slice(c.from, c.to)).toBe("hello");
    expect(c.insert).toBe("world");
    const newer = helloJob("there", { id: "job-2", seq: 2 });
    expect(inlineFor(NOTE, ID, [helloJob("world"), newer])?.id).toBe("job-2");
    expect(pendingTextEdit([helloJob("world"), newer], ID.toLowerCase())?.job.id).toBe("job-2");
  });

  it("shows nothing for another note, a decided suggestion or an unfinished job", () => {
    expect(inlineFor(NOTE, "01JFD3Q8ZK7W2N5V9XGMRT4B6D", [helloJob("x")])).toBeNull();
    expect(inlineFor(NOTE, ID, [helloJob("x", { decision: "rejected" })])).toBeNull();
    expect(inlineFor(NOTE, ID, [helloJob("x", { state: "running" })])).toBeNull();
    expect(inlineFor(NOTE, null, [helloJob("x")])).toBeNull();
  });

  it("marks the suggestion stale once the body changed, not when only the frontmatter did", () => {
    expect(inlineFor(NOTE.replace("second", "2nd"), ID, [helloJob("x")])?.stale).toBe(true);
    const stamped = NOTE.replace("---\r\n안녕", "updated: 2026-12-07\r\n---\r\n안녕");
    expect(inlineFor(stamped, ID, [helloJob("x")])?.stale).toBe(false);
  });
});

describe("job store suggestions", () => {
  const request: AiChatRequest = {
    model: "m",
    system: null,
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 10,
    effort: null,
    stopSequences: [],
  };
  const nj = (over: Partial<NewJob>): NewJob => ({
    skillId: "s",
    providerId: "p",
    model: "m",
    noteId: ID,
    request,
    ...over,
  });
  const done = (text: string) =>
    Promise.resolve({ model: "m", text, thinking: "", stop: "end" as const, usage: null });

  it("stores the parsed suggestion on the job and records one answer", async () => {
    const s = createJobStore({ runner: () => done("NEW"), available: () => true });
    const j = s.enqueue(
      nj({ toSuggestion: (r) => ({ kind: "new-note", title: "T", body: r.text }) }),
    );
    await s.idle();
    const got = s.getJobs().find((x) => x.id === j.id)!;
    expect(got.suggestion).toEqual({
      kind: "new-note",
      title: "T",
      body: "NEW",
      id: `sugg-${j.id}`,
      jobId: j.id,
    });
    expect(got.decision).toBeNull();
    s.decide(j.id, "rejected");
    s.decide(j.id, "accepted");
    expect(s.getJobs()[0]!.decision).toBe("rejected");
  });

  it("a job without a parser has no suggestion; a parser that throws fails the job", async () => {
    const s = createJobStore({ runner: () => done("{"), available: () => true });
    s.enqueue(nj({}));
    s.enqueue(
      nj({
        toSuggestion: (r) => {
          JSON.parse(r.text);
          return null;
        },
      }),
    );
    await s.idle();
    const [a, b] = s.getJobs();
    expect(a!.suggestion).toBeNull();
    expect(b!.state).toBe("error");
    expect(b!.error?.kind).toBe("bad-response");
    s.decide(a!.id, "accepted"); // nothing to answer
    expect(s.getJobs()[0]!.decision).toBeNull();
    expect(new AiError("bad-response", "x").kind).toBe("bad-response");
  });
});

describe("editor suggestion field", () => {
  function setup(jobs: () => readonly AiJob[], yieldsEsc?: () => boolean) {
    const ctx: PreviewCtx = { composing: false };
    const calls: string[] = [];
    const host: SuggestionHost = {
      current: (text) => inlineFor(text, ID, jobs()),
      accept: (id) => calls.push(`accept ${id}`),
      reject: (id) => calls.push(`reject ${id}`),
      labels: () => ({ accept: "A", reject: "R", stale: "S" }),
    };
    const { doc, extension } = documentFor(NOTE);
    const ext: Extension = [extension, history(), suggestionExtension(ctx, () => host, yieldsEsc)];
    return { ctx, calls, state: EditorState.create({ doc, extensions: ext }) };
  }

  it("Esc rejects a shown suggestion unless another feature owns the key", () => {
    let busy = false;
    const { state, calls } = setup(
      () => [helloJob("world")],
      () => busy,
    );
    const esc = state
      .facet(keymap)
      .flat()
      .find((b) => b.key === "Escape");
    const view = { state, composing: false } as unknown as EditorView;
    busy = true;
    expect(esc?.run?.(view)).toBe(false); // link list or chip editing keeps Esc
    expect(calls).toEqual([]);
    busy = false;
    expect(esc?.run?.(view)).toBe(true);
    expect(calls).toEqual(["reject job-1"]);
  });

  it("draws the suggestion without changing the document", () => {
    const list = [helloJob("world")];
    const { state } = setup(() => list);
    expect(shownSuggestion(state)?.id).toBe("job-1");
    expect(docText(state)).toBe(NOTE);
  });

  it("accept is one undo step with the note's own line endings", () => {
    const list = [helloJob("big\r\nworld")];
    const { state } = setup(() => list);
    const s = shownSuggestion(state)!;
    const expected = NOTE.replace("hello", "big\r\nworld");
    const spec = suggestionTransaction(state, s.changes, expected);
    expect(spec).not.toBeNull();
    let st = state.update(spec!).state;
    expect(docText(st)).toBe(expected);
    expect(shownSuggestion(st)).toBeNull();
    const cmd = { state: st, dispatch: (tr: { state: EditorState }) => (st = tr.state) };
    undo(cmd);
    expect(docText(st)).toBe(NOTE);
    // A wrong expectation refuses: nothing would be dispatched.
    expect(suggestionTransaction(state, s.changes, NOTE)).toBeNull();
  });

  it("goes stale when the text changes, and keeps the old ranges greyed", () => {
    const list = [helloJob("world")];
    const { state } = setup(() => list);
    const st = state.update({ changes: { from: state.doc.length, insert: "x" } }).state;
    const s = shownSuggestion(st)!;
    expect(s.stale).toBe(true);
    expect(st.doc.sliceString(s.changes[0]!.from, s.changes[0]!.to)).toBe("hello");
  });

  it("while composing only maps the shown suggestion; the answer is asked again after compositionend", () => {
    let list: AiJob[] = [];
    const { ctx, state } = setup(() => list);
    expect(shownSuggestion(state)).toBeNull();
    list = [helloJob("world")];
    ctx.composing = true;
    let st = state.update({ effects: refreshSuggestionEffect.of(null) }).state;
    expect(shownSuggestion(st)).toBeNull(); // deferred while composing
    ctx.composing = false;
    st = st.update({ effects: refreshEffect.of(null) }).state; // compositionend
    expect(shownSuggestion(st)?.stale).toBe(false);
    // Typing (composing) in the body: the shown suggestion only follows the text, it is not re-asked.
    ctx.composing = true;
    const end = st.doc.length;
    st = st.update({ changes: { from: end, insert: "ㅎ" }, userEvent: "input.type.compose" }).state;
    st = st.update({
      changes: { from: end, to: end + 1, insert: "한" },
      userEvent: "input.type.compose",
    }).state;
    expect(docText(st)).toBe(NOTE + "한");
    expect(shownSuggestion(st)?.stale).toBe(false);
    ctx.composing = false;
    st = st.update({ effects: refreshEffect.of(null) }).state;
    expect(shownSuggestion(st)?.stale).toBe(true); // the body changed: never applied over it
  });
});

describe("a long text sent in parts", () => {
  const PNOTE = `---\nid: ${ID}\n---\none two three\n`;
  const body = noteBody(PNOTE);
  /** Part `index` of 3 suggests `word` -> `insert`. */
  const part = (index: number, word: string, insert: string, seq: number): AiJob => {
    const at = body.indexOf(word);
    const draft = textEditDraft(PNOTE, ID, [{ from: at, to: at + word.length, insert }]);
    return job({
      id: `job-${seq}`,
      seq,
      suggestion: suggestionFromDraft(draft, `job-${seq}`),
      part: { group: "g", index, count: 3 },
    });
  };
  const jobs = [part(0, "one", "ONE!", 1), part(1, "two", "2", 2), part(2, "three", "3", 3)];

  it("shows the first waiting part first", () => {
    expect(pendingTextEdit(jobs, ID)?.job.id).toBe("job-1");
    const decided = [{ ...jobs[0]!, decision: "rejected" as const }, jobs[1]!, jobs[2]!];
    expect(pendingTextEdit(decided, ID)?.job.id).toBe("job-2");
  });

  it("moves the next parts past an accepted one, and stays stale on other changes", () => {
    const first = jobs[0]!.suggestion as Extract<AiSuggestion, { kind: "text-edit" }>;
    const r = acceptInBody(body, first);
    if (!r.ok) throw new Error("accept failed");
    const log = new Map([["g", [{ from: first.base, edits: first.edits, to: textHash(r.text) }]]]);
    const after = [{ ...jobs[0]!, decision: "accepted" as const }, jobs[1]!, jobs[2]!];
    const next = pendingTextEdit(after, ID, log)!;
    expect(next.job.id).toBe("job-2");
    const applied = acceptInBody(r.text, next.s);
    expect(applied.ok && applied.text).toBe("ONE! 2 three\n");
    // Without the log (or after any other change) the part is stale, never applied over changed text.
    expect(acceptInBody(r.text, pendingTextEdit(after, ID, new Map())!.s)).toMatchObject({
      ok: false,
      reason: "stale",
    });
  });
});
