import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { COMMENT_MARKER, detectRegressions, runAction, workflowCommand } from "../src/action/entrypoint.js";
import { parseRuleId, parseWorkflowPath, type Finding } from "../src/types.js";

const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "skive-action-"));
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

const CI_PATH = ".github/workflows/ci.yml";
const BASE_SHA = "b".repeat(40);
const HEAD_SHA = "c".repeat(40);

// Already missing a concurrency group on the base branch; uses fetch-depth 0 and has no paths-ignore (advisory).
const BASE_CI = `name: CI
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - run: npm ci
`;
// The PR drops the npm cache: a new missing-node-cache finding.
const HEAD_CI = BASE_CI.replace("          cache: npm\n", "");

function finding(ruleId: string, file = CI_PATH): Finding {
  return {
    ruleId: parseRuleId(ruleId),
    tier: "safe",
    path: parseWorkflowPath(file),
    message: `${ruleId} message`,
    ops: [],
    savings: { kind: "offline-unmeasured" },
  };
}

describe("detectRegressions", () => {
  it("flags a finding the PR adds", () => {
    const added = finding("missing-node-cache");
    expect(detectRegressions([finding("missing-timeout-minutes")], [finding("missing-timeout-minutes"), added]))
      .toEqual([added]);
  });

  it("matches messages and consumes each identical occurrence once", () => {
    const old = finding("missing-node-cache");
    const added = { ...old, message: "another job" };
    expect(detectRegressions([old], [added, old, old])).toEqual([added, old]);
  });

  it("flags every finding in a workflow the PR adds", () => {
    const added = [finding("missing-node-cache", ".github/workflows/new.yml"), finding("missing-timeout-minutes", ".github/workflows/new.yml")];
    expect(detectRegressions([finding("missing-node-cache")], added)).toEqual(added);
  });

  it("reports nothing when the PR fixes a finding", () => {
    expect(detectRegressions([finding("missing-node-cache"), finding("missing-timeout-minutes")], [finding("missing-timeout-minutes")]))
      .toEqual([]);
  });

  it("counts repeats of one rule in one file, so a second occurrence is new", () => {
    const second = { ...finding("missing-node-cache"), message: "second job" };
    expect(detectRegressions([finding("missing-node-cache")], [finding("missing-node-cache"), second])).toEqual([second]);
  });
});

describe("workflowCommand", () => {
  it("escapes data and properties so a workflow file cannot inject commands", () => {
    expect(workflowCommand("warning", { file: ".github/workflows/a,b:c%.yml", title: "t" }, "50%\n::error::x\r"))
      .toBe("::warning file=.github/workflows/a%2Cb%3Ac%25.yml,title=t::50%25%0A::error::x%0D\n");
    expect(workflowCommand("notice", {}, "plain")).toBe("::notice::plain\n");
  });
});

interface Fixture {
  readonly dir: string;
  readonly head: string;
  readonly summary: string;
  readonly output: string;
  readonly env: NodeJS.ProcessEnv;
}

/** A dry run comparing a HEAD checkout against a base checkout, with no token. */
function dryRunFixture(options: {
  readonly head?: Readonly<Record<string, string>>;
  readonly base?: Readonly<Record<string, string>>;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Fixture {
  const dir = tempDir();
  const head = writeFiles(path.join(dir, "head"), options.head ?? { [CI_PATH]: HEAD_CI, "package-lock.json": "{}\n" });
  const base = writeFiles(path.join(dir, "base"), options.base ?? { [CI_PATH]: BASE_CI, "package-lock.json": "{}\n" });
  const summary = path.join(dir, "summary.md");
  const output = path.join(dir, "output.txt");
  return {
    dir, head, summary, output,
    env: {
      GITHUB_REPOSITORY: "acme/widgets",
      GITHUB_WORKSPACE: head,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      SKIVE_ACTION_DRY_RUN: "true",
      SKIVE_BASE_WORKSPACE: base,
      SKIVE_CHANGED_FILES: `${CI_PATH},src/index.ts`,
      ...options.env,
    },
  };
}

function readOutputs(file: string) {
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").trim().split("\n")) {
    const [key = "", value = ""] = line.split("=", 2);
    outputs[key] = value;
  }
  return outputs;
}

interface Call {
  readonly method: string;
  readonly route: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

type Reply = { readonly status?: number; readonly json: unknown };

/** Answers `METHOD /path?query` routes and records every call; anything else is a 404. */
function mockGitHub(routes: Readonly<Record<string, Reply>>) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const route = url.pathname + url.search;
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, route, authorization: new Headers(init?.headers).get("authorization"), body });
    const reply = routes[`${method} ${route}`] ?? { status: 404, json: { message: "Not Found" } };
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

