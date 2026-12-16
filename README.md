# Teamwork

A lightweight Paseo 0.20+ plugin for native multi-agent **Wave Orchestration** (`Zeno` / `Daishinkan` / Dragon Ball aliases), per-turn SQLite telemetry, and optional post-turn System 1 anti-pattern & `xray` structural checks. Zero external runtime dependencies, no build step required.

## Install

Requires Paseo `>=0.20.0` (Node 22.5+ with `node:sqlite`).

```text
paseo plugin install github:thanhdv2k7/teamwork --ref main
```

Or from a local checkout:

```text
paseo plugin install /absolute/path/to/plugins/teamwork
```

Refresh the Paseo app and click **Allow** when prompted to enable the plugin's composer control.

## Provider compatibility

- **Codex, Claude, and Paseo's built-in `antigravity` provider (`agy acp` >= 1.5.1 with `systemPrompt.append`):** works out of the box via `agent.open.before` (`appendSystemPrompt`).
- **Custom `agy-acp` (`r25+`):** reads `AGY_APPEND_SYSTEM_PROMPT_B64` when staging plain seats and eagerly loads Paseo's 8 core orchestration tools.
- **`xray` CLI (optional):** enables `import-cycle`, `unguarded-route`, `wide-blast`, and sibling `parallel-overlap` checks; when absent, everything else keeps working normally.
- **DBX MCP (optional, off by default):** when enabled (`dbx.enabled: true` or `TEAMWORK_DBX=1`), Teamwork attaches a local authenticated HTTP MCP server as `dbx` to interactive Codex, Agy, Claude, Antigravity, and Codex proxy sessions. By default it starts `~/.dbx/bin/dbx-mcp` with writes disabled. Set `dbx.endpointFile` to use an existing DBX MCP endpoint; its own write policy then applies. An existing `dbx` entry on an agent is preserved.

## Composer mode, orchestration & display names

`teamwork` adds one plugin-owned composer control (`index.client.tsx` via `addComposerItem`) usable with **any provider and any model** (editable on *New workspace* and new draft tabs, locked read-only once a tab has started; disabling the plugin removes both the UI control and its hook cleanly):

- **Direct** (default): zero prompt injection; work directly in the tab.
- **Wave Orchestrator** (`Zeno`): appends a compact Wave coordinator prompt (`server/profiles.ts`) via `agent.open.before` on root interactive tabs only — supporting:
  - Direct parallel Waves (`Whis`, `Vados`, `Beerus`, ...) for 1–3 tasks within one goal.
  - Optional **`Daishinkan · <domain>`** sub-orchestrators for multi-epic / multi-wave domains (running their own Implement → Test → Review → Fix loop and reporting one consolidated result).
  - Direct peer-to-peer cross-talk via `send_agent_prompt` using native Paseo `agentId`s (`@whis` / `@vados` mentions in messages, clean tab titles without `@`), keeping routine progress noise off `@zeno`.
  - Dynamic reasoning depth (defaulting to `medium`/`high`, reserving `xhigh`/`max` for genuinely hard tasks) and new-tab subagents inside the current workspace (no extra workspaces).

`teamwork` never registers custom agent tools or background test runners. Agents use Paseo's native `create_agent`, `send_agent_prompt`, `list_agents`, `list_profiles`, `list_providers`, `list_models`, and `notifyOnFinish` directly—opening subagents as new tabs in the current workspace rather than creating extra workspaces.

Display aliases (`names: true`) reserve **`Zeno`** for Wave Orchestrator tabs (without numbering) and draw worker names from the 12 Angels and 12 Gods of Destruction from Dragon Ball Super (`Whis`, `Vados`, ..., `Beerus`, `Champa`, ...), followed by classic Dragon Ball characters (`Daishinkan`, `Goku`, `Vegeta`, ...). When all 60 base worker names are taken (including unarchived agents), numbered generations (`Whis-2`, `Beerus-2`, `Whis-3`, ...) scale without bound and never reuse a previously claimed worker alias. Aliases are **display and telemetry labels only** — Paseo transport and isolation remain 100% UUID-addressed.

