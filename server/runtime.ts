import { createHash } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import { normalizePath, overlap, relativePath, repoIdentity, repoRoot, turnFindings, XRAY_FILE } from "./structure.mjs";
import { providerExcluded, type TeamworkConfig } from "./config";
import { assignAlias, assignSeriesAlias, ORCHESTRATOR_ALIAS, requestedAliasFromTitle, taggedTitle } from "./names";
import type { Store } from "./store";
import { followUp, parallelNotice, parallelNotices, revisionNotice, runChecks, startedBySystem1, type Finding } from "./system1";
import { summarizeTurn, type TimelineEntry } from "./turn";
import { completedTurn, type TimelineReader } from "./timeline";
import { usageDelta, type UsageReading } from "./usage";

export interface AgentSendOptions {
  activeTurnBehavior?: "interrupt" | "steer" | "queue";
}

/** The slice of Paseo's client API this plugin uses, so tests can stand in for the daemon. */
export interface AgentApi {
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: { provider?: string | null; model?: string | null; lastUsage?: UsageReading | null; runtimeInfo?: { model?: string | null } | null } } | null>;
      timeline: TimelineReader;
      send(text: string, options?: AgentSendOptions): Promise<void>;
    };
  };
}

export interface HookAgent {
  id: string;
  parentAgentId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  metadata: Record<string, unknown>;
}

interface RepoChanges {
  root: string;
  repo: string;
  /** Repository-relative path → lines this turn added to it. */
  changed: Map<string, string[]>;
}

/** Formats an xray error with both message and trimmed stderr, bounded to 500 chars. */
function formatXrayError(error: unknown): string {
  const err = error as { message?: unknown; stderr?: unknown } | null | undefined;
  const message = String(err?.message ?? error).trim();
  const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
  if (!stderr) return message.slice(0, 500);
  if (!message) return stderr.slice(0, 500);
  const sep = " | stderr: ";
  const head = message.slice(0, 240);
  return `${head}${sep}${stderr.slice(0, 500 - head.length - sep.length)}`;
}

/** The xray-backed helpers, injectable so tests need neither Git nor xray. */
export interface Structure {
  repoRoot: typeof repoRoot;
  repoIdentity: typeof repoIdentity;
  turnFindings: typeof turnFindings;
  overlap: typeof overlap;
}

export type TurnOutcome = { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };

interface CreateRequest {
  config: { title?: string | null; internal?: boolean; cwd?: string | null };
  metadata?: Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function teamworkMeta(metadata: Record<string, unknown> | undefined): { name: string | null; role: string | null; system1: string | null } {
  const block = metadata?.teamwork;
  const nested = block && typeof block === "object" && !Array.isArray(block) ? (block as Record<string, unknown>) : {};
  return {
    name: text(nested.name) ?? text(metadata?.["teamwork.name"]),
    role: text(nested.role) ?? text(metadata?.["teamwork.role"]),
    system1: text(nested.system1) ?? text(metadata?.["teamwork.system1"]),
  };
}

export class Teamwork {
  private readonly started = new Map<string, { turnId: string | null; at: string }>();
  private readonly ending = new Map<string, Promise<void>>();
  /** Brief per-cwd reservations between `agent.create.before` and `agent.create.after` for workspace-scoped leads like `Daishinkan`. */
  private readonly pendingLeadClaims = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly config: TeamworkConfig,
    private readonly structure: Structure = { repoRoot, repoIdentity, turnFindings, overlap },
  ) {}

  private claimWorkspaceLead(cwd: string, base: string): string {
    const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const now = Date.now();
    for (const [k, exp] of this.pendingLeadClaims) if (exp <= now) this.pendingLeadClaims.delete(k);
    const active = this.store.activeSeriesInCwd(cwd, base);
    const claim = (candidate: string) => {
      const key = `${norm}\u0000${candidate}`;
      if (active.has(candidate) || this.pendingLeadClaims.has(key)) return false;
      this.pendingLeadClaims.set(key, now + 30_000);
      return true;
    };
    return assignSeriesAlias(claim, base);
  }

