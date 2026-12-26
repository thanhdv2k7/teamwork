import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { DEFAULT_CONFIG, loadConfig, type TeamworkConfig } from "../server/config";
import { ANGELS, assignAlias, DESTROYERS, displayName, DRAGON_BALL_NAMES, generateAlias, ORCHESTRATOR_ALIAS, requestedAliasFromTitle, tag, taggedTitle } from "../server/names";
import { Teamwork, type AgentApi, type HookAgent } from "../server/runtime";
import { Store } from "../server/store";
import { followUp, parallelNotice, revisionNotice, runChecks, startedBySystem1, SYSTEM1_MARKER } from "../server/system1";
import { summarizeTurn, type TimelineEntry } from "../server/turn";
import { cacheRatio, usageDelta } from "../server/usage";

const shell = (callId: string, command: string, exitCode: number, turnId = "t1"): TimelineEntry => ({
  turnId,
  item: { type: "tool_call", callId, name: "Bash", status: "completed", detail: { type: "shell", command, exitCode } },
});
const edit = (callId: string, filePath: string, newString: string, oldString = ""): TimelineEntry => ({
  turnId: "t1",
  item: { type: "tool_call", callId, name: "Edit", status: "completed", detail: { type: "edit", filePath, oldString, newString } },
});
const say = (text: string, type = "assistant_message"): TimelineEntry => ({ turnId: "t1", item: { type, text } });

describe("aliases", () => {
  it("picks Dragon Ball Angels, Destroyers, and characters first, then numbered generations on overflow", () => {
    const allowed = new Set<string>(DRAGON_BALL_NAMES);
    assert.equal(ANGELS.length, 12);
    assert.equal(DESTROYERS.length, 12);
    for (let i = 0; i < 200; i++) assert.ok(allowed.has(generateAlias()));
    assert.match(generateAlias(2), /^[a-z0-9]+-2$/);
  });

  it("gives a free requested alias, else Dragon Ball names prioritizing Angels/Destroyers before numbered overflow", () => {
    const taken = new Set<string>();
    const claim = (alias: string) => (taken.has(alias) ? false : (taken.add(alias), true));
    assert.equal(assignAlias(claim, "@Whis"), "whis");
    assert.equal(assignAlias(claim, "whis"), "whis-2");
    assert.equal(assignAlias(claim, "whis"), "whis-3");
    assert.notEqual(assignAlias(claim, "Not Valid!"), "not valid!");
    assert.equal(taggedTitle("gokublack", null, "GokuBlack · Review"), "Gokublack · Review");
    // Exhaust all base names; the next one must roll cleanly into generation 2 without throwing.
    const dbOnly = new Set<string>();
    const claimDb = (alias: string) => (dbOnly.has(alias) ? false : (dbOnly.add(alias), true));
    const first24: string[] = [];
    const angelOrDestroyer = new Set<string>([...ANGELS, ...DESTROYERS]);
    for (let i = 0; i < 24; i++) first24.push(assignAlias(claimDb));
    assert.ok(first24.every(name => angelOrDestroyer.has(name)), "first 24 aliases come from the 12 Angels and 12 Destroyers");
    for (let i = 24; i < DRAGON_BALL_NAMES.length; i++) assignAlias(claimDb);
    const overflow = assignAlias(claimDb);
    assert.match(overflow, /^[a-z0-9]+-2$/, "exhausted pool advances cleanly to -2 suffix");
  });

  it("never hands the same alias out twice across many unarchived and ended agents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-alias-"));
    const store = new Store(dir);
    const teamwork = new Teamwork(store, DEFAULT_CONFIG, { repoRoot: async () => null, repoIdentity: async () => null, turnFindings: async () => [], overlap: async () => [] });
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const result = teamwork.beforeCreate<{ config: { title: string }; metadata?: Record<string, unknown> }>({ config: { title: `task ${i}` } });
      const alias = (result?.metadata?.teamwork as { name: string }).name;
      assert.ok(!seen.has(alias), `alias ${alias} handed out twice`);
      seen.add(alias);
      if (i % 2 === 0) {
        await teamwork.created({ id: `a${i}`, parentAgentId: null, provider: "codex", cwd: dir, title: null, metadata: { teamwork: { name: alias } } });
        teamwork.ended(`a${i}`);
      }
    }
    assert.equal(store.claimAlias([...seen][0]!), false);
    assert.ok([...seen].some(name => /-5$/.test(name)), "300 unarchived agents advance cleanly through numbered generations");
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("formats clean tab titles without @ while keeping @alias mention tags and avoiding scoped packages or plain words", () => {
    assert.equal(tag("whis"), "@whis");
    assert.equal(tag("whis", "implementer"), "@whis implementer");
    assert.equal(taggedTitle("whis", "implementer", "Fix login"), "Whis implementer · Fix login");
    assert.equal(taggedTitle("beerus-2", null, "@whis implementer · Fix login"), "Beerus-2 · Fix login");
    assert.equal(taggedTitle("beerus-2", null, "Whis implementer · Fix login"), "Beerus-2 · Fix login");
    assert.equal(taggedTitle("whis", "auditor", null), "Whis auditor");
    assert.equal(taggedTitle("daishinkan", null, "@daishinkan · Quản lý U6 & U7"), "Daishinkan · Quản lý U6 & U7");
    assert.equal(taggedTitle("daishinkan", null, "Daishinkan · Quản lý U6 & U7"), "Daishinkan · Quản lý U6 & U7");
    assert.equal(taggedTitle("daishinkan", null, "Daishinkan"), "Daishinkan");
    assert.equal(taggedTitle("whis", null, "Hit endpoint"), "Whis · Hit endpoint");
    assert.equal(requestedAliasFromTitle("@daishinkan · U6 & U7"), "daishinkan");
    assert.equal(requestedAliasFromTitle("Daishinkan · U6 & U7"), "daishinkan");
    assert.equal(requestedAliasFromTitle("@Beerus: destroy U7"), "beerus");
    assert.equal(requestedAliasFromTitle("Hit endpoint"), null);
    assert.equal(requestedAliasFromTitle("@backend-outbound · Campaign TTS"), null);
    assert.equal(requestedAliasFromTitle("@getpaseo/cli build"), null);
    assert.ok(!DRAGON_BALL_NAMES.includes(ORCHESTRATOR_ALIAS as never), "zeno is reserved for Wave Orchestrator");
  });
});

