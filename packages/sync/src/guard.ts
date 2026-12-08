// The input guard (docs/SYNC.md 5.4): a bounds-checked walk over a v1 update or state vector that runs before Yjs
// decodes any of it. Twin of the Rust `guard.rs` checks; `fixtures/sync/hostile-updates.json` runs both.
//
// What it refuses, as `malformed`: a count the remaining bytes cannot hold, a string that is not UTF-8 (Yjs would
// repair it silently, Rust refuses it), `Any` values nested deeper than `ANY_DEPTH_MAX`, item kinds a note never
// uses (nested types, subdocuments, JSON, moves), empty structs, a client with two entries, an item naming a later
// unit of its own client, client ids and integers past 53 bits, struct clocks past 31 bits and other numbers past 32
// bits, and an update with more than `ITEMS_PER_UPDATE_MAX` structs or `DELETE_RANGES_MAX` delete ranges, so no
// later step works over an unbounded list.

/** Deepest nesting of `Any` arrays and maps an update may carry. */
export const ANY_DEPTH_MAX = 64;
/** Most structs (clients and items together) one update may carry. */
export const ITEMS_PER_UPDATE_MAX = 65_536;
/** Most delete ranges one update may carry. */
export const DELETE_RANGES_MAX = 65_536;

const U32_MAX = 0xffff_ffff;
/** Largest clock a struct may end at: yrs takes the distance between a client's state and a struct's clock as an i32. */
const CLOCK_MAX = 0x7fff_ffff;
const BLOCK_GC = 0;
const BLOCK_DELETED = 1;
const BLOCK_BINARY = 3;
const BLOCK_STRING = 4;
const BLOCK_EMBED = 5;
const BLOCK_FORMAT = 6;
const BLOCK_ANY = 8;
const BLOCK_SKIP = 10;
const HAS_ORIGIN = 0x80;
const HAS_RIGHT_ORIGIN = 0x40;
const HAS_PARENT_SUB = 0x20;

/**
 * The length in UTF-16 units of `bytes` read as UTF-8, or -1 when they are not valid UTF-8 (overlong forms,
 * surrogates and code points past U+10FFFF included): as strict as Rust's `str::from_utf8`.
 */
function utf8Units(bytes: Uint8Array): number {
  let units = 0;
  let i = 0;
  const n = bytes.length;
  while (i < n) {
    const b = bytes[i]!;
    if (b < 0x80) {
      i += 1;
      units += 1;
      continue;
    }
    let need: number;
    let min: number;
    let cp: number;
    if (b >= 0xc2 && b <= 0xdf) {
      need = 1;
      min = 0x80;
      cp = b & 0x1f;
    } else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      min = 0x800;
      cp = b & 0x0f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      min = 0x10000;
      cp = b & 0x07;
    } else {
      return -1;
    }
    for (let k = 1; k <= need; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) return -1;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
    i += need + 1;
    units += cp >= 0x10000 ? 2 : 1;
  }
  return units;
}

class Malformed extends Error {}

const bad = (why: string): never => {
  throw new Malformed(why);
};

class Check {
  pos = 0;
  constructor(private readonly bytes: Uint8Array) {}

  get left(): number {
    return this.bytes.length - this.pos;
  }

  byte(): number {
    const b = this.bytes[this.pos];
    if (b === undefined) return bad("unexpected end");
    this.pos++;
    return b;
  }

