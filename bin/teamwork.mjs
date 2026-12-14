#!/usr/bin/env node
// Read-only view of the teamwork telemetry database, for people and for agents working in code mode.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const HELP = `teamwork <command> [options]

  turns [@name|id] [-n N]     recent turns with tokens, cache, tools, outcome
  cache [@name|id] [-n N]     cache share per turn, with drops and what came before them
  tools [--days D]            tool calls and failure rate by tool name
  tasks [-n N]                child agents: parent, brief, status, last result
  findings [-n N]             System 1 findings
  sql "<SELECT ...>"          any read-only query (tables: agents, aliases, turns, tool_calls, tasks, changes, injections, findings, events, permissions)

  overlap "a.ts,b.ts" "c.ts" [...]   before running work in parallel: which groups of files to change
                              reach each other through imports (exit 2 when any do)
  merge-check [--base REF] [--no-baseline]
                              after merging parallel work: import cycles and unguarded routes that
                              touch changed files and that REF does not have (exit 2 when found)
  --root DIR                  repository for overlap / merge-check (default: the Git root of the cwd)

  --json                      print rows as JSON
  Database: $TEAMWORK_HOME/teamwork.db, else $PASEO_HOME/plugin-data/teamwork/teamwork.db
  overlap and merge-check need the xray CLI on PATH (or $TEAMWORK_XRAY).`;

const args = process.argv.slice(2);
const json = args.includes("--json");
const option = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const positional = args.filter((arg, index) => !arg.startsWith("-") && !["-n", "--days", "--root", "--base"].includes(args[index - 1]));
const [command, target] = positional;

const dir = process.env.TEAMWORK_HOME || join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "teamwork");
const file = join(dir, "teamwork.db");
if (!command || command === "help" || args.includes("--help")) {
  console.log(HELP);
  process.exit(0);
}

if (command === "overlap" || command === "merge-check") {
  const structure = await import("../server/structure.mjs");
  const root = option("--root", null) ?? (await structure.repoRoot(process.cwd()));
  if (!root) {
    console.error("teamwork: not in a Git repository; pass --root DIR");
    process.exit(1);
  }
  const xray = { bin: process.env.TEAMWORK_XRAY || "xray" };
  if (command === "overlap") {
    const groups = positional.slice(1).map((group) => group.split(",").map((path) => path.trim().replace(/\\/g, "/")).filter(Boolean));
    if (groups.length < 2) {
      console.error('teamwork overlap "files of group 1" "files of group 2" [...]   (comma-separated paths)');
      process.exit(1);
    }
    const conflicts = await structure.overlap(root, groups, xray);
    if (json) console.log(JSON.stringify(conflicts, null, 2));
    else if (!conflicts.length) console.log(`no overlap: the ${groups.length} groups can run in parallel`);
    else for (const conflict of conflicts) console.log(`groups ${conflict.groups.join(" and ")} overlap:\n${conflict.reasons.map((reason) => `  - ${reason}`).join("\n")}`);
    process.exit(conflicts.length ? 2 : 0);
  }
  const result = await structure.mergeCheck(root, { base: option("--base", null), baseline: !args.includes("--no-baseline"), ...xray });
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`${result.changed.length} changed files${result.baselineChecked ? `, compared with ${option("--base", "")}` : ", no baseline (findings may predate this work)"}`);
    for (const cycle of result.cycles) console.log(`import cycle: ${cycle.files.join(" -> ")}\n${cycle.witness.map((link) => `  ${link.from}:${link.line} imports ${link.specifier}`).join("\n")}`);
    for (const anomaly of result.anomalies) {
      const guards = anomaly.missing_guards ?? [];
      if (guards.length) console.log(`unguarded route: ${anomaly.outlier_route} at ${anomaly.outlier_file}:${anomaly.outlier_line}, missing ${guards.join(", ")} that ${anomaly.peer_count_with_guard}/${anomaly.total_peers} siblings use`);
      else console.log(`duplicate route: ${anomaly.outlier_route} at ${anomaly.outlier_file}:${anomaly.outlier_line}: ${anomaly.reason || "duplicates another route in this router"}`);
    }
    if (!result.cycles.length && !result.anomalies.length) console.log("no new import cycles or unguarded routes");
  }
  process.exit(result.cycles.length || result.anomalies.length ? 2 : 0);
}
if (!existsSync(file)) {
  console.error(`teamwork: no database at ${file}`);
  process.exit(1);
}
const db = new DatabaseSync(file, { readOnly: true });

function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function agentId(ref) {
  if (!ref) return null;
  const name = ref.replace(/^@/, "");
  const exactRows = db.prepare("SELECT id, title FROM agents WHERE name = ? ORDER BY ended_at IS NULL DESC, created_at DESC LIMIT 5").all(name);
  if (exactRows.length) {
    if (exactRows.length > 1 && !json) {
      const others = exactRows.slice(1).map((r) => r.id.slice(0, 8)).join(", ");
      console.error(`teamwork: note: ${exactRows.length} agents share @${name}; showing ${exactRows[0].id.slice(0, 8)} (pass UUID prefix for others: ${others})`);
    }
    return exactRows[0].id;
  }
  const row = db.prepare("SELECT id FROM agents WHERE id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1").get(`${escapeLike(name)}%`);
  if (!row) {
    console.error(`teamwork: no agent ${ref}`);
    process.exit(1);
  }
  return row.id;
}

function print(rows) {
  if (json) return console.log(JSON.stringify(rows, null, 2));
  if (!rows.length) return console.log("(none)");
  const keys = Object.keys(rows[0]);
  const cell = (value) => (value === null || value === undefined ? "" : typeof value === "number" && !Number.isInteger(value) ? value.toFixed(2) : String(value).replace(/\s+/g, " "));
  const width = keys.map((key) => Math.min(60, Math.max(key.length, ...rows.map((row) => cell(row[key]).length))));
  const line = (values) => values.map((value, i) => value.slice(0, width[i]).padEnd(width[i])).join("  ").trimEnd();
  console.log(line(keys));
  for (const row of rows) console.log(line(keys.map((key) => cell(row[key]))));
}

const limit = positiveInt(option("-n", "20"), 20);
const id = command === "turns" || command === "cache" ? agentId(target) : null;
const forAgent = id ? "AND t.agent_id = :id" : "";
const params = id ? { id, limit } : { limit };

switch (command) {
  case "turns":
    print(db.prepare(`SELECT t.id AS turn, COALESCE('@' || a.name, substr(t.agent_id, 1, 8)) AS agent, t.model, t.outcome, t.duration_ms / 1000.0 AS secs,
        t.input_tokens AS input, t.cached_tokens AS cached, t.cache_ratio AS cache, t.output_tokens AS output, t.context_used AS ctx,
        t.tool_calls AS tools, t.tool_failures AS tool_fail, t.shell_failures AS shell_fail, t.reported_via_tool AS sent_msg, t.started_by_system1 AS s1
      FROM turns t LEFT JOIN agents a ON a.id = t.agent_id WHERE 1 = 1 ${forAgent} ORDER BY t.id DESC LIMIT :limit`).all(params));
    break;
  case "cache": {
    const rows = db.prepare(`SELECT t.id AS turn, t.agent_id, COALESCE('@' || a.name, substr(t.agent_id, 1, 8)) AS agent, t.model, t.input_tokens AS input,
        t.cache_ratio AS cache, t.context_used AS ctx, t.prompt_chars, t.usage_reset, t.started_by_system1 AS s1,
        (SELECT COUNT(*) FROM injections i WHERE i.agent_id = t.agent_id AND i.after_turn IS NOT NULL AND i.after_turn < t.id
           AND i.after_turn >= COALESCE((SELECT MAX(p.id) FROM turns p WHERE p.agent_id = t.agent_id AND p.id < t.id), 0)) AS injected
      FROM turns t LEFT JOIN agents a ON a.id = t.agent_id WHERE t.cache_ratio IS NOT NULL ${forAgent} ORDER BY t.id DESC LIMIT :limit`).all(params).reverse();
    const last = new Map();
    for (const row of rows) {
      const before = last.get(row.agent_id);
      const hints = [];
      if (before && before.cache - row.cache >= 0.3 && row.input >= 2000) {
        if (before.model !== row.model) hints.push("model changed");
        if (row.usage_reset) hints.push("usage reset");
        if (before.ctx && row.ctx < before.ctx * 0.6) hints.push("context shrank (compaction?)");
        if (row.injected) hints.push("plugin injected a message");
        if (row.prompt_chars > 4000) hints.push(`long prompt (${row.prompt_chars} chars)`);
        row.drop = `-${Math.round((before.cache - row.cache) * 100)}pt ${hints.join(", ") || "cause unknown"}`;
      }
      last.set(row.agent_id, row);
      delete row.agent_id;
      delete row.usage_reset;
      delete row.injected;
    }
    print(rows);
    break;
  }
  case "tools": {
    const since = new Date(Date.now() - positiveInt(option("--days", "7"), 7) * 86_400_000).toISOString();
    print(db.prepare(`SELECT c.name, c.kind, COUNT(*) AS calls, SUM(c.failed) AS failed, ROUND(100.0 * SUM(c.failed) / COUNT(*), 1) AS fail_pct,
        (SELECT e.error FROM tool_calls e WHERE e.name = c.name AND e.failed = 1 AND e.error IS NOT NULL ORDER BY e.turn DESC LIMIT 1) AS last_error
      FROM tool_calls c JOIN turns t ON t.id = c.turn WHERE t.ended_at >= ? GROUP BY c.name, c.kind ORDER BY failed DESC, calls DESC`).all(since));
    break;
  }
  case "tasks":
    print(db.prepare(`SELECT COALESCE('@' || p.name, substr(t.parent_id, 1, 8)) AS parent, COALESCE('@' || a.name, substr(t.agent_id, 1, 8)) AS agent, t.role, t.status, t.turns,
        substr(t.brief, 1, 70) AS brief, substr(t.result, 1, 70) AS result, t.updated_at
      FROM tasks t LEFT JOIN agents a ON a.id = t.agent_id LEFT JOIN agents p ON p.id = t.parent_id ORDER BY t.updated_at DESC LIMIT ?`).all(limit));
    break;
  case "findings":
    print(db.prepare(`SELECT f.turn, COALESCE('@' || a.name, substr(f.agent_id, 1, 8)) AS agent, f.round, f.check_id AS "check", f.file, f.evidence, f.action, f.at
      FROM findings f LEFT JOIN agents a ON a.id = f.agent_id ORDER BY f.id DESC LIMIT ?`).all(limit));
    break;
  case "sql":
    if (!target) {
      console.error('teamwork sql "<SELECT ...>"');
      process.exit(1);
    }
    print(db.prepare(target).all());
    break;
  default:
    console.error(`teamwork: unknown command ${command}\n\n${HELP}`);
    process.exit(1);
}