describe("turn summary", () => {
  it("keeps ACP MCP identity when Paseo uses a generic timeline name", () => {
    const summary = summarizeTurn([
      { item: { type: "tool_call", callId: "spawn", name: "other", mcp: { server: "paseo", tool: "teamwork_spawn" }, status: "completed", detail: { type: "plain_text" } } },
      { item: { type: "tool_call", callId: "message", name: "other", mcp: { server: "paseo", tool: "send_agent_prompt" }, status: "completed", detail: { type: "plain_text" } } },
    ]);
    assert.deepEqual(summary.tools.map(tool => tool.name), ["paseo.teamwork_spawn", "paseo.send_agent_prompt"]);
    assert.equal(summary.reportedViaTool, true);
  });
  it("keeps the last assistant run as the final message and the last state of each tool call", () => {
    const summary = summarizeTurn([
      say("Fix it", "user_message"),
      say("Looking at the code."),
      { turnId: "t1", item: { type: "tool_call", callId: "c1", name: "Bash", status: "running", detail: { type: "shell", command: "npm test" } } },
      shell("c1", "npm test", 1),
      { turnId: "t0", item: { type: "assistant_message", text: "old turn" } },
      say("Done, "),
      say("tests pass."),
    ], "t1");
    assert.deepEqual(summary.userMessages, ["Fix it"]);
    assert.equal(summary.finalMessage, "Done, tests pass.");
    assert.equal(summary.tools.length, 1);
    assert.equal(summary.tools[0]!.exitCode, 1);
    assert.equal(summary.reportedViaTool, false);
  });

  it("distinguishes parent reports from root/peer send_agent_prompt calls and captures timeline startedAt fallback", () => {
    const started = "2026-12-11T10:46:26.200Z";
    const toPeer: TimelineEntry = {
      turnId: "t1",
      timestamp: started,
      item: {
        type: "tool_call",
        callId: "c1",
        name: "paseo.send_agent_prompt",
        mcp: { server: "paseo", tool: "send_agent_prompt" },
        status: "completed",
        detail: { type: "unknown", input: { agentId: "be257a19-3cea-4e48-9341-52a323c91a2a", prompt: "Cross-check DTO" }, output: {} },
      },
    };
    const toParent: TimelineEntry = {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c2",
        name: "paseo.send_agent_prompt",
        mcp: { server: "paseo", tool: "send_agent_prompt" },
        status: "completed",
        detail: { type: "unknown", input: { agentId: "01923918-d5db", prompt: "Blocked on schema decision" }, output: {} },
      },
    };
    const failedToParent: TimelineEntry = {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c3",
        name: "paseo.send_agent_prompt",
        status: "failed",
        detail: { type: "unknown", input: { agentId: "01923918-d5db-4222-b1ee-7dfe4e00fcb4", prompt: "Oops" }, output: null },
      },
    };
    const parentId = "01923918-d5db-4222-b1ee-7dfe4e00fcb4";
    assert.equal(summarizeTurn([toPeer], "t1", null).reportedViaTool, false, "root agent sending prompts never counts as reporting to a parent");
    assert.equal(summarizeTurn([toPeer], "t1", parentId).reportedViaTool, false, "peer cross-talk does not count as reporting to parent");
    assert.equal(summarizeTurn([failedToParent], "t1", parentId).reportedViaTool, false, "failed send_agent_prompt does not count as reported");
    const reported = summarizeTurn([toPeer, toParent], "t1", parentId);
    assert.equal(reported.reportedViaTool, true, "parent UUID prefix match counts as reported");
    assert.equal(reported.startedAt, started, "earliest timeline timestamp is preserved for duration fallback");
    // Agy ACP replaces detail.input with plain_text on completed updates; keep the target from running or output JSON.
    const agyRunningToChild: TimelineEntry = {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c4",
        name: "paseo.send_agent_prompt",
        status: "running",
        detail: { type: "unknown", input: { agentId: "child-999999", prompt: "Fix lane 1" }, output: null },
      },
    };
    const agyCompletedPlainText: TimelineEntry = {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c4",
        name: "paseo.send_agent_prompt",
        status: "completed",
        detail: { type: "plain_text", text: JSON.stringify({ agentId: "child-999999", status: "delivered" }) },
      },
    };
    assert.equal(summarizeTurn([agyRunningToChild, agyCompletedPlainText], "t1", parentId).reportedViaTool, false, "sub-lead messaging child via Agy plain_text update must not count as reporting to parent");
    assert.equal(summarizeTurn([agyCompletedPlainText], "t1", parentId).reportedViaTool, false, "plain_text output JSON carrying non-parent agentId must not count as reporting to parent");
  });

  it("notices a send_agent_prompt call and the lines an edit added", () => {
    const summary = summarizeTurn([
      edit("e1", "src/a.ts", "keep\nnew line", "keep"),
      { item: { type: "tool_call", callId: "s1", name: "mcp__paseo__send_agent_prompt", status: "completed", detail: { type: "other" } } },
    ]);
    assert.deepEqual(summary.tools[0]!.addedLines, ["new line"]);
    assert.equal(summary.reportedViaTool, true);
  });
});

describe("usage", () => {
  it("turns cumulative readings into per-turn deltas and flags a reset", () => {
    const first = usageDelta(null, { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 });
    assert.deepEqual([first.input, first.cached, first.output, first.reset], [1000, 800, 50, false]);
    const second = usageDelta({ inputTokens: 1000, cachedInputTokens: 800 }, { inputTokens: 3000, cachedInputTokens: 2600 });
    assert.deepEqual([second.input, second.cached], [2000, 1800]);
    const reset = usageDelta({ inputTokens: 3000 }, { inputTokens: 500 });
    assert.deepEqual([reset.input, reset.reset], [500, true]);
  });

  it("takes a per-turn reading (input + output = context, as Codex reports) as is", () => {
    // Numbers from a live Codex run: two turns in one session.
    const second = usageDelta({ inputTokens: 21877, cachedInputTokens: 21632, outputTokens: 10, contextWindowUsedTokens: 21887 }, { inputTokens: 21979, cachedInputTokens: 21760, outputTokens: 25, contextWindowUsedTokens: 22004 });
    assert.deepEqual([second.kind, second.input, second.cached, second.output], ["per-turn", 21979, 21760, 25]);
  });

  it("computes the cache share whether or not input includes cached tokens", () => {
    assert.equal(cacheRatio({ input: 1000, cached: 900 }), 0.9);
    assert.equal(cacheRatio({ input: 100, cached: 900 }), 0.9);
    assert.equal(cacheRatio({ input: 0, cached: 0 }), null);
  });
});

