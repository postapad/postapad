// Link preview cards and click-to-load video embeds for the open note, under the editor. Both are opt-in
// (Settings > Links and embeds, off by default) and never change the note: an embed is a plain link in the text.
// A preview fetches nothing: the card shows the link text the user wrote and the site's host name. A video
// player loads in a sandboxed iframe only after a click on that embed. Every link opens outside the app window.
// Text goes in as text nodes (JSX), never innerHTML.
import { useEffect, useState } from "preact/hooks";
import { markdownBodyOf } from "../editor/code-mode";
import { t, useLang } from "../i18n";
import { getEntry, getText } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { getSettings } from "../settings/store";
import { framesLocked, subscribeFrameLock } from "./frame-lock";
import { linkItems, type LinkItem } from "./links";
import { providerName, type Embed } from "./providers";
import "./embeds.css";

/**
 * Sandbox of an embed player: scripts and its own origin only (the player needs both; the frame is
 * cross-origin, so it still cannot reach the app). No popups, top navigation, forms or downloads.
 * (`allow-presentation` is left out: WebKit rejects it as an unknown flag.)
 */
export const EMBED_SANDBOX = "allow-scripts allow-same-origin";
/** Permissions policy of an embed player: fullscreen and picture-in-picture only. */
export const EMBED_ALLOW = "fullscreen; picture-in-picture";

function useFrameLock(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeFrameLock(() => set((n) => n + 1)), []);
  return framesLocked();
}

/** Body of the selected note, re-read when its stored revision changes (saves follow typing within ~0.5 s). */
function useSelectedBody(active: boolean): { id: string | null; body: string } {
  const state = useNotes();
  const id = active ? state.selectedId : null;
  const rev = id === null ? "" : (getEntry(id)?.rev ?? "");
  const [loaded, setLoaded] = useState<{ key: string; body: string }>({ key: "", body: "" });
  const key = id === null ? "" : `${id}\n${rev}`;
  useEffect(() => {
    if (id === null) return;
    let alive = true;
    getText(id).then(
      (r) => {
        if (alive) setLoaded({ key, body: markdownBodyOf(r.text) }); // a code note has no links
      },
      () => undefined, // gone meanwhile: the strip follows the store
    );
    return () => {
      alive = false;
    };
  }, [key]);
  // Keep the last body of the same note while a newer revision loads (no flicker on every save).
  const sameNote = id !== null && loaded.key.slice(0, loaded.key.indexOf("\n")) === id;
  return { id, body: sameNote ? loaded.body : "" };
}

function hostOf(src: string): string {
  return new URL(src).host;
}

function EmbedSlot({ item, embed }: { item: LinkItem; embed: Embed }) {
  const locked = useFrameLock();
  const [loaded, setLoaded] = useState(false);
  const provider = providerName(embed.provider);
  if (locked)
    return (
      <div class="embed-slot embed-slot--locked" data-testid="embed-locked">
        <p class="embed-note">
          {t(
            "embeds.reloadNeeded",
            "Videos were blocked when the app started. Reload the app to load them.",
          )}
        </p>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="embed-reload"
          onClick={() => location.reload()}
        >
          {t("embeds.reload", "Reload")}
        </button>
      </div>
    );
  if (!loaded)
    return (
      <div class="embed-slot" data-testid="embed-placeholder">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="embed-load"
          onClick={() => setLoaded(true)}
        >
          {t("embeds.load", "Load {provider} video", { provider })}
        </button>
        <p class="embed-note">
          {t("embeds.loadNote", "Loading it connects to {host}.", { host: hostOf(embed.src) })}
        </p>
      </div>
    );
  return (
    <div class="embed-slot embed-slot--loaded">
      <iframe
        class="embed-frame"
        data-testid="embed-frame"
        src={embed.src}
        title={t("embeds.frameTitle", "{provider} video: {title}", {
          provider,
          title: item.title ?? item.host,
        })}
        sandbox={EMBED_SANDBOX}
        allow={EMBED_ALLOW}
        referrerpolicy="strict-origin"
      />
    </div>
  );
}

function LinkCard({ item, showEmbed }: { item: LinkItem; showEmbed: boolean }) {
  return (
    <li class="link-card" data-testid="link-card">
      <a
        class="link-card-open"
        data-testid="link-card-open"
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        title={t("links.openOutside", "Open in a new window: {url}", { url: item.url })}
      >
        <span class="link-card-title" data-testid="link-card-title">
          {item.title ?? item.host}
        </span>
        <span class="link-card-host" data-testid="link-card-host">
          {item.host}
        </span>
      </a>
      {showEmbed && item.embed && <EmbedSlot key={item.embed.src} item={item} embed={item.embed} />}
    </li>
  );
}

export function LinkStrip() {
  useLang();
  const s = getSettings();
  const active = s.linkPreview || s.embeds;
  const { id, body } = useSelectedBody(active);
  if (!active || id === null) return null;
  const items = linkItems(body).filter((i) => s.linkPreview || (s.embeds && i.embed !== null));
  if (items.length === 0) return null;
  return (
    <section
      class="link-strip"
      data-testid="link-strip"
      aria-label={t("links.strip", "Links in this note")}
    >
      <ul class="link-strip-list">
        {items.map((item) => (
          <LinkCard key={`${id}\n${item.url}`} item={item} showEmbed={s.embeds} />
        ))}
      </ul>
    </section>
  );
}
