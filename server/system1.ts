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

const CLAIM = /\b(all |the )?(tests?|specs?|test suite|build|typecheck|type-check|lint|linter|checks)\b[^.\n—–]{0,40}\b(pass(es|ed|ing)?|green|succeed(s|ed)?|clean|ok)\b|\b(all |the )?(build |typecheck |type-check |lint |unit |integration |smoke )?check\b[^.\n—–]{0,40}\b(pass(es|ed|ing)?|green|succeed(s|ed)?|clean)\b|\b(verified|tested) (it|this|the (fix|change))\b/gi;
const NEGATED_CLAIM = /\b(?:were|was|are|is|have|has|had|did|do|does|could|can)\s+not\s+(?:yet\s+)?(?:run|executed|verified|tested|passed)\b|\b(?:weren't|wasn't|aren't|isn't|haven't|hasn't|didn't|don't|couldn't)\s+(?:yet\s+)?(?:run|executed|verified|tested|passed)\b|\b(?:not\s+(?:yet\s+)?run|not\s+tested|not\s+verified|not\s+passing|skipped|unable to run)\b|\b(?:chưa|không)\s+(?:chạy|kiểm tra|test)\b/i;
const NOUN_PASS = /\b(?:this|that|the|a|an|one|each|every|current|final|initial|first|second|next|previous|quick|short|full|light|focused|scoped|lane-scoped|ui-only|docs-only|read-only|visual|polish|cleanup|refactor|review|audit|manual)\s+pass$/i;

const TEARDOWN_CLEANUP = /\b(disconnect|unsubscribe|close|quit|destroy|dispose|abort|end|stop|unlink|rm|rmSync|remove)\s*\([^)]*\)\s*\.catch\s*\(/i;

const DIRECT_VERIFY_BINS = new Set(["vitest", "jest", "mocha", "pytest", "tsc", "eslint", "ctest", "golangci-lint"]);
const VERIFY_SCRIPT = /^(?:[\w@/.:-]*:)?(?:test|tests|typecheck|type-check|lint|eslint|build|check|verify)(?::[\w-]+|-[\w-]+)*$/i;
const SHELL_WRAPPER = new Set(["bash", "sh", "zsh", "cmd", "powershell", "pwsh"]);
const PM_FLAG = /^(?:--(?:prefix|dir|cwd|filter|workspace|workspaces-update|loglevel|reporter|config)(?:=\S+|\s+\S+)|-[CFw]\s+\S+|--(?:silent|if-present|recursive|workspaces|ws|no-frozen-lockfile|frozen-lockfile|offline|prefer-offline|stream|parallel|bail|no-bail)|-[srq]|--)\s+/;
const NPX_FLAG = /^(?:--(?:package|cache|call|userconfig|registry)(?:=\S+|\s+\S+)|-p\s+\S+|--(?:yes|no|no-install|quiet|silent|prefer-offline|offline)|-[yqsc])\s+/;
const ENV_PREFIX = /^(?:env\s+|cross-env\s+|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/;
const HEAD_TOKEN = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]*))?$/;
const NODE_VERIFY_FLAGS = /^(?:--?[A-Za-z0-9-]+(?:=\S+)?\s+)*--(?:test|check)(?:=|\s|$|\))/;
const NODE_SKIP_FLAGS = /^(?:--?[A-Za-z0-9-]+(?:=\S+)?\s+)+/;
const NODE_SFC_CHECK = /(?:^|[/\\])sfc-check\.(?:mjs|cjs|js)$/i;
const NODE_PRESET_RUNNER = /(?:^|[/\\])run-preset\.(?:mjs|cjs|js)$/i;
const PRESET_VERIFY_ARGS = /(?:^|\s)(?:vitest|jest|mocha|playwright|tsc|eslint|--typecheck|typecheck|lint|build|test)(?:\s|$|\))/i;
const HELP_OR_VERSION = /(?:^|\s)(?:--help|-h|--version)(?:\s|$|\))/;

/** Strip fenced code blocks and inline code spans so quoted tokens like `` `check` `` don't read as prose claims. */
function proseOnly(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
}

function findClaim(text: string): string | null {
  for (const match of proseOnly(text).matchAll(CLAIM)) {
    const phrase = match[0];
    if (NEGATED_CLAIM.test(phrase) || NOUN_PASS.test(phrase)) continue;
    return phrase;
  }
  return null;
}

