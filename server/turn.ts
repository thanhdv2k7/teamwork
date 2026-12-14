/** A timeline entry as the daemon returns it; only the fields this plugin reads. */
export interface TimelineEntry {
  turnId?: string;
  timestamp?: string;
  item?: {
    type?: string;
    text?: string;
    callId?: string;
    name?: string;
    mcp?: { server: string; tool: string };
    status?: string;
    error?: unknown;
    message?: string;
    detail?: Record<string, unknown>;
    /** Set on the `agent_message` entry Paseo writes when another agent sends this one a prompt. */
    agentMessage?: { text?: string };
  };
}

export type ToolKind = "shell" | "read" | "edit" | "write" | "search" | "other";

export interface ToolCall {
  callId: string;
  name: string;
  kind: ToolKind;
  status: string;
  error: string | null;
  command: string | null;
  exitCode: number | null;
  filePath: string | null;
  /** Lines this call added to a file (edits and writes only). */
  addedLines: string[];
}

export interface TurnSummary {
  /** Earliest timeline timestamp observed in this turn (fallback when in-memory turn start is lost across reload). */
  startedAt: string | null;
  /** Messages that started or steered the turn: the prompt, plus any follow-ups that arrived during it. */
  userMessages: string[];
  finalMessage: string;
  tools: ToolCall[];
  errors: string[];
  /** The agent used `send_agent_prompt` to report to its parent in this turn (Paseo then skips its own finish notice). */
  reportedViaTool: boolean;
}

function errorText(error: unknown): string | null {
  if (error === null || error === undefined) return null;
  if (typeof error === "string") return error;
  if (typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
  return JSON.stringify(error);
}

function kindOf(detail: Record<string, unknown> | undefined): ToolKind {
  const type = detail?.type;
  return type === "shell" || type === "read" || type === "edit" || type === "write" || type === "search" ? type : "other";
}

function lines(text: unknown): string[] {
  return typeof text === "string" && text.length ? text.split(/\r?\n/) : [];
}

/** Lines added by an edit or write: the `+` lines of a unified diff, else new lines not in the old text. */
export function addedLines(detail: Record<string, unknown> | undefined): string[] {
  if (!detail) return [];
  if (detail.type === "write") return lines(detail.content);
  if (detail.type !== "edit") return [];
  if (typeof detail.unifiedDiff === "string" && detail.unifiedDiff) {
    return lines(detail.unifiedDiff).filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1));
  }
  const old = new Set(lines(detail.oldString));
  return lines(detail.newString).filter((line) => !old.has(line));
}

export function isSendAgentPrompt(name: string): boolean {
  return /(^|[_.]|__)send_agent_prompt$/.test(name.toLowerCase());
}

function readAgentIdFrom(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      try {
        return readAgentIdFrom(JSON.parse(trimmed));
      } catch {
        // Fall through to regex extraction for truncated JSON text.
      }
    }
    const match = trimmed.match(/"agentId"\s*:\s*"([^"]+)"/);
    return match?.[1]?.trim() || null;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.agentId === "string" && record.agentId.trim()) return record.agentId.trim();
    return readAgentIdFrom(record.arguments) ?? readAgentIdFrom(record.Arguments);
  }
  return null;
}

function sendPromptTarget(detail: Record<string, unknown> | undefined): string | null {
  if (!detail) return null;
  return (
    readAgentIdFrom(detail.input) ??
    readAgentIdFrom(detail) ??
    readAgentIdFrom(detail.output) ??
    readAgentIdFrom(detail.text)
  );
}

function matchesAgentId(target: string, expected: string): boolean {
  const left = target.toLowerCase();
  const right = expected.toLowerCase();
  return left === right || (left.length >= 6 && right.startsWith(left));
}

/**
 * Folds one turn's timeline into a summary. Streaming fragments of a message are joined; a tool
 * call seen several times (running, then completed) keeps its last state. With `turnId`, only
 * entries of that turn count; entries that carry no turn id are kept. When `parentAgentId` is
 * supplied, `reportedViaTool` is true only for child agents messaging their parent (not root
 * orchestrators or sibling cross-talk when the recipient ID is visible).
 */
export function summarizeTurn(entries: ReadonlyArray<TimelineEntry>, turnId?: string | null, parentAgentId?: string | null): TurnSummary {
  const userMessages: string[] = [];
  const errors: string[] = [];
  const tools = new Map<string, ToolCall>();
  const sendTargets = new Map<string, string | null>();
  let startedAt: string | null = null;
  let assistant: string[] = [];
  let previous: string | null = null;
  for (const entry of entries) {
    if (turnId && entry.turnId && entry.turnId !== turnId) continue;
    if (!startedAt && typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp))) {
      startedAt = entry.timestamp;
    }
    const item = entry.item;
    if (!item?.type) continue;
    // A prompt from another agent arrives as an `agent_message` entry, not a user message.
    const fromAgent = item.type === "tool_call" && item.name === "agent_message" ? item.agentMessage?.text ?? item.detail?.text : undefined;
    if (typeof fromAgent === "string") {
      userMessages.push(fromAgent);
    } else if (item.type === "user_message" && typeof item.text === "string") {
      if (previous === "user_message" && userMessages.length) userMessages[userMessages.length - 1] += item.text;
      else userMessages.push(item.text);
    } else if (item.type === "assistant_message" && typeof item.text === "string") {
      // The final message is the last run of assistant text; text before a tool call is narration.
      if (previous === "assistant_message") assistant.push(item.text);
      else assistant = [item.text];
    } else if (item.type === "tool_call" && item.callId) {
      const detail = item.detail;
      const exit = detail?.exitCode;
      const name = item.mcp?.server && item.mcp.tool ? `${item.mcp.server}.${item.mcp.tool}` : item.name ?? "?";
      tools.set(item.callId, {
        callId: item.callId,
        name,
        kind: kindOf(detail),
        status: item.status ?? "unknown",
        error: errorText(item.error),
        command: typeof detail?.command === "string" ? detail.command : null,
        exitCode: typeof exit === "number" ? exit : null,
        filePath: typeof detail?.filePath === "string" ? detail.filePath : null,
        addedLines: addedLines(detail),
      });
      if (isSendAgentPrompt(name)) {
        const target = sendPromptTarget(detail);
        if (target) sendTargets.set(item.callId, target);
      }
    } else if (item.type === "error") {
      errors.push(item.message ?? errorText(item.error) ?? "error");
    }
    if (item.type !== "reasoning") previous = item.type;
  }
  const list = [...tools.values()];
  const reportedViaTool =
    parentAgentId === null
      ? false
      : list.some((tool) => {
          if (!isSendAgentPrompt(tool.name) || tool.status === "failed") return false;
          if (!parentAgentId) return true;
          const target = sendTargets.get(tool.callId) ?? null;
          return target === null || matchesAgentId(target, parentAgentId);
        });
  return {
    startedAt,
    userMessages,
    // Codex sometimes opens its final answer with a "---" rule after the narration.
    finalMessage: assistant.join("").trim().replace(/^-{3,}\s*/, ""),
    tools: list,
    errors,
    reportedViaTool,
  };
}

/** A tool call failed: the harness says so, or a shell command exited non-zero. */
export function failed(tool: ToolCall): boolean {
  return tool.status === "failed" || (tool.kind === "shell" && tool.exitCode !== null && tool.exitCode !== 0);
}
