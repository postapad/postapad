import { getPlatform } from "../platform";
import { getLang, t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { readCurrentVersion } from "../update/check";
import { displayVersion } from "../about/info";
import { issueUrl, type EnvironmentFacts, type IssueKind } from "./issue-url";

function osName(): string {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  if (nav.userAgentData?.platform) return nav.userAgentData.platform;
  const ua = navigator.userAgent;
  for (const name of ["Windows", "Android", "iPhone", "iPad", "Mac", "CrOS", "Linux"]) {
    if (ua.includes(name)) return name;
  }
  return "unknown";
}

/** What the page itself knows; the desktop app adds its shell version and OS (`gatherFacts`). */
function pageFacts(shell?: string, os = osName()): EnvironmentFacts {
  const platform = getPlatform();
  return {
    app: displayVersion(readCurrentVersion()),
    web: platform.desktop ? "desktop" : "web",
    shell,
    os,
    uiStyle: document.documentElement.dataset.style ?? "",
    language: getLang(),
    screen: `${screen.width}x${screen.height} @${window.devicePixelRatio}x, window ${window.innerWidth}x${window.innerHeight}`,
  };
}

async function gatherFacts(): Promise<EnvironmentFacts> {
  const desktop = getPlatform().desktop;
  if (!desktop) return pageFacts();
  try {
    const i = await desktop.info();
    return pageFacts(i.shell, `${i.os} / ${i.arch}`);
  } catch {
    return pageFacts(); // the shell did not answer: report what the page itself knows
  }
}

/**
 * Open the issue form in the system browser (new tab on the web) with the Environment field filled in. On the web
 * the tab opens synchronously, inside the click (a browser may block a tab opened after an await).
 */
export async function openIssueForm(kind: IssueKind): Promise<void> {
  const platform = getPlatform();
  if (!platform.desktop) {
    await platform.openExternal(issueUrl(kind, pageFacts()));
    return;
  }
  await platform.openExternal(issueUrl(kind, await gatherFacts()));
}

/** Help > Report a bug / Request a feature. */
export function registerReportCommands(): void {
  registerCommand({
    id: "help.reportBug",
    title: () => t("cmd.help.reportBug", "Report a bug…"),
    run: () => void openIssueForm("bug"),
  });
  registerCommand({
    id: "help.requestFeature",
    title: () => t("cmd.help.requestFeature", "Request a feature…"),
    run: () => void openIssueForm("feature"),
  });
  registerMenuItems(MENU.help, ["-", "help.reportBug", "help.requestFeature"]);
}
