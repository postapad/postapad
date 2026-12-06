// The "Open-source licences" dialog of the desktop app: open flag plus the notices text, which the
// installer ships next to the app (rust-licenses.txt, the Rust crates inside the sidecar binary).
import { useEffect, useState } from "preact/hooks";
import { networkFetch } from "../net/network";

export type LicensesView =
  | { readonly phase: "closed" }
  | { readonly phase: "loading" }
  | { readonly phase: "failed" }
  | { readonly phase: "ready"; readonly text: string };

let view: LicensesView = { phase: "closed" };
let seq = 0;
const listeners = new Set<() => void>();
const set = (v: LicensesView): void => {
  view = v;
  for (const fn of [...listeners]) fn();
};

export async function openLicenses(
  load: () => Promise<string> = () =>
    networkFetch(new URL("rust-licenses.txt", document.baseURI)).then((r) => {
      if (!r.ok) throw new Error(String(r.status));
      return r.text();
    }),
): Promise<void> {
  const mine = ++seq;
  set({ phase: "loading" });
  try {
    const text = await load();
    if (mine === seq) set({ phase: "ready", text });
  } catch {
    if (mine === seq) set({ phase: "failed" });
  }
}

export function closeLicenses(): void {
  seq += 1;
  if (view.phase !== "closed") set({ phase: "closed" });
}

export function useLicenses(): LicensesView {
  const [v, setV] = useState(view);
  useEffect(() => {
    const fn = (): void => setV(view);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