const refuseFetch: typeof globalThis.fetch = () => Promise.reject(new Error("unexpected network call"));

async function run(env: NodeJS.ProcessEnv, fetch: typeof globalThis.fetch = refuseFetch) {
  let stdout = "";
  let stderr = "";
  const code = await runAction({ env, fetch, stdout: text => { stdout += text; }, stderr: text => { stderr += text; } });
  return { code, stdout, stderr };
}

const REGRESSION_WARNING = `::warning file=${CI_PATH},title=skive regression (missing-node-cache)::`;
const REGRESSION_ERROR = `::error file=${CI_PATH},title=skive regression (missing-node-cache)::`;
const PRE_EXISTING_NOTICE = `::notice file=${CI_PATH},title=skive (missing-concurrency-cancel)::`;

describe("runAction dry run", () => {
  it("deduplicates changed paths and checks base lockfiles independently", async () => {
    const fixture = dryRunFixture({
      base: { [CI_PATH]: HEAD_CI },
      env: { SKIVE_CHANGED_FILES: `${CI_PATH}, ${CI_PATH}`, GITHUB_EVENT_NAME: "pull_request_target" },
    });
    const { stdout } = await run(fixture.env);
    expect(stdout.split(REGRESSION_WARNING)).toHaveLength(2);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "1", "safe-findings": "2" });
  });

  it("attributes a missing timeout to the prepended job", async () => {
    const job = (name: string) => `  ${name}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`;
    const fixture = dryRunFixture({
      base: { [CI_PATH]: "jobs:\n" + job("old") },
      head: { [CI_PATH]: "jobs:\n" + job("new") + job("old") },
      env: { INPUT_FAIL_ON_REGRESSION: "true" },
    });
    const result = await run(fixture.env);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/::error .*missing-timeout-minutes.*Job "new" has no timeout-minutes/);
    expect(result.stdout).toMatch(/::notice .*missing-timeout-minutes.*Job "old" has no timeout-minutes/);
    expect(readFileSync(fixture.summary, "utf8")).toContain('Job "new" has no timeout-minutes');
  });

  it("warns on a regression and exits 0 by default", async () => {
    const { code, stdout, stderr } = await run(dryRunFixture().env);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain(REGRESSION_WARNING + "Enable setup-node's built-in npm cache");
    expect(stdout).toContain(PRE_EXISTING_NOTICE);
    expect(stdout).not.toContain("::error");
    expect(stdout).toContain("skive: dry run; skipped the PR comment.");
  });

  it("fails with ::error on a regression when fail-on-regression is true, read from the runner's hyphenated name", async () => {
    const result = await run(dryRunFixture({ env: { "INPUT_FAIL-ON-REGRESSION": "true" } }).env);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(REGRESSION_ERROR);
    expect(result.stdout).not.toContain(REGRESSION_WARNING);
    const underscore = await run(dryRunFixture({ env: { INPUT_FAIL_ON_REGRESSION: "TRUE" } }).env);
    expect(underscore.code).toBe(1);
  });

  it("exits 0 with fail-on-regression when the PR adds no finding", async () => {
    const fixture = dryRunFixture({
      head: { [CI_PATH]: BASE_CI, "package-lock.json": "{}\n" },
      env: { "INPUT_FAIL-ON-REGRESSION": "true" },
    });
    const { code, stdout } = await run(fixture.env);
    expect(code).toBe(0);
    expect(stdout).not.toContain("::error");
    expect(stdout).toContain(PRE_EXISTING_NOTICE);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "0", "safe-findings": "1" });
  });

  it("counts every finding in a workflow the base branch lacks as a regression", async () => {
    const fixture = dryRunFixture({ base: { "package-lock.json": "{}\n" } });
    const { code, stdout } = await run(fixture.env);
    expect(code).toBe(0);
    expect(stdout).toContain(REGRESSION_WARNING);
    expect(stdout).toContain(`::warning file=${CI_PATH},title=skive regression (missing-concurrency-cancel)::`);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "2", "safe-findings": "2" });
  });

  it("does not turn a shifted step number or renamed job into a regression", async () => {
    const base = `name: CI
on: pull_request
concurrency:
  group: ci
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm install
`;
    const head = `name: CI
on: pull_request
concurrency:
  group: ci
  cancel-in-progress: true
jobs:
  unit-test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo hello
      - run: npm install
`;
    const fixture = dryRunFixture({
      base: { [CI_PATH]: base, "package.json": "{}\n", "package-lock.json": "{}\n" },
      head: { [CI_PATH]: head, "package.json": "{}\n", "package-lock.json": "{}\n" },
      env: { "INPUT_FAIL-ON-REGRESSION": "true" },
    });
    const { code } = await run(fixture.env);
    expect(code).toBe(0);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "0", "safe-findings": "2" });
  });

  it("writes the job summary and step outputs", async () => {
    const fixture = dryRunFixture();
    await run(fixture.env);
    const summary = readFileSync(fixture.summary, "utf8");
    expect(summary.startsWith(COMMENT_MARKER + "\n")).toBe(true);
    expect(summary).toContain("**1 regression** introduced · 2 safe findings · 2 advisory suggestions in 1 changed workflow");
    expect(summary).toContain("#### Regressions introduced by this PR\n\n- `missing-node-cache` in `.github/workflows/ci.yml`");
    expect(summary).toContain("```diff\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n");
    expect(summary).toContain("+          cache: npm\n");
    expect(summary).toContain("#### Advisory suggestions (optional, not auto-applied)\n\n- `redundant-full-checkout`");
    expect(summary).toContain("Savings are unmeasured");
    expect(readOutputs(fixture.output)).toEqual({
      "safe-findings": "2",
      "advisory-findings": "2",
      regressions: "1",
      "estimated-minutes-saved": "0",
    });
  });

  it("is a no-op when the PR changes no workflow file", async () => {
    const fixture = dryRunFixture({ env: { SKIVE_CHANGED_FILES: "src/index.ts,README.md" } });
    const { code, stdout } = await run(fixture.env);
    expect(code).toBe(0);
    expect(stdout).toBe("::notice::skive: this pull request changes no .github/workflows files; nothing to check.\n");
    expect(readOutputs(fixture.output)).toEqual({
      "safe-findings": "0", "advisory-findings": "0", regressions: "0", "estimated-minutes-saved": "0",
    });
    expect(() => readFileSync(fixture.summary)).toThrow();
  });

  it("compares every HEAD workflow when SKIVE_CHANGED_FILES is unset", async () => {
    const { code, stdout } = await run({ ...dryRunFixture().env, SKIVE_CHANGED_FILES: undefined });
    expect(code).toBe(0);
    expect(stdout).toContain(REGRESSION_WARNING);
  });

  it("warns and skips a changed workflow that is missing from the checkout", async () => {
    const fixture = dryRunFixture({ env: { SKIVE_CHANGED_FILES: ".github/workflows/gone.yml" } });
    const { code, stdout } = await run(fixture.env);
    expect(code).toBe(0);
    expect(stdout).toContain("::warning::skive: .github/workflows/gone.yml is not in GITHUB_WORKSPACE");
    expect(readFileSync(fixture.summary, "utf8")).toContain("gone.yml`");
  });

  it("warns and skips a changed workflow whose YAML does not parse", async () => {
    const fixture = dryRunFixture({ head: { [CI_PATH]: "jobs: [unclosed\n", "package-lock.json": "{}\n" } });
    const { code, stdout } = await run(fixture.env);
    expect(code).toBe(0);
    expect(stdout).toContain(`::warning::skive: skipped ${CI_PATH}: `);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "0", "safe-findings": "0" });
  });

  it("rejects invalid inputs with ::error and exit 1", async () => {
    const runs = await run(dryRunFixture({ env: { INPUT_RUNS: "abc" } }).env);
    expect(runs.code).toBe(1);
    expect(runs.stderr).toBe("::error::skive: input 'runs' must be a positive integer, got 'abc'\n");
    const flag = await run(dryRunFixture({ env: { "INPUT_FAIL-ON-REGRESSION": "yes" } }).env);
    expect(flag.stderr).toContain("input 'fail-on-regression' must be true or false");
    const repo = await run(dryRunFixture({ env: { GITHUB_REPOSITORY: "not a repo" } }).env);
    expect(repo.stderr).toContain("Expected a GitHub owner/repo slug");
    const base = await run({ ...dryRunFixture().env, SKIVE_BASE_WORKSPACE: undefined });
    expect(base.stderr).toContain("a dry run without a token needs SKIVE_BASE_WORKSPACE");
  });
});