  /** Assigns a display-only Dragon Ball alias in the title before Paseo creates the agent (`Zeno` for Wave Orchestrator, per-workspace `Daishinkan` for sub-leads). */
  beforeCreate<R extends CreateRequest>(request: R): R | void {
    if (!this.config.names || request.config.internal) return;
    const meta = teamworkMeta(request.metadata);
    const isWave = request.metadata?.["teamwork.mode"] === "wave";
    const claim = (alias: string) => this.store.claimAlias(alias);
    const titleAlias = requestedAliasFromTitle(request.config.title);
    const cwd = typeof request.config.cwd === "string" && request.config.cwd.trim() ? request.config.cwd.trim() : null;
    // Every Wave Orchestrator tab is `Zeno`; every workspace starts with one clean `Daishinkan` (only numbering if 2+ run concurrently in the same workspace).
    const name = isWave && !meta.name
      ? ORCHESTRATOR_ALIAS
      : !meta.name && titleAlias === "daishinkan"
        ? cwd
          ? this.claimWorkspaceLead(cwd, "daishinkan")
          : assignSeriesAlias(claim, "daishinkan")
        : assignAlias(claim, meta.name ?? (titleAlias && titleAlias !== ORCHESTRATOR_ALIAS ? titleAlias : null));
    const metadata = {
      ...(request.metadata ?? {}),
      teamwork: {
        ...(typeof request.metadata?.teamwork === "object" ? (request.metadata.teamwork as object) : {}),
        name,
        ...(meta.role ? { role: meta.role } : {}),
      },
    };
    return { ...request, config: { ...request.config, title: taggedTitle(name, meta.role, request.config.title) }, metadata } as R;
  }

  created(agent: HookAgent): void {
    const meta = teamworkMeta(agent.metadata);
    this.store.upsertAgent({ id: agent.id, name: meta.name, role: meta.role, title: agent.title, provider: agent.provider, parentId: agent.parentAgentId, cwd: agent.cwd });
    if (agent.parentAgentId) this.store.openTask(agent.id, agent.parentAgentId, meta.role);
  }

  closed(agentId: string): void {
    this.started.delete(agentId);
  }

  ended(agentId: string): void {
    this.started.delete(agentId);
    this.store.endAgent(agentId);
    this.store.endTask(agentId);
  }

  turnStarted(agentId: string, turnId: string | null): void {
    this.started.set(agentId, { turnId, at: new Date().toISOString() });
    if (!this.store.hasTurn(agentId, turnId)) this.store.taskTurnStarted(agentId);
  }

  /** Serialized per agent so duplicate or overlapping terminal callbacks cannot race. */
  async turnEnded(api: AgentApi, agent: HookAgent, turnId: string | null, outcome: TurnOutcome): Promise<void> {
    const previous = this.ending.get(agent.id);
    const pending = (async () => {
      await previous;
      if (this.store.hasTurn(agent.id, turnId)) return;
      await this.finishTurn(api, agent, turnId, outcome);
    })();
    this.ending.set(agent.id, pending);
    try { await pending; }
    finally { if (this.ending.get(agent.id) === pending) this.ending.delete(agent.id); }
  }

