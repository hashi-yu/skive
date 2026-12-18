import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  renderBenchmarkJson, renderBenchmarkMarkdown, renderBenchmarkText, runBenchmark,
  type BenchmarkRepoError, type BenchmarkReport,
} from "../src/benchmark/runner.js";
import { runCli } from "../src/cli.js";
import type { GitHubAuth } from "../src/github/auth.js";
import { parseRepoSlug } from "../src/types.js";

const CI = `name: CI
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm install
      - run: npm test
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run build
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
      - run: npm publish
`;

interface ApiStep {
  readonly name: string;
  readonly start: string;
  readonly end: string;
}

interface ApiJob {
  readonly id: number;
  readonly name: string;
  readonly start: string;
  readonly end: string;
  readonly steps: readonly ApiStep[];
}

interface ApiRun {
  readonly id: number;
  readonly workflowId: number;
  readonly path: string;
  readonly pr: number;
  readonly created: string;
  readonly jobs: readonly ApiJob[];
}

type RepoFixture =
  | { readonly kind: "repo"; readonly files: Readonly<Record<string, string>>; readonly runs: readonly ApiRun[] }
  | { readonly kind: "status"; readonly status: number };

const at = (time: string) => `2026-12-10T${time}Z`;

/**
 * Two PR #7 runs of CI, the second created while the first still ran until 10:10, and one Lint run.
 * Superseded waste is 10:05 → 10:10, so 5 minutes; the 2-minute `npm install` feeds the npm-ci estimate.
 */
const WEB: RepoFixture = {
  kind: "repo",
  files: {
    "package.json": "{}\n",
    "package-lock.json": "{}\n",
    "README.md": "# web\n",
    ".github/workflows/ci.yml": CI,
    ".github/workflows/lint.yml": LINT,
  },
  runs: [
    {
      id: 301, workflowId: 12, path: ".github/workflows/lint.yml", pr: 7, created: "10:20:00",
      jobs: [{ id: 3001, name: "lint", start: "10:20:30", end: "10:22:00", steps: [] }],
    },
    {
      id: 202, workflowId: 11, path: ".github/workflows/ci.yml", pr: 7, created: "10:05:00",
      jobs: [{
        id: 2001, name: "test", start: "10:05:30", end: "10:15:00",
        steps: [{ name: "Run npm install", start: "10:06:00", end: "10:08:00" }],
      }],
    },
    {
      id: 201, workflowId: 11, path: ".github/workflows/ci.yml", pr: 7, created: "10:00:00",
      jobs: [{
        id: 1001, name: "test", start: "10:00:30", end: "10:10:00",
        steps: [{ name: "Run npm install", start: "10:01:00", end: "10:03:00" }],
      }],
    },
  ],
};

/** No runs, one tag-only workflow, and one file that is not valid YAML. */
const API: RepoFixture = {
  kind: "repo",
  files: {
    "README.md": "# api\n",
    ".github/workflows/release.yml": RELEASE,
    ".github/workflows/broken.yml": "on: [\n",
  },
  runs: [],
};

/** One push-triggered workflow whose only findings are advisory: shallow checkout and paths-ignore. */
const ADVISORY_ONLY = `name: Lint
on:
  push:
    branches: [main]
jobs:
  lint:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: echo hi
`;

const ADVISORY_FIXTURE: RepoFixture = {
  kind: "repo",
  files: {
    "README.md": "# lint\n",
    ".github/workflows/lint.yml": ADVISORY_ONLY,
  },
  runs: [],
};

