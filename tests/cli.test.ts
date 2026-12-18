import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  detectLocalGitHubRepo, parseGitHubRemoteUrl, readLocalWorkspace, writeFileAtomic,
} from "../src/workspace/local.js";

const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "skive-cli-"));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

const CI = `# Main CI
name: CI
on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # full history
      - uses: actions/setup-node@v4
        with:
          node-version: 20 # LTS
      - run: npm install
      - run: npm test
`;

const LINT = `name: Lint
on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
`;

const RELEASE = `name: Release
on:
  push:
    tags: ["v*"]
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npm publish
`;

const WORKFLOW_PATHS = [".github/workflows/ci.yml", ".github/workflows/lint.yml", ".github/workflows/release.yaml"];

function fixtureRepo() {
  return writeFiles(tempDir(), {
    "package.json": "{}\n",
    "package-lock.json": "{}\n",
    "README.md": "# demo\n",
    ".github/workflows/ci.yml": CI,
    ".github/workflows/lint.yml": LINT,
    ".github/workflows/release.yaml": RELEASE,
  });
}

function readWorkflows(root: string) {
  return WORKFLOW_PATHS.map(file => readFileSync(path.join(root, file), "utf8"));
}

async function cli(argv: readonly string[], cwd = tempDir()) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    cwd,
    env: {},
    stdout: text => { stdout += text; },
    stderr: text => { stderr += text; },
  });
  return { code, stdout, stderr };
}

function json(stdout: string): unknown {
  return JSON.parse(stdout);
}