## Optional post-turn System 1

System 1 is **off by default** (`system1.enabled: false`, `scope: "children"`, `maxRounds: 1`). When enabled, it runs deterministic checks **after** a child finishes a turn (never mid-turn, never on root agents under `scope: "children"`), queueing follow-ups with `activeTurnBehavior: "queue"` so active turns are never interrupted:

- Test/build claims contradicted by shell receipts (`unverified-claim`, `claim-contradicts-run`)
- Swallowed errors, skipped/narrowed tests, and type/lint escapes in added lines (`swallowed-error`, `disabled-test`, `type-escape`)
- Optional `xray` structural checks on edited files — including nested Git repos under a multi-repo workspace — (`import-cycle`, `unguarded-route`, `wide-blast`) and bounded one-time sibling file-dependency overlap notices to the parent (`parallelCheck`). Missing or failing `xray` is recorded and ignored.

## Configuration

`teamwork.json` lives in `$TEAMWORK_HOME` or `$PASEO_HOME/plugin-data/teamwork/` (default `~/.paseo/plugin-data/teamwork/`).

```json
{
  "names": true,
  "dbx": { "enabled": false },
  "system1": {
    "enabled": false,
    "scope": "children",
    "maxRounds": 1,
    "checks": null,
    "excludeProviders": ["slp-*"],
    "xray": { "enabled": true, "bin": "xray", "timeoutMs": 20000, "blastWarn": 15 }
  }
}
```

- `TEAMWORK_NAMES=1|0`, `TEAMWORK_DBX=1|0`, and `TEAMWORK_SYSTEM1=1|0` override the file.
- DBX MCP is **off by default** (`dbx.enabled: false`) so machines without DBX installed stay silent. Set `dbx.enabled` to `true` (or `TEAMWORK_DBX=1`) to attach DBX on your machine. Set `dbx.connectionId` to a DBX connection UUID to limit the plugin-owned server to that connection; by default its connections are read-only. `DBX_MCP_BIN` can point to a nonstandard `dbx-mcp` binary. To use the DBX app's own MCP server, set `dbx.endpointFile` to a local JSON file containing `{"url":"http://127.0.0.1:5225/mcp","headers":{"Authorization":"Bearer …"}}`; keep that file outside the repository. The plugin checks the endpoint before attaching it and does not stop a server owned by the DBX app. Reload with `paseo plugin reload teamwork` after configuration changes; new or resumed sessions then receive the new setting.
- Per-agent `teamwork.system1: "off" | "on"` overrides the global switch (except excluded providers such as `slp-*`).

## Telemetry and CLI

SQLite records agents, tasks (with untruncated `full_prompt`), turns (deduplicated per `(agentId, turnId)`, with timeline timestamp fallback for `duration_ms`), tool calls, findings, authored file changes, injections, permissions, and events. Detail older than 30 days is pruned at startup and daily; turn summaries and one-time keys remain.

```text
node bin/teamwork.mjs turns @whis -n 10
node bin/teamwork.mjs tasks
node bin/teamwork.mjs cache
node bin/teamwork.mjs tools --days 7
node bin/teamwork.mjs findings
node bin/teamwork.mjs sql "SELECT ..." --json
node bin/teamwork.mjs overlap "src/auth.ts,src/session.ts" "src/routes/users.ts"
node bin/teamwork.mjs merge-check --base main
```

Codex per-turn readings are stored directly; cumulative readings are differenced, with falling counters flagged as resets. Cache ratio uses `cached / input` for Codex (input includes cached tokens) and `cached / (input + cached)` for Agy / Antigravity (input excludes them).

## Development

```text
npm install
npm run typecheck
npm test
```
