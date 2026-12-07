# Git sync scenarios

Contract: [`docs/GIT-SYNC.md`](../../docs/GIT-SYNC.md) section 10 (format) and section 7 (merge rules).

`scenarios/<id>.json`: one scenario per file. Each gives the base tree, the local vault and the remote tree
before a sync, and the local vault, the remote tree, the commit and the report after it. Every row of the
merge table has at least one scenario (`row`). Everything here is invented.

`packages/git-sync/test/fixtures.test.ts` checks the shape of every scenario. Implementations of the engine
(any language) run every scenario against a fake GitHub server and must match `expected` exactly.

Note texts are exact bytes inside JSON strings (line endings included). Keep object keys sorted; do not
reformat by hand.
