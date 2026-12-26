import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TeamworkConfig {
  /** Give every non-internal agent a display-only Dragon Ball alias in its title (`@whis · title`). */
  names: boolean;
  dbx: {
    /** Off by default (opt-in): enable on machines that have DBX MCP installed or configured. */
    enabled: boolean;
    /** Optional DBX connection UUID. Omit to expose all DBX connections read-only. */
    connectionId?: string;
    /** Optional local JSON file with { url, headers } for an existing DBX MCP endpoint. */
    endpointFile?: string;
  };
  system1: {
    /** Off by default: it may send a child agent one follow-up per round, which costs a turn. */
    enabled: boolean;
    /** `children` checks only agents that have a parent; `all` also checks root agents. */
    scope: "children" | "all";
    /** Follow-ups System 1 may send in a row before handing the turn on unresolved. */
    maxRounds: number;
    /** Check ids to run; null runs every check. */
    checks: string[] | null;
    /** Providers System 1 never messages; `*` matches any suffix. */
    excludeProviders: string[];
    /** Structural checks with the xray CLI on files this turn edited. Skipped when xray is missing. */
    xray: { enabled: boolean; bin: string; timeoutMs: number; blastWarn: number };
  };
}

export const DEFAULT_CONFIG: TeamworkConfig = {
  names: true,
  dbx: { enabled: false },
  system1: {
    enabled: false,
    scope: "children",
    maxRounds: 1,
    checks: null,
    excludeProviders: ["slp-*"],
    xray: { enabled: true, bin: "xray", timeoutMs: 20_000, blastWarn: 15 },
  },
};

export function providerExcluded(provider: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => (pattern.endsWith("*") ? provider.startsWith(pattern.slice(0, -1)) : provider === pattern));
}

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TEAMWORK_HOME) return env.TEAMWORK_HOME;
  return join(env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "teamwork");
}

function flag(value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  return !/^(0|false|off|no)$/i.test(value);
}

/** Reads `teamwork.json` from the data directory, then applies `TEAMWORK_*` environment overrides. */
export function loadConfig(dir: string, env: NodeJS.ProcessEnv = process.env): TeamworkConfig {
  const path = join(dir, "teamwork.json");
  let raw: Partial<TeamworkConfig> & { system1?: Partial<TeamworkConfig["system1"]> } = {};
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      console.error(`[teamwork] ignoring unreadable ${path}:`, error);
    }
  }
  const s1 = { ...DEFAULT_CONFIG.system1, ...(raw.system1 ?? {}) };
  const baseXray = DEFAULT_CONFIG.system1.xray;
  const rawXray: Partial<TeamworkConfig["system1"]["xray"]> = s1.xray ?? {};
  const positive = (value: unknown, fallback: number) => (typeof value === "number" && value > 0 ? value : fallback);
  const config: TeamworkConfig = {
    names: typeof raw.names === "boolean" ? raw.names : DEFAULT_CONFIG.names,
    dbx: {
      enabled: typeof raw.dbx?.enabled === "boolean" ? raw.dbx.enabled : DEFAULT_CONFIG.dbx.enabled,
      ...(typeof raw.dbx?.connectionId === "string" && raw.dbx.connectionId.trim()
        ? { connectionId: raw.dbx.connectionId.trim() } : {}),
      ...(typeof raw.dbx?.endpointFile === "string" && raw.dbx.endpointFile.trim()
        ? { endpointFile: raw.dbx.endpointFile.trim() } : {}),
    },
    system1: {
      enabled: Boolean(s1.enabled),
      scope: s1.scope === "all" ? "all" : "children",
      maxRounds: Number.isInteger(s1.maxRounds) && s1.maxRounds >= 0 ? s1.maxRounds : DEFAULT_CONFIG.system1.maxRounds,
      checks: Array.isArray(s1.checks) ? s1.checks.filter((c): c is string => typeof c === "string") : null,
      excludeProviders: Array.isArray(s1.excludeProviders) ? s1.excludeProviders.filter((p): p is string => typeof p === "string") : DEFAULT_CONFIG.system1.excludeProviders,
      xray: {
        enabled: typeof rawXray.enabled === "boolean" ? rawXray.enabled : baseXray.enabled,
        bin: typeof rawXray.bin === "string" && rawXray.bin ? rawXray.bin : baseXray.bin,
        timeoutMs: positive(rawXray.timeoutMs, baseXray.timeoutMs),
        blastWarn: positive(rawXray.blastWarn, baseXray.blastWarn),
      },
    },
  };
  config.names = flag(env.TEAMWORK_NAMES) ?? config.names;
  config.dbx.enabled = flag(env.TEAMWORK_DBX) ?? config.dbx.enabled;
  config.system1.enabled = flag(env.TEAMWORK_SYSTEM1) ?? config.system1.enabled;
  return config;
}
