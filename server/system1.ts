import type { ToolCall, TurnSummary } from "./turn";

export interface Finding {
  check: string;
  file: string | null;
  evidence: string;
  /** False for findings that are only recorded, never sent to the agent. */
  notify?: boolean;
}

export const SYSTEM1_MARKER = "[system 1]";
/** The marker of messages sent before the wording changed; still recognised so a round in flight is not lost. */
const OLD_MARKERS = ["[teamwork system-1]"];

const CLAIM = /\b(all |the )?(tests?|specs?|test suite|build|typecheck|type-check|lint|linter|checks?)\b[^.\n]{0,40}\b(pass(es|ed|ing)?|green|succeed(s|ed)?|clean|ok)\b|\b(verified|tested) (it|this|the (fix|change))\b/i;
const VERIFY_COMMAND = /\b(test|tests|vitest|jest|mocha|pytest|tsc|typecheck|lint|eslint|build|cargo|go (test|vet|build)|gradle|mvn|dotnet|ctest|make)\b/i;

const NON_TEST_SHELL = /\bTest-[A-Za-z][A-Za-z0-9]*\b|\btest\s+-[a-zA-Z]\b/gi;
const TEARDOWN_CLEANUP = /\b(disconnect|close|quit|destroy|dispose|abort|end|stop|unlink|rm|rmSync|remove)\s*\([^)]*\)\s*\.catch\s*\(/i;

function verifyRuns(tools: ToolCall[]): ToolCall[] {
  return tools.filter((tool) => tool.kind === "shell" && tool.command && VERIFY_COMMAND.test(tool.command.replace(NON_TEST_SHELL, " ")));
}

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function isTestFile(path: string | null): boolean {
  return Boolean(path && /(^|[\\/])(tests?|__tests__|spec)[\\/]|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|[\\/])test_[^\\/]+\.py$/i.test(path));
}

interface LineCheck {
  id: string;
  pattern: RegExp;
  /** What the added line does, said plainly; the line itself follows. */
  says: string;
  appliesTo?: (path: string | null) => boolean;
  ignore?: (line: string) => boolean;
}

