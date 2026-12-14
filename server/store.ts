import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Finding } from "./system1";
import type { ToolCall } from "./turn";
import { failed } from "./turn";
import type { UsageDelta, UsageReading } from "./usage";
import { cacheRatio } from "./usage";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT,
  role TEXT,
  title TEXT,
  provider TEXT,
  model TEXT,
  parent_id TEXT,
  cwd TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  last_usage TEXT,
  system1_rounds INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agents_name ON agents(name);
-- Every alias ever handed out. Aliases are never reused, so a name in a log always means one agent.
CREATE TABLE IF NOT EXISTS aliases (
  name TEXT PRIMARY KEY,
  agent_id TEXT,
  claimed_at TEXT NOT NULL
);
INSERT OR IGNORE INTO aliases(name, agent_id, claimed_at) SELECT name, id, created_at FROM agents WHERE name IS NOT NULL;
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  turn_id TEXT,
  started_at TEXT,
  ended_at TEXT NOT NULL,
  duration_ms INTEGER,
  outcome TEXT NOT NULL,
  error TEXT,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  cache_ratio REAL,
  context_used INTEGER,
  context_max INTEGER,
  usage_reset INTEGER NOT NULL DEFAULT 0,
  usage_kind TEXT,
  prompt_chars INTEGER NOT NULL DEFAULT 0,
  prompt_count INTEGER NOT NULL DEFAULT 0,
  started_by_system1 INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_failures INTEGER NOT NULL DEFAULT 0,
  shell_commands INTEGER NOT NULL DEFAULT 0,
  shell_failures INTEGER NOT NULL DEFAULT 0,
  reported_via_tool INTEGER NOT NULL DEFAULT 0,
  final_chars INTEGER NOT NULL DEFAULT 0,
  final_message TEXT
);
CREATE INDEX IF NOT EXISTS turns_agent ON turns(agent_id, id);
CREATE TABLE IF NOT EXISTS tool_calls (
  turn INTEGER NOT NULL REFERENCES turns(id),
  agent_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  failed INTEGER NOT NULL,
  error TEXT,
  command TEXT,
  exit_code INTEGER,
  file_path TEXT
);
CREATE INDEX IF NOT EXISTS tool_calls_turn ON tool_calls(turn);
CREATE TABLE IF NOT EXISTS injections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  at TEXT NOT NULL,
  source TEXT NOT NULL,
  chars INTEGER NOT NULL,
  after_turn INTEGER
);
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  round INTEGER NOT NULL,
  check_id TEXT NOT NULL,
  file TEXT,
  evidence TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL
);
-- One row per agent created by another agent: who gave it, what it was asked, how it ended.
CREATE TABLE IF NOT EXISTS tasks (
  agent_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  role TEXT,
  brief TEXT,
  full_prompt TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  result TEXT
);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id, created_at);
-- Files each agent changed, keyed by repository identity (shared across its worktrees).
CREATE TABLE IF NOT EXISTS changes (
  agent_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  turn INTEGER NOT NULL,
  at TEXT NOT NULL,
  authored_at TEXT,
  PRIMARY KEY (agent_id, repo, path)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS events_kind_detail ON events(kind, detail);
CREATE TABLE IF NOT EXISTS permissions (
  agent_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  kind TEXT,
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT,
  PRIMARY KEY (agent_id, request_id)
);
`;

export interface AgentRow {
  id: string;
  name: string | null;
  role: string | null;
  parent_id: string | null;
  last_usage: string | null;
  system1_rounds: number;
}

export interface TurnRecord {
  agentId: string;
  turnId: string | null;
  startedAt: string | null;
  endedAt: string;
  outcome: string;
  error: string | null;
  provider: string | null;
  model: string | null;
  usage: UsageDelta | null;
  promptChars: number;
  promptCount: number;
  startedBySystem1: boolean;
  tools: ToolCall[];
  reportedViaTool: boolean;
  finalMessage: string;
}

const FINAL_MESSAGE_KEEP = 4000;

export class Store {
  readonly db: DatabaseSync;

  constructor(dir: string, file = "teamwork.db") {
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, file));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;");
    this.db.exec(SCHEMA);
    this.addMissingColumns("tasks", { full_prompt: "TEXT" });
    this.addMissingColumns("turns", { usage_kind: "TEXT" });
    // Older Git-derived rows do not establish which process wrote the file.
    this.addMissingColumns("changes", { authored_at: "TEXT" });
  }

  /** `CREATE TABLE IF NOT EXISTS` leaves an older table as it was; new nullable columns are added here. */
  private addMissingColumns(table: string, columns: Record<string, string>): void {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name));
    for (const [name, type] of Object.entries(columns)) if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Drops per-call detail older than `days`: tool calls, changed files and side events. Turn rows
   * (tokens, cache, time, tool and failure counts) stay, since they are what long-run comparisons
   * read. One-time keys (`once` events) stay too. Returns the rows removed.
   */
  prune(days: number, now = Date.now()): number {
    const cutoff = new Date(now - days * 86_400_000).toISOString();
    let removed = 0;
    removed += Number(this.db.prepare("DELETE FROM tool_calls WHERE turn IN (SELECT id FROM turns WHERE ended_at < ?)").run(cutoff).changes);
    removed += Number(this.db.prepare("DELETE FROM changes WHERE at < ?").run(cutoff).changes);
    removed += Number(this.db.prepare("DELETE FROM events WHERE at < ? AND kind <> 'once'").run(cutoff).changes);
    // Left by an isolation experiment that was removed; nothing reads it.
    this.db.exec("DROP TABLE IF EXISTS claims");
    if (removed > 10_000) this.db.exec("VACUUM");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return removed;
  }

  /** Reserves an alias for good. False when any agent, live or ended, has ever held it. */
  claimAlias(name: string): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO aliases(name, claimed_at) VALUES (?, ?)").run(name, new Date().toISOString()).changes) === 1;
  }

  /** Active (non-archived) aliases in `cwd` matching `base` or `base-<n>` (case-insensitive path match). */
  activeSeriesInCwd(cwd: string, base: string): Set<string> {
    const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const rows = this.db
      .prepare("SELECT name, cwd FROM agents WHERE ended_at IS NULL AND cwd IS NOT NULL AND (name = ? OR name LIKE ?)")
      .all(base, `${base}-%`) as { name: string; cwd: string }[];
    const taken = new Set<string>();
    for (const row of rows) {
      if (row.cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === norm) taken.add(row.name);
    }
    return taken;
  }

  upsertAgent(agent: { id: string; name: string | null; role: string | null; title: string | null; provider: string | null; parentId: string | null; cwd: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO agents(id, name, role, title, provider, parent_id, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = COALESCE(excluded.name, agents.name), role = COALESCE(excluded.role, agents.role),
           title = COALESCE(excluded.title, agents.title), provider = COALESCE(excluded.provider, agents.provider),
           parent_id = COALESCE(excluded.parent_id, agents.parent_id), cwd = COALESCE(excluded.cwd, agents.cwd), ended_at = NULL`,
      )
      .run(agent.id, agent.name, agent.role, agent.title, agent.provider, agent.parentId, agent.cwd, new Date().toISOString());
    if (agent.name) this.db.prepare("UPDATE aliases SET agent_id = ? WHERE name = ? AND agent_id IS NULL").run(agent.id, agent.name);
  }

  agent(id: string): AgentRow | null {
    return (this.db.prepare("SELECT id, name, role, parent_id, last_usage, system1_rounds FROM agents WHERE id = ?").get(id) as AgentRow | undefined) ?? null;
  }

  endAgent(id: string): void {
    this.db.prepare("UPDATE agents SET ended_at = ? WHERE id = ? AND ended_at IS NULL").run(new Date().toISOString(), id);
  }

  setLastUsage(id: string, reading: UsageReading, model: string | null): void {
    this.db.prepare("UPDATE agents SET last_usage = ?, model = COALESCE(?, model) WHERE id = ?").run(JSON.stringify(reading), model, id);
  }

  setSystem1Rounds(id: string, rounds: number): void {
    this.db.prepare("UPDATE agents SET system1_rounds = ? WHERE id = ?").run(rounds, id);
  }

  recordTurn(turn: TurnRecord): number {
    if (this.hasTurn(turn.agentId, turn.turnId)) return Number(this.db.prepare("SELECT id FROM turns WHERE agent_id = ? AND turn_id = ?").get(turn.agentId, turn.turnId)!.id);
    const usage = turn.usage;
    const shell = turn.tools.filter((tool) => tool.kind === "shell");
    const durationMs = turn.startedAt ? Date.parse(turn.endedAt) - Date.parse(turn.startedAt) : null;
    this.db.exec("BEGIN");
    try {
      const result = this.db
        .prepare(
          `INSERT INTO turns(agent_id, turn_id, started_at, ended_at, duration_ms, outcome, error, provider, model,
             input_tokens, cached_tokens, output_tokens, cost_usd, cache_ratio, context_used, context_max, usage_reset, usage_kind,
             prompt_chars, prompt_count, started_by_system1, tool_calls, tool_failures, shell_commands, shell_failures,
             reported_via_tool, final_chars, final_message)
           VALUES (${Array(28).fill("?").join(", ")})`,
        )
        .run(
          turn.agentId, turn.turnId, turn.startedAt, turn.endedAt, Number.isFinite(durationMs) ? durationMs : null, turn.outcome, turn.error,
          turn.provider, turn.model,
          usage?.input ?? null, usage?.cached ?? null, usage?.output ?? null, usage?.costUsd ?? null,
          usage ? cacheRatio(usage, turn.provider) : null, usage?.contextUsed ?? null, usage?.contextMax ?? null, usage?.reset ? 1 : 0, usage?.kind ?? null,
          turn.promptChars, turn.promptCount, turn.startedBySystem1 ? 1 : 0,
          turn.tools.length, turn.tools.filter(failed).length, shell.length, shell.filter(failed).length,
          turn.reportedViaTool ? 1 : 0, turn.finalMessage.length, turn.finalMessage.slice(0, FINAL_MESSAGE_KEEP),
        );
      const id = Number(result.lastInsertRowid);
      const insert = this.db.prepare(
        "INSERT INTO tool_calls(turn, agent_id, call_id, name, kind, status, failed, error, command, exit_code, file_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const tool of turn.tools) {
        insert.run(id, turn.agentId, tool.callId, tool.name, tool.kind, tool.status, failed(tool) ? 1 : 0, tool.error?.slice(0, 1000) ?? null, tool.command?.slice(0, 2000) ?? null, tool.exitCode, tool.filePath);
      }
      this.db.exec("COMMIT");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordInjection(agentId: string, source: string, chars: number, afterTurn: number | null): void {
    this.db.prepare("INSERT INTO injections(agent_id, at, source, chars, after_turn) VALUES (?, ?, ?, ?, ?)").run(agentId, new Date().toISOString(), source, chars, afterTurn);
  }

  /** The findings of the last follow-up System 1 sent this agent. */
  lastSentFindings(agentId: string): Finding[] {
    const last = this.db.prepare("SELECT turn FROM findings WHERE agent_id = ? AND action = 'sent' ORDER BY id DESC LIMIT 1").get(agentId) as { turn: number } | undefined;
    if (!last) return [];
    return (this.db.prepare("SELECT check_id, file, evidence FROM findings WHERE agent_id = ? AND action = 'sent' AND turn = ? ORDER BY id").all(agentId, last.turn) as { check_id: string; file: string | null; evidence: string }[])
      .map((row) => ({ check: row.check_id, file: row.file, evidence: row.evidence }));
  }

  openTask(agentId: string, parentId: string, role: string | null): void {
    const now = new Date().toISOString();
    this.db.prepare("INSERT OR IGNORE INTO tasks(agent_id, parent_id, role, status, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)").run(agentId, parentId, role, now, now);
  }

  /** Records a finished turn of a task: the first prompt becomes its brief, the last reply its result. */
  taskTurnEnded(agentId: string, firstPrompt: string | null, status: "done" | "failed" | "canceled", result: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET brief = COALESCE(brief, ?), full_prompt = COALESCE(full_prompt, CASE WHEN brief IS NULL THEN ? END), status = ?, result = ?, turns = turns + 1, updated_at = ? WHERE agent_id = ?`,
      )
      .run(firstPrompt?.slice(0, 4000) ?? null, firstPrompt, status, result.slice(0, 4000), new Date().toISOString(), agentId);
  }

  taskTurnStarted(agentId: string): void {
    this.db.prepare("UPDATE tasks SET status = 'running', updated_at = ? WHERE agent_id = ?").run(new Date().toISOString(), agentId);
  }

  endTask(agentId: string): void {
    this.db.prepare("UPDATE tasks SET status = CASE WHEN status = 'running' THEN 'abandoned' ELSE status END, updated_at = ? WHERE agent_id = ?").run(new Date().toISOString(), agentId);
  }

  /** True the first time a key is claimed, false ever after. */
  claimOnce(key: string): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO events(agent_id, at, kind, detail) SELECT NULL, ?, 'once', ? WHERE NOT EXISTS (SELECT 1 FROM events WHERE kind = 'once' AND detail = ?)").run(new Date().toISOString(), key, key).changes > 0;
  }

  setTaskStatus(agentId: string, status: string, result: string): void {
    this.db.prepare("UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE agent_id = ?").run(status, result.slice(0, 4000), new Date().toISOString(), agentId);
  }

  taskPrompt(agentId: string): string | null {
    return (this.db.prepare("SELECT COALESCE(full_prompt, brief) AS prompt FROM tasks WHERE agent_id = ?").get(agentId) as { prompt: string | null } | undefined)?.prompt ?? null;
  }

  hasTurn(agentId: string, turnId: string | null): boolean {
    return turnId !== null && Boolean(this.db.prepare("SELECT 1 FROM turns WHERE agent_id = ? AND turn_id = ?").get(agentId, turnId));
  }

  recordChanges(agentId: string, repo: string, paths: string[], turn: number, authoredPaths: readonly string[]): void {
    const upsert = this.db.prepare("INSERT INTO changes(agent_id, repo, path, turn, at, authored_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(agent_id, repo, path) DO UPDATE SET turn = excluded.turn, at = excluded.at, authored_at = COALESCE(excluded.authored_at, changes.authored_at)");
    const at = new Date().toISOString();
    const authored = new Set(authoredPaths);
    for (const path of paths) upsert.run(agentId, repo, path, turn, at, authored.has(path) ? at : null);
  }

  /** Paths backed by this agent's successful file tools, rather than shared Git state. */
  authoredPaths(agentId: string, repo: string, sinceMs = 24 * 3_600_000): string[] {
    const since = new Date(Date.now() - sinceMs).toISOString();
    return (this.db.prepare("SELECT path FROM changes WHERE agent_id = ? AND repo = ? AND authored_at >= ? ORDER BY path").all(agentId, repo, since) as { path: string }[]).map(row => row.path);
  }

  /** Live siblings of `agentId` (same parent) whose changes overlapped in time with `agentId`, excluding finished sequential Waves. */
  siblingChanges(agentId: string, parentId: string, repo: string, sinceMs = 24 * 3_600_000): { id: string; name: string | null; paths: string[] }[] {
    const since = new Date(Date.now() - sinceMs).toISOString();
    const self = this.db.prepare("SELECT created_at FROM agents WHERE id = ?").get(agentId) as { created_at: string } | undefined;
    const selfCreated = self?.created_at ?? null;
    const rows = this.db.prepare(
      `SELECT a.id, a.name, c.path
       FROM agents a
       JOIN changes c ON c.agent_id = a.id
       LEFT JOIN tasks tk ON tk.agent_id = a.id
       WHERE a.parent_id = ? AND a.id <> ? AND a.ended_at IS NULL AND c.repo = ? AND c.authored_at >= ?
         AND (tk.status = 'running' OR ? IS NULL OR c.authored_at >= ?)
       ORDER BY a.id, c.path`,
    ).all(parentId, agentId, repo, since, selfCreated, selfCreated) as { id: string; name: string | null; path: string }[];
    const byAgent = new Map<string, { id: string; name: string | null; paths: string[] }>();
    for (const row of rows) {
      const entry = byAgent.get(row.id) ?? { id: row.id, name: row.name, paths: [] };
      entry.paths.push(row.path);
      byAgent.set(row.id, entry);
    }
    return [...byAgent.values()];
  }

  recordEvent(agentId: string | null, kind: string, detail: string | null): void {
    this.db.prepare("INSERT INTO events(agent_id, at, kind, detail) VALUES (?, ?, ?, ?)").run(agentId, new Date().toISOString(), kind, detail);
  }

  recordFindings(agentId: string, turn: number, round: number, findings: Finding[], action: string): void {
    const insert = this.db.prepare("INSERT INTO findings(agent_id, turn, round, check_id, file, evidence, action, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const at = new Date().toISOString();
    for (const finding of findings) insert.run(agentId, turn, round, finding.check, finding.file, finding.evidence, action, at);
  }

  permissionRequested(agentId: string, requestId: string, kind: string | null): void {
    this.db.prepare("INSERT OR IGNORE INTO permissions(agent_id, request_id, kind, requested_at) VALUES (?, ?, ?, ?)").run(agentId, requestId, kind, new Date().toISOString());
  }

  permissionResolved(agentId: string, requestId: string, resolution: string): void {
    this.db.prepare("UPDATE permissions SET resolved_at = ?, resolution = ? WHERE agent_id = ? AND request_id = ?").run(new Date().toISOString(), resolution, agentId, requestId);
  }
}
