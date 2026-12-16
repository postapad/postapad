// Import order matters: tokens and base styles first, then the appearance module (sets <html data-*> before the
// first render), then the app. theme-boot.js has already set the attributes before the bundle runs (no flash).
// The framed-boot guard runs first. The demo build then replaces the browser stores of the page (no-op in a normal build).
import "./boot-guard";
import "./demo/boot";
import "./styles/fonts/pretendard.css";
import "./styles/tokens.css";
import "./styles/tokens-note.css";
import "./styles/tokens-author.css";
import "./styles/tokens-cubical.css";
import "./styles/ui.css";
import "./styles/cubical.css";
import "./styles/cubical-views.css";
import "./styles/cubical-motion.css";
import "./styles/cubical-glass.css";
import "./styles/cubical-motion-content.css";
import "./appearance/appearance";
import { render } from "preact";
import "./shell/shell.css";
import "./about/about.css";
import { registerAboutCommands } from "./about/commands";
import { registerReportCommands } from "./report/commands";
import { registerBuiltinCommands } from "./commands/builtin";
import { registerEditorCommands } from "./editor/commands";
import { registerEmbedCommands } from "./editor/embed/embed-commands";
import { registerAttachmentCommands } from "./attachments";
import { isViewerSearch } from "./viewer/route";
import {
  isNoteWindowSearch,
  isPaneWindowSearch,
  isSidebarWindowSearch,
  parsePaneWindowSearch,
} from "./windows/route";
import { startSidebarWindowHost } from "./windows/sidebar-host";
import { t } from "./i18n";
import { isAiPanelWindowSearch } from "./ai/panel/detach-protocol";
import { startGroupsWindowHost } from "./sidebar/groups-host";
import { registerPaneCommands } from "./shell/panes";
import { installBackdropClose } from "./commands/backdrop";
import { installGlide } from "./shell/glide";
import { installShortcutLayer } from "./commands/listener";
import { registerNoteCommands } from "./notes";
import { registerNoteStyleCommands } from "./note-style";
import { registerRepoHistoryCommands } from "./git/history";
import { registerRevisionCommands, startRevisions } from "./revisions";
import { registerConflictCommands } from "./git/conflicts";
import { getSession, startSession, subscribeSession } from "./notes/session";
import { paneHostingChanged, setPaneHostCheck } from "./windows/pane-host";
import { registerViewCommands } from "./views";
import { startDashboardOnStart } from "./views/dashboard/start";
import { startReminders } from "./reminders";
import { registerDateCommands } from "./dates";
import { registerBacklinksCommands } from "./panels/backlinks";
import { registerOutlineCommands } from "./panels/outline";
import { registerPropertiesCommands } from "./properties";
import { registerBoardCommands } from "./board";
import { registerLabelCommands } from "./labels";
import { registerSkillCommands } from "./ai/skills";
import { startAutoTitles } from "./ai/title/auto";
import { registerLinkCommands } from "./shell/commands-links";
import { registerIoCommands } from "./io";
import { registerShareCommands } from "./share/commands";
import { registerLiveShareCommands } from "./collab/live-share";
import { watchPluginInterop } from "./io/plugin-interop";
import { registerPrintCommands } from "./print/commands";
import { Shell } from "./shell/Shell";
import { startWindowRegistry } from "./windows/registry";
import { registerWindowCommands } from "./windows/commands";
import { registerDebugCommands } from "./debug/keystroke-overlay";
import { registerDebugLogCommands } from "./debug/commands";
import { ErrorBoundary } from "./debug/ErrorBoundary";
import { startInstrumentation } from "./debug/instrument";
import { registerSettingsCommands, startSettingsEffects } from "./settings";
import { registerAiCommands, startAiPanelDetach } from "./ai/panel";
import { startPwa } from "./pwa";
import { getPlatform } from "./platform";
import { ensureVault, showVaultOpenFailure, startDesktopUi } from "./desktop";
import { startTitleBarSync } from "./desktop/title-bar";
import { listenForPrepare, reportBooted } from "./desktop/update";
import { mountShellDialogs } from "./desktop/ShellDialog";
import { registerBeforeReload, registerUpdateCommands, showStartFailure } from "./update";
import { flushLabels } from "./labels/store";
import { setMirrorScope } from "./storage/mirror-scope";
import { scheduleOrphanSweep } from "./storage/blob-sweep-startup";
import { lockPlugins, startFrameLock, startPluginLock } from "./embeds/frame-lock";
import { startPlugins } from "./plugins/runtime";
import { markBooted, registerSafeModeCommands } from "./plugins/safe-mode";
import { startConnectLock } from "./net/connect-lock";
import { setRelayUrlSource } from "./net/relay/origins";
import { enabledRelayUrls } from "./share/relays";
import { declareDesktopPluginNet } from "./plugins/desktop-net";
import { loadAgyEnabled } from "./ai/agy-state";
import { declareDesktopAiOrigins } from "./ai/desktop-transport";
import { getSettings } from "./settings/store";
import { registerProfileCommands } from "./profiles/commands";
import { rediscoverProfileEntries } from "./profiles/registry-store";
import { watchMainWindowTitle } from "./profiles/view";

