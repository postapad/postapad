// Desktop only: tells the shell, once as the page starts, which origins this page admits for its plugins (the same
// list the connect lock admitted). The shell's request filter then lets the page's own requests reach exactly those
// origins until the page loads again. Brokered plugin requests wait for this declaration, so their order against it
// is explicit rather than a matter of timing.
import type { DesktopPlugins } from "@postapad/core";
import { pluginNetOrigins } from "./net-origins";

let declaration: Promise<void> | null = null;

/**
 * Call once at startup, right after the connect lock (main.tsx). Later calls return the first declaration. A refusal
 * (another window, a page that did not boot cleanly) leaves the shell admitting nothing; requests then fail as network
 * errors, which the broker reports to the plugin.
 */
export function declareDesktopPluginNet(plugins: DesktopPlugins): Promise<void> {
  declaration ??= plugins.declareNet(pluginNetOrigins()).catch(() => undefined);
  return declaration;
}

/** Resolves once the declaration reached the shell (at once on the web, or a shell without plugin support). */
export const whenDesktopPluginNetDeclared = (): Promise<void> => declaration ?? Promise.resolve();

/** Test hook: forget the declaration. */
export function resetDesktopPluginNetForTests(): void {
  declaration = null;
}