describe("argument parsing", () => {
  it.each([["--help"], ["-h"]])("%s prints usage and exits 0", async flag => {
    const result = await cli([flag]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("Usage: skive [owner/repo] [options]");
    for (const option of ["--runs <N>", "--diff", "--apply", "--apply-unsafe", "--offline", "--format <format>"]) {
      expect(result.stdout).toContain(option);
    }
  });

  it.each([["--version"], ["-v"]])("%s prints the version and exits 0", async flag => {
    expect(await cli([flag])).toEqual({ code: 0, stdout: "0.1.0\n", stderr: "" });
  });

  it.each([
    [["--nope"], "unknown option '--nope'"],
    [["-x"], "unknown option '-x'"],
    [["a/b", "c/d"], "unexpected argument 'c/d'"],
    [["not a repo"], "'not a repo' is not a GitHub owner/repo"],
    [["--runs", "0"], "--runs must be a positive integer, got '0'"],
    [["--runs", "-3"], "--runs must be a positive integer, got '-3'"],
    [["--runs=1.5"], "--runs must be a positive integer, got '1.5'"],
    [["--runs", "abc"], "--runs must be a positive integer, got 'abc'"],
    [["--offline", "--runs"], "argument missing"],
    [["--format", "xml"], "--format must be text, md, or json, got 'xml'"],
    [["--diff=yes"], "'--diff' does not take an argument"],
    [["owner/repo", "--apply"], "--apply edits local workflow files, so it cannot target owner/repo"],
    [["owner/repo", "--apply-unsafe"], "--apply-unsafe edits local workflow files, so it cannot target owner/repo"],
    [["owner/repo", "--offline"], "--offline analyzes local workflows only, so it cannot profile owner/repo"],
  ])("rejects %j with exit 1", async (argv, message) => {
    const result = await cli(argv);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain(`skive: `);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain("Run `skive --help` for usage.");
  });

  it("explains how to proceed when no repository can be detected", async () => {
    const result = await cli([]);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain("no GitHub origin remote found");
    expect(result.stderr).toContain("`skive owner/repo`");
    expect(result.stderr).toContain("`skive --offline`");
  });
});

describe("parseGitHubRemoteUrl", () => {
  it.each([
    ["https://github.com/acme/widgets", "acme/widgets"],
    ["https://github.com/acme/widgets.git", "acme/widgets"],
    ["https://github.com/acme/widgets/", "acme/widgets"],
    ["http://github.com/acme/widgets.git", "acme/widgets"],
    ["https://x-access-token:secret@github.com/acme/widgets.git", "acme/widgets"],
    ["HTTPS://GitHub.com/acme/my.repo.git", "acme/my.repo"],
    ["git@github.com:acme/widgets.git", "acme/widgets"],
    ["git@github.com:acme/widgets", "acme/widgets"],
    ["ssh://git@github.com/acme/widgets.git", "acme/widgets"],
    ["ssh://git@github.com:22/acme/widgets", "acme/widgets"],
    ["  git@github.com:acme/widgets.git\n", "acme/widgets"],
    ["https://github.com/acme/widgets/tree/main", "acme/widgets"],
  ])("parses %s", (url, slug) => {
    expect(parseGitHubRemoteUrl(url)).toBe(slug);
  });

  it.each([
    "",
    "https://gitlab.com/acme/widgets.git",
    "https://github.com.evil.com/acme/widgets",
    "git@notgithub.com:acme/widgets.git",
    "https://evil.com/github.com/acme/widgets",
    "https://github.com/acme",
    "https://github.com/acme/widgets/unknown/extra",
    "acme/widgets",
  ])("rejects %j", url => {
    expect(parseGitHubRemoteUrl(url)).toBeUndefined();
  });
});

describe("detectLocalGitHubRepo", () => {
  const config = (remotes: string) => `[core]\n\tbare = false\n${remotes}[branch "main"]\n\tremote = origin\n`;

  it("reads the origin remote from .git/config", () => {
    const repo = writeFiles(tempDir(), {
      ".git/config": config(`[remote "upstream"]\n\turl = https://github.com/other/fork.git\n`
        + `[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`),
    });
    expect(detectLocalGitHubRepo(repo)).toBe("acme/widgets");
  });

  it("follows a worktree's gitdir and commondir to the shared config", () => {
    const main = writeFiles(tempDir(), {
      ".git/config": config(`[remote "origin"]\n\turl = https://github.com/acme/widgets\n`),
      ".git/worktrees/feature/commondir": "../..\n",
    });
    const worktree = writeFiles(tempDir(), { ".git": `gitdir: ${path.join(main, ".git", "worktrees", "feature")}\n` });
    expect(detectLocalGitHubRepo(worktree)).toBe("acme/widgets");
  });

  it("returns undefined without a GitHub origin", () => {
    const noOrigin = writeFiles(tempDir(), {
      ".git/config": config(`[remote "upstream"]\n\turl = https://github.com/acme/widgets.git\n`),
    });
    const notGitHub = writeFiles(tempDir(), {
      ".git/config": config(`[remote "origin"]\n\turl = git@gitlab.com:acme/widgets.git\n`),
    });
    expect(detectLocalGitHubRepo(noOrigin)).toBeUndefined();
    expect(detectLocalGitHubRepo(notGitHub)).toBeUndefined();
    expect(detectLocalGitHubRepo(tempDir())).toBeUndefined();
  });
});

describe("readLocalWorkspace", () => {
  it("reads sorted workflow files and lists repository files outside build output", () => {
    const repo = writeFiles(fixtureRepo(), {
      ".github/workflows/notes.md": "not a workflow\n",
      ".yarnrc.yml": "nodeLinker: pnp\n",
      "packages/web/package.json": "{}\n",
      "packages/web/pnpm-lock.yaml": "\n",
      "node_modules/left-pad/package.json": "{}\n",
      "packages/web/node_modules/x/package.json": "{}\n",
      "dist/package.json": "{}\n",
      "target/debug/Cargo.lock": "\n",
    });
    const { workflows, repoFiles } = readLocalWorkspace(repo);
    expect(workflows.map(workflow => workflow.path)).toEqual(WORKFLOW_PATHS);
    expect(workflows[0]?.raw).toBe(CI);
    expect([...repoFiles].sort()).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/lint.yml",
      ".github/workflows/notes.md",
      ".github/workflows/release.yaml",
      ".yarnrc.yml",
      "README.md",
      "package-lock.json",
      "package.json",
      "packages/web/package.json",
      "packages/web/pnpm-lock.yaml",
    ]);
  });

  it("returns no workflows outside a repository", () => {
    const { workflows, repoFiles } = readLocalWorkspace(tempDir());
    expect(workflows).toEqual([]);
    expect(repoFiles.size).toBe(0);
  });
});

