// Encrypted share bundle corpus (the `age` section of fixtures/share/cases.json, contract in docs/SHARE.md
// and fixtures/share/README.md). The files are written by both the TypeScript and the Rust writer.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AGE_SCRYPT_WRITE_LOG_N,
  ShareAgeError,
  decryptShareBundle,
  encryptShareBundle,
  inspectShareAge,
  isAgeFile,
} from "../src/share/age";

const base = fileURLToPath(new URL("../../../fixtures/share/", import.meta.url));
const bytes = (rel: string): Uint8Array => new Uint8Array(readFileSync(join(base, rel)));

interface Try {
  passphrase?: string;
  identities?: string[];
  expect: string;
}
interface AgeCase {
  id: string;
  file: string;
  header: Record<string, unknown>;
  plain?: string;
  tries: Try[];
}
interface Corpus {
  ageKeys: Record<string, { identity: string; recipient: string }>;
  age: AgeCase[];
}

const corpus = JSON.parse(readFileSync(join(base, "cases.json"), "utf8")) as Corpus;
/** An `identities` entry is a name in `ageKeys`, or else the identity string itself. */
const identity = (name: string): string => corpus.ageKeys[name]?.identity ?? name;

function header(data: Uint8Array): Record<string, unknown> {
  try {
    const h = inspectShareAge(data);
    return h.kind === "passphrase"
      ? { kind: h.kind, logN: h.logN }
      : { kind: h.kind, stanzaTypes: [...h.stanzaTypes] };
  } catch (e) {
    if (e instanceof ShareAgeError) return { error: e.code };
    throw e;
  }
}

async function outcome(data: Uint8Array, t: Try): Promise<string | Uint8Array> {
  try {
    const keys: { passphrase?: string; identities?: string[] } = {};
    if (t.passphrase !== undefined) keys.passphrase = t.passphrase;
    if (t.identities !== undefined) keys.identities = t.identities.map(identity);
    return await decryptShareBundle(data, keys);
  } catch (e) {
    if (e instanceof ShareAgeError) return e.code;
    throw e;
  }
}

describe("encrypted share bundle corpus", () => {
  for (const c of corpus.age) {
    it(`age/${c.id}`, async () => {
      const data = bytes(c.file);
      expect(header(data)).toEqual(c.header);
      if (!("error" in c.header)) expect(isAgeFile(data)).toBe(true);
      for (const t of c.tries) {
        const got = await outcome(data, t);
        if (t.expect === "ok") {
          expect(got).toBeInstanceOf(Uint8Array);
          expect(got).toEqual(bytes(c.plain!));
        } else {
          expect(got).toBe(t.expect);
        }
      }
    });
  }

  it("the writer round-trips with the corpus keys and the default work factor", async () => {
    const plain = bytes("good/basic.zip");
    const p = "주간 회의 비밀번호 2026";
    const sealed = await encryptShareBundle(plain, { passphrase: p });
    expect(inspectShareAge(sealed)).toEqual({ kind: "passphrase", logN: AGE_SCRYPT_WRITE_LOG_N });
    expect(await decryptShareBundle(sealed, { passphrase: p })).toEqual(plain);
    const k = corpus.ageKeys;
    for (const [recipients, id] of [
      [[k.alice!.recipient], k.alice!.identity],
      [[k.carol!.recipient, k.dave!.recipient], k.dave!.identity],
    ] as const) {
      const s = await encryptShareBundle(plain, { recipients });
      expect(await decryptShareBundle(s, { identities: [id] })).toEqual(plain);
    }
    // age forbids mixing X25519 and post-quantum recipients (it would undo the post-quantum protection).
    let mixed = "no error";
    try {
      await encryptShareBundle(plain, { recipients: [k.alice!.recipient, k.carol!.recipient] });
    } catch (e) {
      if (e instanceof ShareAgeError) mixed = e.code;
    }
    expect(mixed).toBe("invalid-key");
  });
});