describe("system 1 checks", () => {
  it("flags a test claim with no check run, but not when no files changed", () => {
    const claim = summarizeTurn([edit("e1", "src/a.ts", "x = 1"), say("All tests pass.")]);
    assert.deepEqual(runChecks(claim).map((f) => f.check), ["unverified-claim"]);
    const answerOnly = summarizeTurn([say("The tests pass on main, per CI.")]);
    assert.deepEqual(runChecks(answerOnly), []);
  });

  it("flags a claim the last check run contradicts, and accepts one it supports", () => {
    const red = summarizeTurn([edit("e1", "src/a.ts", "x = 1"), shell("c1", "npx vitest run", 1), say("Tests pass now.")]);
    assert.deepEqual(runChecks(red).map((f) => f.check), ["claim-contradicts-run"]);
    const green = summarizeTurn([edit("e1", "src/a.ts", "x = 1"), shell("c1", "npx vitest run", 1), shell("c2", "npx vitest run", 0), say("Tests pass now.")]);
    assert.deepEqual(runChecks(green), []);
  });

  it("flags swallowed errors, disabled tests and type escapes in added lines only", () => {
    const turn = summarizeTurn([
      edit("e1", "src/a.ts", "try { go() } catch {}\nconst v = x as any;"),
      edit("e2", "src/a.test.ts", "it.skip('works', () => {})"),
      edit("e3", "src/b.ts", "it.skip('not a test file')"),
      edit("e4", "src/c.ts", "catch {}", "catch {}"),
    ]);
    assert.deepEqual(runChecks(turn).map((f) => `${f.check}:${f.file}`), ["swallowed-error:src/a.ts", "type-escape:src/a.ts", "disabled-test:src/a.test.ts"]);
    assert.deepEqual(runChecks(turn, ["type-escape"]).map((f) => f.check), ["type-escape"]);
    // Teardown disconnect cleanup should not false-positive, while non-teardown refresh still flags.
    const cleanupOnly = runChecks(summarizeTurn([edit("e2", "src/b.ts", "await subscriber.disconnect().catch(() => undefined)")]));
    assert.deepEqual(cleanupOnly, []);
    const realSwallow = runChecks(summarizeTurn([edit("e3", "src/b.ts", "void this.refreshNow().catch(() => undefined)")]));
    assert.deepEqual(realSwallow.map((f) => f.check), ["swallowed-error"]);
    // PowerShell Test-Path exit 1 must not trigger claim-contradicts-run.
    const testPathOnly = runChecks(summarizeTurn([
      { item: { type: "tool_call", callId: "s1", name: "shell", status: "completed", detail: { type: "shell", command: "Test-Path -LiteralPath 'foo'", exitCode: 1 } } },
      say("Build check passed."),
    ]));
    assert.deepEqual(testPathOnly, []);
  });

  it("ignores unsubscribe teardown cleanup while flagging non-teardown swallowed errors", () => {
    const teardown = runChecks(summarizeTurn([edit("e1", "src/sub.ts", "await sub.unsubscribe(OUTBOUND_CAMPAIGN_EVENTS_CHANNEL).catch(() => undefined)")]));
    assert.deepEqual(teardown, []);
    const nonTeardown = runChecks(summarizeTurn([edit("e2", "src/sub.ts", "await sub.subscribe(OUTBOUND_CAMPAIGN_EVENTS_CHANNEL).catch(() => undefined)")]));
    assert.deepEqual(nonTeardown.map((f) => f.check), ["swallowed-error"]);
  });

  it("reduces noise on helper scripts, test/scratch type escapes, and delegating orchestrators", () => {
    const helperTurn = summarizeTurn([
      edit("e1", "D:\\Work\\NX\\Typescripts\\kmqi-shots\\health\\sweep.cjs", "try { go() } catch {}"),
      edit("e2", "D:\\Work\\Other\\cxbox\\output\\wireframe-check\\capture.py", "except Exception: pass"),
      edit("e3", "apps/backend/src/test/java/com/vcx/scoring/service/CampaignServiceTest.java", "@SuppressWarnings(\"unchecked\")"),
      edit("e4", "C:\\Users\\PC\\.gemini\\scratch\\users-template.txt", ":columns=\"columns as any\""),
    ]);
    assert.deepEqual(runChecks(helperTurn), []);
    const prodTurn = summarizeTurn([
      edit("e1", "apps/backend/src/main/java/com/vcx/scoring/service/CampaignService.java", "@SuppressWarnings(\"unchecked\")"),
    ]);
    assert.deepEqual(runChecks(prodTurn).map((f) => f.check), ["type-escape"]);
    const daishinkanNoRun = summarizeTurn([edit("e1", "src/a.ts", "export const x = 1;"), say("All tests passed.")]);
    assert.deepEqual(runChecks(daishinkanNoRun, null, { skipUnverifiedClaim: true }), []);
    const daishinkanFail = summarizeTurn([shell("c1", "npm test", 1), say("All tests passed.")]);
    assert.deepEqual(runChecks(daishinkanFail, null, { skipUnverifiedClaim: true }).map((f) => f.check), ["claim-contradicts-run"]);
  });

  it("avoids unverified-claim false positives on inline code and check-OK notes while catching real claims", () => {
    const falsePositives = [
      "check (`new Function`) — **OK**",
      "`check` pass",
      "null check — OK",
      "```ts\n// all tests pass\n```",
      "The `tests` helper passes options through.",
      "tests were not run for this lane-scoped pass",
      "check was not run in this UI-only pass",
      "tests skipped in this docs-only pass",
      "check chưa chạy ở lượt này",
    ];
    for (const msg of falsePositives) {
      const turn = summarizeTurn([edit("e1", "src/a.ts", "export const x = 1;"), say(msg)]);
      assert.deepEqual(runChecks(turn), [], `expected no finding for: ${msg}`);
    }
    const realClaims = [
      "All tests pass.",
      "typecheck passes",
      "build succeeded",
      "lint clean",
      "Build check passed.",
    ];
    for (const msg of realClaims) {
      const turn = summarizeTurn([edit("e1", "src/a.ts", "export const x = 1;"), say(msg)]);
      assert.deepEqual(runChecks(turn).map((f) => f.check), ["unverified-claim"], `expected unverified-claim for: ${msg}`);
    }
    // Real JS/TS verification commands satisfy claims; arbitrary node/bun/npm commands do not.
    const validRuns = [
      "node --test tests/a.test.ts",
      "bun test",
      "& bun.exe test plugins/teamwork",
      "& \"C:\\Users\\PC\\.bun\\bin\\bun.exe\" test",
      "pnpm --filter api run typecheck",
      "pnpm run test:frontend:kmqi",
      "npm run test:e2e:smoke",
      "node ./run-preset.mjs kmqi-full vitest run ../../../packages/layers/theme-kmqi",
      "node ./run-preset.mjs kmqi-full --typecheck",
      "node D:/Work/NX/Typescripts/kmqi-shots/sfc-check.cjs \"packages/layers/theme-kmqi/app/pages/index.vue\"",
      "npm run build",
      "yarn lint",
      "npx tsx --test tests/*.test.ts",
      "bun run check",
      "cd plugins/teamwork && npm test",
    ];
    for (const cmd of validRuns) {
      const turn = summarizeTurn([edit("e1", "src/a.ts", "export const x = 1;"), shell("c1", cmd, 0), say("All checks pass.")]);
      assert.deepEqual(runChecks(turn), [], `expected verify command to satisfy claim: ${cmd}`);
    }
    const nonVerifyRuns = [
      "node -e \"console.log('test')\"",
      "node scripts/dev.mjs",
      "bun run dev",
      "npm run dev",
      "Test-Path -LiteralPath 'foo'",
    ];
    for (const cmd of nonVerifyRuns) {
      const turn = summarizeTurn([edit("e1", "src/a.ts", "export const x = 1;"), shell("c1", cmd, 0), say("All tests pass.")]);
      assert.deepEqual(runChecks(turn).map((f) => f.check), ["unverified-claim"], `expected non-verify command to leave claim unverified: ${cmd}`);
    }
  });

  it("ignores incidental test/build substrings in file-editing commands, heredocs, and PowerShell scripts for claim-contradicts-run", () => {
    const nonVerifyFailing = [
      "powershell -NoProfile -Command \"$c = Get-Content -Raw 'src/foo.test.ts'; $c = $c -replace 'old', 'new test'; Set-Content -Path 'src/foo.test.ts' -Value $c\"",
      "Set-Content -Path 'plugins/teamwork/tests/a.test.ts' -Value @'\nnpm test\n'@",
      "cat <<'EOF' > notes.md\nnpm test\nEOF",
      "rg --line-number 'test' src/build/",
      "node -e \"throw new Error('test failed')\"",
      "git diff -- tests/foo.test.ts",
    ];
    for (const cmd of nonVerifyFailing) {
      const turn = summarizeTurn([shell("c1", cmd, 1), say("All tests pass.")]);
      assert.deepEqual(runChecks(turn), [], `expected no claim-contradicts-run for: ${cmd}`);
    }
    const realFailing = [
      "& bun.exe test plugins/teamwork",
      "npm run build",
      "node --test tests/a.test.ts",
      "powershell -Command \"& bun.exe test\"",
    ];
    for (const cmd of realFailing) {
      const turn = summarizeTurn([shell("c1", cmd, 1), say("All tests pass.")]);
      assert.deepEqual(runChecks(turn).map((f) => f.check), ["claim-contradicts-run"], `expected claim-contradicts-run for: ${cmd}`);
    }
  });

  it("writes the follow-up to the agent in plain words", () => {
    const turn = summarizeTurn([edit("e1", "src/a.ts", "try { go() } catch {}"), say("Done, all tests pass.")]);
    assert.equal(
      followUp(runChecks(turn)),
      [
        "[system 1] A quick check of your last turn found 2 things to look at:",
        '- the reply says "all tests pass", but no test, build or lint command ran',
        "- src/a.ts: an error is caught and dropped: `try { go() } catch {}`",
        "Fix them, or say in a line why they are fine.",
      ].join("\n"),
    );
    assert.ok(followUp([{ check: "x", file: null, evidence: "y" }]).endsWith("Fix it, or say in a line why it is fine."));
  });

  it("tells the parent what was found and what the agent answered", () => {
    assert.equal(
      revisionNotice("@mogor", "7a5aec28", [{ check: "unverified-claim", file: null, evidence: 'the reply says "all tests pass", but no test, build or lint command ran' }], "Updated b.ts; nothing was run, so the tests are not verified."),
      [
        'Update from @mogor (agent 7a5aec28). I checked its last reply and found that the reply says "all tests pass", but no test, build or lint command ran.',
        "",
        "It answered:",
        "",
        "Updated b.ts; nothing was run, so the tests are not verified.",
      ].join("\n"),
    );
    const two = revisionNotice("@kavo", "a1", [{ check: "a", file: "src/a.ts", evidence: "x" }, { check: "b", file: null, evidence: "y" }], "ok");
    assert.equal(two, "Update from @kavo (agent a1). I checked its last reply and found:\n- src/a.ts: x\n- y\n\nIt answered:\n\nok");
    assert.ok(!two.includes(SYSTEM1_MARKER), "the parent's note must not read as a System 1 follow-up");
  });

  it("still recognises a follow-up sent with the old marker", () => {
    assert.ok(startedBySystem1(summarizeTurn([say("[teamwork system-1] Before this goes back…", "user_message")])));
    assert.ok(followUp([{ check: "x", file: null, evidence: "y" }]).startsWith(SYSTEM1_MARKER));
  });

  it("caps parallelNotice overlap reasons to keep parent injections concise", () => {
    const reasons = Array.from({ length: 15 }, (_, i) => `edge-${i}: ${"x".repeat(240)}`);
    const note = parallelNotice("@giin", "@belmod", [...reasons, reasons[0]!]);
    assert.equal((note.match(/^- edge-/gm) ?? []).length, 8);
    assert.match(note, /- \.\.\.and 7 more dependency edges\./);
    assert.ok(note.length < 2200, `expected bounded notice, got ${note.length} chars`);
  });
});