const FIXTURES: Readonly<Record<string, RepoFixture>> = {
  "acme/web": WEB,
  "acme/api": API,
  "acme/lint": ADVISORY_FIXTURE,
  "acme/gone": { kind: "status", status: 404 },
  "acme/flaky": { kind: "status", status: 500 },
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function apiRun(run: ApiRun) {
  return {
    id: run.id,
    workflow_id: run.workflowId,
    path: run.path,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_branch: "feature",
    pull_requests: [{ number: run.pr }],
    created_at: at(run.created),
    run_started_at: at(run.created),
    updated_at: at(run.jobs.at(-1)?.end ?? run.created),
  };
}

function apiJobs(run: ApiRun) {
  return run.jobs.map(job => ({
    id: job.id,
    name: job.name,
    status: "completed",
    conclusion: "success",
    labels: ["ubuntu-latest"],
    started_at: at(job.start),
    completed_at: at(job.end),
    steps: job.steps.map((step, index) => ({
      name: step.name, number: index + 1, conclusion: "success", started_at: at(step.start), completed_at: at(step.end),
    })),
  }));
}

function route(fixture: RepoFixture, rest: string): Response {
  if (fixture.kind === "status") return json({ message: "fixture failure" }, fixture.status);
  if (rest === "") return json({ default_branch: "main" });
  if (rest === "/git/trees/main") {
    return json({ truncated: false, tree: Object.keys(fixture.files).map(path => ({ path, type: "blob" })) });
  }
  if (rest === "/actions/runs") return json({ workflow_runs: fixture.runs.map(apiRun) });
  const jobs = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest);
  const run = fixture.runs.find(candidate => String(candidate.id) === jobs?.[1]);
  if (run) return json({ jobs: apiJobs(run) });
  const file = fixture.files[decodeURIComponent(rest.replace(/^\/contents\//, ""))];
  if (rest.startsWith("/contents/") && file !== undefined) {
    return json({ type: "file", encoding: "base64", content: Buffer.from(file).toString("base64") });
  }
  return json({ message: "Not Found" }, 404);
}

/** A fake GitHub API over FIXTURES that records every request path. */
function fakeGitHub(options: { readonly delayMs?: (repo: string) => number } = {}) {
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url.pathname + url.search);
    const match = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(url.pathname);
    const repo = match?.[1]?.toLowerCase() ?? "";
    const delay = options.delayMs?.(repo) ?? 0;
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const fixture = FIXTURES[repo];
    return fixture ? route(fixture, match?.[2] ?? "") : json({ message: "Not Found" }, 404);
  };
  const requestsFor = (repo: string) => requests.filter(request => request.toLowerCase().startsWith(`/repos/${repo}`));
  return { fetch, requests, requestsFor };
}

const auth: GitHubAuth = { kind: "token", source: "env", token: "test-token" };
const slugs = (...repos: string[]) => repos.map(parseRepoSlug);

async function cli(
  argv: readonly string[],
  github: { readonly fetch: typeof globalThis.fetch; readonly requests: readonly string[] } = fakeGitHub(),
) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    env: { GITHUB_TOKEN: "test-token" },
    fetch: github.fetch,
    stdout: text => { stdout += text; },
    stderr: text => { stderr += text; },
  });
  return { code, stdout, stderr, requests: [...github.requests].sort() };
}

const WEB_REQUESTS = [
  "/repos/acme/web",
  "/repos/acme/web/git/trees/main?recursive=1",
  "/repos/acme/web/actions/runs?status=completed&per_page=20&page=1",
  "/repos/acme/web/actions/runs/301/jobs?per_page=100",
  "/repos/acme/web/actions/runs/202/jobs?per_page=100",
  "/repos/acme/web/actions/runs/201/jobs?per_page=100",
  "/repos/acme/web/contents/.github/workflows/ci.yml",
  "/repos/acme/web/contents/.github/workflows/lint.yml",
];

const API_REQUESTS = [
  "/repos/acme/api",
  "/repos/acme/api/git/trees/main?recursive=1",
  "/repos/acme/api/actions/runs?status=completed&per_page=20&page=1",
  "/repos/acme/api/contents/.github/workflows/broken.yml",
  "/repos/acme/api/contents/.github/workflows/release.yml",
];

