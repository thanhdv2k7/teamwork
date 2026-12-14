// Structural checks built on the xray CLI. Shared by the plugin's System 1 and by `teamwork overlap` /
// `teamwork merge-check`. Everything here is static analysis on the local machine: no model, no network.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

/** Languages xray parses; other files are left out of structural checks. */
export const XRAY_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|go|py|java)$/i;

function run(file, args, { cwd, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr).slice(0, 2000) }));
      else resolve(String(stdout));
    });
  });
}

/** Runs one xray method and returns its JSON result. */
export async function xrayCall(root, method, params = {}, { bin = "xray", timeoutMs = 20_000 } = {}) {
  return JSON.parse(await run(bin, ["call", method, "--root", root, JSON.stringify(params)], { timeoutMs }));
}

/** The repository root containing `cwd`, or null outside Git. */
export async function repoRoot(cwd) {
  try {
    return (await run("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: 10_000 })).trim() || null;
  } catch {
    return null;
  }
}

/** The checkout's current branch, or null when HEAD is detached or this is not a Git checkout. */
export async function currentBranch(cwd) {
  try {
    const branch = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10_000 })).trim();
    return branch && branch !== "HEAD" ? branch : null;
  } catch {
    return null;
  }
}

/**
 * A file path as harnesses report it, made usable: `file://` URLs and the URI form `/C:/x` (agy)
 * become `C:/x`. Other paths are returned unchanged.
 */
export function normalizePath(path) {
  let value = String(path);
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      value = value.replace(/^file:\/\//i, "");
    }
  }
  return value.replace(/^\/([A-Za-z]:[\\/])/, "$1");
}

/**
 * What identifies a repository across its worktrees: the shared Git directory. Two agents in two
 * worktrees of one repository get the same identity, so their edits can be compared by path.
 */
export async function repoIdentity(cwd) {
  try {
    const dir = (await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeoutMs: 10_000 })).trim();
    return dir ? dir.replace(/\\/g, "/").toLowerCase() : null;
  } catch {
    return null;
  }
}

/** `path` relative to `root` with forward slashes, or null when it lies outside `root`. */
export function relativePath(root, path) {
  const file = normalizePath(path);
  const rel = (isAbsolute(file) ? relative(root, file) : file).replace(/\\/g, "/");
  return !rel || rel.startsWith("../") || isAbsolute(rel) ? null : rel;
}

async function allPages(root, method, params, options) {
  const items = [];
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const result = await xrayCall(root, method, { ...params, budget_tokens: 8000, offset }, options);
    const key = method === "map_surface" ? "peer_anomalies" : "items";
    items.push(...(result[key] ?? []));
    const next = method === "map_surface" ? result.sections?.peer_anomalies?.next_offset : result.next_offset;
    if (next === null || next === undefined) break;
    offset = next;
  }
  return items;
}

export async function importCycles(root, options) {
  return allPages(root, "file_deps", { view: "cycles", projection: "runtime" }, options);
}

export async function routeAnomalies(root, options) {
  try {
    return await allPages(root, "map_surface", { sections: ["peer_anomalies"] }, options);
  } catch (error) {
    const msg = `${error?.message ?? ""} ${error?.stderr ?? ""}`;
    if (/\bsections\b/i.test(msg)) return allPages(root, "map_surface", {}, options);
    throw error;
  }
}

/**
 * Files that import `path`, directly or through other files. Type-only imports count: changing a
 * type breaks its users as surely as changing a value, and that is the break parallel work hides.
 */
export async function blastOf(root, path, options) {
  return (await allPages(root, "file_deps", { view: "blast", path, projection: "all" }, options)).map((item) => item.path);
}

const cycleKey = (cycle) => [...cycle.files].sort().join(" ");
const anomalyKey = (anomaly) => {
  const guards = anomaly.missing_guards ?? [];
  return `${anomaly.outlier_file} ${anomaly.outlier_route} ${guards.length ? guards.join(",") : (anomaly.reason ?? "duplicate")}`;
};

function quoteOf(text) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > 240 ? `${flat.slice(0, 240)}…` : flat;
}

/**
 * Structural findings for one agent turn. `changed` maps repository-relative paths to the lines the
 * turn added. A cycle counts only when one of its import edges leaves a changed file through an
 * added line; a route anomaly counts only when its registration line was added. That keeps old
 * problems in a file the agent merely touched out of the agent's follow-up.
 *
 * @param {string} root
 * @param {Map<string, string[]>} changed
 * @param {{ blastWarn?: number, bin?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ check: string, file: string, evidence: string, notify: boolean }[]>}
 */
