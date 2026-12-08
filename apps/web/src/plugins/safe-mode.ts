// Safe mode (docs/PLUGINS.md section 9): the app starts with no sandboxed plugin at all. Triggers: `?safe-mode` in the
// address (applied by `startPluginLock` in main.tsx before anything can create a frame), Help > Restart in safe mode,
// and an offer at startup after two unfinished boots. The boot counter is state, not a timer: it goes up right before
// plugins start loading and is cleared once the app has reached its "booted" state and the plugins are registered.
import { BOOT_COUNTER_KEY, bootCounterBeforeLoad } from "@postapad/plugin-api";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { lockPlugins, pluginsLocked } from "../embeds/frame-lock";
import { saveAllWindows } from "../windows/save-all";
import { safeModeUrl } from "./safe-mode-logic";
import "./plugins.css";

export { decideBoot, safeModeUrl, type BootDecision } from "./safe-mode-logic";

function storage(): Storage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export const readBootCounter = (): string | null => {
  try {
    return storage()?.getItem(BOOT_COUNTER_KEY) ?? null;
  } catch {
    return null;
  }
};

function writeBootCounter(value: string | null): void {
  try {
    if (value === null) storage()?.removeItem(BOOT_COUNTER_KEY);
    else storage()?.setItem(BOOT_COUNTER_KEY, value);
  } catch {
    /* no storage: no counter, so no offer; safe mode is still one URL away */
  }
}

/** Counts a boot that is about to load plugins. */
export const countBoot = (): void => {
  writeBootCounter(bootCounterBeforeLoad(readBootCounter()));
};
export const clearBootCounter = (): void => {
  writeBootCounter(null);
};

let booted = false;
let loaded = false;
const maybeClear = (): void => {
  if (booted && loaded) clearBootCounter();
};
/** The app reached its "booted" state (the shell is on screen). Clears the boot counter once plugins are registered too. */
export const markBooted = (): void => {
  booted = true;
  maybeClear();
};
/** Plugins finished registering (or failed to). */
export const pluginsLoaded = (): void => {
  loaded = true;
  maybeClear();
};

/** True while this window is in safe mode (or never runs plugins). */
export const inSafeMode = (): boolean => pluginsLocked();

async function restart(on: boolean): Promise<void> {
  try {
    await saveAllWindows();
  } catch {
    return; // a save failed: nothing typed is lost, and the app stays as it is
  }
  location.assign(safeModeUrl(location.href, on));
}

/** Registers Help > Restart in safe mode (and, in safe mode, Restart normally). */
export function registerSafeModeCommands(): void {
  registerCommand({
    id: "plugins.safeMode",
    title: () => t("cmd.plugins.safeMode", "Restart in safe mode"),
    description: () =>
      t("cmd.plugins.safeMode.desc", "Starts the app with every plugin turned off"),
    enabled: () => !inSafeMode(),
    run: () => restart(true),
  });
  registerCommand({
    id: "plugins.safeModeOff",
    title: () => t("cmd.plugins.safeModeOff", "Restart normally"),
    enabled: () => inSafeMode(),
    run: () => restart(false),
  });
  registerMenuItems(MENU.help, ["-", "plugins.safeMode", "plugins.safeModeOff"]);
}

interface Bar {
  text: string;
  buttons: { label: string; run: () => void; primary?: boolean }[];
}

/** A one-line notice fixed at the bottom of the window. Returns a function that removes it. */
function showBar(id: string, bar: Bar): () => void {
  document.getElementById(id)?.remove();
  const el = document.createElement("div");
  el.id = id;
  el.className = "plugins-bar";
  el.setAttribute("role", "status");
  el.dataset.testid = id;
  const text = document.createElement("span");
  text.textContent = bar.text;
  el.append(text);
  for (const b of bar.buttons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = b.primary ? "btn btn--sm btn--primary" : "btn btn--sm";
    btn.textContent = b.label;
    btn.addEventListener("click", b.run);
    el.append(btn);
  }
  document.body.append(el);
  return () => {
    el.remove();
  };
}

/** The "Safe mode is on" banner with "Restart normally". */
export function showSafeModeBanner(): () => void {
  return showBar("plugins-safe-banner", {
    text: t("plugins.safeMode.banner", "Safe mode is on: plugins are turned off."),
    buttons: [
      {
        label: t("plugins.safeMode.restartNormally", "Restart normally"),
        run: () => {
          void restart(false);
        },
        primary: true,
      },
    ],
  });
}

/**
 * The startup offer after unfinished boots. Resolves `true` to carry on loading plugins (the counter is cleared so the
 * offer does not repeat), `false` when the user chose safe mode (the page reloads into it).
 */
export function offerSafeMode(): Promise<boolean> {
  return new Promise((resolve) => {
    const off = showBar("plugins-safe-offer", {
      text: t(
        "plugins.safeMode.offer",
        "The app did not finish starting the last two times plugins were loaded. Start in safe mode?",
      ),
      buttons: [
        {
          label: t("plugins.safeMode.start", "Start in safe mode"),
          primary: true,
          run: () => {
            off();
            clearBootCounter();
            lockPlugins();
            resolve(false);
            void restart(true);
          },
        },
        {
          label: t("plugins.safeMode.continue", "Load plugins anyway"),
          run: () => {
            off();
            clearBootCounter();
            resolve(true);
          },
        },
      ],
    });
  });
}