const REPO_ROUTE = "/repos/acme/widgets";
const PR_NUMBER = 7;
const FILES_ROUTE = `GET ${REPO_ROUTE}/pulls/${PR_NUMBER}/files?per_page=100`;
const COMMENTS_ROUTE = `GET ${REPO_ROUTE}/issues/${PR_NUMBER}/comments?per_page=100`;
const RUNS_ROUTE = `GET ${REPO_ROUTE}/actions/runs?status=completed&per_page=20&page=1&branch=main`;
const BASE_CONTENT_ROUTE = `GET ${REPO_ROUTE}/contents/.github/workflows/ci.yml?ref=${BASE_SHA}`;

const BASE_TREE = `GET ${REPO_ROUTE}/git/trees/${BASE_SHA}?recursive=1`;
const HEAD_TREE = `GET ${REPO_ROUTE}/git/trees/${HEAD_SHA}?recursive=1`;
const HEAD_CONTENT = BASE_CONTENT_ROUTE.replace(BASE_SHA, HEAD_SHA);
const WITH_LOCK = { json: { tree: [{ type: "blob", path: "package-lock.json" }] } };
const HEAD_FILE = { json: { type: "file", encoding: "base64", content: Buffer.from(HEAD_CI).toString("base64") } };
const PATCH = `PATCH ${REPO_ROUTE}/issues/comments/42`;
const POST = `POST ${REPO_ROUTE}/issues/${PR_NUMBER}/comments`;
const BOT_COMMENT = { id: 42, user: { type: "Bot", login: "github-actions[bot]" }, body: "  " + COMMENT_MARKER };