export async function turnFindings(root, changed, { blastWarn = 15, ...options } = {}) {
  const files = [...changed.keys()].filter((path) => XRAY_FILE.test(path));
  if (!files.length) return [];
  const findings = [];
  for (const cycle of await importCycles(root, options)) {
    const edge = (cycle.witness ?? []).find((link) => changed.get(link.from)?.some((line) => line.includes(link.specifier)));
    if (edge) findings.push({ check: "import-cycle", file: edge.from, evidence: `the new import of ${edge.specifier} closes an import cycle: ${[...cycle.files, cycle.files[0]].join(" → ")}`, notify: true });
  }
  for (const anomaly of await routeAnomalies(root, options)) {
    const added = changed.get(anomaly.outlier_file);
    const path = String(anomaly.outlier_route ?? "").split(" ").pop();
    if (added && path && added.some((line) => line.includes(path))) {
      const guards = anomaly.missing_guards ?? [];
      if (guards.length) {
        findings.push({ check: "unguarded-route", file: anomaly.outlier_file, evidence: `the new route ${anomaly.outlier_route} (line ${anomaly.outlier_line}) has no ${guards.join(", ")}, though ${anomaly.peer_count_with_guard} of its ${anomaly.total_peers} sibling routes do`, notify: true });
      } else {
        findings.push({ check: "duplicate-route", file: anomaly.outlier_file, evidence: `the new route ${anomaly.outlier_route} (line ${anomaly.outlier_line}): ${anomaly.reason || "duplicates another route in this router"}`, notify: true });
      }
    }
  }
  for (const file of files) {
    const dependents = await blastOf(root, file, options).catch(() => []);
    if (dependents.length >= blastWarn) findings.push({ check: "wide-blast", file, evidence: `${dependents.length} files depend on this file, e.g. ${dependents.slice(0, 3).join(", ")}`, notify: false });
  }
  return findings.map((finding) => ({ ...finding, evidence: quoteOf(finding.evidence) }));
}

/**
 * Whether work groups can run in parallel. Each group is the list of files it will change. Two groups
 * conflict when one changes a file the other changes, or a file the other's changes reach through
 * imports (its blast). Parallel edits there merge without a Git conflict and still break.
 *
 * @param {string} root
 * @param {string[][]} groups
 * @param {{ bin?: string, timeoutMs?: number, labels?: string[] }} [options]
 * @returns {Promise<{ groups: number[], reasons: string[] }[]>}
 */
export async function overlap(root, groups, { labels = [], ...options } = {}) {
  const label = (n) => labels[n - 1] ?? `group ${n}`;
  const blast = new Map();
  for (const file of new Set(groups.flat())) blast.set(file, XRAY_FILE.test(file) ? await blastOf(root, file, options).catch(() => []) : []);
  const conflicts = [];
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const reasons = [];
      for (const [left, right, leftName, rightName] of [[groups[i], groups[j], i + 1, j + 1], [groups[j], groups[i], j + 1, i + 1]]) {
        for (const file of left) {
          if (right.includes(file)) {
            if (leftName < rightName) reasons.push(`both change ${file}`);
            continue;
          }
          const reached = right.filter((other) => blast.get(file)?.includes(other));
          for (const other of reached) reasons.push(`${label(rightName)} changes ${other}, which depends on ${file} that ${label(leftName)} changes`);
        }
      }
      if (reasons.length) conflicts.push({ groups: [i + 1, j + 1], reasons });
    }
  }
  return conflicts;
}

/**
 * Structural gate after merging parallel branches: import cycles and unguarded routes in HEAD plus
 * the working tree that the base does not have and that touch a changed file.
 *
 * @param {string} root
 * @param {{ base?: string | null, baseline?: boolean, bin?: string, timeoutMs?: number }} [options]
 */
export async function mergeCheck(root, { base = null, baseline = true, ...options } = {}) {
  // `base` reaches git as an argument; a value starting with "-" would be read as an option.
  if (base !== null && (base.startsWith("-") || !/^[\w./@^~{}:-]+$/.test(base))) throw new Error(`teamwork: not a Git revision: ${base}`);
  const changed = new Set();
  const diffArgs = base ? [["diff", "--name-only", `${base}...HEAD`], ["diff", "--name-only", "HEAD"]] : [["diff", "--name-only", "HEAD"]];
  for (const args of diffArgs) for (const line of (await run("git", args, { cwd: root })).split(/\r?\n/)) if (line.trim()) changed.add(line.trim());
  for (const line of (await run("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root })).split(/\r?\n/)) if (line.trim()) changed.add(line.trim());

  let baseCycles = new Set();
  let baseAnomalies = new Set();
  if (base && baseline) {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-base-"));
    const tree = join(dir, "tree");
    try {
      await run("git", ["worktree", "add", "--detach", tree, base], { cwd: root, timeoutMs: 120_000 });
      baseCycles = new Set((await importCycles(tree, options)).map(cycleKey));
      baseAnomalies = new Set((await routeAnomalies(tree, options)).map(anomalyKey));
    } finally {
      await run("git", ["worktree", "remove", "--force", tree], { cwd: root, timeoutMs: 60_000 }).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const touches = (files) => files.some((file) => changed.has(file));
  const cycles = (await importCycles(root, options)).filter((cycle) => touches(cycle.files) && !baseCycles.has(cycleKey(cycle)));
  const anomalies = (await routeAnomalies(root, options)).filter((anomaly) => changed.has(anomaly.outlier_file) && !baseAnomalies.has(anomalyKey(anomaly)));
  return { changed: [...changed], cycles, anomalies, baselineChecked: Boolean(base && baseline) };
}