// Before anything else can fail: the debug log (its window records nothing about itself but errors).
{
  const view = new URLSearchParams(window.location.search).get("view");
  startInstrumentation(view ?? "main", view !== "debug");
}
// Then: safe mode (`?safe-mode`) takes the plugin script sources out of the CSP before any plugin frame could exist;
// it is decided before the frame lock, which needs to know whether plugins may run (their net frame stays loadable).
const safeMode = startPluginLock({ search: window.location.search });
// Then, while embeds are off, a second CSP blocks every frame (but the net frame) before anything could create one.
startFrameLock(
  !safeMode &&
    import.meta.env.VITE_DEMO !== "1" &&
    !new URLSearchParams(window.location.search).has("view"),
);
// Likewise the network: a second CSP admits only the own origin and the opted-in endpoints before any request.
// The enabled relays (Settings > Sharing) are the only relay addresses the lock admits; none exist until the user adds one.
// Browser tests (VITE_E2E=1 builds) may also name a test relay in the address (?linkRelay=ws://127.0.0.1:port).
{
  const testRelay = import.meta.env.VITE_E2E
    ? new URLSearchParams(location.search).get("linkRelay")
    : null;
  setRelayUrlSource(testRelay ? () => [...enabledRelayUrls(), testRelay] : enabledRelayUrls);
}
startConnectLock();
startSettingsEffects();
// The PWA layer (offline cache, update watcher) starts before the rest, so that a release that fails further down
// can still be replaced: the "could not start" message reloads onto a newer release when one is waiting.
// The desktop app has no service worker, install prompt or web update: its updates are installer updates.
const platform = getPlatform();
// The desktop counterpart of the connect lock: main reaches only the AI origins this page declares now (none while AI
// is off) until the page loads again. Declared here, before anything can make a request.
if (platform.desktop?.ai)
  void declareDesktopAiOrigins(platform.desktop.ai, getSettings().ai, platform.desktop.shellApi);
// Likewise for plugins: main admits the origins granted to enabled plugins that the connect lock admitted (none in safe
// mode), for this page load only. Only the main window runs plugins and declares (main refuses any other window); the
// app's other windows all carry `?view=`.
if (platform.desktop?.plugins && !new URLSearchParams(window.location.search).has("view"))
  void declareDesktopPluginNet(platform.desktop.plugins);
if (import.meta.env.VITE_DEMO !== "1") void loadAgyEnabled();
if (platform.hasPwa && import.meta.env.VITE_DEMO !== "1") startPwa();
// Every window of the desktop app (main, note, viewer): caption-button colours and the title-bar overlay layout.
if (platform.desktop) startTitleBarSync(platform.desktop);
// Desktop: answer the shell's "save before the web layer switches" request from the first moment.
if (platform.desktop) listenForPrepare(platform.desktop);
// Desktop: the shell's messages and questions show as in-app modals (every window, the vault screen too).
if (platform.desktop) mountShellDialogs(platform.desktop);

