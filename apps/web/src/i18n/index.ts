// Runtime i18n: t(key, englishFallback, vars?) plus lazily loaded per-language JSON.
// English lives only in the t() calls in code. en.json is generated for translators and tools and is never loaded.
// Dependency-free: components re-render on language change via useLang() below.
import { optionalGlobal } from "../optional-env";
import { useEffect, useState } from "preact/hooks";
import { readSettings, setSettings } from "../settings/store";

export const LANGS = ["en", "ko"] as const; // keep in sync with scripts/i18n-extract.mjs LANGS
export type Lang = (typeof LANGS)[number];
type Dict = Record<string, string>;

const isLang = (v: unknown): v is Lang =>
  typeof v === "string" && (LANGS as readonly string[]).includes(v);

function storedLang(): Lang | null {
  const v = readSettings().lang;
  return isLang(v) ? v : null;
}

/** Stored choice, else the first supported browser language (base subtag), else English. */
export function detectLang(): Lang {
  const stored = storedLang();
  if (stored) return stored;
  const nav = optionalGlobal.navigator;
  const candidates = nav?.languages ?? (nav?.language ? [nav.language] : []);
  for (const l of candidates) {
    const base = l.toLowerCase().split("-")[0];
    if (isLang(base)) return base;
  }
  return "en";
}

/** Persist through the settings store (same key; other fields and unknown keys survive). */
function persistLang(l: Lang): void {
  setSettings({ lang: l });
}

// One dynamic import per language => the bundler emits one chunk each. English is never imported.
const loaders: Partial<Record<Lang, () => Promise<{ default: Dict }>>> = {
  ko: () => import("./ko.json"),
};

const applyHtmlLang = (l: Lang) => {
  if (typeof document !== "undefined") document.documentElement.lang = l;
};

let currentLang: Lang = "en";
const dicts: Partial<Record<Lang, Dict>> = {};
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((fn) => fn());

export function getLang(): Lang {
  return currentLang;
}

export function subscribeLang(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Subscribes the calling Preact component so it re-renders when the language changes. */
export function useLang(): Lang {
  const [l, setL] = useState<Lang>(currentLang);
  useEffect(() => {
    const off = subscribeLang(() => setL(currentLang));
    setL(currentLang); // the language chunk may have arrived between the first render and this subscription
    return off;
  }, []);
  return l;
}

/** No-op for English or an already loaded dictionary. Failure (offline, chunk missing) keeps English. */
export async function loadLang(l: Lang): Promise<void> {
  const loader = loaders[l];
  if (!loader || dicts[l]) return;
  try {
    dicts[l] = (await loader()).default;
  } catch {
    /* fall back to English */
  }
}

/** Load first, then switch (no flash of English), set <html lang>, persist. */
export async function setLang(l: Lang): Promise<void> {
  await loadLang(l);
  currentLang = l;
  applyHtmlLang(l);
  persistLang(l);
  notify();
}

/** Translate. `vars` replaces {name} placeholders. A missing key shows the English fallback, never the key. */
export function t(key: string, fallback: string, vars?: Record<string, string | number>): string {
  let s = dicts[currentLang]?.[key] ?? fallback;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

// Start-up: pick the language, load its dictionary, then notify so already-rendered components update.
currentLang = detectLang();
applyHtmlLang(currentLang);
if (currentLang !== "en") void loadLang(currentLang).then(notify);