function stripHereDocs(command: string): string {
  return command
    // PowerShell here-strings: @' ... '@ and @" ... "@
    .replace(/@'[\r\n][\s\S]*?[\r\n]'@/g, " ")
    .replace(/@"[\r\n][\s\S]*?[\r\n]"@/g, " ")
    // POSIX heredocs: <<EOF ... EOF (preserving the command header line)
    .replace(/(<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\r\n]*)[\r\n][\s\S]*?[\r\n]\2(?=\s|$)/g, "$1");
}

function splitCommandSegments(command: string): string[] {
  const cleaned = stripHereDocs(command);
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    const next = cleaned[i + 1];
    if (quote) {
      if ((ch === "\\" || ch === "`") && quote === '"' && next !== undefined) {
        current += ch + next;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function baseExe(raw: string): string {
  const leaf = raw.replace(/^.*[/\\]/, "").toLowerCase();
  return leaf.replace(/\.(?:cmd|exe|ps1|bat|sh)$/, "");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isVerifySegment(segment: string, depth = 0): boolean {
  if (depth > 2) return false;
  let rest = segment.trim().replace(/^&\s*/, "").replace(ENV_PREFIX, "");
  const head = rest.match(HEAD_TOKEN);
  if (!head) return false;
  const exe = baseExe(head[1] ?? head[2] ?? head[3] ?? "");
  let args = (head[4] ?? "").trim();
  if (HELP_OR_VERSION.test(args)) return false;

  if (SHELL_WRAPPER.has(exe)) {
    const inner = args.match(/^(?:(?:-\S+|\/\S+)\s+)*(?:-c|-lc|-command|\/c)\s+([\s\S]+)$/i);
    if (!inner) return false;
    return isVerifyCommand(unquote(inner[1]!), depth + 1);
  }
  if (DIRECT_VERIFY_BINS.has(exe)) return true;
  if (exe === "node" || exe === "tsx") {
    if (NODE_VERIFY_FLAGS.test(args)) return true;
    const scriptRest = args.replace(NODE_SKIP_FLAGS, "");
    const scriptHead = scriptRest.match(HEAD_TOKEN);
    if (!scriptHead) return false;
    const script = scriptHead[1] ?? scriptHead[2] ?? scriptHead[3] ?? "";
    const scriptArgs = scriptHead[4] ?? "";
    if (NODE_SFC_CHECK.test(script)) return true;
    return NODE_PRESET_RUNNER.test(script) && PRESET_VERIFY_ARGS.test(scriptArgs);
  }
  if (exe === "bun") {
    if (/^test(?:\s|$|\))/i.test(args)) return true;
    const run = args.match(/^run\s+(?:(?:-s|--silent)\s+)?(\S+)/i);
    if (run) return VERIFY_SCRIPT.test(run[1]!.replace(/\)$/, ""));
    const x = args.match(/^x\s+([\s\S]+)$/i);
    return Boolean(x && isVerifySegment(x[1]!, depth + 1));
  }
  if (exe === "npx" || exe === "bunx" || exe === "pnpx") {
    while (NPX_FLAG.test(args)) args = args.replace(NPX_FLAG, "");
    return Boolean(args) && isVerifySegment(args, depth + 1);
  }
  if (exe === "npm" || exe === "pnpm" || exe === "yarn") {
    while (PM_FLAG.test(args)) args = args.replace(PM_FLAG, "");
    if (/^exec\s+/i.test(args)) return isVerifySegment(args.replace(/^exec\s+/i, ""), depth + 1);
    if (/^(?:t|tst)(?:\s|$|\))/i.test(args)) return true;
    const run = args.match(/^(?:run(?:-script)?\s+(?:(?:-s|--silent|--if-present)\s+)*)?(\S+)/i);
    return Boolean(run && VERIFY_SCRIPT.test(run[1]!.replace(/\)$/, "")));
  }
  if (exe === "cargo") return /^(?:\+\S+\s+)?(?:test|check|clippy|build|nextest)(?:\s|$|\))/i.test(args);
  if (exe === "go") return /^(?:test|vet|build|check)(?:\s|$|\))/i.test(args);
  if (exe === "dotnet") return /^(?:test|build|check)(?:\s|$|\))/i.test(args);
  if (exe === "biome") return /^(?:check|lint|ci)(?:\s|$|\))/i.test(args);
  if (exe === "ruff") return /^check(?:\s|$|\))/i.test(args);
  if (exe === "playwright") return /^test(?:\s|$|\))/i.test(args);
  if (exe === "python" || exe === "python3" || exe === "py") return /^-m\s+(?:pytest|unittest|mypy|ruff|flake8|py_compile)(?:\s|$|\))/i.test(args);
  if (exe === "uv") return /^run\s+(?:pytest|mypy|ruff|flake8|unittest)(?:\s|$|\))/i.test(args);
  if (exe === "gradle" || exe === "gradlew") return /(?:^|\s)(?::[\w-]+:)*(?:test|check|build|compile\w*|lint\w*)(?:\s|$|\))/i.test(args);
  if (exe === "mvn" || exe === "mvnw") return /(?:^|\s)(?:test|verify|compile|package|check)(?:\s|$|\))/i.test(args);
  if (exe === "make") return !args || /^(?:-\S+\s+)*(?:test|tests|build|check|lint|typecheck|verify)(?:\s|$|\))/i.test(args);
  return false;
}