const LINE_CHECKS: LineCheck[] = [
  { id: "swallowed-error", says: "an error is caught and dropped", pattern: /catch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\(\s*\(\s*\)\s*=>\s*(\{\s*\}|undefined|null)\s*\)|except\b[^:\n]*:\s*pass\b|if err != nil \{\s*\}/, ignore: (line) => TEARDOWN_CLEANUP.test(line) },
  { id: "disabled-test", says: "a test is switched off or narrowed", pattern: /\b(it|test|describe)\.(skip|only)\(|\b(xit|xdescribe|xtest)\(|@pytest\.mark\.skip|\bt\.Skip\(|@Disabled\b|@Ignore\b/, appliesTo: isTestFile },
  { id: "type-escape", says: "a type or lint check is bypassed", pattern: /@ts-(ignore|nocheck)|eslint-disable|#\s*type:\s*ignore|\bas any\b|#\[allow\(|@SuppressWarnings/ },
];

/**
 * Deterministic checks on one finished turn. Nothing here calls a model: each finding points at a
 * line the agent added in this turn, or at a claim its final message makes that the turn's own
 * command log contradicts.
 */
export function runChecks(turn: TurnSummary, enabled: string[] | null = null): Finding[] {
  const on = (id: string) => !enabled || enabled.includes(id);
  const findings: Finding[] = [];

  if (on("unverified-claim") || on("claim-contradicts-run")) {
    const claim = turn.finalMessage.match(CLAIM);
    if (claim) {
      const runs = verifyRuns(turn.tools);
      const last = runs[runs.length - 1];
      const edited = turn.tools.some((tool) => tool.kind === "edit" || tool.kind === "write");
      if (!runs.length && edited && on("unverified-claim")) {
        findings.push({ check: "unverified-claim", file: null, evidence: `the reply says "${clip(claim[0], 80)}", but no test, build or lint command ran` });
      } else if (last && last.exitCode !== null && last.exitCode !== 0 && on("claim-contradicts-run")) {
        findings.push({ check: "claim-contradicts-run", file: null, evidence: `the reply says "${clip(claim[0], 80)}", but the last check, \`${clip(last.command ?? "", 100)}\`, exited ${last.exitCode}` });
      }
    }
  }

  for (const tool of turn.tools) {
    if (tool.status === "failed") continue;
    for (const check of LINE_CHECKS) {
      if (!on(check.id) || (check.appliesTo && !check.appliesTo(tool.filePath))) continue;
      const hit = tool.addedLines.find((line) => check.pattern.test(line) && !check.ignore?.(line));
      if (hit) findings.push({ check: check.id, file: tool.filePath, evidence: `${check.says}: \`${clip(hit, 120)}\`` });
    }
  }

  const seen = new Set<string>();
  return findings.filter((finding) => {
    const key = `${finding.check}\u0000${finding.file}\u0000${finding.evidence}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** One finding as a list line: where, then what. */
export function findingLine(finding: Finding): string {
  return `- ${finding.file ? `${finding.file}: ` : ""}${finding.evidence}`;
}

/** The one follow-up System 1 sends the agent: what it found, and nothing about how to work. */
export function followUp(findings: Finding[]): string {
  const what = findings.length === 1 ? "one thing" : `${findings.length} things`;
  return `${SYSTEM1_MARKER} A quick check of your last turn found ${what} to look at:\n${findings.map(findingLine).join("\n")}\nFix ${findings.length === 1 ? "it" : "them"}, or say in a line why ${findings.length === 1 ? "it is" : "they are"} fine.`;
}

/**
 * What the parent gets when the agent answers a follow-up after its first reply already reached the
 * parent. Written like a note from a colleague. It carries no marker: if the parent is itself a
 * checked agent, this note must not look like a System 1 follow-up to it.
 */
export function revisionNotice(who: string, agentId: string, findings: Finding[], reply: string): string {
  const found = findings.length === 1
    ? `I checked its last reply and found that ${findings[0]!.file ? `in ${findings[0]!.file}, ` : ""}${findings[0]!.evidence}.`
    : findings.length
      ? `I checked its last reply and found:\n${findings.map(findingLine).join("\n")}`
      : "I checked its last reply and asked it to take another look.";
  return `Update from ${who} (agent ${agentId}). ${found}\n\nIt answered:\n\n${reply.slice(0, 4000)}`;
}

const MAX_OVERLAP_REASONS = 8;
const MAX_OVERLAP_REASON_CHARS = 200;

/** What the parent gets when two of its agents change files that depend on each other. */
export function parallelNotice(first: string, second: string, reasons: string[]): string {
  const unique = [...new Set(reasons.map((reason) => reason.trim()).filter(Boolean))];
  const shown = unique
    .slice(0, MAX_OVERLAP_REASONS)
    .map((reason) => (reason.length > MAX_OVERLAP_REASON_CHARS ? `${reason.slice(0, MAX_OVERLAP_REASON_CHARS - 1)}…` : reason));
  const extra = unique.length - shown.length;
  const lines = shown.map((reason) => `- ${reason}`);
  if (extra > 0) lines.push(`- ...and ${extra} more dependency ${extra === 1 ? "edge" : "edges"}.`);
  return `Heads-up: ${first} and ${second} are changing files that depend on each other, so their work may not fit together even if it merges cleanly:\n${lines.join("\n")}\n\nWorth checking the two together before you accept both.`;
}

/** Single batched heads-up when `first` overlaps with multiple parallel siblings in the same turn. */
export function parallelNotices(first: string, overlaps: ReadonlyArray<{ sibling: string; reasons: string[] }>): string {
  const peers = overlaps.map((item) => item.sibling).join(", ");
  const allReasons = overlaps.flatMap((item) => item.reasons);
  const unique = [...new Set(allReasons.map((reason) => reason.trim()).filter(Boolean))];
  const shown = unique
    .slice(0, MAX_OVERLAP_REASONS)
    .map((reason) => (reason.length > MAX_OVERLAP_REASON_CHARS ? `${reason.slice(0, MAX_OVERLAP_REASON_CHARS - 1)}…` : reason));
  const extra = unique.length - shown.length;
  const lines = shown.map((reason) => `- ${reason}`);
  if (extra > 0) lines.push(`- ...and ${extra} more dependency ${extra === 1 ? "edge" : "edges"}.`);
  return `Heads-up: ${first} is changing files that depend on parallel work by ${peers}, so their work may not fit together even if it merges cleanly:\n${lines.join("\n")}\n\nWorth checking them together before accepting.`;
}

/** The turn was started by a System 1 follow-up (so it continues a round rather than starting one). */
export function startedBySystem1(turn: TurnSummary): boolean {
  return turn.userMessages.some((message) => [SYSTEM1_MARKER, ...OLD_MARKERS].some((marker) => message.trimStart().startsWith(marker)));
}