describe("runBenchmark", () => {
  it("profiles each repository with exactly one request per resource", async () => {
    const github = fakeGitHub();
    const report = await runBenchmark({ repos: slugs("acme/web", "acme/api"), runs: 20, auth, fetch: github.fetch });

    // repo + tree + runs + one jobs call per run + one contents call per workflow file.
    expect(github.requestsFor("acme/web").sort()).toEqual([...WEB_REQUESTS].sort());
    expect(github.requestsFor("acme/api").sort()).toEqual([...API_REQUESTS].sort());
    expect(new Set(github.requests).size).toBe(github.requests.length);
    expect(report).toEqual({
      runsRequested: 20,
      totalRequests: 13,
      results: [
        {
          kind: "ok",
          repo: "acme/web",
          runsSampled: 3,
          workflowsAnalyzed: 2,
          safeFindings: 6,
          advisoryFindings: 2,
          observedWasteMinutes: 5,
          // Monthly = observed × 30/7 (span clamped to 7 days): superseded waste 5 min, npm ci 20% of
          // a 2 min install × 2 runs, paths-ignore 10% of a 9.5 min execution × 2 runs; 231/7 = 33 min.
          monthlySavingsMinutes: expect.closeTo(33, 9),
          monthlySavingsUsd: expect.closeTo(33 * 0.008, 9),
          topRules: ["missing-timeout-minutes", "missing-concurrency-cancel", "missing-paths-ignore"],
          requestCount: 8,
        },
        {
          kind: "ok",
          repo: "acme/api",
          runsSampled: 0,
          // broken.yml is fetched but cannot be parsed, so only release.yml is analyzed.
          workflowsAnalyzed: 1,
          safeFindings: 1,
          advisoryFindings: 0,
          observedWasteMinutes: 0,
          topRules: ["missing-timeout-minutes"],
          requestCount: 5,
        },
      ],
    });
    expect(report.results[1]).not.toHaveProperty("monthlySavingsMinutes");
    expect(report.results[1]).not.toHaveProperty("monthlySavingsUsd");
  });

  it("records a failing repository as an error row and keeps profiling the others", async () => {
    const github = fakeGitHub();
    const report = await runBenchmark({
      repos: slugs("acme/gone", "acme/web", "acme/flaky"), runs: 20, auth, fetch: github.fetch,
    });
    expect(report.results.map(result => [result.repo, result.kind])).toEqual([
      ["acme/gone", "error"], ["acme/web", "ok"], ["acme/flaky", "error"],
    ]);
    expect(report.results[0]).toEqual({
      kind: "error",
      repo: "acme/gone",
      error: "GitHub returned 404 for GET /repos/acme/gone. "
        + "Check the owner/repo spelling and that the token can access the repository.",
    });
    expect(report.results[2]).toMatchObject({ error: "GitHub API request GET /repos/acme/flaky failed with HTTP 500." });
    // A failed repository's requests still count: the repo and runs calls start together, then both fail.
    expect(github.requestsFor("acme/gone")).toHaveLength(2);
    expect(report.totalRequests).toBe(2 + WEB_REQUESTS.length + 2);
  });

  it("keeps input order when a later repository finishes first", async () => {
    const github = fakeGitHub({ delayMs: repo => repo === "acme/web" ? 20 : 0 });
    const report = await runBenchmark({ repos: slugs("acme/web", "acme/api"), runs: 20, auth, fetch: github.fetch });
    expect(github.requests.at(-1)).toMatch(/^\/repos\/acme\/web\//);
    expect(report.results.map(result => result.repo)).toEqual(["acme/web", "acme/api"]);
  });

  it("runs at most `concurrency` repositories at once", async () => {
    const github = fakeGitHub();
    await runBenchmark({ repos: slugs("acme/web", "acme/api"), runs: 20, concurrency: 1, auth, fetch: github.fetch });
    expect(github.requests).toEqual([
      ...github.requestsFor("acme/web"),
      ...github.requestsFor("acme/api"),
    ]);

    const parallel = fakeGitHub();
    await runBenchmark({ repos: slugs("acme/web", "acme/api", "acme/gone"), runs: 20, auth, fetch: parallel.fetch });
    const first = (repo: string) => parallel.requests.findIndex(request => request.startsWith(`/repos/${repo}`));
    const last = (repo: string) => parallel.requests.findLastIndex(request => request.startsWith(`/repos/${repo}`));
    expect(first("acme/api")).toBeLessThan(last("acme/web"));
    expect(first("acme/gone")).toBeGreaterThan(Math.min(last("acme/web"), last("acme/api")));
  });

  it.each([
    [{ runs: 0 }, "runs must be a positive integer"],
    [{ runs: 20, concurrency: 0 }, "concurrency must be a positive integer"],
  ])("rejects %j", async (options, message) => {
    await expect(runBenchmark({ repos: slugs("acme/web"), auth, fetch: fakeGitHub().fetch, ...options }))
      .rejects.toThrow(message);
  });
});

describe("remote CLI", () => {
  it("recommends --apply-unsafe when a remote repository has only advisory findings", async () => {
    const result = await cli(["acme/lint"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Preview the edits with --diff. Run `skive --apply-unsafe` in a clone of acme/lint to write them.");
    expect(result.stdout).not.toContain("Run `skive --apply`");

    const diff = await cli(["acme/lint", "--diff"]);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain("\n\nRun `skive --apply-unsafe` in a clone of acme/lint to write them.");
    expect(diff.stdout).not.toContain("Preview the edits with --diff.");
  });

  it("mentions --apply-unsafe alongside --apply for remote repositories with safe and advisory findings", async () => {
    const result = await cli(["acme/web"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "Run `skive --apply` in a clone of acme/web to write them, or `skive --apply-unsafe` to include advisory edits.");
  });

  it("normalizes owner/repo.git in single-repository and benchmark arguments", async () => {
    const single = await cli(["acme/web.git", "--format", "json"]);
    expect(single.code).toBe(0);
    expect(JSON.parse(single.stdout)).toMatchObject({ repo: "acme/web" });
    expect(single.requests).toEqual([...WEB_REQUESTS].sort());

    const benchmark = await cli([
      "benchmark", "acme/web", "acme/web.git", "ACME/WEB.GIT", "https://github.com/acme/web.git", "--format", "json",
    ]);
    expect(benchmark.code).toBe(0);
    expect(JSON.parse(benchmark.stdout)).toMatchObject({ results: [{ kind: "ok", repo: "acme/web" }] });
    expect(benchmark.requests).toEqual([...WEB_REQUESTS].sort());
  });

  it("stops fetching workflow files after a failure and waits for in-flight fetches", async () => {
    const paths = Array.from({ length: 8 }, (_, index) => `.github/workflows/w${index}.yml`);
    let started = 0;
    const pending: Array<() => void> = [];
    const fetch: typeof globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const route = url.pathname + url.search;
      if (route === "/repos/acme/many") return json({ default_branch: "main" });
      if (route === "/repos/acme/many/git/trees/main?recursive=1") {
        return json({ truncated: false, tree: paths.map(path => ({ path, type: "blob" })) });
      }
      if (url.pathname === "/repos/acme/many/actions/runs") return json({ workflow_runs: [] });
      if (url.pathname.startsWith("/repos/acme/many/contents/.github/workflows/")) {
        started++;
        if (url.pathname.endsWith("/w0.yml")) return json({ message: "boom" }, 500);
        return await new Promise<Response>(resolve => {
          pending.push(() => resolve(json({
            type: "file", encoding: "base64", content: Buffer.from("on: push\njobs: {}\n").toString("base64"),
          })));
        });
      }
      return json({ message: "Not Found" }, 404);
    };
    let done = false;
    const run = cli(["acme/many"], { fetch, requests: [] }).then(result => {
      done = true;
      return result;
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(done).toBe(false);
    expect(started).toBe(5);
    expect(pending).toHaveLength(4);
    for (const release of pending.splice(0)) release();
    const result = await run;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("failed with HTTP 500");
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(started).toBe(5);
    expect(done).toBe(true);
  });
});

const GONE: BenchmarkRepoError = {
  kind: "error",
  repo: parseRepoSlug("acme/gone"),
  error: "GitHub returned 404\nfor GET /repos/acme/gone.",
};

const REPORT: BenchmarkReport = {
  runsRequested: 20,
  totalRequests: 15,
  results: [
    {
      kind: "ok",
      repo: parseRepoSlug("acme/web"),
      runsSampled: 3,
      workflowsAnalyzed: 2,
      safeFindings: 6,
      advisoryFindings: 2,
      observedWasteMinutes: 5,
      monthlySavingsMinutes: 33,
      monthlySavingsUsd: 0.264,
      topRules: ["missing-timeout-minutes", "missing-concurrency-cancel", "missing-paths-ignore"],
      requestCount: 8,
    },
    {
      kind: "ok",
      repo: parseRepoSlug("acme/api"),
      runsSampled: 0,
      workflowsAnalyzed: 1,
      safeFindings: 1,
      advisoryFindings: 0,
      observedWasteMinutes: 0,
      topRules: ["missing-timeout-minutes"],
      requestCount: 5,
    },
    GONE,
  ],
};

const MARKDOWN = `## skive benchmark

2 repositories profiled, 1 failed · last 20 completed runs each · 15 GitHub API requests

| Repo | Runs | Workflows | Safe | Advisory | Est. Min/mo | Est. USD/mo | Top Rules |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| \`acme/web\` | 3 | 2 | 6 | 2 | 33.0 | $0.26 | \`missing-timeout-minutes\`, \`missing-concurrency-cancel\`, \`missing-paths-ignore\` |
| \`acme/api\` | 0 | 1 | 1 | 0 | n/a | n/a | \`missing-timeout-minutes\` |
| **Total** | **3** | **3** | **7** | **2** | **33.0** | **$0.26** |  |

### Errors

- \`acme/gone\`: GitHub returned 404 for GET /repos/acme/gone.

Reproduce with \`npx skive benchmark acme/web acme/api acme/gone --runs 20 --format md\`.
`;

const TEXT = `skive benchmark · 2 repositories profiled, 1 failed · last 20 completed runs each · 15 GitHub API requests

Repo      Runs  Workflows  Safe  Advisory  Est. Min/mo  Est. USD/mo  Top Rules
acme/web     3          2     6         2         33.0        $0.26  missing-timeout-minutes, missing-concurrency-cancel, missing-paths-ignore
acme/api     0          1     1         0          n/a          n/a  missing-timeout-minutes
Total        3          3     7         2         33.0        $0.26

Errors
 acme/gone · GitHub returned 404 for GET /repos/acme/gone.
`;

describe("benchmark renderers", () => {
  it("renders a GFM table with totals, n/a for missing monthly figures, and an Errors list", () => {
    expect(renderBenchmarkMarkdown(REPORT)).toBe(MARKDOWN);
  });

  it("renders an aligned terminal table", () => {
    expect(renderBenchmarkText(REPORT)).toBe(TEXT);
  });

  it("renders the report as formatted JSON", () => {
    const output = renderBenchmarkJson(REPORT);
    expect(output.endsWith("}\n")).toBe(true);
    expect(output).toContain('\n  "runsRequested": 20,');
    expect(JSON.parse(output)).toEqual(REPORT);
  });

  it("says so when no repository could be profiled", () => {
    const failed: BenchmarkReport = { runsRequested: 5, totalRequests: 2, results: [GONE] };
    expect(renderBenchmarkMarkdown(failed)).toContain("0 repositories profiled, 1 failed");
    expect(renderBenchmarkMarkdown(failed)).toContain("No repository could be profiled.");
    expect(renderBenchmarkText(failed)).not.toContain("Total");
  });

  it("shows tiny USD amounts as <$0.01 and no rules as a dash", () => {
    const tiny: BenchmarkReport = {
      runsRequested: 1,
      totalRequests: 4,
      results: [{
        kind: "ok", repo: parseRepoSlug("acme/tiny"), runsSampled: 2, workflowsAnalyzed: 1, safeFindings: 0,
        advisoryFindings: 0, observedWasteMinutes: 0, monthlySavingsMinutes: 0.04, monthlySavingsUsd: 0.0003,
        topRules: [], requestCount: 4,
      }],
    };
    expect(renderBenchmarkText(tiny)).toContain("acme/tiny     2          1     0         0          0.0       <$0.01  —\n");
  });
});

describe("skive benchmark", () => {
  const FORMS = [
    ["benchmark", "acme/web", "acme/api"],
    ["benchmark", "--repos", "acme/web,acme/api"],
    ["benchmark", "--repos", "acme/web", "--repos", "acme/api"],
    ["benchmark", "acme/web", "--repos=acme/api"],
  ];

  it.each(["text", "md", "json"])("positional and --repos forms give identical %s output", async format => {
    const results = await Promise.all(FORMS.map(form => cli([...form, "--runs", "20", "--format", format])));
    const [first] = results;
    expect(first).toMatchObject({ code: 0, stderr: "" });
    expect(first?.requests).toEqual([...WEB_REQUESTS, ...API_REQUESTS].sort());
    for (const result of results) expect(result).toEqual(first);
  });

  it("prints the exact Markdown report for the fixture", async () => {
    const result = await cli(["benchmark", "acme/web", "acme/api", "--format", "md"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`## skive benchmark

2 repositories profiled · last 20 completed runs each · 13 GitHub API requests

| Repo | Runs | Workflows | Safe | Advisory | Est. Min/mo | Est. USD/mo | Top Rules |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| \`acme/web\` | 3 | 2 | 6 | 2 | 33.0 | $0.26 | \`missing-timeout-minutes\`, \`missing-concurrency-cancel\`, \`missing-paths-ignore\` |
| \`acme/api\` | 0 | 1 | 1 | 0 | n/a | n/a | \`missing-timeout-minutes\` |
| **Total** | **3** | **3** | **7** | **2** | **33.0** | **$0.26** |  |

Reproduce with \`npx skive benchmark acme/web acme/api --runs 20 --format md\`.
`);
  });

  it("drops repeated repositories, case-insensitively, keeping the first spelling", async () => {
    const result = await cli(["benchmark", "Acme/Web", "acme/web", "--repos", "ACME/WEB,acme/api", "--format", "json"]);
    expect(result.code).toBe(0);
    const report: unknown = JSON.parse(result.stdout);
    expect(report).toMatchObject({ results: [{ repo: "Acme/Web" }, { repo: "acme/api" }] });
    expect(result.requests).toHaveLength(WEB_REQUESTS.length + API_REQUESTS.length);
  });

  it("accepts GitHub URLs like the single-repository command", async () => {
    const result = await cli(["benchmark", "https://github.com/acme/web.git", "--format", "json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ results: [{ kind: "ok", repo: "acme/web" }] });
  });

  it("exits 0 and reports both rows when one repository fails", async () => {
    const result = await cli(["benchmark", "acme/web", "acme/gone", "--format", "md"]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("1 repository profiled, 1 failed");
    expect(result.stdout).toContain("| `acme/web` | 3 | 2 | 6 | 2 | 33.0 | $0.26 |");
    expect(result.stdout).toContain("### Errors\n\n- `acme/gone`: GitHub returned 404 for GET /repos/acme/gone.");
  });

  it("exits 1 when every repository fails, still printing parseable JSON", async () => {
    const result = await cli(["benchmark", "acme/gone", "acme/flaky", "--format", "json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("skive: no repository could be profiled\n");
    expect(JSON.parse(result.stdout)).toMatchObject({
      results: [{ kind: "error", repo: "acme/gone" }, { kind: "error", repo: "acme/flaky" }],
    });
  });

  it.each([["--help"], ["-h"]])("%s prints benchmark help and exits 0 without network access", async flag => {
    const github = fakeGitHub();
    const result = await cli(["benchmark", "acme/web", flag], github);
    expect(result).toMatchObject({ code: 0, stderr: "", requests: [] });
    expect(result.stdout).toContain("Usage: skive benchmark <owner/repo>... [options]");
    for (const option of ["--repos <list>", "--runs <N>", "--format <format>"]) expect(result.stdout).toContain(option);
  });

  it("is listed in the top-level help", async () => {
    const result = await cli(["--help"]);
    expect(result.stdout).toContain("Usage: skive [owner/repo] [options]\n       skive benchmark <owner/repo>... [options]");
    expect(result.stdout).toContain("skive benchmark vitest-dev/vitest vuejs/core --runs 20 --format md");
  });

  it.each([
    [[], "benchmark needs at least one owner/repo"],
    [["--runs", "5"], "benchmark needs at least one owner/repo"],
    [["--repos", "acme/web,"], "--repos has an empty entry in 'acme/web,'"],
    [["acme/web", "not a repo"], "'not a repo' is not a GitHub owner/repo"],
    [["--repos", "acme"], "'acme' is not a GitHub owner/repo"],
    [["acme/web", "--runs", "0"], "--runs must be a positive integer, got '0'"],
    [["acme/web", "--runs", "-2"], "--runs must be a positive integer, got '-2'"],
    [["acme/web", "--format", "xml"], "--format must be text, md, or json, got 'xml'"],
    [["acme/web", "--diff"], "unknown option '--diff'"],
    [["acme/web", "--offline"], "unknown option '--offline'"],
    [["acme/web", "--repos"], "Option '--repos <value>' argument missing"],
  ])("rejects %j", async (args, message) => {
    const result = await cli(["benchmark", ...args]);
    expect(result).toMatchObject({ code: 1, stdout: "", requests: [] });
    expect(result.stderr).toContain(`skive: ${message}`);
    expect(result.stderr).toContain("Run `skive benchmark --help` for usage.");
  });
});