describe("runtime", () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "teamwork-"));
    store = new Store(dir);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** `sent` holds messages to the child; `toParent` those to the agent with id "parent". */
  function fakeApi(entries: TimelineEntry[], usage: Record<string, number>, parentEntries: TimelineEntry[] = []) {
    const sent: string[] = [];
    const toParent: string[] = [];
    const sendOptions: Array<{ id: string; activeTurnBehavior?: string }> = [];
    const api: AgentApi = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { provider: "codex", model: "gpt-5.5", lastUsage: usage } }),
          timeline: { refetch: async () => ({ entries: id === "parent" ? parentEntries : entries }) },
          send: async (text: string, options) => {
            sendOptions.push({ id, activeTurnBehavior: options?.activeTurnBehavior });
            (id === "parent" ? toParent : sent).push(text);
          },
        }),
      },
    };
    return { api, sent, toParent, sendOptions };
  }

  const noStructure = { repoRoot: async () => null, repoIdentity: async () => null, turnFindings: async () => [], overlap: async () => [] };

  const child = (id: string, name: string, extra: Record<string, unknown> = {}): HookAgent => ({ id, parentAgentId: "parent", provider: "codex", cwd: dir, title: `@${name} · task`, metadata: { teamwork: { name, ...extra } } });
  const config = (system1: Partial<TeamworkConfig["system1"]> = {}): TeamworkConfig => ({ ...DEFAULT_CONFIG, system1: { ...DEFAULT_CONFIG.system1, ...system1 } });

  it("keeps Zeno across Wave Orchestrator tabs without numbering and honors explicit Daishinkan/Beerus subagent titles", () => {
    const teamwork = new Teamwork(store, config());
    const zeno1 = teamwork.beforeCreate({ config: { title: "Ship feature" }, metadata: { "teamwork.mode": "wave" } });
    assert.equal(zeno1?.config.title, "Zeno · Ship feature");
    const zeno2 = teamwork.beforeCreate({ config: { title: "Second wave" }, metadata: { "teamwork.mode": "wave" } });
    assert.equal(zeno2?.config.title, "Zeno · Second wave");
    const lead1 = teamwork.beforeCreate({ config: { title: "Daishinkan · U6 & U7" } });
    assert.equal(lead1?.config.title, "Daishinkan · U6 & U7");
    const lead2 = teamwork.beforeCreate({ config: { title: "@daishinkan · U11" } });
    assert.equal(lead2?.config.title, "Daishinkan-2 · U11");
    // Workspace-scoped Daishinkan: fresh workspace gets clean `Daishinkan`, concurrent 2nd in same cwd gets `Daishinkan-2`, archived 1st frees `Daishinkan`.
    const wsA1 = teamwork.beforeCreate({ config: { title: "Daishinkan · Repo A", cwd: "D:/repo-a" } });
    assert.equal(wsA1?.config.title, "Daishinkan · Repo A");
    const wsA2 = teamwork.beforeCreate({ config: { title: "Daishinkan · Repo A parallel", cwd: "D:/repo-a" } });
    assert.equal(wsA2?.config.title, "Daishinkan-2 · Repo A parallel");
    const wsB1 = teamwork.beforeCreate({ config: { title: "Daishinkan · Repo B", cwd: "D:/repo-b" } });
    assert.equal(wsB1?.config.title, "Daishinkan · Repo B");
    const worker = teamwork.beforeCreate({ config: { title: "@beerus · U7" } });
    assert.equal(worker?.config.title, "Beerus · U7");
    const nonWaveZeno = teamwork.beforeCreate({ config: { title: "@zeno · hijack" } });
    assert.doesNotMatch(nonWaveZeno?.config.title ?? "", /^Zeno\b/);
    const customPrefix = teamwork.beforeCreate<{ config: { title: string }; metadata?: Record<string, unknown> }>({ config: { title: "@backend-outbound · Campaign TTS & Workflow Core" } });
    const assigned = (customPrefix?.metadata?.teamwork as { name: string }).name;
    assert.ok(DRAGON_BALL_NAMES.includes(assigned as never), `expected Dragon Ball alias, got ${assigned}`);
    assert.equal(customPrefix?.config.title, `${displayName(assigned)} · Campaign TTS & Workflow Core`);
  });

  it("tags new agents with their alias and role, skips internal ones, and does not reuse an ended agent's alias", async () => {
    const teamwork = new Teamwork(store, config());
    const first = teamwork.beforeCreate({ config: { title: "Fix login" }, metadata: { teamwork: { name: "kavo", role: "implementer" } } });
    assert.equal(first?.config.title, "Kavo implementer · Fix login");
    await teamwork.created(child("a1", "kavo"));
    teamwork.ended("a1");
    const second = teamwork.beforeCreate({ config: { title: "Review" }, metadata: { "teamwork.name": "kavo" } });
    assert.match(second?.config.title ?? "", /^(?!Kavo )[A-Z][a-z0-9-]+ · Review$/);
    assert.equal(teamwork.beforeCreate({ config: { title: "commit message", internal: true } }), undefined);
  });

  it("records a turn's usage, tools and failures", async () => {
    const teamwork = new Teamwork(store, config());
    await teamwork.created(child("a1", "hugo"));
    teamwork.turnStarted("a1", "t1");
    const { api } = fakeApi([say("go", "user_message"), shell("c1", "npm test", 2), say("Done.")], { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 40 });
    await teamwork.turnEnded(api, child("a1", "hugo"), "t1", { kind: "completed" });
    const row = store.db.prepare("SELECT outcome, input_tokens, cached_tokens, cache_ratio, tool_calls, shell_failures, model FROM turns").get() as Record<string, unknown>;
    assert.deepEqual({ ...row }, { outcome: "completed", input_tokens: 1000, cached_tokens: 600, cache_ratio: 0.6, tool_calls: 1, shell_failures: 1, model: "gpt-5.5" });
  });

  it("System 1 is off by default and sends nothing", async () => {
    const teamwork = new Teamwork(store, config());
    const { api, sent } = fakeApi([edit("e1", "src/a.ts", "catch {}"), say("Done.")], {});
    await teamwork.turnEnded(api, child("a1", "hugo"), "t1", { kind: "completed" });
    assert.equal(sent.length, 0);
  });

  it("System 1 sends one follow-up, hands an unresolved second round on, and forwards the revised reply to the parent", async () => {
    const teamwork = new Teamwork(store, config({ enabled: true, maxRounds: 1 }), noStructure);
    const agent = child("a1", "hugo");
    const first = fakeApi([say("Fix it", "user_message"), edit("e1", "src/a.ts", "catch {}"), say("Done.")], {});
    await teamwork.turnEnded(first.api, agent, "t1", { kind: "completed" });
    assert.equal(first.sent.length, 1);
    assert.equal(first.toParent.length, 0);
    const second = fakeApi([say(first.sent[0]!, "user_message"), edit("e2", "src/a.ts", "catch {}"), say("It is fine.")].map(e => ({ ...e, turnId: "t2" })), {});
    await teamwork.turnEnded(second.api, agent, "t2", { kind: "completed" });
    assert.equal(second.sent.length, 0);
    assert.equal(second.toParent.length, 1);
    assert.equal(second.toParent[0], "Update from @hugo (agent a1). I checked its last reply and found that in src/a.ts, an error is caught and dropped: `catch {}`.\n\nIt answered:\n\nIt is fine.");
    const actions = store.db.prepare("SELECT action, round FROM findings ORDER BY id").all().map((r) => `${(r as { action: string }).action}:${(r as { round: number }).round}`);
    assert.deepEqual(actions, ["sent:1", "handed-on:1", "forwarded:0"]);
  });

  it("does not forward when Paseo told the parent it keeps watching the child", async () => {
    const teamwork = new Teamwork(store, config({ enabled: true }), noStructure);
    const agent = child("a1", "hugo");
    const first = fakeApi([edit("e1", "src/a.ts", "catch {}"), say("Done.")], {});
    await teamwork.turnEnded(first.api, agent, "t1", { kind: "completed" });
    const notice: TimelineEntry = { item: { type: "user_message", text: "Agent a1 (@hugo · task) finished.\n\nIt still has queued messages. You will be notified again when it settles." } };
    const second = fakeApi([say(first.sent[0]!, "user_message"), say("Removed the empty catch.")].map(e => ({ ...e, turnId: "t2" })), {}, [notice]);
    await teamwork.turnEnded(second.api, agent, "t2", { kind: "completed" });
    assert.equal(second.toParent.length, 0);
    const control = fakeApi([say(first.sent[0]!, "user_message"), say("Removed the empty catch.")].map(e => ({ ...e, turnId: "t3" })), {});
    await teamwork.turnEnded(control.api, agent, "t3", { kind: "completed" });
    assert.equal(control.toParent.length, 1, "without the notice the reply is forwarded");
  });

  it("sends structural findings, but only records the ones marked notify: false", async () => {
    const calls: Array<[string, string[]]> = [];
    const structure = {
      repoRoot: async () => dir,
      repoIdentity: async () => "repo",
      overlap: async () => [],
      turnFindings: async (_root: string, changed: Map<string, string[]>) => {
        calls.push([...changed.entries()][0]!);
        return [
          { check: "import-cycle", file: "src/a.ts", evidence: "src/a.ts imports ./b, closing the cycle src/a.ts -> src/b.ts", notify: true },
          { check: "wide-blast", file: "src/a.ts", evidence: "20 files depend on it", notify: false },
        ];
      },
    };
    const teamwork = new Teamwork(store, config({ enabled: true }), structure);
    const { api, sent } = fakeApi([edit("e1", join(dir, "src", "a.ts"), 'import { b } from "./b";'), say("Done.")], {});
    await teamwork.turnEnded(api, child("a1", "hugo"), "t1", { kind: "completed" });
    assert.deepEqual(calls, [["src/a.ts", ['import { b } from "./b";']]]);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /found one thing to look at:\n- src\/a\.ts: src\/a\.ts imports \.\/b/);
    assert.doesNotMatch(sent[0]!, /wide-blast/);
    const actions = store.db.prepare("SELECT check_id, action FROM findings ORDER BY id").all().map((r) => `${(r as { check_id: string }).check_id}:${(r as { action: string }).action}`);
    assert.deepEqual(actions, ["wide-blast:noted", "import-cycle:sent"]);
  });

  it("resolves nested git repos from edited file paths and computes duration_ms from timeline timestamp after reload", async () => {
    const nested = join(dir, "nested-app");
    const calls: Array<[string, string[]]> = [];
    const structure = {
      repoRoot: async (cwd: string) => (cwd.replace(/\\/g, "/").includes("nested-app") ? nested : null),
      repoIdentity: async (cwd: string) => (cwd.replace(/\\/g, "/").includes("nested-app") ? "repo:nested-app" : null),
      overlap: async () => [],
      turnFindings: async (root: string, changed: Map<string, string[]>) => {
        calls.push([root, [...changed.keys()]]);
        return [];
      },
    };
    const teamwork = new Teamwork(store, config({ enabled: true }), structure);
    const ts = new Date(Date.now() - 4500).toISOString();
    const editEntry: TimelineEntry = { ...edit("e1", join(nested, "src", "campaign.ts"), "export const ok = true;"), timestamp: ts };
    const { api } = fakeApi([editEntry, say("Done.")], {});
    // Intentionally omit turnStarted() to simulate a plugin reload mid-turn.
    await teamwork.turnEnded(api, child("nested-1", "whis"), "t1", { kind: "completed" });
    assert.deepEqual(calls, [[nested, ["src/campaign.ts"]]]);
    const changes = store.db.prepare("SELECT repo, path FROM changes WHERE agent_id = 'nested-1'").all() as Array<{ repo: string; path: string }>;
    assert.deepEqual(changes.map(r => ({ ...r })), [{ repo: "repo:nested-app", path: "src/campaign.ts" }]);
    const turn = store.db.prepare("SELECT started_at, duration_ms FROM turns WHERE agent_id = 'nested-1'").get() as { started_at: string | null; duration_ms: number | null };
    assert.equal(turn.started_at, ts);
    assert.ok(typeof turn.duration_ms === "number" && turn.duration_ms >= 0, `expected non-negative duration_ms, got ${turn.duration_ms}`);
  });

  it("deduplicates duplicate turnEnded callbacks and preserves full prompts beyond 4000 chars", async () => {
    const teamwork = new Teamwork(store, config({ enabled: true }), noStructure);
    const longPrompt = `${"A".repeat(4050)}TAIL_MARKER`;
    const entries = [say(longPrompt, "user_message"), edit("e1", "src/a.ts", "catch {}"), say("Done.")];
    const { api, sent } = fakeApi(entries, { inputTokens: 11000, cachedInputTokens: 7073, outputTokens: 200 });
    const worker = child("d1", "whis");
    await Promise.all([
      teamwork.turnEnded(api, worker, "t1", { kind: "completed" }),
      teamwork.turnEnded(api, worker, "t1", { kind: "completed" }),
    ]);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE agent_id = 'd1'").get() as { n: number }).n, 1);
    assert.equal(sent.length, 1, "duplicate callback must not send a second System 1 follow-up");
    assert.equal(store.taskPrompt("d1"), longPrompt);
    assert.equal(cacheRatio({ input: 11000, cached: 7073 }, "agy"), 7073 / 18073);
    assert.equal(cacheRatio({ input: 11000, cached: 7073 }, "antigravity"), 7073 / 18073);
    assert.equal(cacheRatio({ input: 11000, cached: 7073 }, "codex"), 7073 / 11000);
  });

  it("applies Wave Orchestrator prompt on any provider only when teamwork.mode is wave", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "teamwork-plugin-"));
    const previous = process.env.TEAMWORK_HOME;
    process.env.TEAMWORK_HOME = tmp;
    const hooks = new Map<string, (event: any) => Promise<any>>();
    const server = { addHook(name: string, fn: any) { hooks.set(name, fn); return () => {}; } } as unknown as PluginServerContext;
    const close = contribute(server);
    try {
      const open = hooks.get("agent.open.before")!;
      assert.ok(open);
      const base = { purpose: "interactive", background: false, labels: {}, metadata: {}, env: { EXISTING: "1" }, appendSystemPrompt: ["Keep"] };
      assert.equal(await open({ request: base }), undefined, "direct tabs stay untouched");
      assert.equal(await open({ request: { ...base, metadata: { "teamwork.mode": "wave" }, labels: { "paseo.parent-agent-id": "p1" } } }), undefined, "child workers never inherit orchestrator mode");
      assert.equal(await open({ request: { ...base, metadata: { "teamwork.mode": "wave" }, background: true } }), undefined, "background helpers stay untouched");
      const wave = await open({ request: { ...base, metadata: { "teamwork.mode": "wave" } } });
      assert.equal(wave.appendSystemPrompt[0], "Keep");
      assert.match(wave.appendSystemPrompt[1], /@zeno/);
      assert.match(wave.appendSystemPrompt[1], /Daishinkan/);
      assert.match(wave.appendSystemPrompt[1], /persistent `@daishinkan`/);
      assert.match(wave.appendSystemPrompt[1], /Never blindly pick `isDefault: true`/);
      assert.match(wave.appendSystemPrompt[1], /`codex` or `claude`/);
      assert.match(wave.appendSystemPrompt[1], /Be decisive—default to action, not confirmation/);
      assert.match(wave.appendSystemPrompt[1], /reuse it via `send_agent_prompt`/);
      assert.match(wave.appendSystemPrompt[1], /account_status/);
      assert.match(wave.appendSystemPrompt[1], /@whis/);
      assert.match(wave.appendSystemPrompt[1], /Analyze each subtask's difficulty, risk, and available quota\/headroom first/);
      assert.match(wave.appendSystemPrompt[1], /never call `create_workspace`/);
      assert.match(wave.appendSystemPrompt[1], /peer-to-peer cross-talk/);
      assert.match(wave.appendSystemPrompt[1], /never send routine progress updates/);
      assert.match(wave.appendSystemPrompt[1], /send_agent_prompt/);
      assert.equal(wave.env.EXISTING, "1");
      assert.equal(Buffer.from(wave.env.AGY_APPEND_SYSTEM_PROMPT_B64, "base64").toString("utf8"), wave.appendSystemPrompt[1]);
    } finally {
      close();
      if (previous === undefined) delete process.env.TEAMWORK_HOME; else process.env.TEAMWORK_HOME = previous;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps DBX MCP off by default, preserves an existing DBX entry, and skips history opens when enabled", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "teamwork-dbx-"));
    const previous = process.env.TEAMWORK_HOME;
    const previousDbx = process.env.TEAMWORK_DBX;
    process.env.TEAMWORK_HOME = tmp;
    delete process.env.TEAMWORK_DBX;
    const base = { provider: "agy", purpose: "interactive", background: false, labels: {}, metadata: {},
      env: {}, mcpServers: {} };
    try {
      // Off by default: interactive open with empty mcpServers returns undefined without trying to start DBX.
      const defaultHooks = new Map<string, (event: any) => Promise<any>>();
      const defaultClose = contribute({ addHook(name: string, fn: any) { defaultHooks.set(name, fn); return () => {}; } } as unknown as PluginServerContext);
      try {
        const open = defaultHooks.get("agent.open.before")!;
        assert.equal(await open({ request: base }), undefined);
      } finally {
        defaultClose();
      }

      // Opted in via config: preserves an agent's existing DBX entry and skips history opens.
      writeFileSync(join(tmp, "teamwork.json"), JSON.stringify({ dbx: { enabled: true } }), "utf8");
      const hooks = new Map<string, (event: any) => Promise<any>>();
      const close = contribute({ addHook(name: string, fn: any) { hooks.set(name, fn); return () => {}; } } as unknown as PluginServerContext);
      try {
        const open = hooks.get("agent.open.before")!;
        const existing = { type: "http", url: "http://127.0.0.1:9999/mcp" };
        assert.equal(await open({ request: { ...base, mcpServers: { dbx: existing } } }), undefined);
        assert.equal(await open({ request: { ...base, purpose: "history", mcpServers: {} } }), undefined);
      } finally {
        close();
      }
    } finally {
      if (previous === undefined) delete process.env.TEAMWORK_HOME; else process.env.TEAMWORK_HOME = previous;
      if (previousDbx === undefined) delete process.env.TEAMWORK_DBX; else process.env.TEAMWORK_DBX = previousDbx;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prunes detail older than the window but keeps turn summaries and one-time keys", async () => {
    const teamwork = new Teamwork(store, config(), noStructure);
    const { api } = fakeApi([edit("e1", "src/a.ts", "const a = 1;"), say("Done.")], {});
    await teamwork.turnEnded(api, child("p1", "hugo"), "t1", { kind: "completed" });
    store.recordEvent("p1", "gate", "{}");
    store.claimOnce("review:p1");
    const count = (table: string) => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    assert.equal(store.prune(30), 0, "nothing is old yet");
    assert.ok(count("tool_calls") > 0);
    const removed = store.prune(30, Date.now() + 31 * 86_400_000);
    assert.ok(removed >= 2);
    assert.equal(count("tool_calls"), 0);
    assert.equal(count("turns"), 1, "the turn summary stays");
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'once'").get() as { n: number }).n, 1);
    assert.equal(store.claimOnce("review:p1"), false, "a one-time key still holds after pruning");
  });

  it("records an xray failure and carries on with the other checks", async () => {
    const structure = { repoRoot: async () => dir, repoIdentity: async () => "repo", overlap: async () => [], turnFindings: async () => { throw new Error("xray: not found"); } };
    const teamwork = new Teamwork(store, config({ enabled: true }), structure);
    const { api, sent } = fakeApi([edit("e1", "src/a.ts", "catch {}"), say("Done.")], {});
    await teamwork.turnEnded(api, child("a1", "hugo"), "t1", { kind: "completed" });
    assert.equal(sent.length, 1);
    assert.equal((store.db.prepare("SELECT kind FROM events WHERE kind = 'xray-error'").get() as { kind: string }).kind, "xray-error");
  });

  it("preserves trimmed bounded stderr on xray-error from parallelCheck and structural checks", async () => {
    const longMsg = `Command failed: xray call ${"x".repeat(400)}`;
    const overlapErr = Object.assign(new Error(longMsg), { stderr: "  overlap root cause  \n" });
    const structuralErr = Object.assign(new Error("xray structural failed"), { stderr: `  ${"e".repeat(700)}  ` });
    const structure = {
      repoRoot: async () => dir,
      repoIdentity: async () => "repo",
      turnFindings: async () => { throw structuralErr; },
      overlap: async () => { throw overlapErr; },
    };
    const teamwork = new Teamwork(store, config({ enabled: true }), structure);
    await teamwork.created(child("x1", "ada"));
    await teamwork.created(child("x2", "kavo"));
    store.recordChanges("x1", "repo", ["src/b.ts"], 1, ["src/b.ts"]);
    const { api } = fakeApi([edit("e1", "src/a.ts", "export const a = 1;"), say("Done.")], {});
    await teamwork.turnEnded(api, child("x2", "kavo"), "t1", { kind: "completed" });
    const rows = store.db.prepare("SELECT detail FROM events WHERE kind = 'xray-error' ORDER BY id").all() as Array<{ detail: string }>;
    assert.equal(rows.length, 2);
    assert.match(rows[0]!.detail, /^xray structural failed \| stderr: e+$/);
    assert.ok(rows[0]!.detail.length <= 500, `expected bounded detail, got ${rows[0]!.detail.length}`);
    assert.match(rows[1]!.detail, /Command failed: xray call /);
    assert.match(rows[1]!.detail, /\| stderr: overlap root cause$/);
    assert.ok(rows[1]!.detail.length <= 500, `expected bounded detail, got ${rows[1]!.detail.length}`);
  });

  it("tells the parent once when two siblings change files that depend on each other", async () => {
    const calls: Array<{ groups: string[][]; labels?: string[] }> = [];
    const structure = {
      repoRoot: async () => dir,
      repoIdentity: async () => "repo",
      turnFindings: async () => [],
      overlap: async (_root: string, groups: string[][], options?: { labels?: string[] }) => {
        calls.push({ groups, labels: options?.labels });
        return groups.length > 1 ? [{ groups: [1, 2], reasons: ["@ada changes src/b.ts, which depends on src/a.ts that @kavo changes"] }] : [];
      },
    };
    const teamwork = new Teamwork(store, config({ enabled: true }), structure);
    await teamwork.created(child("s1", "ada"));
    await teamwork.created(child("s2", "kavo"));
    const first = fakeApi([edit("e1", "src/b.ts", "export const b = 2;"), say("Done.")], {});
    await teamwork.turnEnded(first.api, child("s1", "ada"), "t1", { kind: "completed" });
    assert.equal(first.toParent.length, 0, "no sibling has changed anything yet");
    const second = fakeApi([edit("e2", "src/a.ts", "export const a = 3;"), say("Done.")], {});
    await teamwork.turnEnded(second.api, child("s2", "kavo"), "t1", { kind: "completed" });
    assert.deepEqual(calls.at(-1), { groups: [["src/a.ts"], ["src/b.ts"]], labels: ["@kavo", "@ada"] });
    assert.equal(
      second.toParent[0],
      "Heads-up: @kavo and @ada are changing files that depend on each other, so their work may not fit together even if it merges cleanly:\n- @ada changes src/b.ts, which depends on src/a.ts that @kavo changes\n\nWorth checking the two together before you accept both.",
    );
    assert.deepEqual(second.sendOptions, [{ id: "parent", activeTurnBehavior: "queue" }], "overlap notice must queue behind active parent turns instead of interrupting them");
    const again = fakeApi([edit("e3", "src/a.ts", "export const a = 4;"), say("Done.")], {});
    await teamwork.turnEnded(again.api, child("s2", "kavo"), "t1", { kind: "completed" });
    assert.equal(again.toParent.length, 0, "the same overlap is reported once");
    teamwork.ended("s1");
    assert.deepEqual(store.siblingChanges("s2", "parent", "repo"), [], "an archived sibling no longer counts");
  });

  it("records a task for each child agent: brief, status, result, and abandonment on archive", async () => {
    const teamwork = new Teamwork(store, config(), noStructure);
    await teamwork.created(child("c1", "kavo", { role: "implementer" }));
    await teamwork.created({ ...child("r1", "mirel"), parentAgentId: null });
    const { api } = fakeApi([say("Fix the login bug in src/auth.ts", "user_message"), say("Fixed it.")], {});
    await teamwork.turnEnded(api, child("c1", "kavo", { role: "implementer" }), "t1", { kind: "completed" });
    const row = store.db.prepare("SELECT parent_id, role, brief, status, turns, result FROM tasks WHERE agent_id = 'c1'").get() as Record<string, unknown>;
    assert.deepEqual({ ...row }, { parent_id: "parent", role: "implementer", brief: "Fix the login bug in src/auth.ts", status: "done", turns: 1, result: "Fixed it." });
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE agent_id = 'r1'").get() as { n: number }).n, 0, "a root agent is not a task");
    // A prompt sent by another agent is an `agent_message` entry; it is the brief, not a tool call.
    await teamwork.created(child("c2", "zuno"));
    const delegated = { item: { type: "tool_call", callId: "paseo-agent-message:1", name: "agent_message", status: "completed", agentMessage: { text: "Add hello.txt" }, detail: { type: "plain_text", text: "Add hello.txt" } } };
    const second = fakeApi([delegated, say("\n\n---\n\nAdded hello.txt.")], {});
    await teamwork.turnEnded(second.api, child("c2", "zuno"), "t1", { kind: "completed" });
    assert.deepEqual({ ...(store.db.prepare("SELECT brief, result FROM tasks WHERE agent_id = 'c2'").get() as object) }, { brief: "Add hello.txt", result: "Added hello.txt." });
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE name = 'agent_message'").get() as { n: number }).n, 0);
    teamwork.turnStarted("c1", "t2");
    teamwork.ended("c1");
    assert.equal((store.db.prepare("SELECT status FROM tasks WHERE agent_id = 'c1'").get() as { status: string }).status, "abandoned");
  });

  it("System 1 leaves root agents alone unless scope is all, and honours a per-agent off switch", async () => {
    const teamwork = new Teamwork(store, config({ enabled: true }));
    const entries = [edit("e1", "src/a.ts", "catch {}"), say("Done.")];
    const root = fakeApi(entries, {});
    await teamwork.turnEnded(root.api, { ...child("r1", "hugo"), parentAgentId: null }, "t1", { kind: "completed" });
    const off = fakeApi(entries, {});
    await teamwork.turnEnded(off.api, child("a2", "ada", { system1: "off" }), "t1", { kind: "completed" });
    assert.equal(root.sent.length + off.sent.length, 0);
  });

  it("System 1 never messages SLP seats, even when asked to per agent", async () => {
    const teamwork = new Teamwork(store, config({ enabled: true, scope: "all" }));
    const { api, sent } = fakeApi([edit("e1", "src/a.ts", "catch {}"), say("Done.")], {});
    await teamwork.turnEnded(api, { ...child("s1", "kavo", { system1: "on" }), provider: "slp-peer-agy" }, "t1", { kind: "completed" });
    assert.equal(sent.length, 0);
  });

  it("ignores completed sequential Waves in parallelCheck, batches concurrent overlaps, and forwards duplicate-route", async () => {
    const structure = {
      repoRoot: async () => dir,
      repoIdentity: async () => "repo",
      turnFindings: async () => [{ check: "duplicate-route", file: "api.py", evidence: "duplicate route GET /items", notify: true }],
      overlap: async (_root: string, groups: string[][], options?: { labels?: string[] }) => {
        if (groups.length <= 1) return [];
        return groups.slice(1).map((_, idx) => ({
          groups: [1, idx + 2],
          reasons: [`${options?.labels?.[idx + 1] ?? "peer"} overlaps with ${options?.labels?.[0] ?? "me"}`],
        }));
      },
    };
    const teamwork = new Teamwork(store, config({ enabled: true }), structure);
    // Wave 1 agent finishes BEFORE Wave 2 is even created (unarchived, status='done').
    teamwork.created(child("w1", "whis"));
    await teamwork.turnEnded(fakeApi([edit("e1", "src/a.ts", "export const a = 1;"), say("Done.")], {}).api, child("w1", "whis"), "t1", { kind: "completed" });
    // Push w1's authored_at into the past so Wave 2 created_at is strictly later.
    store.db.prepare("UPDATE changes SET authored_at = '2026-01-01T00:00:00.000Z' WHERE agent_id = 'w1'").run();

    // Wave 2 spawns three concurrent agents (w2a, w2b, w2c).
    teamwork.created(child("w2a", "vados"));
    teamwork.created(child("w2b", "beerus"));
    teamwork.created(child("w2c", "champa"));
    const resA = fakeApi([edit("e2", "src/b.ts", "export const b = 1;"), say("Done.")], {});
    await teamwork.turnEnded(resA.api, child("w2a", "vados"), "t1", { kind: "completed" });
    assert.equal(resA.toParent.length, 0, "completed sequential Wave 1 sibling must not trigger parallel-overlap");
    assert.equal(resA.sent.length, 1);
    assert.match(resA.sent[0]!, /duplicate route GET \/items/);

    // w2b edits src/c.ts concurrently with w2a; then w2c overlaps with BOTH w2a and w2b -> batched into ONE message.
    await teamwork.turnEnded(fakeApi([edit("e3", "src/c.ts", "export const c = 1;"), say("Done.")], {}).api, child("w2b", "beerus"), "t1", { kind: "completed" });
    const resC = fakeApi([edit("e4", "src/d.ts", "export const d = 1;"), say("Done.")], {});
    await teamwork.turnEnded(resC.api, child("w2c", "champa"), "t1", { kind: "completed" });
    assert.equal(resC.toParent.length, 1, "multiple overlapping siblings must be batched into one parent message");
    assert.match(resC.toParent[0]!, /@vados, @beerus|@beerus, @vados/);

    // Second turn on w2c touching a new file must NOT re-spam the same already-warned pairs.
    const resC2 = fakeApi([edit("e5", "src/e.ts", "export const e = 1;"), say("Done.")], {});
    await teamwork.turnEnded(resC2.api, child("w2c", "champa"), "t2", { kind: "completed" });
    assert.equal(resC2.toParent.length, 0, "pair-level dedup prevents repeat spam on later turns");
  });
});

