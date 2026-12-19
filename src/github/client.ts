import { Buffer } from "node:buffer";
import {
  isWorkflowPath,
  type JobRun, type RepoSlug, type RunnerOs, type StepRun, type WorkflowPath, type WorkflowRun,
} from "../types.js";
import type { GitHubAuth } from "./auth.js";

export class GitHubClientError extends Error {
  readonly status?: number;
  readonly rateLimitRemaining?: number;
  /** Epoch ms when the rate limit window resets. */
  readonly rateLimitResetAt?: number;

  constructor(message: string, details: {
    readonly status?: number;
    readonly rateLimitRemaining?: number;
    readonly rateLimitResetAt?: number;
    readonly cause?: unknown;
  } = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "GitHubClientError";
    if (details.status !== undefined) this.status = details.status;
    if (details.rateLimitRemaining !== undefined) this.rateLimitRemaining = details.rateLimitRemaining;
    if (details.rateLimitResetAt !== undefined) this.rateLimitResetAt = details.rateLimitResetAt;
  }
}

export interface GitHubWorkflow {
  readonly id: number;
  readonly name: string;
  readonly path: WorkflowPath;
  readonly state: string;
}

export interface GitHubClient {
  /** Every HTTP request attempted so far, for API budget checks. */
  readonly requestCount: number;
  listWorkflows(repo: RepoSlug): Promise<readonly GitHubWorkflow[]>;
  fetchWorkflowContent(repo: RepoSlug, path: WorkflowPath, ref?: string): Promise<string>;
  listRepoFiles(repo: RepoSlug, ref?: string): Promise<ReadonlySet<string>>;
  fetchWorkflowRuns(
    repo: RepoSlug,
    options: { readonly runs: number; readonly branch?: string },
  ): Promise<readonly WorkflowRun[]>;
}

type JsonObject = { readonly [key: string]: unknown };

