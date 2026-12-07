// Batched blob reads through the GitHub GraphQL API (docs/GIT-SYNC.md section 12). A first pull of a big vault would
// otherwise cost one REST request per note (`GET git/blobs/<sha>`), more than the 5,000 per hour REST allowance. One
// GraphQL request reads up to `GRAPHQL_BATCH` blobs: `repository(owner, name) { b0: object(oid) { ...on Blob { ... } } }`
// has no connections, so it costs one point of the separate 5,000 points per hour GraphQL allowance and far below the
// 500,000 node limit. Only plain UTF-8 text is taken from GraphQL; anything else is read one by one through REST
// (`getBlob`), and the engine checks every returned blob against its git blob id before using it.

import { utf8Bytes } from "./bytes";
import { GitSyncError } from "./errors";
import type { GitSha } from "./transport";

/** Blobs per GraphQL request (100 keeps an answer to a few hundred KB for notes). */
export const GRAPHQL_BATCH = 100;
/** GraphQL requests in flight at once; GitHub asks integrations not to send many requests at once. */
export const GRAPHQL_CONCURRENCY = 3;
/** The path the transport posts to (`<api>/graphql`, not below `/repos/...`). */
export const GRAPHQL_PATH = "/graphql";

const HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** The selection per blob. The desktop fence accepts exactly this text (`apps/electron/src/main/github/pinned-fetch.ts`). */
export const GRAPHQL_BLOB_SELECTION = "...on Blob{isBinary isTruncated text}";

/** The query text for `shas`; only validated hex ids and a JSON-quoted owner and name go in. */
export function blobsQuery(owner: string, name: string, shas: readonly GitSha[]): string {
  const objects = shas
    .map((sha, i) => {
      if (!HEX.test(sha)) throw new GitSyncError("invalid-response", "Bad blob id");
      return `b${String(i)}:object(oid:"${sha}"){${GRAPHQL_BLOB_SELECTION}}`;
    })
    .join(" ");
  return `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${objects}}}`;
}

export interface GraphqlBlobDeps {
  readonly owner: string;
  readonly name: string;
  /** POSTs `{ query }` to the GraphQL endpoint (with the transport's retry, backoff and rate-limit handling). */
  readonly post: (body: { query: string }) => Promise<unknown>;
  /** The REST read of one blob. */
  readonly getBlob: (sha: GitSha) => Promise<Uint8Array>;
}

/** A batch that fails with one of these is split in halves (a vault of big notes may exceed the answer size or time). */
const SPLIT = new Set(["server", "timeout", "network"]);
/** Batches this small are read through REST after a failure instead of being split further. */
const MIN_SPLIT = 10;

interface GqlBlob {
  isBinary?: unknown;
  isTruncated?: unknown;
  text?: unknown;
}

function isRateLimited(errors: unknown): boolean {
  return (
    Array.isArray(errors) &&
    errors.some(
      (e) =>
        typeof e === "object" && e !== null && (e as { type?: unknown }).type === "RATE_LIMITED",
    )
  );
}

/**
 * The bytes of every blob in `shas`. Text blobs come from batched GraphQL requests (at most `GRAPHQL_CONCURRENCY` at
 * once); binary, truncated, missing and unreadable ones come from `getBlob`. A failed batch (server error, timeout)
 * is halved down to `MIN_SPLIT` blobs and then read through REST; a GraphQL rate limit or refusal switches the rest of
 * the read to REST (which has its own waiting and retry). Only an auth failure or a REST failure rejects, and the first
 * rejection stops the other workers. `check` throws when the sync was cancelled.
 */
export async function readBlobsGraphql(
  shas: readonly GitSha[],
  deps: GraphqlBlobDeps,
  check: () => void = () => undefined,
): Promise<Map<GitSha, Uint8Array>> {
  const out = new Map<GitSha, Uint8Array>();
  const unique = [...new Set(shas)];
  const batches: GitSha[][] = [];
  for (let i = 0; i < unique.length; i += GRAPHQL_BATCH)
    batches.push(unique.slice(i, i + GRAPHQL_BATCH));
  let graphql = true;
  let failed = false;

  const viaRest = async (list: readonly GitSha[]): Promise<void> => {
    for (const sha of list) {
      if (failed) return;
      check();
      out.set(sha, await deps.getBlob(sha));
    }
  };

  const one = async (batch: readonly GitSha[]): Promise<void> => {
    if (failed) return;
    check();
    if (!graphql) return viaRest(batch);
    let repo: Record<string, GqlBlob | null> | null = null;
    try {
      const res = (await deps.post({ query: blobsQuery(deps.owner, deps.name, batch) })) as {
        data?: { repository?: Record<string, GqlBlob | null> | null } | null;
        errors?: unknown;
      } | null;
      if (isRateLimited(res?.errors))
        graphql = false; // REST has its own allowance
      else repo = res?.data?.repository ?? null;
    } catch (e) {
      if (e instanceof GitSyncError && e.code === "unauthorized") throw e;
      if (e instanceof GitSyncError && SPLIT.has(e.code)) {
        if (batch.length <= MIN_SPLIT) return viaRest(batch);
        const half = Math.ceil(batch.length / 2);
        await one(batch.slice(0, half));
        return one(batch.slice(half));
      }
      graphql = false; // no GraphQL here (rate limited, refused or not permitted): the rest of this read uses REST
    }
    if (repo === null) return viaRest(batch);
    const rest: GitSha[] = [];
    batch.forEach((sha, i) => {
      const b = repo[`b${String(i)}`];
      if (b?.isBinary === false && b.isTruncated === false && typeof b.text === "string") {
        // U+FFFD means GitHub replaced bytes that are not UTF-8; those are read exactly through REST.
        if (!b.text.includes("�")) out.set(sha, utf8Bytes(b.text));
        else rest.push(sha);
      } else rest.push(sha);
    });
    await viaRest(rest);
  };

  // A small pool: each worker takes the next batch when it finishes one (no timers, order of results does not matter).
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < batches.length && !failed) {
      try {
        await one(batches[next++]!);
      } catch (e) {
        failed = true; // the other workers stop at their next batch or blob
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(GRAPHQL_CONCURRENCY, batches.length) }, worker));
  return out;
}