function iso(seconds: number) {
  return new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString();
}

/** Two push runs on main whose `npm ci` step takes a minute, so the node cache rule can estimate savings. */
function baseRuns(): Record<string, Reply> {
  const routes: Record<string, Reply> = {};
  const runs = [101, 102].map((id, index) => {
    const start = index * 86_400 * 3;
    routes[`GET ${REPO_ROUTE}/actions/runs/${id}/jobs?per_page=100`] = {
      json: {
        jobs: [{
          id: id * 10, name: "test", labels: ["ubuntu-latest"], conclusion: "success",
          started_at: iso(start + 5), completed_at: iso(start + 100),
          steps: [{ name: "Run npm ci", number: 4, conclusion: "success", started_at: iso(start + 30), completed_at: iso(start + 90) }],
        }],
      },
    };
    return {
      id, workflow_id: 1, path: CI_PATH, event: "push", status: "completed", conclusion: "success", head_branch: "main",
      created_at: iso(start), run_started_at: iso(start), updated_at: iso(start + 100),
    };
  });
  routes[RUNS_ROUTE] = { json: { workflow_runs: runs } };
  return routes;
}

function liveFixture(
  routes: Readonly<Record<string, Reply>>,
  env: NodeJS.ProcessEnv = {},
  head?: Readonly<Record<string, string>>,
  headRepo = "acme/widgets",
) {
  const fixture = dryRunFixture(head ? { head } : {});
  const event = path.join(fixture.dir, "event.json");
  writeFileSync(event, JSON.stringify({
    action: "synchronize",
    number: PR_NUMBER,
    pull_request: {
      number: PR_NUMBER,
      base: { ref: "main", sha: BASE_SHA, repo: { full_name: "acme/widgets" } },
      head: { ref: "feature", sha: HEAD_SHA, repo: { full_name: headRepo } },
    },
  }));
  const github = mockGitHub({
    [FILES_ROUTE]: {
      json: [
        { filename: CI_PATH, status: "modified" },
        { filename: "src/index.ts", status: "modified" },
        { filename: ".github/workflows/old.yml", status: "removed" },
      ],
    },
    [BASE_CONTENT_ROUTE]: { json: { type: "file", encoding: "base64", content: Buffer.from(BASE_CI).toString("base64") } },
    [BASE_TREE]: WITH_LOCK,
    [COMMENTS_ROUTE]: { json: [] },
    [`POST ${REPO_ROUTE}/issues/${PR_NUMBER}/comments`]: { status: 201, json: { id: 43 } },
    ...baseRuns(),
    ...routes,
  });
  const liveEnv: NodeJS.ProcessEnv = {
    ...fixture.env,
    SKIVE_ACTION_DRY_RUN: undefined,
    SKIVE_BASE_WORKSPACE: undefined,
    SKIVE_CHANGED_FILES: undefined,
    GITHUB_EVENT_PATH: event,
    "INPUT_GITHUB-TOKEN": "ghs_test",
    ...env,
  };
  return { ...fixture, ...github, env: liveEnv };
}