// The desktop app has several vault folders but one localStorage: the unsaved-work mirrors are keyed by vault, and the
// vault is known before anything reads them.
function boot(): void {
  // Only the main window (and its secondary windows) runs plugins: every other kind of window locks them out.
  if (
    isViewerSearch(window.location.search) ||
    isNoteWindowSearch(window.location.search) ||
    isAiPanelWindowSearch(window.location.search) ||
    isPaneWindowSearch(window.location.search) ||
    new URLSearchParams(window.location.search).get("view") === "debug"
  )
    lockPlugins();
  if (isViewerSearch(window.location.search)) {
    // The attachment viewer window: only the viewer starts here, never the note session or the editor.
    import("./viewer/start").then(
      (m) => m.startViewer(document.getElementById("app")!),
      showStartFailure,
    );
  } else if (isNoteWindowSearch(window.location.search)) {
    // A note in its own window: the editor for one note, no sidebar and no vault lock.
    import("./windows/start").then(
      (m) => m.startNoteWindow(document.getElementById("app")!),
      showStartFailure,
    );
  } else if (isAiPanelWindowSearch(window.location.search)) {
    // The AI panel in its own window: a view of the main window's jobs; the main window keeps running them.
    import("./ai/panel/window").then(
      (m) => m.startAiPanelWindow(document.getElementById("app")!),
      showStartFailure,
    );
  } else if (isSidebarWindowSearch(window.location.search)) {
    // The sidebar in its own window: the note list with its own note session (no vault lock); picks open in main.
    import("./windows/sidebar-window").then(
      (m) => m.startSidebarWindow(document.getElementById("app")!),
      showStartFailure,
    );
  } else if (new URLSearchParams(window.location.search).get("view") === "debug") {
    // The debug log: a live list of what every window of the session recorded.
    import("./debug/DebugWindow").then(
      (m) => m.startDebugWindow(document.getElementById("app")!),
      showStartFailure,
    );
  } else if (isPaneWindowSearch(window.location.search)) {
    // A pane in its own window: a view of the main window's state; the main window keeps running it.
    if (parsePaneWindowSearch(window.location.search) === "groups")
      import("./sidebar/groups-window").then(
        (m) => m.startGroupsWindow(document.getElementById("app")!),
        showStartFailure,
      );
    else
      document.getElementById("app")!.textContent = t(
        "window.badPaneLink",
        "This is not a valid window address.",
      );
  } else if (platform.desktop) {
    // Desktop: the app starts once a vault folder is open; until then the vault screen is the whole page.
    const api = platform.desktop;
    const root = document.getElementById("app")!;
    ensureVault(api, root).then((ready) => {
      if (ready) startMain();
    }, showStartFailure);
  } else {
    startMain();
  }
}

if (platform.desktop) {
  void platform.desktop.vault
    .current()
    .then(
      (v) => setMirrorScope(v?.id ?? null),
      () => undefined,
    )
    .then(boot);
} else {
  boot();
}

