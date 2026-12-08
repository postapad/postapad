import { describe, expect, it } from "vitest";
import {
  AGE_SCRYPT_MAX_LOG_N,
  ageIdentityFromPrivate,
  ageRecipientFromPublic,
  bech32Decode,
  ShareAgeError,
  decryptShareBundle,
  encryptShareBundle,
  generateSharePassphrase,
  inspectShareAge,
  isAgeFile,
  type ShareAgeKeys,
  type ShareAgeLock,
} from "./age";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const header = (lines: string): Uint8Array => enc(`age-encryption.org/v1\n${lines}--- AAAA\n`);
const ALICE = "AGE-SECRET-KEY-1VJTDZ8RMRU5HM0YP0MTQA37FQRHDTLH2YVQFNGWDGA2THWEZ09EQCNU84E";
const ALICE_PUB = "age18mh7nz2nheu5mwcpsfac8y8s503rpy49sd67aptys7q0qtuzjdes9jr7eg";
const PASS = "주간 회의 열두 글자다";

function code(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof ShareAgeError) return e.code;
    throw e;
  }
  return "no error";
}
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ShareAgeError) return e.code;
    throw e;
  }
  return "no error";
}

describe("age header", () => {
  it("sniffs binary and armored age, nothing else", () => {
    expect(isAgeFile(enc("age-encryption.org/v1\n-> X25519 a\n"))).toBe(true);
    expect(isAgeFile(enc("-----BEGIN AGE ENCRYPTED FILE-----\n"))).toBe(true);
    expect(isAgeFile(enc("PK\x03\x04"))).toBe(false);
    expect(isAgeFile(enc(" age-encryption.org/v1\n"))).toBe(false);
  });

  it("reads the passphrase work factor and caps it", () => {
    expect(inspectShareAge(header("-> scrypt c2FsdA 16\nAAAA\n"))).toEqual({
      kind: "passphrase",
      logN: 16,
    });
    expect(inspectShareAge(header(`-> scrypt c2FsdA ${AGE_SCRYPT_MAX_LOG_N}\nAAAA\n`))).toEqual({
      kind: "passphrase",
      logN: AGE_SCRYPT_MAX_LOG_N,
    });
    for (const n of ["21", "99", "100", "18446744073709551617"])
      expect(code(() => inspectShareAge(header(`-> scrypt c2FsdA ${n}\nAAAA\n`)))).toBe(
        "work-factor-too-high",
      );
    for (const n of ["016", "0", "1a", ""])
      expect(code(() => inspectShareAge(header(`-> scrypt c2FsdA ${n}\nAAAA\n`)))).toBe("corrupt");
  });

  it("refuses broken headers and a passphrase next to other recipients", () => {
    expect(code(() => inspectShareAge(enc("PK\x03\x04")))).toBe("not-age");
    expect(code(() => inspectShareAge(enc("age-encryption.org/v1\n-> X25519 a\n")))).toBe(
      "corrupt",
    );
    expect(code(() => inspectShareAge(header("")))).toBe("corrupt");
    expect(code(() => inspectShareAge(header("-> scrypt c2FsdA\nAAAA\n")))).toBe("corrupt");
    expect(
      code(() => inspectShareAge(header("-> scrypt c2FsdA 10\nAAAA\n-> X25519 a\nAAAA\n"))),
    ).toBe("corrupt");
    expect(inspectShareAge(header("-> X25519 a\nAAAA\n-> mlkem768x25519 b\nAAAA\n"))).toEqual({
      kind: "recipients",
      stanzaTypes: ["X25519", "mlkem768x25519"],
    });
  });
});