  private async finishTurn(api: AgentApi, agent: HookAgent, turnId: string | null, outcome: TurnOutcome): Promise<void> {
    const endedAt = new Date().toISOString();
    const start = this.started.get(agent.id);
    this.started.delete(agent.id);
    if (!this.store.agent(agent.id)) this.created(agent);
    const ref = api.agents.ref(agent.id);
    const [refreshed, page] = await Promise.all([
      ref.refresh().catch(() => null),
      completedTurn(ref.timeline, turnId).catch((error) => { this.store.recordEvent(agent.id, "timeline-error", String(error)); return { entries: [] }; }),
    ]);
    const summary = summarizeTurn((page.entries ?? []) as TimelineEntry[], turnId, agent.parentAgentId);
    const row = this.store.agent(agent.id);
    const reading = refreshed?.agent.lastUsage ?? null;
    let previous: UsageReading | null = null;
    try {
      previous = row?.last_usage ? (JSON.parse(row.last_usage) as UsageReading) : null;
    } catch {
      previous = null;
    }
    const model = refreshed?.agent.runtimeInfo?.model ?? refreshed?.agent.model ?? null;
    const startedAt = start && (!turnId || start.turnId === turnId || !start.turnId) ? start.at : summary.startedAt;
    const turnRow = this.store.recordTurn({
      agentId: agent.id,
      turnId,
      startedAt,
      endedAt,
      outcome: outcome.kind,
      error: outcome.kind === "failed" ? outcome.error.message : outcome.kind === "canceled" ? outcome.reason : null,
      provider: refreshed?.agent.provider ?? agent.provider,
      model,
      usage: reading ? usageDelta(previous, reading) : null,
      promptChars: summary.userMessages.reduce((sum, message) => sum + message.length, 0),
      promptCount: summary.userMessages.length,
      startedBySystem1: startedBySystem1(summary),
      tools: summary.tools,
      reportedViaTool: summary.reportedViaTool,
      finalMessage: summary.finalMessage,
    });
    if (reading) this.store.setLastUsage(agent.id, reading, model);
    if (agent.parentAgentId) {
      this.store.openTask(agent.id, agent.parentAgentId, teamworkMeta(agent.metadata).role);
      const status = outcome.kind === "completed" ? "done" : outcome.kind === "failed" ? "failed" : "canceled";
      this.store.taskTurnEnded(agent.id, summary.userMessages[0] ?? null, status, summary.finalMessage);
    }
    if (outcome.kind !== "completed") return;
    const repos = await this.authoredChanges(agent, summary, turnRow);
    const sent = await this.system1(ref, agent, summary, turnRow, row?.system1_rounds ?? 0, repos);
    if (sent) this.store.setTaskStatus(agent.id, "running", summary.finalMessage);
    else if (startedBySystem1(summary)) await this.forwardRevision(api, agent, summary, turnRow);
    for (const repo of repos) await this.parallelCheck(api, agent, repo);
  }

  /**
   * Authored file changes from this turn's completed edit/write tool receipts, grouped by Git repo.
   * Resolves nested repositories via each edited file's directory when `agent.cwd` is a multi-repo parent folder.
   */
  private async authoredChanges(agent: HookAgent, summary: ReturnType<typeof summarizeTurn>, turnRow: number): Promise<RepoChanges[]> {
    const edits = summary.tools.filter((tool) => (tool.kind === "edit" || tool.kind === "write") && tool.status === "completed" && tool.filePath);
    if (!edits.length) return [];
    const lookup = new Map<string, Promise<{ root: string; repo: string } | null>>();
    const resolveRepo = (dir: string) => {
      let pending = lookup.get(dir);
      if (!pending) {
        pending = Promise.all([this.structure.repoRoot(dir), this.structure.repoIdentity(dir)])
          .then(([root, repo]) => (root && repo ? { root, repo } : null));
        lookup.set(dir, pending);
      }
      return pending;
    };
    try {
      const cwdRepo = await resolveRepo(agent.cwd);
      const byRepo = new Map<string, RepoChanges>();
      for (const tool of edits) {
        const file = normalizePath(tool.filePath!);
        const abs = isAbsolute(file) ? file : resolve(agent.cwd, file);
        let target = cwdRepo && relativePath(cwdRepo.root, abs) ? cwdRepo : null;
        if (!target) target = await resolveRepo(dirname(abs));
        if (!target) continue;
        const path = relativePath(target.root, abs);
        if (!path) continue;
        const entry = byRepo.get(target.repo) ?? { root: target.root, repo: target.repo, changed: new Map<string, string[]>() };
        entry.changed.set(path, [...(entry.changed.get(path) ?? []), ...tool.addedLines]);
        byRepo.set(target.repo, entry);
      }
      const repos = [...byRepo.values()];
      for (const repo of repos) {
        const paths = [...repo.changed.keys()];
        this.store.recordChanges(agent.id, repo.repo, paths, turnRow, paths);
      }
      return repos;
    } catch (error) {
      this.store.recordEvent(agent.id, "repo-error", String((error as Error)?.message ?? error).slice(0, 500));
      return [];
    }
  }

