// Git blob ids (docs/GIT-SYNC.md section 5.2 step 4). The hash itself is injected through `GitHasher`;
// this module builds the preimage and wraps a raw SHA-1 function into a `GitHasher`.

import { toHex, utf8Bytes } from "./bytes";
import type { GitHasher } from "./engine";
import type { GitSha } from "./transport";

/** The bytes git hashes for a blob: `blob <byte length>\0` followed by the content. */
export function blobPreimage(bytes: Uint8Array): Uint8Array {
  const header = utf8Bytes(`blob ${bytes.length}\0`);
  const out = new Uint8Array(header.length + bytes.length);
  out.set(header, 0);
  out.set(bytes, header.length);
  return out;
}

/** Builds the engine's `GitHasher` from a raw SHA-1 digest function (web: WebCrypto, desktop: the same). */
export function createGitHasher(sha1: (data: Uint8Array) => Promise<Uint8Array>): GitHasher {
  return {
    async blobSha(bytes: Uint8Array): Promise<GitSha> {
      return toHex(await sha1(blobPreimage(bytes)));
    },
  };
}
