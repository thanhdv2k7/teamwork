import type { PluginServerContext } from "@getpaseo/plugin/server";
import { dataDir, loadConfig } from "./server/config";
import { DbxServer } from "./server/dbx";
import { waveOpenTransform } from "./server/profiles";
import { Teamwork, type AgentApi } from "./server/runtime";
import { Store } from "./server/store";

function logged(label: string, work: () => unknown): void {
  Promise.resolve()
    .then(work)
    .catch((error: unknown) => console.error(`[teamwork] ${label} failed:`, error));
}

export default function contribute(server: PluginServerContext) {
  const dir = dataDir();
  const store = new Store(dir);
  const config = loadConfig(dir);
  const teamwork = new Teamwork(store, config);
  const dbx = new DbxServer(config.dbx.connectionId, config.dbx.endpointFile);
  let closed = false;
  // Detail older than 30 days goes; per-turn summaries stay. At start, then daily.
  const prune = () => logged("prune", () => { if (!closed) store.prune(30); });
  prune();
  const pruneTimer = setInterval(prune, 86_400_000);
  pruneTimer.unref?.();

  const cleanups = [
    server.addHook("agent.create.before", async ({ request }) => teamwork.beforeCreate(request) ?? undefined),
    server.addHook("agent.open.before", async ({ request }) => {
      const wave = waveOpenTransform(request);
      const next = wave ?? request;
      if (!config.dbx.enabled || request.purpose === "history" || request.background
        || typeof request.provider !== "string"
        || request.provider.startsWith("slp-")
        || !["agy", "codex", "codex-proxy", "claude", "antigravity"].includes(request.provider)
        || "dbx" in (request.mcpServers ?? {})) return wave;
      try {
        const endpoint = await dbx.ensure();
        return { ...next, mcpServers: { ...(next.mcpServers ?? {}), dbx: endpoint } };
      } catch (error) {
        console.error("[teamwork] DBX MCP unavailable:", error);
        return wave;
      }
    }),
    server.addHook("agent.create.after", async ({ agent }) => logged("agent.create.after", () => teamwork.created(agent))),
    server.addHook("agent.turn.before", async ({ agent, turnId }) => teamwork.turnStarted(agent.id, turnId)),
    // Paseo does not wait on this hook; telemetry and optional System 1 run after the turn settles.
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) =>
      logged("agent.turn.after", () => teamwork.turnEnded(context.paseo as unknown as AgentApi, agent, turnId, outcome)),
    ),
    server.addHook("agent.permission.before", async ({ agent, request }) =>
      logged("agent.permission.before", () => teamwork.permissionRequested(agent.id, request.id, typeof request.kind === "string" ? request.kind : null)),
    ),
    server.addHook("agent.permission.after", async ({ agent, requestId, resolution }) =>
      logged("agent.permission.after", () => teamwork.permissionResolved(agent.id, requestId, JSON.stringify(resolution).slice(0, 200))),
    ),
    // A closed agent can be resumed, so closing only drops transient turn-start state while archiving marks it ended.
    server.addHook("agent.close.after", async ({ agent }) => logged("agent.close.after", () => teamwork.closed(agent.id))),
    server.addHook("agent.archive.after", async ({ agent }) => logged("agent.archive.after", () => teamwork.ended(agent.id))),
  ];

  return () => {
    closed = true;
    clearInterval(pruneTimer);
    dbx.stop();
    for (const cleanup of cleanups) cleanup();
    store.close();
  };
}