function isVerifyCommand(command: string, depth = 0): boolean {
  return splitCommandSegments(command).some((segment) => isVerifySegment(segment, depth));
}

function verifyRuns(tools: ToolCall[]): ToolCall[] {
  return tools.filter((tool) => tool.kind === "shell" && tool.command && isVerifyCommand(tool.command));
}

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function isTestFile(path: string | null): boolean {
  return Boolean(path && /(^|[\\/])(tests?|__tests__|spec)[\\/]|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|[\\/])test_[^\\/]+\.py$|([A-Za-z0-9_]+(?:Tests?|IT))\.java$/i.test(path));
}

function isScratchPath(path: string | null): boolean {
  return Boolean(path && /(^|[\\/])scratch[\\/]/i.test(path));
}

function isHelperScript(path: string | null): boolean {
  return Boolean(path && (
    /(^|[\\/])(scratch|shots|kmqi-shots|wireframe-check|output)[\\/]/i.test(path)
    || /(^|[\\/])(verify|probe|diag|sweep|capture)[-_a-z0-9]*\.(cjs|mjs|js|py)$/i.test(path)
  ));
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
  { id: "swallowed-error", says: "an error is caught and dropped", pattern: /catch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\(\s*\(\s*\)\s*=>\s*(\{\s*\}|undefined|null)\s*\)|except\b[^:\n]*:\s*pass\b|if err != nil \{\s*\}/, appliesTo: (path) => !isHelperScript(path), ignore: (line) => TEARDOWN_CLEANUP.test(line) },
  { id: "disabled-test", says: "a test is switched off or narrowed", pattern: /\b(it|test|describe)\.(skip|only)\(|\b(xit|xdescribe|xtest)\(|@pytest\.mark\.skip|\bt\.Skip\(|@Disabled\b|@Ignore\b/, appliesTo: isTestFile },
  { id: "type-escape", says: "a type or lint check is bypassed", pattern: /@ts-(ignore|nocheck)|eslint-disable|#\s*type:\s*ignore|\bas any\b|#\[allow\(|@SuppressWarnings/, appliesTo: (path) => !isTestFile(path) && !isScratchPath(path) },
];

export interface CheckOptions {
  /** Skip `unverified-claim` for delegating orchestrators that aggregate worker runs (still catches `claim-contradicts-run`). */
  skipUnverifiedClaim?: boolean;
}

/**
 * Deterministic checks on one finished turn. Nothing here calls a model: each finding points at a
 * line the agent added in this turn, or at a claim its final message makes that the turn's own
 * command log contradicts.
 */
export function runChecks(turn: TurnSummary, enabled: string[] | null = null, options: CheckOptions = {}): Finding[] {
  const on = (id: string) => !enabled || enabled.includes(id);
  const findings: Finding[] = [];

  if (on("unverified-claim") || on("claim-contradicts-run")) {
    const claim = findClaim(turn.finalMessage);
    if (claim) {
      const runs = verifyRuns(turn.tools);
      const last = runs[runs.length - 1];
      const edited = turn.tools.some((tool) => tool.kind === "edit" || tool.kind === "write");
      if (!runs.length && edited && on("unverified-claim") && !options.skipUnverifiedClaim) {
        findings.push({ check: "unverified-claim", file: null, evidence: `the reply says "${clip(claim, 80)}", but no test, build or lint command ran` });
      } else if (last && last.exitCode !== null && last.exitCode !== 0 && on("claim-contradicts-run")) {
        findings.push({ check: "claim-contradicts-run", file: null, evidence: `the reply says "${clip(claim, 80)}", but the last check, \`${clip(last.command ?? "", 100)}\`, exited ${last.exitCode}` });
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