  /**
   * Notifies the parent once when two live siblings edit files that depend on each other via xray.
   */
  private async parallelCheck(api: AgentApi, agent: HookAgent, repo: RepoChanges): Promise<void> {
    const parentId = agent.parentAgentId;
    const settings = this.config.system1.xray;
    if (!parentId || !settings.enabled || !this.system1Applies(agent)) return;
    const siblings = this.store.siblingChanges(agent.id, parentId, repo.repo);
    if (!siblings.length) return;
    const me = this.store.authoredPaths(agent.id, repo.repo);
    if (!me.length) return;
    const label = (alias: string | null, id: string) => (alias ? `@${alias}` : `agent ${id.slice(0, 8)}`);
    const myName = label(teamworkMeta(agent.metadata).name, agent.id);
    try {
      const conflicts = await this.structure.overlap(repo.root, [me, ...siblings.map((sibling) => sibling.paths)], {
        labels: [myName, ...siblings.map((sibling) => label(sibling.name, sibling.id))],
        bin: settings.bin,
        timeoutMs: settings.timeoutMs,
      });
      const fresh: Array<{ sibling: string; reasons: string[] }> = [];
      for (const conflict of conflicts.filter((item) => item.groups[0] === 1)) {
        const sibling = siblings[conflict.groups[1]! - 2]!;
        const pairKey = `${repo.repo}|${[agent.id, sibling.id].sort().join("|")}`;
        const digest = createHash("sha256").update(pairKey).digest("hex").slice(0, 16);
        if (!this.store.claimOnce(`overlap:${digest}`)) continue;
        fresh.push({ sibling: label(sibling.name, sibling.id), reasons: conflict.reasons });
      }
      if (fresh.length) {
        const message = fresh.length === 1
          ? parallelNotice(myName, fresh[0]!.sibling, fresh[0]!.reasons)
          : parallelNotices(myName, fresh);
        // Queue one batched notice behind any active parent turn so overlap warnings never spam or interrupt live orchestration.
        await api.agents.ref(parentId).send(message, { activeTurnBehavior: "queue" });
        this.store.recordInjection(parentId, "parallel-overlap", message.length, null);
      }
    } catch (error) {
      this.store.recordEvent(agent.id, "xray-error", formatXrayError(error));
    }
  }

  /** Forwards a System 1 revision answer to the parent once unless Paseo said it is still watching. */
  private async forwardRevision(api: AgentApi, agent: HookAgent, summary: ReturnType<typeof summarizeTurn>, turnRow: number): Promise<void> {
    const parentId = agent.parentAgentId;
    if (!parentId || summary.reportedViaTool || !summary.finalMessage) return;
    const parent = api.agents.ref(parentId);
    const page = await parent.timeline.refetch({ direction: "tail", limit: 40, wholeTurns: false, projection: "canonical" }).catch(() => ({ entries: [] }));
    const followed = ((page.entries ?? []) as TimelineEntry[]).some((entry) => {
      const text = JSON.stringify(entry.item ?? {});
      return text.includes(agent.id) && /notified again/i.test(text);
    });
    if (followed) return;
    const name = teamworkMeta(agent.metadata).name;
    const message = revisionNotice(name ? `@${name}` : "Your agent", agent.id, this.store.lastSentFindings(agent.id), summary.finalMessage);
    await parent.send(message, { activeTurnBehavior: "queue" });
    this.store.recordInjection(parentId, "system1-forward", message.length, null);
    this.store.recordFindings(agent.id, turnRow, 0, [{ check: "revision-forwarded", file: null, evidence: `to ${parentId}` }], "forwarded");
  }

