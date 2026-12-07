// Decides which CI jobs a change set switches on, from ci/components.json.
// A component is affected when one of its paths changed or a component it depends on is affected.
// Anything uncertain (API error, truncated file list, scheduled/manual run, a file that maps to
// nothing) switches everything on: a wrong skip is worse than a slow run.
//
// Usage in CI: node scripts/ci/changes.mjs   (reads GITHUB_* env, writes job outputs to GITHUB_OUTPUT)
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The pulls files endpoint stops listing at this many files; a list this long may be truncated. */
export const FILE_CAP = 3000;
/** The compare endpoint lists at most this many files, on its first page only. */
export const COMPARE_FILE_CAP = 300;

export function loadGraph(path = join(ROOT, "ci", "components.json")) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Glob to RegExp: `**` crosses folders, `*` stays inside one path segment. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const matchAny = (file, globs) => globs.some((g) => globToRegExp(g).test(file));

/** True when the file forces a full run. */
export function runsEverything(file, graph) {
  const { paths, except = [] } = graph.runEverything;
  return matchAny(file, paths) && !matchAny(file, except);
}

/** True when the file belongs to a component or to the run-everything set. */
export function isCovered(file, graph) {
  return (
    runsEverything(file, graph) ||
    Object.values(graph.components).some((c) => matchAny(file, c.paths))
  );
}

/** Affected component names (direct matches plus every transitive dependent). */
export function affectedComponents(files, graph) {
  const names = Object.keys(graph.components);
  const hit = new Set();
  for (const f of files) {
    for (const n of names) if (matchAny(f, graph.components[n].paths)) hit.add(n);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of names) {
      if (!hit.has(n) && graph.components[n].dependsOn.some((d) => hit.has(d))) {
        hit.add(n);
        grew = true;
      }
    }
  }
  return hit;
}

/**
 * Job switches for a change set. `files` null means "unknown": run everything.
 * An unmapped file also runs everything.
 */
export function computeJobs(files, graph) {
  const jobNames = Object.keys(graph.jobs);
  const all = () => ({
    all: true,
    components: Object.keys(graph.components),
    jobs: Object.fromEntries(jobNames.map((j) => [j, true])),
  });
  if (files === null) return all();
  if (files.some((f) => runsEverything(f, graph) || !isCovered(f, graph))) return all();
  const hit = affectedComponents(files, graph);
  return {
    all: false,
    components: [...hit],
    jobs: Object.fromEntries(jobNames.map((j) => [j, graph.jobs[j].some((c) => hit.has(c))])),
  };
}

async function api(path, token) {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
  return res.json();
}

/** Current and, for renames, previous name of a changed-file entry. */
const names = (f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]);

/** Changed file names for the event, or null when they cannot be determined reliably. */
export async function changedFiles(env, fetchJson = api) {
  const event = env.GITHUB_EVENT_NAME;
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  let base;
  if (event === "pull_request") {
    const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    base = `repos/${repo}/pulls/${payload.pull_request.number}/files`;
  } else if (event === "push") {
    const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    if (!payload.before || /^0+$/.test(payload.before) || payload.forced) return null;
    // One request: compare lists files only on the first page, capped for the whole comparison.
    // Anything but a plain fast-forward (diverged after a force push, behind) runs everything,
    // because files changed only on the replaced commits would not be listed.
    const body = await fetchJson(
      `repos/${repo}/compare/${payload.before}...${env.GITHUB_SHA}`,
      token,
    );
    if (body?.status !== "ahead" || !Array.isArray(body.files)) return null;
    if (body.files.length >= COMPARE_FILE_CAP) return null; // possibly truncated
    return body.files.flatMap(names);
  } else return null; // schedule, workflow_dispatch: full run
  const files = [];
  for (let page = 1; page <= FILE_CAP / 100; page++) {
    const sep = base.includes("?") ? "&" : "?";
    const body = await fetchJson(`${base}${sep}per_page=100&page=${page}`, token);
    const list = Array.isArray(body) ? body : body.files;
    if (!Array.isArray(list)) return null;
    files.push(...list.flatMap(names));
    if (list.length < 100) return files;
  }
  return null; // reached the cap: possibly truncated
}