function routesOf(calls: readonly Call[]) {
  return calls.map(call => `${call.method} ${call.route}`);
}

describe("runAction on a pull request", () => {
  it.each([
    { GITHUB_EVENT_NAME: "pull_request_target" },
    { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: BASE_SHA },
  ])("checks remote HEAD contents and lockfiles for a base checkout %o", async env => {
    const fixture = liveFixture({
      [HEAD_CONTENT]: HEAD_FILE, [HEAD_TREE]: WITH_LOCK,
    }, { ...env, INPUT_FAIL_ON_REGRESSION: "true" }, { [CI_PATH]: BASE_CI });
    const result = await run(fixture.env, fixture.fetch);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(REGRESSION_ERROR);
    expect(routesOf(fixture.calls)).toEqual(expect.arrayContaining([BASE_TREE, HEAD_TREE, HEAD_CONTENT]));
  });

  it("retries missing HEAD objects in the fork at the same SHA", async () => {
    const fork = (route: string) => route.replace("acme/widgets", "fork/widgets");
    const fixture = liveFixture({
      [fork(HEAD_CONTENT)]: HEAD_FILE, [fork(HEAD_TREE)]: WITH_LOCK,
    }, { GITHUB_EVENT_NAME: "pull_request_target" }, { [CI_PATH]: BASE_CI }, "fork/widgets");
    const result = await run(fixture.env, fixture.fetch);
    expect(result.stdout).toContain(REGRESSION_WARNING);
    expect(routesOf(fixture.calls)).toEqual(expect.arrayContaining([HEAD_TREE, HEAD_CONTENT, fork(HEAD_TREE), fork(HEAD_CONTENT)]));
  });

  it("reports a missing remote HEAD file without substituting the local base", async () => {
    const fixture = liveFixture({ [HEAD_TREE]: WITH_LOCK }, { GITHUB_EVENT_NAME: "pull_request_target" });
    const result = await run(fixture.env, fixture.fetch);
    expect(result.stdout).toContain(`::warning::skive: skipped ${CI_PATH}`);
    const body = readFileSync(fixture.summary, "utf8");
    expect(body).toContain("1 changed workflow skipped");
    expect(body).toContain("GitHub returned 404");
    expect(body).not.toContain("Compared");
    expect(body).not.toContain("No findings");
    expect(routesOf(fixture.calls)).not.toContain(BASE_CONTENT_ROUTE);
  });

  it("retains the local HEAD override during a target event dry run", async () => {
    const fixture = liveFixture({}, { GITHUB_EVENT_NAME: "pull_request_target", SKIVE_ACTION_DRY_RUN: "true" });
    const result = await run(fixture.env, fixture.fetch);
    expect(result.stdout).toContain(REGRESSION_WARNING);
    expect(routesOf(fixture.calls)).not.toContain(HEAD_TREE);
    expect(routesOf(fixture.calls)).not.toContain(HEAD_CONTENT);
  });

  it("uses the merge checkout and the base tree when a PR adds a lockfile", async () => {
    const fixture = liveFixture({
      [BASE_CONTENT_ROUTE]: HEAD_FILE, [BASE_TREE]: { json: { tree: [] } },
    }, { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: "a".repeat(40) });
    const result = await run(fixture.env, fixture.fetch);
    expect(result.stdout).toContain(REGRESSION_WARNING);
    expect(routesOf(fixture.calls)).not.toContain(HEAD_CONTENT);
  });

  it("warns and falls back to checkout lockfiles if the base tree is unavailable", async () => {
    const fixture = liveFixture({ [BASE_CONTENT_ROUTE]: HEAD_FILE, [BASE_TREE]: { status: 502, json: {} } });
    const result = await run(fixture.env, fixture.fetch);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("could not read the base tree");
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "0" });
  });

  it("ignores human reports and quoted markers even from a bot", async () => {
    const fixture = liveFixture({ [COMMENTS_ROUTE]: { json: [
      { id: 1, body: COMMENT_MARKER, user: { type: "User" } },
      { id: 2, body: COMMENT_MARKER, user: { login: "alice" } },
      { ...BOT_COMMENT, body: "quoted " + COMMENT_MARKER },
    ] } });
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls.filter(call => call.method !== "GET"))).toEqual([POST]);
  });

  it.each([403, 404])("creates a new report if PATCH returns %i", async status => {
    const fixture = liveFixture({ [COMMENTS_ROUTE]: { json: [BOT_COMMENT] }, [PATCH]: { status, json: {} } });
    const result = await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls).slice(-2)).toEqual([PATCH, POST]);
    expect(result.stdout).toContain("PR comment created");
  });

  it.each(["removed", "reverted"])("clears an existing report after workflow changes are %s", async status => {
    const fixture = liveFixture({
      [FILES_ROUTE]: { json: status === "removed" ? [{ filename: CI_PATH, status }] : [] },
      [COMMENTS_ROUTE]: { json: [BOT_COMMENT] }, [PATCH]: { json: {} },
    });
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls)).toEqual([FILES_ROUTE, COMMENTS_ROUTE, PATCH]);
    const body = readFileSync(fixture.summary, "utf8");
    expect(body).toContain("No `.github/workflows` changes remain in this pull request.");
    expect(fixture.calls.at(-1)?.body).toEqual({ body });
  });

  it("reports unparseable workflows in both destinations", async () => {
    const fixture = liveFixture({}, {}, { [CI_PATH]: "jobs: [unclosed\n" });
    const result = await run(fixture.env, fixture.fetch);
    expect(result.stdout).toContain("::warning::skive: skipped");
    const body = readFileSync(fixture.summary, "utf8");
    expect(body).toContain("1 changed workflow skipped");
    expect(body).toContain(CI_PATH);
    expect(body).not.toContain("0 changed workflows");
    expect(fixture.calls.at(-1)?.body).toEqual({ body });
  });

  it("keeps job IDs from injecting Markdown into comments and summaries", async () => {
    const job = "x\n\n# PWNED heading\n\n@org/everyone ![](https://evil.example/t.png) <img> `code`";
    const yaml = `jobs:\n  ${JSON.stringify(job)}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`;
    const fixture = liveFixture({}, {}, { [CI_PATH]: yaml });
    await run(fixture.env, fixture.fetch);
    const body = readFileSync(fixture.summary, "utf8");
    expect(fixture.calls.at(-1)?.body).toEqual({ body });
    const prose = body.split("```diff")[0]!;
    expect(prose).toContain("PWNED heading");
    expect(prose).not.toMatch(/# PWNED|@org|!\[\]|<img>|`code`/);
  });

  it("creates the PR comment with POST when no comment has the marker", async () => {
    const fixture = liveFixture({});
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain(REGRESSION_WARNING);
    expect(stdout).toContain("skive: PR comment created.");
    const posts = fixture.calls.filter(call => call.method !== "GET");
    expect(posts.map(call => call.route)).toEqual([`${REPO_ROUTE}/issues/${PR_NUMBER}/comments`]);
    const body = posts[0]?.body;
    expect(body).toEqual({ body: readFileSync(fixture.summary, "utf8") });
    expect(fixture.calls.every(call => call.authorization === "Bearer ghs_test")).toBe(true);
    expect(routesOf(fixture.calls)).toContain(BASE_CONTENT_ROUTE);
  });

  it("updates the existing comment with PATCH when one has the marker", async () => {
    const fixture = liveFixture({
      [COMMENTS_ROUTE]: { json: [{ id: 41, body: "LGTM" }, { id: 42, body: `${COMMENT_MARKER}\nold report` }] },
      [`PATCH ${REPO_ROUTE}/issues/comments/42`]: { json: { id: 42 } },
    });
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("skive: PR comment updated.");
    const writes = fixture.calls.filter(call => call.method !== "GET");
    expect(writes.map(call => `${call.method} ${call.route}`)).toEqual([`PATCH ${REPO_ROUTE}/issues/comments/42`]);
  });

  it("finds the marker comment past the first page of comments", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, body: "chatter" }));
    const fixture = liveFixture({
      [COMMENTS_ROUTE]: { json: page },
      [`GET ${REPO_ROUTE}/issues/${PR_NUMBER}/comments?per_page=100&page=2`]: { json: [{ id: 500, body: COMMENT_MARKER }] },
      [`PATCH ${REPO_ROUTE}/issues/comments/500`]: { json: { id: 500 } },
    });
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls)).toContain(`PATCH ${REPO_ROUTE}/issues/comments/500`);
    expect(routesOf(fixture.calls).filter(route => route.startsWith("POST"))).toEqual([]);
  });

  it("estimates savings from base-branch run history", async () => {
    const fixture = liveFixture({});
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls)).toContain(RUNS_ROUTE);
    const minutes = Number(readOutputs(fixture.output)["estimated-minutes-saved"]);
    expect(minutes).toBeGreaterThan(0);
    const summary = readFileSync(fixture.summary, "utf8");
    expect(summary).toContain("safe edits save est.");
    expect(summary).toContain("Savings come from 2 completed runs on `main`");
    expect(summary).toContain(`Compared \`ccccccc\` with \`main\` at \`bbbbbbb\``);
  });

  it("warns and continues offline when run history cannot be read", async () => {
    const fixture = liveFixture({ [RUNS_ROUTE]: { status: 500, json: {} } });
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("::warning::skive could not read run history on main, so savings are unmeasured");
    expect(stdout).toContain(REGRESSION_WARNING);
  });

  it("treats a 404 base as a new workflow but skips regression checks when the base read fails otherwise", async () => {
    const added = liveFixture({ [BASE_CONTENT_ROUTE]: { status: 404, json: {} } });
    await run(added.env, added.fetch);
    expect(readOutputs(added.output)).toMatchObject({ regressions: "2" });

    const failed = liveFixture({ [BASE_CONTENT_ROUTE]: { status: 502, json: {} } }, { "INPUT_FAIL-ON-REGRESSION": "true" });
    const { code, stdout } = await run(failed.env, failed.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain(`::warning::skive: could not read the base version of ${CI_PATH}, so it is not checked for regressions`);
    expect(readOutputs(failed.output)).toMatchObject({ regressions: "0", "safe-findings": "2" });
  });

  it("compares a renamed workflow with its previous path on the base", async () => {
    const renamed = ".github/workflows/main.yml";
    const fixture = liveFixture(
      { [FILES_ROUTE]: { json: [{ filename: renamed, status: "renamed", previous_filename: CI_PATH }] } },
      {},
      { [renamed]: BASE_CI, "package-lock.json": "{}\n" },
    );
    const { code } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(routesOf(fixture.calls)).toContain(BASE_CONTENT_ROUTE);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "0", "safe-findings": "1" });
  });

  it("only reads from GitHub in a dry run with a token", async () => {
    const fixture = liveFixture({}, { SKIVE_ACTION_DRY_RUN: "true" });
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("skive: dry run; skipped the PR comment.");
    expect(routesOf(fixture.calls)).toContain(FILES_ROUTE);
    expect(fixture.calls.filter(call => call.method !== "GET")).toEqual([]);
  });

  it("does not fetch the base of a workflow the PR adds", async () => {
    const fixture = liveFixture({ [FILES_ROUTE]: { json: [{ filename: CI_PATH, status: "added" }] } });
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls)).not.toContain(BASE_CONTENT_ROUTE);
    expect(readOutputs(fixture.output)).toMatchObject({ regressions: "2" });
  });

  it("keeps the check green when the token cannot comment, as on fork PRs", async () => {
    const fixture = liveFixture({ [`POST ${REPO_ROUTE}/issues/${PR_NUMBER}/comments`]: { status: 403, json: {} } });
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("::warning::skive could not update the PR comment; the report is in the job summary.");
    expect(readFileSync(fixture.summary, "utf8")).toContain(COMMENT_MARKER);
  });

  it("skips the comment API when the comment input is false", async () => {
    const fixture = liveFixture({}, { INPUT_COMMENT: "false" });
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls).filter(route => route.includes("/issues/"))).toEqual([]);
  });

  it("does not search for stale reports when comments are disabled", async () => {
    const fixture = liveFixture({ [FILES_ROUTE]: { json: [] } }, { INPUT_COMMENT: "false" });
    await run(fixture.env, fixture.fetch);
    expect(routesOf(fixture.calls)).toEqual([FILES_ROUTE]);
  });

  it("only looks for a stale report when the PR changes no workflow", async () => {
    const fixture = liveFixture({ [FILES_ROUTE]: { json: [{ filename: "src/index.ts", status: "modified" }] } });
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("changes no .github/workflows files");
    expect(routesOf(fixture.calls)).toEqual([FILES_ROUTE, COMMENTS_ROUTE]);
    expect(() => readFileSync(fixture.summary)).toThrow();
  });

  it("updates a PAT-authored skive comment in place instead of creating duplicates", async () => {
    const existing = {
      id: 77,
      user: { login: "alice", type: "User" },
      body: `${COMMENT_MARKER}\n### skive workflow check\n\nprevious report`,
    };
    const fixture = liveFixture({
      [COMMENTS_ROUTE]: { json: [existing] },
      [`PATCH ${REPO_ROUTE}/issues/comments/77`]: { json: { id: 77 } },
    });
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("skive: PR comment updated.");
    expect(fixture.calls.filter(call => call.method !== "GET").map(call => `${call.method} ${call.route}`))
      .toEqual([`PATCH ${REPO_ROUTE}/issues/comments/77`]);
  });

  it("is a no-op outside pull_request events", async () => {
    const fixture = liveFixture({});
    writeFileSync(fixture.env["GITHUB_EVENT_PATH"] ?? "", JSON.stringify({ ref: "refs/heads/main" }));
    const { code, stdout } = await run(fixture.env, fixture.fetch);
    expect(code).toBe(0);
    expect(stdout).toContain("::notice::skive: no pull_request in this event");
    expect(fixture.calls).toEqual([]);
  });
});