interface RunSummary {
  readonly id: number;
  readonly workflowId: number;
  readonly path: WorkflowPath;
  readonly event: string;
  readonly headBranch: string;
  readonly prNumber: number | undefined;
  readonly conclusion: string | undefined;
  readonly createdAtMs: number;
  readonly runStartedAtMs: number;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringAt(object: JsonObject, key: string) {
  const value = object[key];
  return typeof value === "string" ? value : undefined;
}

function integerAt(object: JsonObject, key: string) {
  const value = object[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function timestampAt(object: JsonObject, key: string) {
  const value = stringAt(object, key);
  if (value === undefined || !ISO_TIMESTAMP.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function itemsAt(object: JsonObject, key: string): readonly unknown[] {
  const value = object[key];
  return Array.isArray(value) ? value : [];
}

function objectsAt(object: JsonObject, key: string) {
  return itemsAt(object, key).filter(isObject);
}

function runnerOsOf(labels: readonly string[]): RunnerOs {
  const lower = labels.map(label => label.toLowerCase());
  if (lower.some(label => label.startsWith("macos"))) return "macos";
  if (lower.some(label => label.startsWith("windows"))) return "windows";
  return "linux";
}

/** Skipped steps report a zero-length run; they would drag every P50 toward zero. */
function parseStep(step: JsonObject): StepRun[] {
  const name = stringAt(step, "name");
  const number = integerAt(step, "number");
  const startedAtMs = timestampAt(step, "started_at");
  const completedAtMs = timestampAt(step, "completed_at");
  if (name === undefined || number === undefined || startedAtMs === undefined
    || completedAtMs === undefined || completedAtMs < startedAtMs || step["conclusion"] === "skipped") return [];
  return [{ name, number, startedAtMs, completedAtMs }];
}

/** Jobs that never ran on a runner (skipped, or missing timestamps) are dropped. */
function parseJob(job: JsonObject): JobRun[] {
  const id = integerAt(job, "id");
  const name = stringAt(job, "name");
  const startedAtMs = timestampAt(job, "started_at");
  const completedAtMs = timestampAt(job, "completed_at");
  if (id === undefined || name === undefined || startedAtMs === undefined || completedAtMs === undefined
    || completedAtMs < startedAtMs || job["conclusion"] === "skipped") return [];
  return [{
    id,
    name,
    runnerOs: runnerOsOf(itemsAt(job, "labels").filter(label => typeof label === "string")),
    startedAtMs,
    completedAtMs,
    steps: objectsAt(job, "steps").flatMap(parseStep),
  }];
}

/**
 * Fork PR runs usually list no pull request, so they are grouped by branch; qualify a fork's
 * branch as `owner:branch`, as GitHub does, so two forks' same-named branches stay apart.
 */
function headBranchOf(run: JsonObject, repo: RepoSlug) {
  const branch = stringAt(run, "head_branch") ?? "";
  const head = run["head_repository"];
  if (!branch || !isObject(head)) return branch;
  const fullName = stringAt(head, "full_name");
  if (!fullName || fullName.toLowerCase() === repo.toLowerCase()) return branch;
  const owner = head["owner"];
  const forkOwner = (isObject(owner) ? stringAt(owner, "login") : undefined) || fullName.split("/")[0];
  if (!forkOwner || branch.startsWith(forkOwner + ":")) return branch;
  return `${forkOwner}:${branch}`;
}

const NON_EXECUTED_CONCLUSIONS: ReadonlySet<string> = new Set(["action_required", "skipped", "stale"]);

function parseRunSummary(run: JsonObject, repo: RepoSlug): RunSummary[] {
  const id = integerAt(run, "id");
  const workflowId = integerAt(run, "workflow_id");
  const path = run["path"];
  const event = stringAt(run, "event");
  const conclusion = stringAt(run, "conclusion");
  const createdAtMs = timestampAt(run, "created_at");
  const [pullRequest] = objectsAt(run, "pull_requests");
  if (id === undefined || workflowId === undefined || !isWorkflowPath(path) || event === undefined
    || createdAtMs === undefined || run["status"] !== "completed"
    || (conclusion !== undefined && NON_EXECUTED_CONCLUSIONS.has(conclusion))) return [];
  return [{
    id,
    workflowId,
    path,
    event,
    headBranch: headBranchOf(run, repo),
    prNumber: pullRequest === undefined ? undefined : integerAt(pullRequest, "number"),
    conclusion,
    createdAtMs,
    runStartedAtMs: timestampAt(run, "run_started_at") ?? createdAtMs,
  }];
}

/** Run timing comes from the jobs that ran; a 0-job run never executed on a runner and `updated_at` can be hours later. */
function toWorkflowRun(summary: RunSummary, jobs: readonly JobRun[]): WorkflowRun {
  return {
    id: summary.id,
    workflowId: summary.workflowId,
    path: summary.path,
    event: summary.event,
    headBranch: summary.headBranch,
    ...(summary.prNumber === undefined ? {} : { prNumber: summary.prNumber }),
    ...(summary.conclusion === undefined ? {} : { conclusion: summary.conclusion }),
    createdAtMs: summary.createdAtMs,
    startedAtMs: jobs.length ? Math.min(...jobs.map(job => job.startedAtMs)) : summary.runStartedAtMs,
    completedAtMs: jobs.length ? Math.max(...jobs.map(job => job.completedAtMs)) : summary.runStartedAtMs,
    jobs,
  };
}

/** Maps with at most `limit` calls in flight, preserving order. Stops starting new calls after a failure. */
async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>) {
  const results: R[] = [];
  const queue = items.entries();
  let failed = false;
  let hasError = false;
  let firstError: unknown;
  const worker = async () => {
    for (const [index, item] of queue) {
      if (failed) return;
      try {
        results[index] = await map(item);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        failed = true;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (hasError) throw firstError;
  return results;
}

function headerNumber(response: Response, name: string) {
  const value = response.headers.get(name);
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  return Number(value);
}

function errorFor(response: Response, request: string, auth: GitHubAuth) {
  const { status } = response;
  const rateLimitRemaining = headerNumber(response, "x-ratelimit-remaining");
  const resetSeconds = headerNumber(response, "x-ratelimit-reset");
  const rateLimitResetAt = resetSeconds === undefined ? undefined : resetSeconds * 1000;
  const details = {
    status,
    ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
    ...(rateLimitResetAt === undefined ? {} : { rateLimitResetAt }),
  };
  const signIn = "set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`";
  if (status === 429 || (status === 403 && (rateLimitRemaining === 0 || response.headers.has("retry-after")))) {
    const reset = rateLimitResetAt === undefined ? "" : `; resets at ${new Date(rateLimitResetAt).toISOString()}`;
    const advice = auth.kind === "unauthenticated"
      ? `Unauthenticated requests are limited to 60 per hour: ${signIn}.`
      : "Wait for the reset, or profile fewer runs to spend fewer requests.";
    return new GitHubClientError(`GitHub API rate limit exceeded on ${request} (HTTP ${status}${reset}). ${advice}`, details);
  }
  if (status === 401) {
    const source = auth.kind === "token" && auth.source === "gh-cli" ? "`gh auth token`" : "GITHUB_TOKEN / GH_TOKEN";
    return new GitHubClientError(`GitHub rejected the token from ${source} (HTTP 401) on ${request}. Refresh it, or run \`gh auth login\`.`, details);
  }
  if (status === 403) {
    return new GitHubClientError(`GitHub denied access to ${request} (HTTP 403). Check that the token can read this repository's Actions data.`, details);
  }
  if (status === 404) {
    const advice = auth.kind === "unauthenticated"
      ? `Check the owner/repo spelling; for a private repository, ${signIn}.`
      : "Check the owner/repo spelling and that the token can access the repository.";
    return new GitHubClientError(`GitHub returned 404 for ${request}. ${advice}`, details);
  }
  return new GitHubClientError(`GitHub API request ${request} failed with HTTP ${status}.`, details);
}

function encodePath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function refQuery(ref: string | undefined) {
  return ref === undefined ? "" : "?ref=" + encodeURIComponent(ref);
}

export function createGitHubClient(options: {
  readonly auth: GitHubAuth;
  readonly fetch?: typeof globalThis.fetch;
  readonly apiBaseUrl?: string;
  readonly maxConcurrency?: number;
}): GitHubClient {
  const { auth } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const baseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const maxConcurrency = options.maxConcurrency ?? 5;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new RangeError("maxConcurrency must be a positive integer");
  }
  let requestCount = 0;

  async function getJson(path: string): Promise<unknown> {
    const request = "GET " + path;
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "skive",
    };
    if (auth.kind === "token") headers["authorization"] = "Bearer " + auth.token;
    requestCount++;
    let response: Response;
    try {
      response = await fetchImpl(baseUrl + path, { headers });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      throw new GitHubClientError(`Could not reach the GitHub API for ${request}: ${reason}. Check your network connection.`, { cause: error });
    }
    if (!response.ok) throw errorFor(response, request, auth);
    try {
      return await response.json();
    } catch (error) {
      throw new GitHubClientError(`GitHub API returned invalid JSON for ${request}.`, { status: response.status, cause: error });
    }
  }

  async function getObject(path: string): Promise<JsonObject> {
    const body = await getJson(path);
    if (!isObject(body)) throw new GitHubClientError(`GitHub API returned an unexpected response for GET ${path}: expected an object.`);
    return body;
  }

  async function getList(path: string, key: string): Promise<JsonObject[]> {
    const body = await getObject(path);
    const list = body[key];
    if (!Array.isArray(list)) {
      throw new GitHubClientError(`GitHub API returned an unexpected response for GET ${path}: missing "${key}" array.`);
    }
    return list.filter(isObject);
  }

  async function directoryFiles(repo: RepoSlug, path: string, ref: string, ignoreNotFound = false) {
    const suffix = path === "" ? "" : "/" + encodePath(path);
    const request = `/repos/${repo}/contents${suffix}${refQuery(ref)}`;
    let body: unknown;
    try {
      body = await getJson(request);
    } catch (error) {
      if (ignoreNotFound && error instanceof GitHubClientError && error.status === 404) return [];
      throw error;
    }
    if (!Array.isArray(body)) {
      throw new GitHubClientError(`GitHub API returned an unexpected response for GET ${request}: expected a directory listing.`);
    }
    return body.filter(isObject).flatMap(entry => {
      const entryPath = stringAt(entry, "path");
      const type = stringAt(entry, "type");
      return entryPath && (type === "file" || type === "symlink") ? [entryPath] : [];
    });
  }

  async function fetchRunJobs(repo: RepoSlug, runId: number): Promise<JobRun[]> {
    const base = `/repos/${repo}/actions/runs/${runId}/jobs`;
    const fetchPage = async (query: string) => {
      const body = await getObject(base + query);
      const list = body["jobs"];
      if (!Array.isArray(list)) {
        throw new GitHubClientError(`GitHub API returned an unexpected response for GET ${base}${query}: missing "jobs" array.`);
      }
      const rawJobs = list.filter(isObject);
      return { totalCount: integerAt(body, "total_count"), rawCount: rawJobs.length, jobs: rawJobs.flatMap(parseJob) };
    };
    const first = await fetchPage("?per_page=100");
    const jobs = [...first.jobs];
    let fetched = first.rawCount;
    if (first.totalCount !== undefined && fetched < first.totalCount && first.rawCount > 0) {
      for (let page = 2; page <= 10 && fetched < first.totalCount; page++) {
        const next = await fetchPage(`?per_page=100&page=${page}`);
        if (next.rawCount === 0) break;
        jobs.push(...next.jobs);
        fetched += next.rawCount;
        if (next.rawCount < 100) break;
      }
    }
    return jobs;
  }

  return {
    get requestCount() {
      return requestCount;
    },

    async listWorkflows(repo) {
      const workflows = await getList(`/repos/${repo}/actions/workflows?per_page=100`, "workflows");
      return workflows.flatMap(workflow => {
        const id = integerAt(workflow, "id");
        const name = stringAt(workflow, "name");
        const path = workflow["path"];
        const state = stringAt(workflow, "state");
        return id === undefined || name === undefined || state === undefined || !isWorkflowPath(path)
          ? []
          : [{ id, name, path, state }];
      });
    },

    async fetchWorkflowContent(repo, path, ref) {
      const request = `/repos/${repo}/contents/${encodePath(path)}${refQuery(ref)}`;
      const file = await getObject(request);
      const content = stringAt(file, "content");
      if (file["type"] !== "file" || file["encoding"] !== "base64" || content === undefined) {
        throw new GitHubClientError(`GitHub API returned an unexpected response for GET ${request}: expected a base64-encoded file.`);
      }
      return Buffer.from(content, "base64").toString("utf8");
    },

    async listRepoFiles(repo, ref) {
      let resolvedRef = ref;
      if (resolvedRef === undefined) {
        const defaultBranch = stringAt(await getObject(`/repos/${repo}`), "default_branch");
        if (!defaultBranch) {
          throw new GitHubClientError(`GitHub API returned an unexpected response for GET /repos/${repo}: missing "default_branch".`);
        }
        resolvedRef = defaultBranch;
      }
      const tree = await getObject(`/repos/${repo}/git/trees/${encodeURIComponent(resolvedRef)}?recursive=1`);
      const entries = tree["tree"];
      if (!Array.isArray(entries)) {
        throw new GitHubClientError(`GitHub API returned an unexpected response for the ${repo} tree: missing "tree" array.`);
      }
      const files = new Set(entries.filter(isObject).flatMap(entry => {
        const path = stringAt(entry, "path")?.replace(/^\/+/, "");
        return path && entry["type"] === "blob" ? [path] : [];
      }));
      // A truncated tree may miss any file, so at least make the root listing and workflows complete.
      if (tree["truncated"] === true) {
        for (const path of await directoryFiles(repo, "", resolvedRef)) files.add(path);
        for (const path of await directoryFiles(repo, ".github/workflows", resolvedRef, true)) files.add(path);
      }
      return files;
    },

    async fetchWorkflowRuns(repo, { runs, branch }) {
      if (!Number.isSafeInteger(runs) || runs < 1) throw new RangeError("runs must be a positive integer");
      const perPage = Math.min(100, runs);
      const maxPages = Math.max(10, Math.ceil(runs / perPage) + 5);
      const seenRunIds = new Set<number>();
      const summaries: RunSummary[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const query = new URLSearchParams({ status: "completed", per_page: String(perPage), page: String(page) });
        if (branch !== undefined) query.set("branch", branch);
        const batch = await getList(`/repos/${repo}/actions/runs?${query}`, "workflow_runs");
        for (const run of batch) {
          const id = integerAt(run, "id");
          if (id === undefined || seenRunIds.has(id)) continue;
          seenRunIds.add(id);
          const [summary] = parseRunSummary(run, repo);
          if (summary === undefined) continue;
          summaries.push(summary);
          if (summaries.length >= runs) break;
        }
        if (summaries.length >= runs || batch.length === 0 || batch.length < perPage) break;
      }
      return mapBounded(summaries.slice(0, runs), maxConcurrency, async summary =>
        toWorkflowRun(summary, await fetchRunJobs(repo, summary.id)));
    },
  };
}
