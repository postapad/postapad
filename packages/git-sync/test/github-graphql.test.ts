// Batched blob reads (GraphQL) on a first pull, against the fake GitHub.
import { describe, expect, it } from "vitest";
import { createNoteText } from "@postapad/core";
import { GitSyncError, blobsQuery, readBlobsGraphql, GRAPHQL_BATCH } from "../src/index";
import { FakeGitHub } from "./support/fake-github";
import { makeDevice, ulidOf } from "./support/device";

const CREATED = "2026-12-06T14:03:22+09:00";

async function seeded(n: number, fake: FakeGitHub): Promise<void> {
  const a = makeDevice({ fake, label: "a", idStart: 1_000_000 });
  for (let i = 0; i < n; i++) {
    await a.storage.create(
      createNoteText(
        { id: ulidOf(i + 1) as never, created: CREATED, updated: CREATED },
        `# Note ${i}\n\n한글 ${i}\n`,
      ),
    );
  }
  expect((await a.engine.sync()).outcome).toBe("synced");
  fake.requests.length = 0;
}

describe("batched blob reads", () => {
  it("a first pull reads the notes in a few GraphQL requests, not one per note", async () => {
    const fake = new FakeGitHub();
    await seeded(250, fake);
    const b = makeDevice({ fake, label: "b", idStart: 2_000_000 });
    expect((await b.engine.sync()).outcome).toBe("synced");
    expect((await b.storage.list({ in: "notes" })).length).toBe(250);
    expect(fake.count("POST /graphql")).toBe(Math.ceil(250 / GRAPHQL_BATCH));
    expect(fake.count("GET /git/blobs/")).toBeLessThan(10);
  });

  it("falls back to one REST read per blob when GraphQL is not available", async () => {
    const fake = new FakeGitHub({ graphql: false });
    await seeded(30, fake);
    const b = makeDevice({ fake, label: "b", idStart: 2_000_000 });
    expect((await b.engine.sync()).outcome).toBe("synced");
    expect((await b.storage.list({ in: "notes" })).length).toBe(30);
    expect(fake.count("GET /git/blobs/")).toBeGreaterThanOrEqual(30);
    expect(fake.count("POST /graphql")).toBe(1); // tried once, then disabled for the rest of the read
  });

  it("a rate-limited GraphQL endpoint falls back to REST and the sync completes", async () => {
    const fake = new FakeGitHub();
    await seeded(20, fake);
    fake.faults.push({
      match: "POST /graphql",
      times: 99,
      status: 429,
      headers: { "retry-after": "86400" },
    });
    const b = makeDevice({ fake, label: "b", idStart: 2_000_000 });
    expect((await b.engine.sync()).outcome).toBe("synced");
    expect((await b.storage.list({ in: "notes" })).length).toBe(20);
    expect(fake.count("GET /git/blobs/")).toBeGreaterThanOrEqual(20);
  });

  it("blobs that are binary, missing or hold replaced bytes come from REST", async () => {
    const fake = new FakeGitHub();
    const shas = ["a".repeat(40)];
    const got = await readBlobsGraphql(shas, {
      owner: "o",
      name: "r",
      post: () =>
        Promise.resolve({
          data: { repository: { b0: { isBinary: false, isTruncated: false, text: "x�y" } } },
        }),
      getBlob: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    });
    expect([...got.get(shas[0]!)!]).toEqual([1, 2, 3]);
    expect(blobsQuery("o", "r", shas)).toBe(
      `query{repository(owner:"o",name:"r"){b0:object(oid:"${shas[0]!}"){...on Blob{isBinary isTruncated text}}}}`,
    );
    expect(fake.requests).toHaveLength(0);
  });
});

describe("batched blob reads under failure", () => {
  const sha = (i: number): string => i.toString(16).padStart(40, "0");
  const text = (s: string): Uint8Array => new TextEncoder().encode(s);
  const answer = (batch: string): unknown => ({
    data: {
      repository: Object.fromEntries(
        [...batch.matchAll(/(b\d+):object/g)].map((m): [string, unknown] => [
          m[1]!,
          { isBinary: false, isTruncated: false, text: "t" },
        ]),
      ),
    },
  });

  it("halves a batch that fails with a server error, then reads small ones through REST", async () => {
    const sizes: number[] = [];
    let rest = 0;
    const got = await readBlobsGraphql(
      Array.from({ length: 100 }, (_, i) => sha(i)),
      {
        owner: "o",
        name: "r",
        post: ({ query }) => {
          const n = [...query.matchAll(/object\(/g)].length;
          sizes.push(n);
          return n > 30
            ? Promise.reject(new GitSyncError("server", "boom"))
            : Promise.resolve(answer(query));
        },
        getBlob: () => {
          rest++;
          return Promise.resolve(text("rest"));
        },
      },
    );
    expect(got.size).toBe(100);
    expect(sizes).toEqual([100, 50, 25, 25, 50, 25, 25]);
    expect(rest).toBe(0);
    // Never-working GraphQL: halving stops at 10 and the REST read finishes the batch.
    rest = 0;
    const all = await readBlobsGraphql(
      Array.from({ length: 20 }, (_, i) => sha(i)),
      {
        owner: "o",
        name: "r",
        post: () => Promise.reject(new GitSyncError("timeout", "slow")),
        getBlob: () => {
          rest++;
          return Promise.resolve(text("rest"));
        },
      },
    );
    expect(all.size).toBe(20);
    expect(rest).toBe(20);
  });

  it("a GraphQL RATE_LIMITED answer switches the rest of the read to REST", async () => {
    let posts = 0;
    let rest = 0;
    const got = await readBlobsGraphql(
      Array.from({ length: 450 }, (_, i) => sha(i)),
      {
        owner: "o",
        name: "r",
        post: () => {
          posts++;
          return Promise.resolve({ errors: [{ type: "RATE_LIMITED" }] });
        },
        getBlob: () => {
          rest++;
          return Promise.resolve(text("rest"));
        },
      },
    );
    expect(got.size).toBe(450);
    expect(rest).toBe(450);
    expect(posts).toBeLessThanOrEqual(3); // only the requests already in flight
  });

  it("the first failure stops the other workers and cancel is honoured", async () => {
    let posts = 0;
    await expect(
      readBlobsGraphql(
        Array.from({ length: 2000 }, (_, i) => sha(i)),
        {
          owner: "o",
          name: "r",
          post: () => {
            posts++;
            return Promise.reject(new GitSyncError("unauthorized", "no"));
          },
          getBlob: () => Promise.resolve(text("x")),
        },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(posts).toBeLessThanOrEqual(3);

    let checks = 0;
    await expect(
      readBlobsGraphql(
        Array.from({ length: 500 }, (_, i) => sha(i)),
        {
          owner: "o",
          name: "r",
          post: ({ query }) => Promise.resolve(answer(query)),
          getBlob: () => Promise.resolve(text("x")),
        },
        () => {
          if (++checks > 2) throw new GitSyncError("cancelled", "stop");
        },
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
  });
});
