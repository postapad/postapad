// Tiny in-module event bus: commands and the Konami detector talk to the cat without importing it.
export type CatBusEvent = "summon" | "party" | "treat" | "pet";
type Fn = (e: CatBusEvent) => void;
const subs = new Set<Fn>();

export function emitCat(e: CatBusEvent): void {
  subs.forEach((fn) => fn(e));
}
export function onCat(fn: Fn): () => void {
  subs.add(fn);
  return () => void subs.delete(fn);
}
