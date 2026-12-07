// Builds the GitHub issue-form address for Help > Report a bug / Request a feature. Pure: no DOM, no t().
// The Environment field carries only technical facts about the app and device (never note text, titles, paths or keys).
import { SOURCE_URL } from "../about/constants";

export type IssueKind = "bug" | "feature";

/** The textarea id in .github/ISSUE_TEMPLATE/*.yml that the `environment` query parameter fills. */
export const ENVIRONMENT_FIELD = "environment";

const TEMPLATES: Record<IssueKind, string> = {
  bug: "bug_report.yml",
  feature: "feature_request.yml",
};

/** Longest Environment text we send; a URL much beyond ~8 KB is refused by GitHub. */
export const MAX_ENVIRONMENT_CHARS = 1500;

export interface EnvironmentFacts {
  readonly app: string;
  readonly web: "web" | "desktop";
  /** Desktop shell version, when running in the desktop app. */
  readonly shell?: string;
  readonly os: string;
  readonly uiStyle: string;
  readonly language: string;
  readonly screen: string;
}

function clean(v: string | undefined, max: number): string {
  // Single-line, no control characters, bounded.
  let out = "";
  for (const ch of v ?? "") {
    const c = ch.charCodeAt(0);
    out += c < 32 || c === 127 ? " " : ch;
  }
  return out.trim().slice(0, max);
}

/** Environment as pretty JSON (only the known fields, each bounded), capped at MAX_ENVIRONMENT_CHARS. */
export function environmentText(f: EnvironmentFacts): string {
  const o: Record<string, string> = {
    app: clean(f.app, 40),
    runtime: f.web,
  };
  if (f.shell) o.desktopShell = clean(f.shell, 40);
  o.os = clean(f.os, 80);
  o.uiStyle = clean(f.uiStyle, 40);
  o.language = clean(f.language, 20);
  o.screen = clean(f.screen, 40);
  const text = JSON.stringify(o, null, 2);
  return text.length > MAX_ENVIRONMENT_CHARS ? text.slice(0, MAX_ENVIRONMENT_CHARS) : text;
}

export function issueUrl(kind: IssueKind, facts: EnvironmentFacts): string {
  const q = new URLSearchParams();
  q.set("template", TEMPLATES[kind]);
  q.set(ENVIRONMENT_FIELD, environmentText(facts));
  return `${SOURCE_URL}/issues/new?${q.toString()}`;
}