describe("action.yml", () => {
  it("runs dist/action.js on node24 with the documented inputs and the outputs the action writes", async () => {
    const manifest: unknown = parse(readFileSync(path.join(PROJECT_ROOT, "action.yml"), "utf8"));
    expect(manifest).toMatchObject({
      runs: { using: "node24", main: "dist/action.js" },
      inputs: {
        "github-token": { default: "${{ github.token }}" },
        runs: { default: "20" },
        "fail-on-regression": { default: "false" },
        comment: { default: "true" },
      },
    });
    const fixture = dryRunFixture();
    await run(fixture.env);
    const outputs = manifest !== null && typeof manifest === "object" && "outputs" in manifest ? manifest.outputs : undefined;
    expect(Object.keys(outputs ?? {}).sort()).toEqual(Object.keys(readOutputs(fixture.output)).sort());
  });
});

describe("bundled dist/action.js", () => {
  let bundle = "";

  beforeAll(() => {
    const outDir = tempDir();
    const tsup = path.join(PROJECT_ROOT, "node_modules", "tsup", "dist", "cli-default.js");
    const build = spawnSync(process.execPath, [tsup, "--out-dir", outDir, "--silent"], { cwd: PROJECT_ROOT, encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
    // Copied alone into an empty directory: no package.json or node_modules to resolve against.
    bundle = path.join(tempDir(), "action.js");
    copyFileSync(path.join(outDir, "action.js"), bundle);
  }, 60_000);

  it("imports only Node built-in modules", () => {
    const source = readFileSync(bundle, "utf8");
    const specifiers = [...source.matchAll(/\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g)].map(match => match[1] ?? "");
    expect(specifiers.length).toBeGreaterThan(0);
    const builtins = new Set(builtinModules);
    expect(specifiers.filter(specifier => !builtins.has(specifier.replace(/^node:/, "")))).toEqual([]);
  });

  it("runs through a symlink with --preserve-symlinks-main", () => {
    const link = path.join(tempDir(), "linked.mjs");
    symlinkSync(bundle, link);
    const result = spawnSync(process.execPath, ["--preserve-symlinks-main", link], {
      encoding: "utf8", env: dryRunFixture().env,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(REGRESSION_WARNING);
  });

  it("runs a dry-run base-vs-head comparison standalone", () => {
    const node = (env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [bundle], { encoding: "utf8", cwd: path.dirname(bundle), env });
    const lenient = dryRunFixture();
    const passed = node(lenient.env);
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toContain(REGRESSION_WARNING);
    expect(readFileSync(lenient.summary, "utf8")).toContain("#### Regressions introduced by this PR");

    const strict = dryRunFixture({ env: { "INPUT_FAIL-ON-REGRESSION": "true" } });
    const failed = node(strict.env);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain(REGRESSION_ERROR);
  });
});