  /** An unsigned LEB128 number. Values too large to hold saturate: every caller compares with a bound. */
  varint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = this.byte();
      n += (b & 0x7f) * scale;
      if (n > Number.MAX_SAFE_INTEGER) n = Number.MAX_SAFE_INTEGER + 1;
      if ((b & 0x80) === 0) return n;
      scale *= 128;
      if (scale > 2 ** 70) scale = 2 ** 70;
    }
  }

  u32(): number {
    const n = this.varint();
    if (n > U32_MAX) return bad("number over 32 bits");
    return n;
  }

  /**
   * An `Any` integer (a signed LEB128 number, the sign in the first byte): at most 10 bytes (yrs shifts past 64 bits
   * on the 11th) and a safe integer, as Yjs reads it.
   */
  integer(): void {
    let b = this.byte();
    let n = b & 0x3f;
    let scale = 64;
    let bytes = 1;
    while (b & 0x80) {
      b = this.byte();
      if (++bytes > 10) bad("integer too long");
      n += (b & 0x7f) * scale;
      scale *= 128;
    }
    if (n > Number.MAX_SAFE_INTEGER) bad("integer over 53 bits");
  }

  /** A client id: at most 53 bits (yrs keeps 53 bits of one, Yjs reads it as a safe integer). */
  client(): number {
    const n = this.varint();
    if (n > Number.MAX_SAFE_INTEGER) return bad("client id over 53 bits");
    return n;
  }

  /** A count of items that each take at least `minBytes` bytes. */
  count(minBytes: number): number {
    const n = this.varint();
    if (n > Math.floor(this.left / Math.max(minBytes, 1))) return bad("count over the input size");
    return n;
  }

  skip(n: number): void {
    if (n > this.left) bad("unexpected end");
    this.pos += n;
  }

  /** A `varUint8Array`. */
  buf(): Uint8Array {
    const n = this.varint();
    const start = this.pos;
    this.skip(n);
    return this.bytes.subarray(start, this.pos);
  }

  /** A `varString`, which must be UTF-8. Returns its length in UTF-16 units. */
  string(): number {
    const units = utf8Units(this.buf());
    return units < 0 ? bad("string is not UTF-8") : units;
  }

  /** One lib0 `Any` value. Returns nothing; it only walks. */
  any(depth: number): void {
    if (depth >= ANY_DEPTH_MAX) bad("values nested too deeply");
    switch (this.byte()) {
      case 127: // undefined
      case 126: // null
      case 121: // true
      case 120: // false
        return;
      case 125: // integer
        this.integer();
        return;
      case 124: // float32
        this.skip(4);
        return;
      case 123: // float64
      case 122: // bigint
        this.skip(8);
        return;
      case 119:
        this.string();
        return;
      case 118: {
        // map: key and value take at least one byte each
        const n = this.count(2);
        for (let i = 0; i < n; i++) {
          this.string();
          this.any(depth + 1);
        }
        return;
      }
      case 117: {
        const n = this.count(1);
        for (let i = 0; i < n; i++) this.any(depth + 1);
        return;
      }
      case 116: // buffer
        this.buf();
        return;
      default:
        bad("unknown value type");
    }
  }

  /** The content of one item; returns its length in the units Yjs counts (UTF-16 for text). */
  content(info: number): number {
    switch (info & 0b1111) {
      case BLOCK_DELETED:
        return this.u32();
      case BLOCK_BINARY:
        this.buf();
        return 1;
      case BLOCK_STRING:
        return this.string();
      case BLOCK_EMBED:
        this.string();
        return 1;
      case BLOCK_FORMAT:
        this.string();
        this.string();
        return 1;
      case BLOCK_ANY: {
        const n = this.count(1);
        for (let i = 0; i < n; i++) this.any(0);
        return n;
      }
      default:
        return bad("unsupported content");
    }
  }

  deleteSet(): void {
    let ranges = 0;
    const clients = this.count(2);
    if (clients > DELETE_RANGES_MAX) bad("too many delete ranges");
    for (let i = 0; i < clients; i++) {
      this.client();
      const n = this.count(2);
      ranges += n;
      if (ranges > DELETE_RANGES_MAX) bad("too many delete ranges");
      for (let j = 0; j < n; j++) {
        // yrs adds the length to the clock in 32 bits.
        if (this.u32() + this.u32() > U32_MAX) bad("clock overflow");
      }
    }
  }
}

function guarded(run: () => void): boolean {
  try {
    run();
    return true;
  } catch (e) {
    if (e instanceof Malformed) return false;
    throw e;
  }
}

/** Whether `update` is a well-formed, bounded v1 update, checked without decoding it. */
export function isSafeUpdate(update: Uint8Array): boolean {
  return guarded(() => {
    const c = new Check(update);
    const clients = c.u32();
    // A client entry is at least a struct count, a client id and a clock.
    if (clients > Math.floor(c.left / 3)) bad("count over the input size");
    let itemsLeft = ITEMS_PER_UPDATE_MAX;
    const seen = new Set<number>();
    if (clients > itemsLeft) bad("too many items");
    itemsLeft -= clients;
    for (let i = 0; i < clients; i++) {
      const count = c.u32();
      itemsLeft -= count;
      if (itemsLeft < 0) bad("too many items");
      const client = c.client();
      // Yjs and yrs write each client once. Read twice, Yjs keeps the last entry and yrs both, in order, so the two
      // would integrate different content.
      if (seen.has(client)) bad("a client has two entries");
      seen.add(client);
      let clock = c.u32();
      // An item can only name units of its own client that came before it: Yjs and yrs take such a reference as
      // already integrated without checking, and yrs indexes past its block list when it is not.
      const ref = (): void => {
        const refClient = c.client();
        if (c.u32() >= clock && refClient === client)
          bad("an item names a later unit of its own client");
      };
      // A struct is at least its info byte.
      if (count > c.left) bad("count over the input size");
      for (let s = 0; s < count; s++) {
        const info = c.byte();
        let len: number;
        if (info === BLOCK_SKIP || info === BLOCK_GC) {
          len = c.u32();
        } else {
          if (info & HAS_ORIGIN) ref();
          if (info & HAS_RIGHT_ORIGIN) ref();
          if ((info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) === 0) {
            // Yjs and yrs read a parent name when this is 1 and an id otherwise.
            if (c.u32() === 1) {
              c.string();
            } else {
              ref();
            }
            if (info & HAS_PARENT_SUB) c.string();
          }
          len = c.content(info);
        }
        // Yjs and yrs never write an empty struct, and yrs computes the last clock of one as `clock + len - 1`.
        if (len === 0) bad("empty struct");
        clock += len;
        if (clock > CLOCK_MAX) bad("clock overflow");
      }
    }
    c.deleteSet();
  });
}

/** Whether `stateVector` is a well-formed v1 state vector whose entry count fits its bytes. */
export function isSafeStateVector(stateVector: Uint8Array): boolean {
  return guarded(() => {
    const c = new Check(stateVector);
    // An entry is a client id and a clock.
    const n = c.count(2);
    for (let i = 0; i < n; i++) {
      c.client();
      c.u32();
    }
  });
}