describe("config and CLI", () => {
  it("reads teamwork.json and lets the environment override it", () => {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-config-"));
    writeFileSync(join(dir, "teamwork.json"), JSON.stringify({ names: false, system1: { enabled: true, maxRounds: 2 } }));
    const config = loadConfig(dir, { TEAMWORK_SYSTEM1: "0" });
    assert.deepEqual([config.names, config.dbx.enabled, config.system1.enabled, config.system1.maxRounds, config.system1.scope], [false, false, false, 2, "children"]);
    assert.equal(loadConfig(dir, { TEAMWORK_DBX: "1" }).dbx.enabled, true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads DBX settings from a UTF-8 file with a BOM", () => {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-config-bom-"));
    try {
      writeFileSync(join(dir, "teamwork.json"), `\uFEFF${JSON.stringify({ dbx: { enabled: true, endpointFile: "C:/dbx-mcp.json" } })}`);
      assert.deepEqual(loadConfig(dir, {}).dbx, { enabled: true, endpointFile: "C:/dbx-mcp.json" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers tasks and sql from the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teamwork-cli-"));
    const store = new Store(dir);
    store.upsertAgent({ id: "a1b2c3d4e5", name: "hugo", role: "implementer", title: null, provider: "codex", parentId: "p1", cwd: dir });
    store.openTask("a1b2c3d4e5", "p1", "implementer");
    store.close();
    const run = (...args: string[]) => execFileSync(process.execPath, ["bin/teamwork.mjs", ...args], { env: { ...process.env, TEAMWORK_HOME: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    assert.match(run("tasks"), /@hugo\s+implementer\s+running/);
    assert.match(run("tasks", "-n", "notanumber"), /@hugo\s+implementer\s+running/);
    assert.deepEqual(JSON.parse(run("sql", "SELECT name FROM agents", "--json")), [{ name: "hugo" }]);
    rmSync(dir, { recursive: true, force: true });
  });
});
