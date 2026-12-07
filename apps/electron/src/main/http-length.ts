// What a response's Content-Length says about the body fetch hands us. fetch decodes a Content-Encoding (GitHub
// Pages gzips text files, the GitHub API gzips JSON) and hands over the decoded bytes, while Content-Length counts the
// encoded bytes on the wire. So the header is a usable early size check only for a body without an encoding; every
// size limit and every expected size must still be checked against the bytes actually read.

/** Content-Length when the body is not content-encoded and the header is a plain number; otherwise null. */
export function plainContentLength(headers: { get(name: string): string | null }): number | null {
  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity") return null;
  const raw = headers.get("content-length")?.trim();
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}
