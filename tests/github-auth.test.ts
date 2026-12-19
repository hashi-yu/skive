import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveGitHubAuth, type GitHubAuth } from "../src/github/auth.js";
import { createGitHubClient, GitHubClientError } from "../src/github/client.js";
import { parseRepoSlug, parseWorkflowPath, type RunnerOs, type WorkflowRun } from "../src/types.js";

describe("resolveGitHubAuth", () => {
  const never = () => {
    throw new Error("gh must not be consulted");
  };

  it("prefers GITHUB_TOKEN over GH_TOKEN and gh", () => {
    expect(resolveGitHubAuth({ env: { GITHUB_TOKEN: " env-a ", GH_TOKEN: "env-b" }, readGhToken: never }))
      .toEqual({ kind: "token", source: "env", token: "env-a" });
  });

  it.each(["", "   ", "\n\t"])("skips a blank GITHUB_TOKEN (%j) for GH_TOKEN", blank => {
    expect(resolveGitHubAuth({ env: { GITHUB_TOKEN: blank, GH_TOKEN: "env-b\n" }, readGhToken: never }))
      .toEqual({ kind: "token", source: "env", token: "env-b" });
  });

  it("asks gh only when both variables are blank or unset", () => {
    expect(resolveGitHubAuth({ env: { GITHUB_TOKEN: " ", GH_TOKEN: "" }, readGhToken: () => "gho_cli\n" }))
      .toEqual({ kind: "token", source: "gh-cli", token: "gho_cli" });
    expect(resolveGitHubAuth({ env: {}, readGhToken: () => "gho_cli" }))
      .toEqual({ kind: "token", source: "gh-cli", token: "gho_cli" });
  });

  it.each([undefined, "", "  \n"])("is unauthenticated when gh yields %j", output => {
    expect(resolveGitHubAuth({ env: {}, readGhToken: () => output })).toEqual({ kind: "unauthenticated" });
  });

  it("is unauthenticated when reading the gh token throws", () => {
    expect(resolveGitHubAuth({ env: {}, readGhToken: never })).toEqual({ kind: "unauthenticated" });
  });

  describe.skipIf(process.platform === "win32")("with the real gh lookup", () => {
    const binDir = mkdtempSync(join(tmpdir(), "skive-gh-"));
    afterAll(() => rmSync(binDir, { recursive: true, force: true }));

    /** An environment whose PATH holds only a `gh` shell script. */
    function fakeGh(script: string) {
      const ghDir = mkdtempSync(join(binDir, "bin-"));
      writeFileSync(join(ghDir, "gh"), "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
      return { PATH: ghDir };
    }

    it("runs `gh auth token` and trims its output", () => {
      const env = fakeGh('if [ "$1 $2" = "auth token" ]; then echo gho_from_cli; else exit 2; fi');
      expect(resolveGitHubAuth({ env })).toEqual({ kind: "token", source: "gh-cli", token: "gho_from_cli" });
    });

    it("falls back when gh exits non-zero", () => {
      const env = fakeGh("echo 'no oauth token found' >&2; exit 1");
      expect(resolveGitHubAuth({ env })).toEqual({ kind: "unauthenticated" });
    });

    it("falls back when gh is not installed", () => {
      expect(resolveGitHubAuth({ env: { PATH: mkdtempSync(join(binDir, "empty-")) } }))
        .toEqual({ kind: "unauthenticated" });
    });
  });
});

const repo = parseRepoSlug("octo-org/octo-repo");
const ci = parseWorkflowPath(".github/workflows/ci.yml");
const TOKEN = "gho_SECRET_never_print_me";
const tokenAuth: GitHubAuth = { kind: "token", source: "env", token: TOKEN };
const anonymous: GitHubAuth = { kind: "unauthenticated" };

interface Recorded {
  readonly url: URL;
  readonly headers: Headers;
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** A fake GitHub API that records each request and answers it with `handle`. */
function fakeGitHub(handle: (url: URL) => Response | Promise<Response>) {
  const requests: Recorded[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({ url, headers: new Headers(init?.headers) });
    return handle(url);
  };
  return { fetch, requests };
}

const utc = (time: string) => Date.parse(`2026-12-18T${time}Z`);

function apiRun(overrides: Readonly<Record<string, unknown>>) {
  return {
    id: 101,
    workflow_id: 11,
    path: ci,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_branch: "feat",
    pull_requests: [{ number: 42, head: { ref: "feat" } }],
    created_at: "2026-12-18T07:00:00Z",
    run_started_at: "2026-12-18T07:00:00Z",
    updated_at: "2026-12-18T07:10:00Z",
    ...overrides,
  };
}

function apiJob(overrides: Readonly<Record<string, unknown>>) {
  return {
    id: 1,
    name: "test",
    status: "completed",
    conclusion: "success",
    labels: ["ubuntu-latest"],
    started_at: "2026-12-18T07:01:00Z",
    completed_at: "2026-12-18T07:06:00Z",
    steps: [],
    ...overrides,
  };
}

describe("createGitHubClient", () => {
  it("sends the token as a bearer header, and nothing when unauthenticated", async () => {
    for (const [auth, expected] of [[tokenAuth, "Bearer " + TOKEN], [anonymous, null]] as const) {
      const github = fakeGitHub(() => json({ workflows: [] }));
      await createGitHubClient({ auth, fetch: github.fetch }).listWorkflows(repo);
      const [request] = github.requests;
      expect(request?.url.href).toBe("https://api.github.com/repos/octo-org/octo-repo/actions/workflows?per_page=100");
      expect(request?.headers.get("authorization")).toBe(expected);
      expect(request?.headers.get("accept")).toBe("application/vnd.github+json");
      expect(request?.headers.get("x-github-api-version")).toBe("2022-11-28");
    }
  });

  it("targets a GitHub Enterprise base URL", async () => {
    const github = fakeGitHub(() => json({ workflows: [] }));
    await createGitHubClient({ auth: anonymous, fetch: github.fetch, apiBaseUrl: "https://ghe.example.com/api/v3/" })
      .listWorkflows(repo);
    expect(github.requests[0]?.url.href).toBe("https://ghe.example.com/api/v3/repos/octo-org/octo-repo/actions/workflows?per_page=100");
  });

  it("lists only workflows with a valid workflow path", async () => {
    const github = fakeGitHub(() => json({
      total_count: 4,
      workflows: [
        { id: 1, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        { id: 2, name: "Pages", path: "dynamic/pages/pages-build-deployment", state: "active" },
        { id: "3", name: "Bad id", path: ".github/workflows/bad.yml", state: "active" },
        { id: 4, name: "Old", path: ".github/workflows/old.yaml", state: "disabled_manually" },
      ],
    }));
    expect(await createGitHubClient({ auth: anonymous, fetch: github.fetch }).listWorkflows(repo)).toEqual([
      { id: 1, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
      { id: 4, name: "Old", path: ".github/workflows/old.yaml", state: "disabled_manually" },
    ]);
  });

  describe("fetchWorkflowRuns", () => {
    it("parses runs, jobs and steps, skipping anything incomplete", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/actions/runs")) {
          return json({
            total_count: 5,
            workflow_runs: [
              apiRun({}),
              apiRun({ id: 102, path: "dynamic/pages/pages-build-deployment" }),
              apiRun({ id: 103, event: "push", head_branch: "main", pull_requests: [], run_started_at: undefined }),
              apiRun({ id: "104" }),
              apiRun({ id: 105, created_at: "yesterday" }),
              apiRun({ id: 106, status: "in_progress" }),
              apiRun({ id: 107, conclusion: "action_required" }),
              apiRun({ id: 108, conclusion: "skipped" }),
              apiRun({ id: 109, conclusion: "stale" }),
            ],
          });
        }
        if (url.pathname.endsWith("/runs/101/jobs")) {
          return json({
            total_count: 8,
            jobs: [
              apiJob({
                id: 1, name: "linux", steps: [
                  { name: "Set up job", number: 1, started_at: "2026-12-18T07:01:00.000Z", completed_at: "2026-12-18T07:01:05.000Z" },
                  { name: "Run tests", number: 2, started_at: "2026-12-18T00:01:05-07:00", completed_at: "2026-12-18T00:05:00-07:00" },
                  { name: "Not run", number: 3, started_at: null, completed_at: null },
                  { name: "Skipped", number: 5, conclusion: "skipped", started_at: "2026-12-18T07:05:00Z", completed_at: "2026-12-18T07:05:00Z" },
                  { name: "Backwards", number: 4, started_at: "2026-12-18T07:05:00Z", completed_at: "2026-12-18T07:04:00Z" },
                ],
              }),
              apiJob({ id: 2, name: "mac", labels: ["macos-14"], started_at: "2026-12-18T07:02:00Z", completed_at: "2026-12-18T07:09:00Z" }),
              apiJob({ id: 3, name: "win", labels: ["windows-latest"] }),
              apiJob({ id: 4, name: "own mac", labels: ["self-hosted", "macOS", "ARM64"] }),
              apiJob({ id: 5, name: "own linux", labels: ["self-hosted", "Linux", "X64"] }),
              apiJob({ id: 6, name: "never finished", completed_at: null }),
              apiJob({ id: 7, name: "skipped", conclusion: "skipped", started_at: "2026-12-18T07:00:30Z", completed_at: "2026-12-18T07:00:30Z" }),
              apiJob({ id: 8, name: "loose date", started_at: "2026-12-18 07:00:00" }),
            ],
          });
        }
        if (url.pathname.endsWith("/runs/103/jobs")) return json({ total_count: 0, jobs: [] });
        return new Response("unexpected", { status: 500 });
      });
      const client = createGitHubClient({ auth: tokenAuth, fetch: github.fetch });
      const runs = await client.fetchWorkflowRuns(repo, { runs: 30 });

      const job = (id: number, name: string, runnerOs: RunnerOs, start = "07:01:00", end = "07:06:00") =>
        ({ id, name, runnerOs, startedAtMs: utc(start), completedAtMs: utc(end), steps: [] });
      const expected: WorkflowRun[] = [
        {
          id: 101, workflowId: 11, path: ci, event: "pull_request", headBranch: "feat", prNumber: 42, conclusion: "success",
          createdAtMs: utc("07:00:00"), startedAtMs: utc("07:01:00"), completedAtMs: utc("07:09:00"),
          jobs: [
            {
              ...job(1, "linux", "linux"), steps: [
                { name: "Set up job", number: 1, startedAtMs: utc("07:01:00"), completedAtMs: utc("07:01:05") },
                { name: "Run tests", number: 2, startedAtMs: utc("07:01:05"), completedAtMs: utc("07:05:00") },
              ],
            },
            job(2, "mac", "macos", "07:02:00", "07:09:00"),
            job(3, "win", "windows"),
            job(4, "own mac", "macos"),
            job(5, "own linux", "linux"),
          ],
        },
        {
          id: 103, workflowId: 11, path: ci, event: "push", headBranch: "main", conclusion: "success",
          createdAtMs: utc("07:00:00"), startedAtMs: utc("07:00:00"), completedAtMs: utc("07:00:00"),
          jobs: [],
        },
      ];
      expect(runs).toEqual(expected);
      expect("prNumber" in (runs[1] ?? {})).toBe(false);
      expect(github.requests.map(request => request.url.pathname + request.url.search)).toEqual([
        "/repos/octo-org/octo-repo/actions/runs?status=completed&per_page=30&page=1",
        "/repos/octo-org/octo-repo/actions/runs/101/jobs?per_page=100",
        "/repos/octo-org/octo-repo/actions/runs/103/jobs?per_page=100",
      ]);
      expect(client.requestCount).toBe(3);
    });

    it("qualifies fork branches with the fork owner and keeps the conclusion", async () => {
      const fork = (owner: string, name = "octo-repo") =>
        ({ full_name: `${owner}/${name}`, owner: { login: owner } });
      const github = fakeGitHub(url => url.pathname.endsWith("/jobs") ? json({ jobs: [] }) : json({
        workflow_runs: [
          apiRun({ id: 1, pull_requests: [], head_branch: "main", head_repository: fork("alice") }),
          apiRun({ id: 2, pull_requests: [], head_branch: "main", head_repository: fork("bob") }),
          apiRun({ id: 3, pull_requests: [], head_branch: "main", head_repository: { full_name: "carol/octo-fork" } }),
          apiRun({ id: 4, head_branch: "feat", head_repository: fork("octo-org") }),
          apiRun({ id: 5, head_branch: "feat", head_repository: fork("Octo-Org", "Octo-Repo") }),
          apiRun({ id: 6, head_branch: "feat", head_repository: null }),
          apiRun({ id: 7, head_branch: "", head_repository: fork("alice") }),
          apiRun({ id: 8, conclusion: "cancelled", head_repository: fork("alice") }),
          apiRun({ id: 9, conclusion: null }),
        ],
      }));
      const runs = await createGitHubClient({ auth: anonymous, fetch: github.fetch }).fetchWorkflowRuns(repo, { runs: 9 });
      expect(runs.map(run => [run.id, run.headBranch, run.conclusion])).toEqual([
        [1, "alice:main", "success"],
        [2, "bob:main", "success"],
        [3, "carol:main", "success"],
        [4, "feat", "success"],
        [5, "feat", "success"],
        [6, "feat", "success"],
        [7, "", "success"],
        [8, "alice:feat", "cancelled"],
        [9, "feat", undefined],
      ]);
      expect("conclusion" in (runs[8] ?? {})).toBe(false);
    });

    it("pages through runs, keeps the newest `runs`, and filters by branch", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/jobs")) return json({ jobs: [] });
        const page = Number(url.searchParams.get("page"));
        const count = page === 1 ? 100 : 30;
        return json({ workflow_runs: Array.from({ length: count }, (_, index) => apiRun({ id: page * 1000 + index })) });
      });
      const client = createGitHubClient({ auth: anonymous, fetch: github.fetch });
      const runs = await client.fetchWorkflowRuns(repo, { runs: 120, branch: "main" });
      expect(runs.map(run => run.id)).toEqual([
        ...Array.from({ length: 100 }, (_, index) => 1000 + index),
        ...Array.from({ length: 20 }, (_, index) => 2000 + index),
      ]);
      const listCalls = github.requests.filter(request => request.url.pathname.endsWith("/actions/runs"));
      expect(listCalls.map(request => request.url.search)).toEqual([
        "?status=completed&per_page=100&page=1&branch=main",
        "?status=completed&per_page=100&page=2&branch=main",
      ]);
      expect(client.requestCount).toBe(2 + 120);
    });

    it("keeps at most maxConcurrency job requests in flight and preserves order", async () => {
      let inFlight = 0;
      let peak = 0;
      const github = fakeGitHub(async url => {
        if (url.pathname.endsWith("/actions/runs")) {
          return json({ workflow_runs: Array.from({ length: 7 }, (_, index) => apiRun({ id: index + 1 })) });
        }
        inFlight++;
        peak = Math.max(peak, inFlight);
        const id = Number(url.pathname.split("/").at(-2));
        await new Promise(resolve => setTimeout(resolve, (8 - id) * 2));
        inFlight--;
        return json({ jobs: [] });
      });
      const runs = await createGitHubClient({ auth: anonymous, fetch: github.fetch, maxConcurrency: 2 })
        .fetchWorkflowRuns(repo, { runs: 7 });
      expect(peak).toBe(2);
      expect(runs.map(run => run.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it("stops fetching jobs once one request fails", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/actions/runs")) {
          return json({ workflow_runs: Array.from({ length: 5 }, (_, index) => apiRun({ id: index + 1 })) });
        }
        return url.pathname.includes("/runs/2/")
          ? new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1766000000" } })
          : json({ jobs: [] });
      });
      const client = createGitHubClient({ auth: anonymous, fetch: github.fetch, maxConcurrency: 1 });
      await expect(client.fetchWorkflowRuns(repo, { runs: 5 })).rejects.toBeInstanceOf(GitHubClientError);
      expect(client.requestCount).toBe(3);
    });

    it("waits for in-flight job requests to finish before rejecting", async () => {
      let inFlight = 0;
      const requestedJobs: number[] = [];
      const github = fakeGitHub(async url => {
        if (url.pathname.endsWith("/actions/runs")) {
          return json({ workflow_runs: Array.from({ length: 5 }, (_, index) => apiRun({ id: index + 1 })) });
        }
        const runId = Number(url.pathname.split("/").at(-2));
        requestedJobs.push(runId);
        inFlight++;
        try {
          if (runId === 2) return new Response("{}", { status: 500 });
          await new Promise(resolve => setTimeout(resolve, 25));
          return json({ jobs: [] });
        } finally {
          inFlight--;
        }
      });
      const client = createGitHubClient({ auth: anonymous, fetch: github.fetch, maxConcurrency: 3 });
      await expect(client.fetchWorkflowRuns(repo, { runs: 5 })).rejects.toBeInstanceOf(GitHubClientError);
      expect(inFlight).toBe(0);
      expect(requestedJobs.sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(client.requestCount).toBe(4);
    });

    it("keeps paging past dynamic runs until it has enough valid runs", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/actions/runs")) {
          if (url.searchParams.get("page") === "1") {
            return json({
              workflow_runs: [
                apiRun({ id: 1, path: "dynamic/dependabot/dependabot-updates" }),
                apiRun({ id: 2, path: "dynamic/github-code-scanning/codeql" }),
              ],
            });
          }
          return json({ workflow_runs: [apiRun({ id: 3 })] });
        }
        if (url.pathname.endsWith("/runs/3/jobs")) return json({ total_count: 0, jobs: [] });
        return new Response("unexpected", { status: 500 });
      });
      const runs = await createGitHubClient({ auth: anonymous, fetch: github.fetch })
        .fetchWorkflowRuns(repo, { runs: 2 });
      expect(runs.map(run => run.id)).toEqual([3]);
      expect(github.requests.map(request => request.url.pathname + request.url.search)).toEqual([
        "/repos/octo-org/octo-repo/actions/runs?status=completed&per_page=2&page=1",
        "/repos/octo-org/octo-repo/actions/runs?status=completed&per_page=2&page=2",
        "/repos/octo-org/octo-repo/actions/runs/3/jobs?per_page=100",
      ]);
    });

    it("deduplicates run IDs across pages before fetching jobs", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/actions/runs")) {
          return json({
            workflow_runs: url.searchParams.get("page") === "1"
              ? [apiRun({ id: 103 }), apiRun({ id: 102 }), apiRun({ id: 101 }), apiRun({ id: 102 })]
              : [apiRun({ id: 102 }), apiRun({ id: 101 }), apiRun({ id: 100 })],
          });
        }
        if (url.pathname.endsWith("/jobs")) return json({ total_count: 0, jobs: [] });
        return new Response("unexpected", { status: 500 });
      });
      const client = createGitHubClient({ auth: anonymous, fetch: github.fetch });
      const runs = await client.fetchWorkflowRuns(repo, { runs: 4 });
      expect(runs.map(run => run.id)).toEqual([103, 102, 101, 100]);
      const jobRequests = github.requests.filter(request => request.url.pathname.endsWith("/jobs"));
      expect(jobRequests.map(request => request.url.pathname).sort()).toEqual([
        "/repos/octo-org/octo-repo/actions/runs/100/jobs",
        "/repos/octo-org/octo-repo/actions/runs/101/jobs",
        "/repos/octo-org/octo-repo/actions/runs/102/jobs",
        "/repos/octo-org/octo-repo/actions/runs/103/jobs",
      ]);
    });

    it("fetches every page of jobs when a run has more than 100 jobs", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/actions/runs")) {
          return json({ workflow_runs: [apiRun({ id: 500 })] });
        }
        if (url.pathname.endsWith("/runs/500/jobs")) {
          const page = url.searchParams.get("page") ?? "1";
          if (page === "1") {
            return json({
              total_count: 101,
              jobs: Array.from({ length: 100 }, (_, index) => apiJob({ id: index + 1, name: `job-${index}` })),
            });
          }
          if (page === "2") return json({ total_count: 101, jobs: [apiJob({ id: 101, name: "job-100" })] });
        }
        return new Response("unexpected", { status: 500 });
      });
      const runs = await createGitHubClient({ auth: anonymous, fetch: github.fetch })
        .fetchWorkflowRuns(repo, { runs: 1 });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.jobs).toHaveLength(101);
      expect(runs[0]?.jobs.at(-1)?.id).toBe(101);
      expect(github.requests.map(request => request.url.pathname + request.url.search)).toEqual([
        "/repos/octo-org/octo-repo/actions/runs?status=completed&per_page=1&page=1",
        "/repos/octo-org/octo-repo/actions/runs/500/jobs?per_page=100",
        "/repos/octo-org/octo-repo/actions/runs/500/jobs?per_page=100&page=2",
      ]);
    });

    it("rejects a non-positive run count", async () => {
      const client = createGitHubClient({ auth: anonymous, fetch: fakeGitHub(() => json({})).fetch });
      await expect(client.fetchWorkflowRuns(repo, { runs: 0 })).rejects.toBeInstanceOf(RangeError);
      expect(() => createGitHubClient({ auth: anonymous, maxConcurrency: 0 })).toThrow(RangeError);
    });
  });

  describe("errors", () => {
    async function failure(response: () => Response, auth: GitHubAuth = tokenAuth) {
      const github = fakeGitHub(response);
      const error = await createGitHubClient({ auth, fetch: github.fetch })
        .fetchWorkflowRuns(repo, { runs: 5 })
        .then(() => undefined, (reason: unknown) => reason);
      if (!(error instanceof GitHubClientError)) throw new Error("expected a GitHubClientError");
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      expect(String(error.stack)).not.toContain(TOKEN);
      return error;
    }

    it.each([
      ["not JSON", () => new Response("<html>oops</html>", { status: 200 })],
      ["a non-object", () => json([1, 2, 3])],
      ["a missing envelope", () => json({ workflow_runs: "nope" })],
    ])("rejects %s", async (_, response) => {
      const error = await failure(response);
      expect(error.message).toMatch(/GitHub API returned/);
    });

    it("reports rate limits with the reset time and sign-in advice", async () => {
      const error = await failure(() => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1766000000" },
      }), anonymous);
      expect(error.status).toBe(403);
      expect(error.rateLimitRemaining).toBe(0);
      expect(error.rateLimitResetAt).toBe(1_766_000_000_000);
      expect(error.message).toMatch(/rate limit/);
      expect(error.message).toContain("2025-12-17T19:33:20.000Z");
      expect(error.message).toContain("gh auth login");
    });

    it("treats 429 as a rate limit", async () => {
      const error = await failure(() => new Response("{}", { status: 429, headers: { "retry-after": "60" } }));
      expect(error.status).toBe(429);
      expect(error.message).toMatch(/rate limit/);
    });

    it("separates plain 403, 401 and 404 from rate limits", async () => {
      const forbidden = await failure(() => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "4999" } }));
      expect(forbidden.status).toBe(403);
      expect(forbidden.rateLimitRemaining).toBe(4999);
      expect(forbidden.message).not.toMatch(/rate limit/);

      const unauthorized = await failure(() => new Response("{}", { status: 401 }));
      expect(unauthorized.status).toBe(401);
      expect(unauthorized.message).toContain("GITHUB_TOKEN");

      const missing = await failure(() => new Response("{}", { status: 404 }), anonymous);
      expect(missing.status).toBe(404);
      expect(missing.message).toContain("private repository");
    });

    it("wraps network failures", async () => {
      const github = fakeGitHub(() => {
        throw new TypeError("fetch failed");
      });
      const error = await createGitHubClient({ auth: tokenAuth, fetch: github.fetch })
        .listWorkflows(repo)
        .then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(GitHubClientError);
      expect(error).toMatchObject({ status: undefined, message: expect.stringContaining("fetch failed") });
    });
  });

  describe("fetchWorkflowContent", () => {
    it("decodes base64 content and encodes the path and ref", async () => {
      const yaml = "name: CI\non: push\njobs: {}\n";
      const base64 = Buffer.from(yaml).toString("base64").replace(/(.{8})/g, "$1\n");
      const github = fakeGitHub(() => json({ type: "file", encoding: "base64", content: base64 }));
      const path = parseWorkflowPath(".github/workflows/Build v2.1.yaml");
      expect(await createGitHubClient({ auth: anonymous, fetch: github.fetch }).fetchWorkflowContent(repo, path, "feature/x"))
        .toBe(yaml);
      expect(github.requests[0]?.url.pathname + (github.requests[0]?.url.search ?? ""))
        .toBe("/repos/octo-org/octo-repo/contents/.github/workflows/Build%20v2.1.yaml?ref=feature%2Fx");
    });

    it.each([
      ["a directory", []],
      ["an oversized file", { type: "file", encoding: "none", content: "" }],
      ["a symlink", { type: "symlink", target: "x" }],
    ])("rejects %s", async (_, body) => {
      const client = createGitHubClient({ auth: anonymous, fetch: fakeGitHub(() => json(body)).fetch });
      await expect(client.fetchWorkflowContent(repo, ci)).rejects.toBeInstanceOf(GitHubClientError);
    });
  });

  describe("listRepoFiles", () => {
    const tree = (truncated: boolean) => json({
      sha: "abc",
      truncated,
      tree: [
        { path: "package.json", type: "blob" },
        { path: "pnpm-lock.yaml", type: "blob" },
        { path: "docs", type: "tree" },
        { path: "docs/index.md", type: "blob" },
        { path: "vendor/lib", type: "commit" },
      ],
    });

    it("resolves the default branch and returns blob paths", async () => {
      const github = fakeGitHub(url => url.pathname === "/repos/octo-org/octo-repo"
        ? json({ default_branch: "trunk" })
        : tree(false));
      const files = await createGitHubClient({ auth: anonymous, fetch: github.fetch }).listRepoFiles(repo);
      expect([...files].sort()).toEqual(["docs/index.md", "package.json", "pnpm-lock.yaml"]);
      expect(github.requests.map(request => request.url.pathname + request.url.search)).toEqual([
        "/repos/octo-org/octo-repo",
        "/repos/octo-org/octo-repo/git/trees/trunk?recursive=1",
      ]);
    });

    it("adds the root and workflow listings when the tree is truncated", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/contents")) {
          return json([
            { path: "go.mod", type: "file" },
            { path: "package.json", type: "file" },
            { path: "src", type: "dir" },
            { path: "link", type: "symlink" },
          ]);
        }
        if (url.pathname.endsWith("/contents/.github/workflows")) {
          return json([
            { path: ".github/workflows/ci.yml", type: "file" },
            { path: ".github/workflows/deploy.yaml", type: "file" },
            { path: ".github/workflows/nested", type: "dir" },
          ]);
        }
        return tree(true);
      });
      const files = await createGitHubClient({ auth: anonymous, fetch: github.fetch }).listRepoFiles(repo, "release/1.x");
      expect([...files].sort()).toEqual([
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yaml",
        "docs/index.md",
        "go.mod",
        "link",
        "package.json",
        "pnpm-lock.yaml",
      ]);
      expect(github.requests.map(request => request.url.pathname + request.url.search)).toEqual([
        "/repos/octo-org/octo-repo/git/trees/release%2F1.x?recursive=1",
        "/repos/octo-org/octo-repo/contents?ref=release%2F1.x",
        "/repos/octo-org/octo-repo/contents/.github/workflows?ref=release%2F1.x",
      ]);
    });

    it("ignores a missing .github/workflows directory on a truncated tree", async () => {
      const github = fakeGitHub(url => {
        if (url.pathname.endsWith("/contents")) return json([{ path: "package.json", type: "file" }]);
        if (url.pathname.endsWith("/contents/.github/workflows")) return new Response("{}", { status: 404 });
        return tree(true);
      });
      const files = await createGitHubClient({ auth: anonymous, fetch: github.fetch }).listRepoFiles(repo, "main");
      expect([...files].sort()).toEqual(["docs/index.md", "package.json", "pnpm-lock.yaml"]);
      expect(github.requests.map(request => request.url.pathname + request.url.search)).toEqual([
        "/repos/octo-org/octo-repo/git/trees/main?recursive=1",
        "/repos/octo-org/octo-repo/contents?ref=main",
        "/repos/octo-org/octo-repo/contents/.github/workflows?ref=main",
      ]);
    });
  });
});
