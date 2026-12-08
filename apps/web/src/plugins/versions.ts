// Plugin version numbers: dotted numbers (`1.2.3`), compared part by part.
const parts = (v: string): number[] => v.split(".").map((n) => Number.parseInt(n, 10) || 0);

/** Negative when a is older than b, positive when it is newer, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