/** How many recent github-pages deployments are inspected when looking for the live one. */
export const DEPLOYMENT_LOOKUP = 30;

/**
 * Sha of the newest deployment to the github-pages environment whose latest status is "success",
 * or null when none is found among the most recent ones.
 */
export async function deployedSha(env, fetchJson = api) {
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  const list = await fetchJson(
    `repos/${repo}/deployments?environment=github-pages&per_page=${DEPLOYMENT_LOOKUP}`,
    token,
  );
  if (!Array.isArray(list)) return null;
  for (const d of list) {
    if (!d?.sha || !d.id) continue;
    const statuses = await fetchJson(
      `repos/${repo}/deployments/${d.id}/statuses?per_page=1`,
      token,
    );
    // Statuses are newest first; a deployment still pending, failed or inactive is skipped.
    if (Array.isArray(statuses) && statuses[0]?.state === "success") return d.sha;
  }
  return null;
}

/**
 * Files changed since the build that is live on Pages, or null when that cannot be told reliably
 * (unknown deployed sha, deployed sha not an ancestor of HEAD, truncated list). An empty list
 * means the live build is already HEAD.
 */
export async function undeployedFiles(env, fetchJson = api) {
  const sha = await deployedSha(env, fetchJson);
  if (!sha) return null;
  const body = await fetchJson(
    `repos/${env.GITHUB_REPOSITORY}/compare/${sha}...${env.GITHUB_SHA}`,
    env.GITHUB_TOKEN,
  );
  if (body?.status === "identical") return [];
  if (body?.status !== "ahead" || !Array.isArray(body.files)) return null;
  if (body.files.length >= COMPARE_FILE_CAP) return null;
  return body.files.flatMap(names);
}

/**
 * Widens the web switch on a push to main: the web job also runs when anything since the live
 * Pages build touched the web. `undeployed` null (lookup failed) runs everything.
 */
export function withUndeployedWeb(result, undeployed, graph) {
  if (undeployed === null) return computeJobs(null, graph);
  const behind = computeJobs(undeployed, graph);
  if (!behind.jobs.web || result.jobs.web) return result;
  return {
    ...result,
    components: [...new Set([...result.components, ...behind.components])],
    jobs: { ...result.jobs, web: true },
  };
}

async function main() {
  const graph = loadGraph();
  const env = process.env;
  let files = null;
  try {
    files = await changedFiles(env);
  } catch (e) {
    console.log(`::warning::changed-file lookup failed (${e.message}); running everything`);
  }
  let r = computeJobs(files, graph);
  // A deploy is skipped for a commit that is no longer the head of main, so the head's own diff
  // may miss web changes that were never deployed. Cover everything since the live build.
  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main" && !r.all) {
    let undeployed = null;
    try {
      undeployed = await undeployedFiles(env);
    } catch (e) {
      console.log(`::warning::deployed-build lookup failed (${e.message}); running everything`);
    }
    r = withUndeployedWeb(r, undeployed, graph);
  }
  console.log(`changed files: ${files === null ? "unknown" : files.length}`);
  console.log(
    `components: ${r.components.join(", ") || "(none)"}${r.all ? " (run everything)" : ""}`,
  );
  const lines = [`all=${r.all}`, `components=${r.components.join(",")}`];
  for (const [j, on] of Object.entries(r.jobs)) lines.push(`${j}=${on}`);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    // Never fail the pipeline because change detection broke: run everything.
    console.log(`::warning::change detection crashed (${e.message}); running everything`);
    const all = Object.keys(loadGraph().jobs);
    const lines = ["all=true", ...all.map((j) => `${j}=true`)];
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  });
}
