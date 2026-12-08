import { describe, expect, it } from "vitest";
import { remotePolicy } from "../windows/edit-lock";
import { PolicyClient, type PolicyAccess, type PolicyIn, type PolicyOut } from "./policy-client";
import { GUEST_DEVICE, PEER_DEVICE, PolicyMemoryHub } from "./policy-memory-hub";

/** A client wired to the memory hub, with a composition the test can start and end. */
function rig(
  o: { owner?: boolean; mode?: "co-edit" | "exclusive" | "view"; editor?: "me" | "peer" } = {},
) {
  const sent: PolicyOut[] = [];
  const applied: PolicyAccess[] = [];
  let composing = false;
  let afterEnd: (() => void) | null = null;
  let n = 0;
  const client: PolicyClient = new PolicyClient({
    noteId: "n1",
    owner: o.owner === true,
    send: (m) => {
      sent.push(m);
      hub.fromGuest(m);
    },
    applyAccess: (a) => applied.push(a),
    isComposing: () => composing,
    afterComposition: (fn) => {
      afterEnd = fn;
      return () => {
        if (afterEnd === fn) afterEnd = null;
      };
    },
    newRequestId: () => `r${++n}`,
    nameOf: (id) => (id === PEER_DEVICE ? "Peer" : null),
  });
  const hub = new PolicyMemoryHub(
    "n1",
    (m: PolicyIn) => client.receive(m),
    o.mode,
    o.editor === "me" ? GUEST_DEVICE : undefined,
  );
  hub.announce();
  return {
    client,
    hub,
    sent,
    applied,
    compose: (on: boolean) => {
      composing = on;
      if (!on) {
        const f = afterEnd;
        afterEnd = null;
        f?.();
      }
    },
  };
}

describe("policy client: access", () => {
  it("applies the hub's access to the editor", () => {
    const r = rig();
    expect(r.applied).toEqual(["edit"]);
    r.hub.peerBlock(true);
    expect(r.applied).toEqual(["edit", "read"]);
    expect(r.client.state()).toMatchObject({ blocked: true, access: "read", known: true });
    r.hub.peerBlock(false);
    expect(r.applied).toEqual(["edit", "read", "edit"]);
  });

  it("view mode and a foreign editor in exclusive mode are read-only", () => {
    expect(rig({ mode: "view" }).client.state().access).toBe("read");
    const ex = rig({ mode: "exclusive" });
    expect(ex.client.state()).toMatchObject({ access: "read", editor: PEER_DEVICE });
  });

  it("holds a policy flip until the composition ends, then applies it once", () => {
    const r = rig();
    r.compose(true);
    r.hub.peerBlock(true);
    expect(r.applied).toEqual(["edit"]); // the editor is not touched while composing
    expect(r.client.state().access).toBe("read"); // the banner already tells the truth
    r.hub.peerBlock(false); // flips back before the composition ends
    r.compose(false);
    expect(r.applied).toEqual(["edit"]); // no needless read-only round trip, nothing applied twice
  });

  it("a flip that stands is applied exactly once after the composition", () => {
    const r = rig();
    r.compose(true);
    r.hub.peerBlock(true);
    r.hub.peerSetMode("view");
    r.compose(false);
    expect(r.applied).toEqual(["edit", "read"]);
  });
});

describe("policy client: owner", () => {
  it("only the owner sends mode and block requests", () => {
    const guest = rig();
    guest.client.setBlocked(true);
    guest.client.setMode("view");
    expect(guest.sent).toEqual([]);
    const owner = rig({ owner: true });
    owner.client.setBlocked(true);
    expect(owner.sent).toEqual([{ t: "block", noteId: "n1", blocked: true }]);
  });

  it("a refusal from the hub is shown, not applied", () => {
    const r = rig({ owner: true });
    r.client.receive({ t: "error", noteId: "n1", request: "block", reason: "not-owner" });
    expect(r.client.state().error).toBe("not-owner");
    expect(r.client.state().blocked).toBe(false);
  });
});

