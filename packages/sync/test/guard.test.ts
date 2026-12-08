// The pre-decode input guard (docs/SYNC.md 5.4). The hostile corpus in fixtures/sync/hostile-updates.json covers
// the refusals through the hub; this file covers the bounds and the large-update path directly.
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  ITEMS_PER_UPDATE_MAX,
  bodyOf,
  bodyString,
  hubRefCount,
  checkGuestUpdate,
  createLineageDoc,
  isSafeStateVector,
  isSafeUpdate,
} from "../src/index";

const INFO = {
  noteId: "01JF0000000000000000000001",
  lineage: "01JF00000000000000000000A1",
  epoch: 1,
};

function varint(n: number, out: number[]): void {
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v === 0) {
      out.push(b);
      return;
    }
    out.push(b | 0x80);
  }
}

/** One client with `count` structs: garbage-collected ones, or string items that each name the one before. */
function manyItems(count: number, gc: boolean): Uint8Array {
  const u: number[] = [1];
  varint(count, u);
  u.push(7, 0);
  for (let i = 0; i < count; i++) {
    if (gc) u.push(0, 1);
    else if (i === 0) u.push(4, 1, 4, ...Buffer.from("body"), 1, 0x61);
    else {
      u.push(0x84, 7);
      varint(i - 1, u);
      u.push(1, 0x61);
    }
  }
  u.push(0);
  return new Uint8Array(u);
}

describe("input guard", () => {
  it("reads an update at the item cap and refuses one over it", () => {
    expect(isSafeUpdate(manyItems(ITEMS_PER_UPDATE_MAX - 1, true))).toBe(true);
    expect(isSafeUpdate(manyItems(ITEMS_PER_UPDATE_MAX, true))).toBe(false);
  });

  it("checks a large update that names its own items without a linear scan per origin", () => {
    const doc = createLineageDoc("---\nid: 01JF0000000000000000000001\n---\nhi\n", INFO, 1);
    const update = manyItems(40_000, false);
    expect(isSafeUpdate(update)).toBe(true);
    const r = checkGuestUpdate(doc, update);
    expect(r.ok || r.reason !== "malformed").toBe(true);
  });

  it("accepts the empty state vector and refuses a count the bytes cannot hold", () => {
    expect(isSafeStateVector(new Uint8Array([0]))).toBe(true);
    expect(isSafeStateVector(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]))).toBe(false);
    expect(isSafeStateVector(new Uint8Array([2, 1, 1]))).toBe(false);
  });

  it("refuses strings that are not UTF-8, overlong forms and surrogates included", () => {
    const withString = (bytes: number[]): Uint8Array =>
      new Uint8Array([1, 1, 7, 0, 4, 1, 4, ...Buffer.from("body"), bytes.length, ...bytes, 0]);
    expect(isSafeUpdate(withString([0x68, 0x69]))).toBe(true);
    expect(isSafeUpdate(withString([0xf0, 0x9f, 0x98, 0x80]))).toBe(true);
    for (const bad of [
      [0xe0, 0x80],
      [0xc0, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf0, 0x9f],
    ]) {
      expect(isSafeUpdate(withString(bad))).toBe(false);
    }
  });

  it("counts the distinct ids an update names outside itself, and never its own", () => {
    const refs = (count: number): Uint8Array => {
      const u: number[] = [1];
      varint(count, u);
      u.push(7, 0);
      for (let i = 0; i < count; i++) {
        u.push(0x84, 9);
        varint(i, u);
        u.push(1, 0x61);
      }
      u.push(0);
      return new Uint8Array(u);
    };
    const count = (update: Uint8Array): number => {
      const d = Y.decodeUpdate(update);
      return hubRefCount(d.structs, d.ds);
    };
    expect(count(refs(5000))).toBe(5000);
    expect(count(manyItems(20_000, false))).toBe(0);
  });

  it("resolves every position of a body with deleted history and several clients as the text reads", () => {
    // An insert names its left neighbour as origin and its right one as right origin; the hub must find both in its
    // body (through its one-walk index) and refuse exactly the inserts inside a surrogate pair or a CRLF break.
    const file = `---\nid: ${INFO.noteId}\n---\nhello\r\nworld 😀 end`;
    const hub = createLineageDoc(file, INFO, 1);
    const sync = (from: Y.Doc, to: Y.Doc): void => {
      Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
    };
    const one = new Y.Doc({ gc: true });
    one.clientID = 2;
    sync(hub, one);
    bodyOf(one).insert(3, "X");
    const two = new Y.Doc({ gc: true });
    two.clientID = 3;
    sync(hub, two);
    bodyOf(two).insert(0, "y");
    bodyOf(two).insert(9, "z\r\n");
    sync(one, hub);
    sync(two, hub);
    bodyOf(hub).delete(1, 2);
    bodyOf(hub).insert(4, "abc");
    bodyOf(hub).delete(5, 1);

    const body = bodyString(hub);
    const high = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
    for (let i = 1; i < body.length; i++) {
      const guest = new Y.Doc({ gc: true });
      guest.clientID = 9;
      sync(hub, guest);
      const before = Y.encodeStateVector(guest);
      bodyOf(guest).insert(i, "q");
      const split = high(body.charCodeAt(i - 1)) || (body[i - 1] === "\r" && body[i] === "\n");
      const r = checkGuestUpdate(hub, Y.encodeStateAsUpdate(guest, before));
      expect(r, `position ${i}`).toEqual(
        split ? { ok: false, reason: "split-character" } : { ok: true },
      );
    }
  });
});
