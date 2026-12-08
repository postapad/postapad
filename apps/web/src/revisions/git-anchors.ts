// Ledger heads that earlier syncs committed to the connected git repository, as receipts for the history check
// (docs/LEDGER.md 5.2). Reads the repository only when the check is run, and only while git sync is connected and
// signed in. Not connected is simply "no anchors"; a connected repository that cannot be read (offline, no git on
// this build, a failed request) is `failed`, so the check can say that the outside copies were not compared.

export interface GitAnchors {
  /** Receipt lines found in the repository. */
  readonly anchors: string[];
  /** The repository is connected but could not be read. */
  readonly failed: boolean;
}

/** Receipt lines found in the repository for these ledgers (all ledgers when `ledgerIds` is omitted). */
export async function connectedGitAnchors(ledgerIds?: readonly string[]): Promise<GitAnchors> {
  try {
    const { getGitAccess } = await import("../git/backup-store");
    const { connection } = getGitAccess();
    const status = await connection.status();
    if (status.state !== "signed-in" || status.target === null)
      return { anchors: [], failed: false };
    const transport = await connection.transport();
    const { gitLedgerAnchors } = await import("../git/ledger-anchors");
    return {
      anchors: await gitLedgerAnchors(transport, status.target.branch, ledgerIds),
      failed: false,
    };
  } catch {
    return { anchors: [], failed: true };
  }
}
