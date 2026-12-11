/** What the daemon reports as `lastUsage`. Token counters are cumulative for the session on most providers. */
export interface UsageReading {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

export interface UsageDelta {
  /** `per-turn` when the reading already covers only the last turn, `cumulative` when it was differenced. */
  kind: "per-turn" | "cumulative";
  input: number;
  cached: number;
  output: number;
  costUsd: number | null;
  contextUsed: number;
  contextMax: number | null;
  /** A counter went down: the session restarted, was compacted, or the provider reports per turn. */
  reset: boolean;
}

/**
 * Some providers (Codex) report the last turn rather than a session total: its input plus output is
 * then the context in use. A session total outgrows the context after its first turn.
 */
export function isPerTurnReading(reading: UsageReading): boolean {
  const context = reading.contextWindowUsedTokens ?? 0;
  if (context <= 0 || reading.inputTokens === undefined) return false;
  const sum = (reading.inputTokens ?? 0) + (reading.outputTokens ?? 0);
  return Math.abs(sum - context) <= Math.max(16, context * 0.02);
}

/**
 * What one turn spent. A per-turn reading is taken as is. Otherwise each counter is the difference
 * from the previous reading, and a counter that went down starts over from its new value. Context
 * size is a gauge and is kept as read.
 */
export function usageDelta(previous: UsageReading | null | undefined, reading: UsageReading): UsageDelta {
  if (isPerTurnReading(reading)) {
    return {
      kind: "per-turn",
      input: reading.inputTokens ?? 0,
      cached: reading.cachedInputTokens ?? 0,
      output: reading.outputTokens ?? 0,
      costUsd: reading.totalCostUsd ?? null,
      contextUsed: reading.contextWindowUsedTokens ?? 0,
      contextMax: reading.contextWindowMaxTokens ?? null,
      reset: false,
    };
  }
  let reset = false;
  const step = (now: number | undefined, before: number | undefined): number => {
    const value = now ?? 0;
    const base = before ?? 0;
    if (value < base) reset = true;
    return value >= base ? value - base : value;
  };
  const cost = reading.totalCostUsd === undefined ? null : step(reading.totalCostUsd, previous?.totalCostUsd);
  return {
    kind: "cumulative",
    input: step(reading.inputTokens, previous?.inputTokens),
    cached: step(reading.cachedInputTokens, previous?.cachedInputTokens),
    output: step(reading.outputTokens, previous?.outputTokens),
    costUsd: cost,
    contextUsed: reading.contextWindowUsedTokens ?? 0,
    contextMax: reading.contextWindowMaxTokens ?? null,
    reset,
  };
}

/**
 * Share of the turn's input served from cache, 0..1. Providers differ on whether `input` already
 * includes cached tokens; when cached exceeds input they are taken as separate.
 */
export function cacheRatio(delta: Pick<UsageDelta, "input" | "cached">, provider?: string | null): number | null {
  if (delta.input <= 0 && delta.cached <= 0) return null;
  const total = provider?.includes("agy") || provider?.includes("antigravity") ? delta.input + delta.cached
    : provider === "codex" || provider?.startsWith("codex-") ? delta.input
    : delta.cached > delta.input ? delta.input + delta.cached : delta.input;
  return total > 0 ? delta.cached / total : null;
}
