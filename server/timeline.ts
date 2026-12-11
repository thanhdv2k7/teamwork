import type { TimelineEntry } from "./turn";

export interface TimelinePage {
  entries?: unknown[];
  hasOlder?: boolean;
  startCursor?: { epoch: string; seq: number } | null;
}
export interface TimelineReader {
  refetch(options: { direction: "tail" | "before"; cursor?: { epoch: string; seq: number }; limit: number; wholeTurns: boolean; projection?: "canonical" }): Promise<TimelinePage>;
}

/** A queued next turn can start before the after-hook reads. Find the completed turn, not the newest one. */
export async function completedTurn(reader: TimelineReader, turnId: string | null): Promise<TimelinePage> {
  let cursor: { epoch: string; seq: number } | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < 32; page++) {
    const result = await reader.refetch({ direction: cursor ? "before" : "tail", ...(cursor ? { cursor } : {}), limit: 1, wholeTurns: true, projection: "canonical" });
    const entries = (result.entries ?? []) as TimelineEntry[];
    // Compatibility with timelines that predate turn identifiers.
    if (!turnId || (entries.length > 0 && entries.every((entry) => !entry.turnId))) return result;
    if (entries.some((entry) => entry.turnId === turnId)) return { entries: entries.filter((entry) => !entry.turnId || entry.turnId === turnId) };
    if (!result.hasOlder || !result.startCursor) break;
    const key = JSON.stringify(result.startCursor);
    if (seen.has(key)) break;
    seen.add(key);
    cursor = result.startCursor;
  }
  throw new Error(`Completed turn ${turnId ?? "unknown"} was not found in the timeline`);
}
