import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { mergeCheck, normalizePath, overlap, relativePath, turnFindings } from "../server/structure.mjs";

describe("paths as harnesses report them", () => {
  it("reads agy's /C:/ form and file:// URLs", () => {
    assert.equal(normalizePath("/C:/Users/PC/repo/src/b.ts"), "C:/Users/PC/repo/src/b.ts");
    assert.equal(normalizePath("file:///C:/Users/PC/my%20repo/a.ts"), "C:/Users/PC/my repo/a.ts");
    assert.equal(normalizePath("src/b.ts"), "src/b.ts");
    if (process.platform === "win32") assert.equal(relativePath("C:\\Users\\PC\\repo", "/C:/Users/PC/repo/src/b.ts"), "src/b.ts");
  });
});

const hasXray = spawnSync("xray", ["--version"], { encoding: "utf8" }).status === 0;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const ROUTES = (extra: string) => `import express from "express";
import { requireAuth } from "./auth";
const router = express.Router();
router.get("/users", requireAuth, (req, res) => res.json([]));
router.get("/orders", requireAuth, (req, res) => res.json([]));
router.get("/invoices", requireAuth, (req, res) => res.json([]));
${extra}
export default router;
`;

describe("structural checks with xray", { skip: hasXray ? false : "xray is not installed" }, () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "teamwork-xray-"));
    write(root, {
      "package.json": JSON.stringify({ name: "probe", dependencies: { express: "4.0.0" } }),
      "src/auth.ts": "export function requireAuth(req: any, res: any, next: any) { next(); }\n",
      "src/a.ts": 'import { b } from "./b";\nexport const a = () => b();\n',
      "src/b.ts": "export const b = () => 1;\n",
      "src/c.ts": 'import { a } from "./a";\nexport const c = () => a();\n',
      "src/routes.ts": ROUTES(""),
    });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  it("reports a cycle closed by an added import, and a new route missing its siblings' guard", async () => {
    write(root, { "src/b.ts": 'import { c } from "./c";\nexport const b = () => c();\n', "src/routes.ts": ROUTES('router.delete("/users/:id", (req, res) => res.json({}));') });
    const findings = await turnFindings(root, new Map([
      ["src/b.ts", ['import { c } from "./c";', "export const b = () => c();"]],
      ["src/routes.ts", ['router.delete("/users/:id", (req, res) => res.json({}));']],
    ]));
    assert.deepEqual(findings.map((f) => `${f.check}:${f.file}:${f.notify}`).sort(), ["import-cycle:src/b.ts:true", "unguarded-route:src/routes.ts:true"]);
    assert.equal(findings.find((f) => f.check === "unguarded-route")!.evidence, "the new route DELETE /users/:id (line 7) has no requireAuth, though 3 of its 3 sibling routes do");
    assert.equal(findings.find((f) => f.check === "import-cycle")!.evidence, "the new import of ./c closes an import cycle: src/a.ts → src/b.ts → src/c.ts → src/a.ts");
  });

  it("ignores an old cycle in a file the turn touched without adding the import", async () => {
    const findings = await turnFindings(root, new Map([["src/b.ts", ["// a comment"]]]));
    assert.deepEqual(findings.filter((f) => f.check === "import-cycle"), []);
  });

  it("flags parallel groups whose files reach each other through imports", async () => {
    const conflicts = await overlap(root, [["src/b.ts"], ["src/a.ts"], ["src/auth.ts"]]);
    assert.deepEqual(conflicts.map((c) => c.groups), [[1, 2]]);
    assert.ok(conflicts[0]!.reasons.some((reason) => reason.includes("src/a.ts")));
    assert.deepEqual(await overlap(root, [["src/auth.ts"], ["src/c.ts"]]), [], "auth.ts and c.ts do not reach each other");
    assert.deepEqual((await overlap(root, [["src/auth.ts"], ["src/auth.ts"]]))[0]!.reasons, ["both change src/auth.ts"]);
  });

  it("merge-check reports only cycles and route gaps the base did not have", async () => {
    git(root, "checkout", "-qb", "feature");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "parallel work merged");
    const result = await mergeCheck(root, { base: "main" });
    assert.equal(result.baselineChecked, true);
    assert.deepEqual(result.cycles.map((cycle: { files: string[] }) => [...cycle.files].sort()), [["src/a.ts", "src/b.ts", "src/c.ts"]]);
    assert.deepEqual(result.anomalies.map((anomaly: { outlier_route: string }) => anomaly.outlier_route), ["DELETE /users/:id"]);
    const again = await mergeCheck(root, { base: "feature" });
    assert.deepEqual([again.cycles.length, again.anomalies.length], [0, 0], "nothing new against a base that already has them");
    assert.equal(git(root, "worktree", "list").trim().split("\n").length, 1, "the baseline worktree is removed");
  });

  it("refuses a base revision that git would read as an option", async () => {
    await assert.rejects(() => mergeCheck(root, { base: "--upload-pack=calc" }), /not a Git revision/);
    await assert.rejects(() => mergeCheck(root, { base: "main; rm -rf /" }), /not a Git revision/);
  });

  it("exposes overlap and merge-check on the CLI with exit code 2 on findings", () => {
    const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "teamwork.mjs"), ...args, "--root", root], { encoding: "utf8" });
    const clash = cli("overlap", "src/b.ts", "src/a.ts");
    assert.equal(clash.status, 2);
    assert.match(clash.stdout, /groups 1 and 2 overlap/);
    const clear = cli("overlap", "src/auth.ts", "src/c.ts");
    assert.equal(clear.status, 0);
    const merged = cli("merge-check", "--base", "main");
    assert.equal(merged.status, 2);
    assert.match(merged.stdout, /import cycle: .*src\/a\.ts/);
    assert.match(merged.stdout, /unguarded route: DELETE \/users\/:id/);
  });

  it("reports duplicate route registrations distinctly instead of printing an empty missing-guard list", async () => {
    const dupRoot = mkdtempSync(join(tmpdir(), "teamwork-xray-dup-"));
    try {
      write(dupRoot, {
        "api.py": [
          "from fastapi import FastAPI",
          "app = FastAPI()",
          '@app.get("/users")',
          "def first(): return []",
          '@app.get("/users")',
          'def second(): return ["dup"]',
          "",
        ].join("\n"),
      });
      const findings = await turnFindings(dupRoot, new Map([
        ["api.py", ['@app.get("/users")', 'def second(): return ["dup"]']],
      ]));
      const dup = findings.find((f) => f.check === "duplicate-route");
      assert.ok(dup, `expected duplicate-route finding, got: ${JSON.stringify(findings)}`);
      assert.equal(dup.notify, true);
      assert.match(dup.evidence, /duplicate method and path/);
      assert.doesNotMatch(dup.evidence, /has no ,/);
    } finally {
      rmSync(dupRoot, { recursive: true, force: true });
    }
  });
});