function startMain(): void {
  // A lost profile list must never hide a profile's notes: re-add profiles that have data but no entry (web only).
  if (!platform.desktop && import.meta.env.VITE_DEMO !== "1") void rediscoverProfileEntries();
  try {
    registerBuiltinCommands();
    if (import.meta.env.VITE_DEMO !== "1") registerUpdateCommands(); // the desktop app checks its installer instead (desktop/update.ts)
    registerBeforeReload(flushLabels);
    registerNoteCommands();
    registerNoteStyleCommands();
    registerRevisionCommands();
    registerRepoHistoryCommands();
    registerConflictCommands();
    registerViewCommands();
    registerBacklinksCommands();
    registerOutlineCommands();
    registerPropertiesCommands();
    registerBoardCommands();
    registerProfileCommands();
    watchMainWindowTitle();
    registerIoCommands();
    registerShareCommands();
    registerLiveShareCommands();
    // Desktop only: relay access to the embedded server, when the user switched it on in Settings > Remote access.
    if (getPlatform().desktop?.remoteAccess?.peer)
      void import("./collab/relay-bridge-app").then(
        (m) => {
          m.startRelayBridge();
        },
        () => undefined,
      );
    startWindowRegistry();
    registerPrintCommands();
    const started = startSession();
    {
      const q = new URLSearchParams(location.search);
      startDashboardOnStart({ secondary: q.has("view"), pending: q.has("note") });
      if (!q.has("view") && import.meta.env.VITE_DEMO !== "1") startReminders();
    }
    void started.then(startRevisions, (err: unknown) => {
      // The desktop vault could not be opened: the vault screen takes the page instead of an unsaved scratch store.
      if (platform.desktop)
        showVaultOpenFailure(platform.desktop, document.getElementById("app")!, err);
    });
    if (import.meta.env.VITE_DEMO !== "1") scheduleOrphanSweep();
    registerEditorCommands();
    registerDateCommands();
    registerEmbedCommands();
    registerAttachmentCommands();
    registerLabelCommands();
    registerSkillCommands();
    startAutoTitles();
    registerLinkCommands();
    registerWindowCommands();
    registerDebugCommands();
    registerDebugLogCommands();
    registerPaneCommands();
    registerSettingsCommands();
    registerAiCommands();
    // Pane windows are hosted by the tab that holds the vault lock only (a second tab never answers them).
    setPaneHostCheck(() => getSession().keeper);
    subscribeSession(paneHostingChanged);
    startAiPanelDetach();
    startGroupsWindowHost();
    startSidebarWindowHost();
    if (platform.desktop) startDesktopUi(platform.desktop, started);
    registerReportCommands();
    registerSafeModeCommands();
    registerAboutCommands(); // last: About closes the Help menu, after every other Help entry
    installShortcutLayer();
    installBackdropClose();
    installGlide();

    // counts this boot for safe mode; plugins register while the shell renders
    void startPlugins().then(() => watchPluginInterop());
    render(
      <ErrorBoundary where="main">
        <Shell />
      </ErrorBoundary>,
      document.getElementById("app")!,
    );
    reportBooted(platform.desktop); // the shell is on screen; vault data is not needed for this
    markBooted();
    // The demo build opens its scene and tells the page around it (dropped from a normal build).
    if (import.meta.env.VITE_DEMO === "1") void import("./demo").then((m) => m.runDemo(started));
    installTestHooks(started);
  } catch (err) {
    showStartFailure(err);
  }
}

// Production builds made for the browser tests (VITE_E2E=1) expose a small hook (once the notes are loaded);
// normal builds drop it.
function installTestHooks(started: Promise<unknown>): void {
  if (import.meta.env.VITE_E2E)
    Promise.all([import("./notes/testHook"), started]).then(
      ([m]) => m.installTestHook(),
      () => undefined, // a reload can abort the chunk load
    );

  if (import.meta.env.VITE_E2E)
    void import("./net/link-test-hook").then(
      (m) => m.installLinkTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    void import("./ai/panel/test-hook").then(
      (m) => m.installAiTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    Promise.all([import("./revisions/test-hook"), started]).then(
      ([m]) => m.installRevisionTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    Promise.all([import("./git/conflicts/test-hook"), started]).then(
      ([m]) => m.installConflictTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    void import("./storage/remote-test-hook").then(
      (m) => m.installRemoteTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    void import("./plugins/sandbox/test-hook").then(
      (m) => m.installPluginSandboxTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    void import("./plugins/test-hook").then(
      (m) => m.installPluginRuntimeTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    Promise.all([import("./storage/sweep-test-hook"), started]).then(
      ([m]) => m.installSweepTestHook(),
      () => undefined,
    );

  if (import.meta.env.VITE_E2E)
    void import("./share/test-hook").then(
      (m) => m.installShareTestHook(),
      () => undefined,
    );
  if (import.meta.env.VITE_E2E)
    void import("./share/session/test-hook").then(
      (m) => m.installSessionTestHook(),
      () => undefined,
    );
  if (import.meta.env.VITE_E2E)
    void import("./share/qr/test-hook").then(
      (m) => m.installQrTestHook(),
      () => undefined,
    );
}