  private system1Applies(agent: HookAgent): boolean {
    if (providerExcluded(agent.provider, this.config.system1.excludeProviders)) return false;
    const choice = teamworkMeta(agent.metadata).system1?.toLowerCase();
    if (choice === "off") return false;
    if (choice === "on") return true;
    return this.config.system1.enabled && (this.config.system1.scope === "all" || agent.parentAgentId !== null);
  }

  /** Post-turn anti-pattern & structural checks; sends at most `maxRounds` follow-ups. */
  private async system1(ref: ReturnType<AgentApi["agents"]["ref"]>, agent: HookAgent, summary: ReturnType<typeof summarizeTurn>, turnRow: number, storedRounds: number, repos: RepoChanges[]): Promise<boolean> {
    if (!this.system1Applies(agent)) return false;
    const rounds = startedBySystem1(summary) ? storedRounds : 0;
    const alias = teamworkMeta(agent.metadata).name?.toLowerCase() ?? "";
    const skipUnverifiedClaim = /^daishinkan(?:-\d+)?$/.test(alias);
    const all = [...runChecks(summary, this.config.system1.checks, { skipUnverifiedClaim }), ...(await this.structural(agent, repos))];
    const noted = all.filter((finding) => finding.notify === false);
    const findings = all.filter((finding) => finding.notify !== false);
    if (noted.length) this.store.recordFindings(agent.id, turnRow, rounds, noted, "noted");
    if (!findings.length) {
      if (storedRounds) this.store.setSystem1Rounds(agent.id, 0);
      return false;
    }
    if (rounds >= this.config.system1.maxRounds) {
      this.store.recordFindings(agent.id, turnRow, rounds, findings, "handed-on");
      this.store.setSystem1Rounds(agent.id, 0);
      return false;
    }
    const message = followUp(findings);
    await ref.send(message, { activeTurnBehavior: "queue" });
    this.store.recordInjection(agent.id, "system1", message.length, turnRow);
    this.store.recordFindings(agent.id, turnRow, rounds + 1, findings, "sent");
    this.store.setSystem1Rounds(agent.id, rounds + 1);
    return true;
  }

  /** Structural checks via xray on files edited this turn; failures are recorded and ignored. */
  private async structural(agent: HookAgent, repos: RepoChanges[]): Promise<Finding[]> {
    const settings = this.config.system1.xray;
    if (!settings.enabled || !repos.length) return [];
    const wanted = new Set(["import-cycle", "unguarded-route", "duplicate-route", "wide-blast"].filter((id) => !this.config.system1.checks || this.config.system1.checks.includes(id)));
    if (!wanted.size) return [];
    const out: Finding[] = [];
    for (const repo of repos) {
      const changed = new Map([...repo.changed].filter(([path]) => XRAY_FILE.test(path)));
      if (!changed.size) continue;
      try {
        const found = await this.structure.turnFindings(repo.root, changed, { bin: settings.bin, timeoutMs: settings.timeoutMs, blastWarn: settings.blastWarn });
        out.push(...found.filter((finding) => wanted.has(finding.check)));
      } catch (error) {
        this.store.recordEvent(agent.id, "xray-error", formatXrayError(error));
      }
    }
    return out;
  }

  permissionRequested(agentId: string, requestId: string, kind: string | null): void {
    this.store.permissionRequested(agentId, requestId, kind);
  }

  permissionResolved(agentId: string, requestId: string, resolution: string): void {
    this.store.permissionResolved(agentId, requestId, resolution);
  }
}