describe("age writer and reader", () => {
  it("checks the writer's inputs", async () => {
    const w = (lock: ShareAgeLock) => codeOf(encryptShareBundle(enc("x"), lock));
    expect(await w({ passphrase: "0123456789a", workFactor: 10 })).toBe("weak-passphrase");
    // Twelve characters, more than twelve UTF-16 units: counted as characters.
    expect(await w({ passphrase: "😀😀😀😀😀😀😀😀😀😀😀", workFactor: 10 })).toBe(
      "weak-passphrase",
    );
    for (const workFactor of [0, 21, 10.5])
      expect(await w({ passphrase: PASS, workFactor })).toBe("invalid-work-factor");
    expect(await w({ recipients: [] })).toBe("no-key");
    expect(await w({ recipients: ["age1xyz"] })).toBe("invalid-key");
    expect(await w({ recipients: [ALICE_PUB.toUpperCase()] })).toBe("invalid-key");
  });

  it("round-trips a passphrase file and reports reader errors", async () => {
    const plain = new Uint8Array(70_000).map((_, i) => (i * 31) & 0xff);
    const sealed = await encryptShareBundle(plain, { passphrase: PASS, workFactor: 10 });
    expect(inspectShareAge(sealed)).toEqual({ kind: "passphrase", logN: 10 });
    const open = (data: Uint8Array, keys: ShareAgeKeys) => codeOf(decryptShareBundle(data, keys));
    expect(await decryptShareBundle(sealed, { passphrase: PASS })).toEqual(plain);
    expect(await open(sealed, { passphrase: "wrong" })).toBe("wrong-key");
    expect(await open(sealed, { passphrase: PASS.normalize("NFD") })).toBe("wrong-key");
    expect(await open(sealed, {})).toBe("no-key");
    expect(await open(sealed, { identities: [ALICE] })).toBe("wrong-key");
    expect(await open(sealed, { identities: [ALICE.toLowerCase()] })).toBe("invalid-key");
    expect(await open(sealed.subarray(0, sealed.length - 10), { passphrase: PASS })).toBe(
      "corrupt",
    );
    const flipped = Uint8Array.from(sealed);
    flipped[flipped.length - 1]! ^= 1;
    expect(await open(flipped, { passphrase: PASS })).toBe("corrupt");
  });

  it("round-trips X25519 recipients and refuses a malformed post-quantum one", async () => {
    const sealed = await encryptShareBundle(enc("bundle"), { recipients: [ALICE_PUB] });
    expect(inspectShareAge(sealed)).toEqual({ kind: "recipients", stanzaTypes: ["X25519"] });
    expect(await decryptShareBundle(sealed, { identities: [ALICE] })).toEqual(enc("bundle"));
    expect(
      await codeOf(encryptShareBundle(enc("x"), { recipients: [ALICE_PUB, "age1pq1qqqq"] })),
    ).toBe("invalid-key");
  });
});

describe("generateSharePassphrase", () => {
  it("gives four groups of five from the 32-letter alphabet", () => {
    const p = generateSharePassphrase();
    expect(p).toMatch(/^[0-9a-hjkmnp-tv-z]{5}(-[0-9a-hjkmnp-tv-z]{5}){3}$/);
    expect(generateSharePassphrase()).not.toBe(p);
  });
  it("uses the low five bits of each random byte", () => {
    const p = generateSharePassphrase((b) => b.map((_, i) => (i === 0 ? 0xff : i + 32)));
    expect(p).toBe("z1234-56789-abcde-fghjk");
  });
});

describe("age key strings from raw keys", () => {
  it("writes the same strings age does", () => {
    const secret = bech32Decode(ALICE);
    const pub = bech32Decode(ALICE_PUB);
    expect(secret?.data).toHaveLength(32);
    expect(pub?.data).toHaveLength(32);
    expect(ageIdentityFromPrivate(secret!.data)).toBe(ALICE);
    expect(ageRecipientFromPublic(pub!.data)).toBe(ALICE_PUB);
  });
  it("refuses a bad checksum and the wrong length", () => {
    expect(bech32Decode(ALICE_PUB.slice(0, -1) + "q")).toBeNull();
    expect(() => ageRecipientFromPublic(new Uint8Array(31))).toThrow(ShareAgeError);
  });
  it("locks for a device and opens with its identity", async () => {
    const pub = bech32Decode(ALICE_PUB)!.data;
    const sec = bech32Decode(ALICE)!.data;
    const locked = await encryptShareBundle(enc("hello"), {
      recipients: [ageRecipientFromPublic(pub)],
    });
    const opened = await decryptShareBundle(locked, { identities: [ageIdentityFromPrivate(sec)] });
    expect(new TextDecoder().decode(opened)).toBe("hello");
  });
});