describe("policy client: handover, requester side", () => {
  it("asks, waits without a timeout, and becomes the editor when accepted", () => {
    const r = rig({ mode: "exclusive" });
    expect(r.client.requestTakeover()).toBe(true);
    expect(r.client.requestTakeover()).toBe(false); // one at a time
    expect(r.client.state().request).toEqual({ requestId: "r1", status: "waiting" });
    expect(r.hub.peerInbox).toHaveLength(1);
    r.hub.peerAnswer(true);
    expect(r.client.state()).toMatchObject({ access: "edit", editor: GUEST_DEVICE, request: null });
    expect(r.applied).toEqual(["read", "edit"]);
  });

  it("a decline leaves it read-only with a notice that can be dismissed or retried", () => {
    const r = rig({ mode: "exclusive" });
    r.client.requestTakeover();
    r.hub.peerAnswer(false);
    expect(r.client.state()).toMatchObject({
      access: "read",
      request: { requestId: "r1", status: "declined" },
    });
    r.client.cancelTakeover();
    expect(r.client.state().request).toBeNull();
    expect(r.client.requestTakeover()).toBe(true);
  });

  it("cancel withdraws a waiting request on the channel", () => {
    const r = rig({ mode: "exclusive" });
    r.client.requestTakeover();
    r.client.cancelTakeover();
    expect(r.sent.at(-1)).toEqual({ t: "takeover-cancel", noteId: "n1", requestId: "r1" });
    r.hub.peerAnswer(true); // nothing is pending at the hub any more
    expect(r.client.state().access).toBe("read");
  });

  it("cannot ask outside exclusive mode, or while it can edit", () => {
    expect(rig({ mode: "view" }).client.requestTakeover()).toBe(false);
    expect(rig({ mode: "exclusive", editor: "me" }).client.requestTakeover()).toBe(false);
  });

  it("a refused request turns into an unavailable notice", () => {
    const r = rig({ mode: "exclusive" });
    r.client.requestTakeover();
    r.client.receive({
      t: "error",
      noteId: "n1",
      request: "takeover-request",
      reason: "not-exclusive",
    });
    expect(r.client.state().request?.status).toBe("unavailable");
  });

  it("an error about another note is not this note's", () => {
    const r = rig({ mode: "exclusive" });
    r.client.requestTakeover();
    r.client.receive({ t: "error", noteId: "n2", request: "takeover-request", reason: "x" });
    expect(r.client.state().request?.status).toBe("waiting");
    r.client.receive({ t: "error", noteId: null, request: "set-mode", reason: "not-owner" });
    expect(r.client.state().error).toBe("not-owner");
  });

  it("the memory hub answers as the real hub does", () => {
    const co = rig();
    co.client.receive({
      t: "state",
      noteId: "n1",
      mode: "exclusive",
      blocked: false,
      access: "read",
      editor: PEER_DEVICE,
    });
    co.hub.mode = "co-edit";
    co.client.requestTakeover();
    expect(co.client.state().request?.status).toBe("unavailable");
    const r = rig({ mode: "exclusive" });
    r.client.requestTakeover();
    r.client.cancelTakeover();
    r.client.requestTakeover();
    expect(r.client.state().request).toEqual({ requestId: "r2", status: "waiting" });
  });

  it("ask() settles with the holder's answer and withdraws on abort", async () => {
    const r = rig({ mode: "exclusive" });
    const granted = r.client.ask(new AbortController().signal);
    r.hub.peerAnswer(true);
    expect(await granted).toBe("granted");

    const d = rig({ mode: "exclusive" });
    const declined = d.client.ask(new AbortController().signal);
    d.hub.peerAnswer(false);
    expect(await declined).toBe("declined");
    expect(d.client.state().request).toBeNull();

    const a = rig({ mode: "exclusive" });
    const c = new AbortController();
    const aborted = a.client.ask(c.signal);
    c.abort();
    expect(await aborted).toBe("unavailable");
    expect(a.sent.at(-1)).toMatchObject({ t: "takeover-cancel" });

    const e = rig({ mode: "exclusive" });
    const ended = e.client.ask(new AbortController().signal);
    e.client.destroy();
    expect(await ended).toBe("unavailable");
    expect(await rig().client.ask(new AbortController().signal)).toBe("unavailable");
  });
});

describe("policy client: handover, editor side", () => {
  const asked = () => {
    const r = rig({ mode: "exclusive", editor: "me" });
    r.hub.peerAsk();
    return r;
  };

  it("shows the ask; declining keeps the editor role", () => {
    const r = asked();
    expect(r.client.state().asks).toHaveLength(1);
    r.client.answer("peer-1", false);
    expect(r.client.state().asks).toHaveLength(0);
    expect(r.sent.at(-1)).toMatchObject({ t: "takeover-answer", accept: false });
    expect(r.client.state().access).toBe("edit");
  });

  it("accepting hands the role to the peer and the editor becomes read-only", () => {
    const r = asked();
    r.client.answer("peer-1", true);
    expect(r.hub.editor).toBe(PEER_DEVICE);
    expect(r.client.state()).toMatchObject({ access: "read", asks: [] });
    expect(r.applied).toEqual(["edit", "read"]);
  });

  it("accepting while composing waits for the composition to end first", () => {
    const r = asked();
    r.compose(true);
    r.client.answer("peer-1", true);
    expect(r.client.state().handingOver).toBe(true);
    expect(r.sent.some((m) => m.t === "takeover-answer")).toBe(false);
    expect(r.hub.editor).toBe(GUEST_DEVICE);
    r.compose(false);
    expect(r.sent.at(-1)).toMatchObject({ t: "takeover-answer", accept: true });
    expect(r.client.state().handingOver).toBe(false);
    expect(r.applied).toEqual(["edit", "read"]);
  });

  it("a withdrawn ask goes away; a held accept is not sent", () => {
    const r = asked();
    r.hub.peerWithdraw();
    expect(r.client.state().asks).toEqual([]);
    const h = asked();
    h.compose(true);
    h.client.answer("peer-1", true);
    h.hub.peerWithdraw();
    expect(h.client.state().handingOver).toBe(false);
    h.compose(false);
    expect(h.sent.some((m) => m.t === "takeover-answer")).toBe(false);
    expect(h.client.state().access).toBe("edit");
  });

  it("a duplicate ask is shown once, an unknown answer is ignored", () => {
    const r = asked();
    r.hub.peerAsk();
    expect(r.client.state().asks).toHaveLength(1);
    r.client.answer("nope", true);
    expect(r.sent).toEqual([]);
  });
});

describe("remote take over policy", () => {
  const io = { send: () => undefined, nextReply: async () => null };
  it("goes ahead only when the holder grants it, and never steals", async () => {
    expect(await remotePolicy(async () => "granted").negotiate(io)).toEqual({
      go: true,
      steal: false,
    });
  });
  it("a decline and an unavailable holder are reported", async () => {
    expect(await remotePolicy(async () => "declined").negotiate(io)).toEqual({
      go: false,
      reason: "declined",
    });
    expect(await remotePolicy(async () => "unavailable").negotiate(io)).toEqual({
      go: false,
      reason: "unavailable",
    });
  });
  it("an aborted request does not ask", async () => {
    const c = new AbortController();
    c.abort();
    let asked = false;
    const r = await remotePolicy(async () => {
      asked = true;
      return "granted";
    }, c.signal).negotiate(io);
    expect(asked).toBe(false);
    expect(r).toEqual({ go: false, reason: "unavailable" });
  });
});