describe("--offline", () => {
  it("prints findings and labeled diffs as text without touching the workflows", async () => {
    const repo = fixtureRepo();
    const result = await cli(["--offline", "--diff"], repo);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toMatch(/^skive \(offline\) · 3 workflows · [1-9]\d* safe, [1-9]\d* advisory\n\nFindings\n/);
    expect(result.stdout).toContain(" [safe] missing-node-cache · .github/workflows/ci.yml");
    expect(result.stdout).toContain(" [advisory] redundant-full-checkout · .github/workflows/ci.yml");
    expect(result.stdout).toContain("\n\nSafe diffs\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n");
    expect(result.stdout).toContain("\n\nAdvisory preview diffs (apply with --apply-unsafe)\n--- a/.github/workflows/ci.yml\n");
    expect(result.stdout).toContain("-          fetch-depth: 0 # full history");
    expect(readWorkflows(repo)).toEqual([CI, LINT, RELEASE]);
  });

  it("hints at --diff and --apply when diffs are not shown", async () => {
    const result = await cli(["--offline"], fixtureRepo());
    expect(result.stdout).not.toContain("Safe diffs");
    expect(result.stdout).toContain("Preview the edits with --diff. Write the safe edits with --apply");
  });

  it("renders a Markdown findings table and fenced diffs", async () => {
    const result = await cli(["--offline", "--diff", "--format", "md"], fixtureRepo());
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toMatch(/^## skive \(offline\)\n\n\*\*3 workflows · \d+ safe, \d+ advisory\*\*\n/);
    expect(result.stdout).toContain("| Rule | Tier | Workflow | Details |");
    expect(result.stdout).toContain("| `missing-node-cache` | safe | `.github/workflows/ci.yml` |");
    expect(result.stdout).toContain("### Safe diffs\n\n```diff\n--- a/.github/workflows/ci.yml\n");
    expect(result.stdout).toContain("### Advisory preview diffs (apply with --apply-unsafe)\n\n```diff\n");
  });

  it("emits valid JSON with per-workflow diffs", async () => {
    const result = await cli(["--offline", "--format", "json"], fixtureRepo());
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const report = json(result.stdout);
    expect(report).not.toHaveProperty("repo");
    expect(report).not.toHaveProperty("profile");
    expect(report).toMatchObject({
      mode: "offline",
      findings: expect.arrayContaining([expect.objectContaining({ ruleId: "missing-paths-ignore", tier: "advisory" })]),
      appliedFindings: expect.not.arrayContaining([expect.objectContaining({ tier: "advisory" })]),
      suggestedFindings: expect.arrayContaining([expect.objectContaining({ ruleId: "redundant-full-checkout" })]),
      workflows: WORKFLOW_PATHS.map(workflowPath => ({
        path: workflowPath,
        appliedCount: expect.any(Number),
        skippedOps: [],
        diff: expect.stringContaining(`--- a/${workflowPath}\n`),
        advisoryPreviewDiff: expect.any(String),
        written: false,
      })),
    });
  });

  it("reports an empty workspace without failing", async () => {
    const result = await cli(["--offline", "--diff"]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toBe("skive (offline) · 0 workflows · 0 safe, 0 advisory\n\nNo findings.\n\n"
      + "No workflow files found in .github/workflows.\n");
  });

  it("skips an unparseable workflow with a warning and analyzes the rest", async () => {
    const repo = writeFiles(fixtureRepo(), { ".github/workflows/broken.yml": "jobs: [\n" });
    const result = await cli(["--offline", "--format", "json"], repo);
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/^skive: skipped \.github\/workflows\/broken\.yml: Invalid workflow YAML/);
    expect(json(result.stdout)).toMatchObject({ workflows: WORKFLOW_PATHS.map(workflowPath => ({ path: workflowPath })) });
  });

  it("reports parse failures instead of claiming no workflow files were found", async () => {
    const one = await cli(["--offline"], writeFiles(tempDir(), { ".github/workflows/broken.yml": "jobs: [\n" }));
    expect(one.code).toBe(0);
    expect(one.stderr).toContain("skive: skipped .github/workflows/broken.yml");
    expect(one.stdout).toContain("1 workflow file failed to parse; see warnings on stderr.");
    expect(one.stdout).not.toContain("No workflow files found in .github/workflows.");

    const two = await cli(["--offline", "--diff"], writeFiles(tempDir(), {
      ".github/workflows/broken.yml": "jobs: [\n",
      ".github/workflows/also-broken.yaml": "on: [\n",
    }));
    expect(two.code).toBe(0);
    expect(two.stderr).toContain("skive: skipped .github/workflows/broken.yml");
    expect(two.stderr).toContain("skive: skipped .github/workflows/also-broken.yaml");
    expect(two.stdout).toContain("2 workflow files failed to parse; see warnings on stderr.");
    expect(two.stdout).not.toContain("No workflow files found in .github/workflows.");
  });
});

describe("--apply", () => {
  it("writes only safe edits, preserves comments, and is idempotent", async () => {
    const repo = fixtureRepo();
    const first = await cli(["--offline", "--apply", "--format", "json"], repo);
    expect(first).toMatchObject({ code: 0, stderr: "" });
    expect(json(first.stdout)).toMatchObject({
      workflows: WORKFLOW_PATHS.map(workflowPath => ({ path: workflowPath, written: true })),
      suggestedFindings: expect.arrayContaining([
        expect.objectContaining({ ruleId: "redundant-full-checkout" }),
        expect.objectContaining({ ruleId: "missing-paths-ignore" }),
      ]),
    });
    const [ci = ""] = readWorkflows(repo);
    expect(ci).toContain("# Main CI\n");
    expect(ci).toContain("          fetch-depth: 0 # full history\n");
    expect(ci).toContain("          node-version: 20 # LTS\n          cache: npm\n");
    expect(ci).toContain("      - run: npm ci\n");
    expect(ci).toContain("timeout-minutes:");
    expect(ci).not.toContain("paths-ignore");
    const applied = readWorkflows(repo);

    const second = await cli(["--offline", "--apply", "--format", "json"], repo);
    expect(json(second.stdout)).toMatchObject({
      appliedFindings: [],
      suggestedFindings: expect.arrayContaining([expect.objectContaining({ ruleId: "redundant-full-checkout" })]),
      workflows: WORKFLOW_PATHS.map(workflowPath => ({ path: workflowPath, appliedCount: 0, diff: "", written: false })),
    });
    expect(readWorkflows(repo)).toEqual(applied);

    const text = await cli(["--offline", "--apply", "--diff"], repo);
    expect(text.code).toBe(0);
    expect(text.stdout).not.toContain("Safe diffs");
    expect(text.stdout).toContain("No changes to apply.");
    expect(text.stdout).toMatch(/\d+ advisory findings not applied; preview with --diff, apply with --apply-unsafe\./);
  });

  it("summarizes the files it wrote", async () => {
    const result = await cli(["--offline", "--apply"], fixtureRepo());
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/\n\nApplied \d+ edits to 3 files\n \.github\/workflows\/ci\.yml · \d+ edits\n/);
  });

  it("--apply-unsafe also writes advisory edits and is idempotent", async () => {
    const repo = fixtureRepo();
    const first = await cli(["--offline", "--apply-unsafe", "--format", "json"], repo);
    expect(json(first.stdout)).toMatchObject({
      suggestedFindings: [],
      appliedFindings: expect.arrayContaining([expect.objectContaining({ ruleId: "missing-paths-ignore" })]),
    });
    const [ci = "", lint = ""] = readWorkflows(repo);
    expect(ci).toContain("# Main CI\n");
    expect(ci).not.toContain("fetch-depth");
    expect(ci).toContain("paths-ignore:");
    expect(ci).toContain("      - run: npm ci\n");
    expect(lint).toContain("paths-ignore:");
    const applied = readWorkflows(repo);

    const second = await cli(["--offline", "--apply-unsafe", "--diff"], repo);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("No changes to apply.");
    expect(second.stdout).not.toContain("--- a/");
    expect(readWorkflows(repo)).toEqual(applied);
  });
});

