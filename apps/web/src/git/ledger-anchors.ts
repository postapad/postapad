// Anchors for history verification from the connected repository (docs/LEDGER.md 5.2): the ledger heads that
// earlier syncs committed. Git is optional for the check, but a read that fails is not "no anchors": it rejects, and
// the caller tells the user that the repository could not be read.
import { readGitLedgerAnchors, type RepoTransport } from "@postapad/git-sync";

export function gitLedgerAnchors(
  transport: RepoTransport,
  branch: string,
  ledgerIds?: readonly string[],
): Promise<string[]> {
  return readGitLedgerAnchors(transport, branch, ledgerIds ? { ledgerIds } : {});
}