describe("writeFileAtomic", () => {
  const leftovers = (dir: string) => readdirSync(dir).filter(name => name.startsWith(".skive-tmp-"));

  it("replaces the file and leaves no temp file", () => {
    const dir = tempDir();
    const file = path.join(dir, "ci.yml");
    writeFileSync(file, "old\n");
    writeFileAtomic(file, "new\n");
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect(leftovers(dir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps the file mode and writes through a symlink", () => {
    const dir = tempDir();
    const target = path.join(dir, "real.yml");
    const link = path.join(dir, "link.yml");
    writeFileSync(target, "old\n");
    chmodSync(target, 0o600);
    symlinkSync(target, link);
    writeFileAtomic(link, "new\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(leftovers(dir)).toEqual([]);
  });

  it("removes the temp file when the rename fails", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "ci.yml"));
    expect(() => writeFileAtomic(path.join(dir, "ci.yml"), "new\n")).toThrow();
    expect(leftovers(dir)).toEqual([]);
  });
});

describe("bundled dist/cli.js", () => {
  let cliPath = "";

  beforeAll(() => {
    const outDir = tempDir();
    const tsup = path.join(PROJECT_ROOT, "node_modules", "tsup", "dist", "cli-default.js");
    const build = spawnSync(process.execPath, [tsup, "--out-dir", outDir, "--silent"], { cwd: PROJECT_ROOT, encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
    cliPath = path.join(outDir, "cli.js");
  }, 60_000);

  const node = (args: readonly string[], options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {}) =>
    spawnSync(process.execPath, args, { encoding: "utf8", cwd: options.cwd ?? tempDir(), env: options.env ?? {} });

  it("is an executable ESM bundle with a node shebang", () => {
    expect(readFileSync(cliPath, "utf8").split("\n", 1)[0]).toBe("#!/usr/bin/env node");
    if (process.platform !== "win32") expect(statSync(cliPath).mode & 0o111).not.toBe(0);
  });

  it("prints help and runs --offline --diff in a workflow repo", () => {
    const help = node([cliPath, "--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: skive [owner/repo] [options]");
    const offline = node([cliPath, "--offline", "--diff"], { cwd: fixtureRepo() });
    expect(offline.status, offline.stderr).toBe(0);
    expect(offline.stdout).toContain("Safe diffs\n--- a/.github/workflows/ci.yml\n");
  });

  it("runs when invoked through a symlink, as npm installs bins", () => {
    const link = path.join(tempDir(), "skive");
    symlinkSync(cliPath, link);
    const result = node([link, "--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("0.1.0\n");
  });

  it("runs through a symlink with --preserve-symlinks-main", () => {
    const link = path.join(tempDir(), "skive");
    symlinkSync(cliPath, link);
    const result = node(["--preserve-symlinks-main", link, "--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("0.1.0\n");
    expect(result.stderr).toBe("");
  });

  it("exits 1 with a message on invalid arguments", () => {
    const result = node([cliPath, "--runs", "0"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--runs must be a positive integer");
  });

  describe.skipIf(process.platform === "win32")("network isolation", () => {
    function guardedRun(args: readonly string[], cwd: string) {
      const dir = tempDir();
      const marker = path.join(dir, "calls.log");
      const bin = path.join(dir, "bin");
      for (const name of ["gh", "git"]) {
        writeFiles(bin, { [name]: `#!/bin/sh\necho ${name} >> "$SKIVE_MARKER"\nexit 1\n` });
        chmodSync(path.join(bin, name), 0o755);
      }
      const guard = path.join(dir, "guard.mjs");
      writeFileSync(guard, `import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import dns from "node:dns"; import http from "node:http"; import https from "node:https";
import net from "node:net"; import tls from "node:tls";
const trap = name => () => { appendFileSync(process.env.SKIVE_MARKER, name + "\\n"); throw new Error("blocked " + name); };
globalThis.fetch = trap("fetch");
net.connect = net.createConnection = trap("net.connect");
tls.connect = trap("tls.connect");
http.request = http.get = trap("http.request");
https.request = https.get = trap("https.request");
dns.lookup = trap("dns.lookup");
syncBuiltinESMExports();
`);
      const result = node(["--import", guard, ...args], { cwd, env: { PATH: bin, SKIVE_MARKER: marker } });
      return { ...result, calls: existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [] };
    }

    it("--offline --diff makes no network calls and never runs gh or git", () => {
      const repo = writeFiles(fixtureRepo(), {
        ".git/config": `[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n`,
      });
      const result = guardedRun([cliPath, "--offline", "--diff"], repo);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([]);
    });

    it("the guard catches the online path, which runs gh and fetch", () => {
      const repo = writeFiles(fixtureRepo(), {
        ".git/config": `[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n`,
      });
      const result = guardedRun([cliPath, "--runs", "1"], repo);
      expect(result.status).toBe(1);
      expect(result.calls).toEqual(["gh", "fetch"]);
      expect(result.stderr).toContain("`skive --offline`");
    });
  });
});
