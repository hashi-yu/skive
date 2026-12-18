import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeWorkflows, type EngineTelemetry, type WorkflowAnalysis } from "../engine/analyze.js";
import type { GitHubAuth } from "../github/auth.js";
import { createGitHubClient, GitHubClientError, type GitHubClient } from "../github/client.js";
import { profileWorkflowRuns } from "../profiler/metrics.js";
import { isRepoSlug, isWorkflowPath, parseRepoSlug, type Finding, type RepoSlug, type WorkflowPath } from "../types.js";
import { readLocalWorkspace, type LocalWorkspace } from "../workspace/local.js";

export const COMMENT_MARKER = "<!-- skive-pr-comment -->";

const DEFAULT_RUNS = 20;
const PER_PAGE = 100;
// GitHub lists at most 3000 files for a pull request.
const MAX_PAGES = 30;

type JsonObject = { readonly [key: string]: unknown };
type Savings = { readonly minutes: number; readonly usd: number };

export interface ActionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

interface PullRequestRef {
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly headRepo: RepoSlug | undefined;
}

interface ActionInputs {
  readonly repo: RepoSlug;
  readonly token: string | undefined;
  readonly runs: number;
  readonly failOnRegression: boolean;
  readonly comment: boolean;
  readonly dryRun: boolean;
  readonly workspace: string;
  readonly remoteHead: boolean;
  readonly summaryPath: string | undefined;
  readonly outputPath: string | undefined;
  readonly apiBaseUrl: string;
  readonly pullRequest: PullRequestRef | undefined;
  readonly changedFiles: readonly WorkflowPath[] | undefined;
  readonly baseWorkspace: string | undefined;
}

interface RestApi {
  request(method: "GET" | "POST" | "PATCH", route: string, body?: JsonObject): Promise<unknown>;
}

/** A dry run without a token never touches the network. */
type Network =
  | { readonly kind: "offline" }
  | { readonly kind: "online"; readonly api: RestApi; readonly client: GitHubClient };

interface ChangedWorkflow {
  readonly path: WorkflowPath;
  /** Where the workflow lives at the base commit; undefined when the PR adds it. */
  readonly basePath: WorkflowPath | undefined;
}

type BaseSource =
  | { readonly kind: "local"; readonly dir: string }
  | { readonly kind: "remote"; readonly client: GitHubClient; readonly repo: RepoSlug; readonly sha: string };

type BaseContent =
  | { readonly kind: "found"; readonly raw: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable"; readonly reason: string };

interface FileReport {
  readonly analysis: WorkflowAnalysis;
  readonly regressions: readonly Finding[];
}

interface SkippedWorkflow {
  readonly path: WorkflowPath;
  readonly reason: string;
}

interface ActionReport {
  readonly skipped: readonly SkippedWorkflow[];
  readonly files: readonly FileReport[];
  readonly telemetry: EngineTelemetry;
  readonly pullRequest: PullRequestRef | undefined;
}

interface Totals {
  readonly safe: number;
  readonly advisory: number;
  readonly regressions: number;
  readonly monthly: Savings;
}

type Level = "error" | "warning" | "notice";

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringAt(object: JsonObject, key: string) {
  const value = object[key];
  return typeof value === "string" ? value : undefined;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function escapeData(text: string) {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** Messages and paths come from PR-controlled YAML, so escaping keeps them from forging workflow commands. */
export function workflowCommand(level: Level, properties: Readonly<Record<string, string>>, message: string): string {
  const props = Object.entries(properties)
    .map(([key, value]) => `${key}=${escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C")}`)
    .join(",");
  return `::${level}${props ? " " + props : ""}::${escapeData(message)}\n`;
}

/**
 * Subtract matching occurrences in two passes: exact `(path, ruleId, message)` first so prepending
 * a new job never blames an untouched job, then remaining `(path, ruleId)` pairs so shifting a step
 * number or renaming a job does not turn a pre-existing finding into a new regression.
 */
export function detectRegressions(baseFindings: readonly Finding[], headFindings: readonly Finding[]): readonly Finding[] {
  const exactKey = (finding: Finding) => JSON.stringify([finding.path, finding.ruleId, finding.message]);
  const ruleKey = (finding: Finding) => JSON.stringify([finding.path, finding.ruleId]);
  const exactRemaining = new Map<string, number>();
  const ruleRemaining = new Map<string, number>();
  for (const finding of baseFindings) {
    exactRemaining.set(exactKey(finding), (exactRemaining.get(exactKey(finding)) ?? 0) + 1);
    ruleRemaining.set(ruleKey(finding), (ruleRemaining.get(ruleKey(finding)) ?? 0) + 1);
  }
  const unmatchedHead: Finding[] = [];
  for (const finding of headFindings) {
    const exact = exactKey(finding);
    const count = exactRemaining.get(exact) ?? 0;
    if (count > 0) {
      exactRemaining.set(exact, count - 1);
      ruleRemaining.set(ruleKey(finding), (ruleRemaining.get(ruleKey(finding)) ?? 0) - 1);
    } else {
      unmatchedHead.push(finding);
    }
  }
  return unmatchedHead.filter(finding => {
    const rule = ruleKey(finding);
    const count = ruleRemaining.get(rule) ?? 0;
    if (count > 0) {
      ruleRemaining.set(rule, count - 1);
      return false;
    }
    return true;
  });
}

/** The runner keeps hyphens in input names (`INPUT_FAIL-ON-REGRESSION`); the underscore form suits shells. */
function readInput(env: NodeJS.ProcessEnv, name: string) {
  const key = "INPUT_" + name.toUpperCase();
  const value = env[key]?.trim() || env[key.replaceAll("-", "_")]?.trim();
  return value || undefined;
}

function booleanInput(env: NodeJS.ProcessEnv, name: string, fallback: boolean) {
  const value = readInput(env, name);
  if (value === undefined) return fallback;
  if (/^true$/i.test(value)) return true;
  if (/^false$/i.test(value)) return false;
  throw new Error(`input '${name}' must be true or false, got '${value}'`);
}

function runsInput(env: NodeJS.ProcessEnv) {
  const value = readInput(env, "runs");
  if (value === undefined) return DEFAULT_RUNS;
  const runs = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`input 'runs' must be a positive integer, got '${value}'`);
  return runs;
}

function parsePullRequest(eventPath: string | undefined): PullRequestRef | undefined {
  if (!eventPath) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(readFileSync(eventPath, "utf8"));
  } catch (error) {
    throw new Error(`could not read the event payload at GITHUB_EVENT_PATH: ${errorMessage(error)}`);
  }
  const pullRequest = isObject(event) ? event["pull_request"] : undefined;
  if (!isObject(pullRequest)) return undefined;
  const { number, base, head } = pullRequest;
  const baseRef = isObject(base) ? stringAt(base, "ref") : undefined;
  const baseSha = isObject(base) ? stringAt(base, "sha") : undefined;
  const headSha = isObject(head) ? stringAt(head, "sha") : undefined;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || !baseRef || !baseSha || !headSha) {
    throw new Error("the pull_request event payload lacks number, base.ref, base.sha, or head.sha");
  }
  const repo = isObject(head) ? head["repo"] : undefined;
  const name = isObject(repo) ? repo["full_name"] : undefined;
  return { number, baseRef, baseSha, headSha, headRepo: isRepoSlug(name) ? name : undefined };
}

function parseInputs(env: NodeJS.ProcessEnv): ActionInputs {
  const pullRequest = parsePullRequest(env["GITHUB_EVENT_PATH"]);
  const dryRun = env["SKIVE_ACTION_DRY_RUN"] === "true";
  const baseWorkspace = env["SKIVE_BASE_WORKSPACE"] || undefined;
  const changedFiles = env["SKIVE_CHANGED_FILES"]?.trim()
    ? [...new Set(env["SKIVE_CHANGED_FILES"].split(",").map(file => file.trim()).filter(isWorkflowPath))]
    : undefined;
  return {
    repo: parseRepoSlug(env["GITHUB_REPOSITORY"]),
    token: readInput(env, "github-token") ?? (env["GITHUB_TOKEN"]?.trim() || undefined),
    runs: runsInput(env),
    failOnRegression: booleanInput(env, "fail-on-regression", false),
    comment: booleanInput(env, "comment", true),
    dryRun,
    workspace: env["GITHUB_WORKSPACE"] || process.cwd(),
    summaryPath: env["GITHUB_STEP_SUMMARY"] || undefined,
    outputPath: env["GITHUB_OUTPUT"] || undefined,
    apiBaseUrl: env["GITHUB_API_URL"] || "https://api.github.com",
    pullRequest,
    remoteHead: !dryRun && !baseWorkspace && !!pullRequest && (
      env["GITHUB_EVENT_NAME"] === "pull_request_target"
      || (env["GITHUB_SHA"] === pullRequest.baseSha && pullRequest.baseSha !== pullRequest.headSha)
    ),
    changedFiles,
    baseWorkspace,
  };
}

function createRestApi(fetchImpl: typeof globalThis.fetch, baseUrl: string, auth: GitHubAuth): RestApi {
  return {
    async request(method, route, body) {
      const request = `${method} ${route}`;
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "skive",
      };
      if (auth.kind === "token") headers["authorization"] = "Bearer " + auth.token;
      if (body !== undefined) headers["content-type"] = "application/json";
      let response: Response;
      try {
        response = await fetchImpl(baseUrl.replace(/\/+$/, "") + route, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        throw new GitHubClientError(`Could not reach the GitHub API for ${request}: ${errorMessage(error)}.`, { cause: error });
      }
      if (!response.ok) {
        throw new GitHubClientError(`GitHub API request ${request} failed with HTTP ${response.status}.`, { status: response.status });
      }
      try {
        return await response.json();
      } catch (error) {
        throw new GitHubClientError(`GitHub API returned invalid JSON for ${request}.`, { status: response.status, cause: error });
      }
    },
  };
}

async function listAll(api: RestApi, route: string): Promise<JsonObject[]> {
  const items: JsonObject[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await api.request("GET", `${route}?per_page=${PER_PAGE}${page > 1 ? `&page=${page}` : ""}`);
    if (!Array.isArray(body)) throw new GitHubClientError(`GitHub API returned an unexpected response for GET ${route}: expected a list.`);
    items.push(...body.filter(isObject));
    if (body.length < PER_PAGE) break;
  }
  return items;
}

function changedWorkflowOf(file: JsonObject): ChangedWorkflow[] {
  const filename = file["filename"];
  const status = stringAt(file, "status");
  if (!isWorkflowPath(filename) || status === "removed") return [];
  if (status === "added" || status === "copied") return [{ path: filename, basePath: undefined }];
  if (status !== "renamed") return [{ path: filename, basePath: filename }];
  const previous = file["previous_filename"];
  return [{ path: filename, basePath: isWorkflowPath(previous) ? previous : undefined }];
}

/** Undefined when there is no pull request to list changes from. */
async function listChangedWorkflows(
  inputs: ActionInputs,
  network: Network,
  head: LocalWorkspace | undefined,
): Promise<readonly ChangedWorkflow[] | undefined> {
  if (inputs.changedFiles) return inputs.changedFiles.map(file => ({ path: file, basePath: file }));
  if (network.kind === "offline") return head?.workflows.map(workflow => ({ path: workflow.path, basePath: workflow.path }));
  if (!inputs.pullRequest) return undefined;
  const files = await listAll(network.api, `/repos/${inputs.repo}/pulls/${inputs.pullRequest.number}/files`);
  return files.flatMap(changedWorkflowOf);
}

async function readHead<T>(repo: RepoSlug, pr: PullRequestRef, read: (repo: RepoSlug, sha: string) => Promise<T>) {
  try {
    return await read(repo, pr.headSha);
  } catch (error) {
    if (!(error instanceof GitHubClientError) || error.status !== 404 || !pr.headRepo || pr.headRepo === repo) throw error;
    return read(pr.headRepo, pr.headSha);
  }
}

async function baseRepoFiles(base: BaseSource, fallback: ReadonlySet<string>, warn: (message: string) => void) {
  if (base.kind === "local") return readLocalWorkspace(base.dir).repoFiles;
  try {
    return await base.client.listRepoFiles(base.repo, base.sha);
  } catch (error) {
    if (!(error instanceof GitHubClientError)) throw error;
    warn(`skive: could not read the base tree, using HEAD files for lockfile checks: ${error.message}`);
    return fallback;
  }
}

function baseSource(inputs: ActionInputs, network: Network): BaseSource {
  if (inputs.baseWorkspace) return { kind: "local", dir: inputs.baseWorkspace };
  if (network.kind === "online" && inputs.pullRequest) {
    return { kind: "remote", client: network.client, repo: inputs.repo, sha: inputs.pullRequest.baseSha };
  }
  throw new Error(network.kind === "offline"
    ? "a dry run without a token needs SKIVE_BASE_WORKSPACE to compare against"
    : "comparing against the base needs a pull_request event or SKIVE_BASE_WORKSPACE");
}

async function readBase(source: BaseSource, basePath: WorkflowPath | undefined): Promise<BaseContent> {
  if (basePath === undefined) return { kind: "absent" };
  if (source.kind === "local") {
    try {
      return { kind: "found", raw: readFileSync(path.join(source.dir, basePath), "utf8") };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "absent" };
      return { kind: "unavailable", reason: errorMessage(error) };
    }
  }
  try {
    return { kind: "found", raw: await source.client.fetchWorkflowContent(source.repo, basePath, source.sha) };
  } catch (error) {
    if (!(error instanceof GitHubClientError)) throw error;
    // Only a 404 means the base lacks the file; any other failure leaves the base unknown.
    return error.status === 404 ? { kind: "absent" } : { kind: "unavailable", reason: error.message };
  }
}

async function loadTelemetry(
  inputs: ActionInputs,
  network: Network,
  warn: (message: string) => void,
): Promise<EngineTelemetry> {
  if (network.kind === "offline" || !inputs.pullRequest) return { kind: "offline" };
  const branch = inputs.pullRequest.baseRef;
  try {
    const runs = await network.client.fetchWorkflowRuns(inputs.repo, { runs: inputs.runs, branch });
    return { kind: "live", repoProfile: profileWorkflowRuns(inputs.repo, runs) };
  } catch (error) {
    if (!(error instanceof GitHubClientError)) throw error;
    warn(`skive could not read run history on ${branch}, so savings are unmeasured: ${error.message}`);
    return { kind: "offline" };
  }
}

function safeFindings(analysis: WorkflowAnalysis) {
  return analysis.findings.filter(finding => finding.tier === "safe");
}

function monthlySavings(finding: Finding): Savings | undefined {
  const { savings } = finding;
  switch (savings.kind) {
    case "measured":
    case "estimated":
      return savings.monthly;
    case "risk-guard":
    case "offline-unmeasured":
      return undefined;
    default: {
      const _exhaustive: never = savings;
      return _exhaustive;
    }
  }
}

function totalsOf(files: readonly FileReport[]): Totals {
  const safe = files.flatMap(file => safeFindings(file.analysis));
  const monthly = safe.flatMap(finding => monthlySavings(finding) ?? [])
    .reduce((sum, savings) => ({ minutes: sum.minutes + savings.minutes, usd: sum.usd + savings.usd }), { minutes: 0, usd: 0 });
  return {
    safe: safe.length,
    advisory: files.reduce((sum, file) => sum + file.analysis.suggestedFindings.length, 0),
    regressions: files.reduce((sum, file) => sum + file.regressions.length, 0),
    monthly,
  };
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function formatSavings(savings: Savings) {
  const usd = savings.usd === 0 ? "$0.00" : savings.usd < 0.005 ? "<$0.01" : "~$" + savings.usd.toFixed(2);
  return `${savings.minutes.toFixed(1)} min/mo (${usd}/mo)`;
}

function singleLine(text: string) {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
}

function markdownText(text: string) {
  return singleLine(text)
    .replace(/[&\\`[\]<>*#@!~|]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, char => `&#${char.charCodeAt(0)};`);
}

function code(text: string) {
  return "`" + singleLine(text).replaceAll("`", "'") + "`";
}

/** The fence outgrows any backtick run inside the diff, so workflow scripts cannot close it early. */
function fenced(language: string, body: string) {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${body.replace(/\n$/, "")}\n${fence}`;
}

function findingItem(finding: Finding) {
  const savings = monthlySavings(finding);
  const estimate = savings === undefined ? "" : ` (${finding.savings.kind === "estimated" ? "est. " : ""}${formatSavings(savings)})`;
  return `- ${code(finding.ruleId)} in ${code(finding.path)}: ${markdownText(finding.message)}${estimate}`;
}

function telemetryNote(report: ActionReport) {
  const pr = report.pullRequest;
  const compared = pr ? `Compared ${code(pr.headSha.slice(0, 7))} with ${code(pr.baseRef)} at ${code(pr.baseSha.slice(0, 7))}. ` : "";
  if (report.telemetry.kind === "offline") return `${compared}Savings are unmeasured: no base-branch run history was read.`;
  const runs = report.telemetry.repoProfile.workflows.reduce((sum, workflow) => sum + workflow.runCount, 0);
  return `${compared}Savings come from ${plural(runs, "completed run")}${pr ? ` on ${code(pr.baseRef)}` : ""}.`;
}

function renderReport(report: ActionReport): string {
  const totals = totalsOf(report.files);
  const regressions = report.files.flatMap(file => file.regressions);
  const safe = report.files.flatMap(file => safeFindings(file.analysis));
  const advisory = report.files.flatMap(file => file.analysis.suggestedFindings);
  const diff = report.files.map(file => file.analysis.diff).join("");
  const scope = plural(report.files.length, "changed workflow");
  const headline = totals.safe + totals.advisory === 0
    ? `No findings in ${scope}.`
    : `**${plural(totals.regressions, "regression")}** introduced · ${plural(totals.safe, "safe finding")} · `
      + `${plural(totals.advisory, "advisory suggestion")} in ${scope}`
      + (totals.monthly.minutes > 0 ? ` · safe edits save est. ${formatSavings(totals.monthly)}` : "");
  const lines = [COMMENT_MARKER, "### skive workflow check"];
  if (report.files.length) lines.push("", headline);
  if (report.skipped.length) {
    lines.push("", `**${plural(report.skipped.length, "changed workflow")} skipped**`, "",
      ...report.skipped.map(file => `- ${code(file.path)}: ${markdownText(file.reason)}`));
  }
  if (regressions.length) lines.push("", "#### Regressions introduced by this PR", "", ...regressions.map(findingItem));
  if (safe.length) {
    lines.push("", "#### Safe optimizations", "", ...safe.map(findingItem));
    if (diff) lines.push("", fenced("diff", diff), "", "Apply them locally with `npx skive --apply`.");
  }
  if (advisory.length) {
    lines.push("", "#### Advisory suggestions (optional, not auto-applied)", "", ...advisory.map(findingItem),
      "", "Review each before applying with `npx skive --apply-unsafe`.");
  }
  if (report.files.length) lines.push("", `<sub>${telemetryNote(report)}</sub>`);
  return lines.join("\n") + "\n";
}

function outputLines(totals: Totals) {
  return [
    `safe-findings=${totals.safe}`,
    `advisory-findings=${totals.advisory}`,
    `regressions=${totals.regressions}`,
    `estimated-minutes-saved=${Math.round(totals.monthly.minutes * 10) / 10}`,
  ].join("\n") + "\n";
}

const COMMENT_HEADER = `${COMMENT_MARKER}\n### skive workflow check`;

function isBotAuthor(user: unknown) {
  if (user === undefined) return true;
  if (!isObject(user)) return false;
  const login = stringAt(user, "login");
  return user["type"] === "Bot" || (login !== undefined && login.endsWith("[bot]"));
}

function isBotSkiveComment(comment: JsonObject) {
  return Boolean(stringAt(comment, "body")?.trimStart().startsWith(COMMENT_MARKER)) && isBotAuthor(comment["user"]);
}

function isSkiveComment(comment: JsonObject) {
  const body = stringAt(comment, "body")?.trimStart();
  if (!body?.startsWith(COMMENT_MARKER)) return false;
  if (isBotAuthor(comment["user"])) return true;
  // A PAT posts as user.type === "User": require skive's own full header so quoted markers are
  // ignored, and let upsertComment fall back to POST if PATCH returns 403/404 on another user's comment.
  return body.startsWith(COMMENT_HEADER);
}

async function findComment(api: RestApi, repo: RepoSlug, prNumber: number) {
  const comments = await listAll(api, `/repos/${repo}/issues/${prNumber}/comments`);
  const id = (comments.find(isBotSkiveComment) ?? comments.find(isSkiveComment))?.["id"];
  return typeof id === "number" && Number.isSafeInteger(id) ? id : undefined;
}

async function upsertComment(api: RestApi, repo: RepoSlug, prNumber: number, body: string) {
  const id = await findComment(api, repo, prNumber);
  if (id !== undefined) {
    try {
      await api.request("PATCH", `/repos/${repo}/issues/comments/${id}`, { body });
      return "updated";
    } catch (error) {
      if (!(error instanceof GitHubClientError) || (error.status !== 403 && error.status !== 404)) throw error;
    }
  }
  await api.request("POST", `/repos/${repo}/issues/${prNumber}/comments`, { body });
  return "created";
}

async function execute(inputs: ActionInputs, fetchImpl: typeof globalThis.fetch, stdout: (text: string) => void) {
  const warn = (message: string) => stdout(workflowCommand("warning", {}, message));
  const writeOutputs = (totals: Totals) => {
    if (inputs.outputPath) appendFileSync(inputs.outputPath, outputLines(totals));
  };
  const auth: GitHubAuth = inputs.token ? { kind: "token", source: "env", token: inputs.token } : { kind: "unauthenticated" };
  const network: Network = inputs.dryRun && !inputs.token
    ? { kind: "offline" }
    : {
        kind: "online",
        api: createRestApi(fetchImpl, inputs.apiBaseUrl, auth),
        client: createGitHubClient({ auth, fetch: fetchImpl, apiBaseUrl: inputs.apiBaseUrl }),
      };

  const head = inputs.remoteHead ? undefined : readLocalWorkspace(inputs.workspace);
  const changed = await listChangedWorkflows(inputs, network, head);
  if (!changed?.length) {
    writeOutputs(totalsOf([]));
    if (changed && inputs.comment && !inputs.dryRun && inputs.token && inputs.pullRequest && network.kind === "online") {
      try {
        const id = await findComment(network.api, inputs.repo, inputs.pullRequest.number);
        if (id !== undefined) {
          const body = COMMENT_MARKER + "\n### skive workflow check\n\nNo `.github/workflows` changes remain in this pull request.\n";
          if (inputs.summaryPath) appendFileSync(inputs.summaryPath, body);
          await network.api.request("PATCH", `/repos/${inputs.repo}/issues/comments/${id}`, { body });
        }
      } catch (error) {
        if (!(error instanceof GitHubClientError)) throw error;
        warn(`skive could not clear the PR comment: ${error.message}`);
      }
    }
    stdout(workflowCommand("notice", {}, changed
      ? "skive: this pull request changes no .github/workflows files; nothing to check."
      : "skive: no pull_request in this event; run skive on pull_request to check workflow changes."));
    return 0;
  }

  const base = baseSource(inputs, network);
  const telemetry = await loadTelemetry(inputs, network, warn);
  const pr = inputs.pullRequest;
  const remote = network.kind === "online" && pr && inputs.remoteHead ? { client: network.client, pr } : undefined;
  const headByPath = new Map(head?.workflows.map(workflow => [workflow.path, workflow.raw]));
  let headFiles: ReadonlySet<string>;
  if (remote) {
    try {
      headFiles = await readHead(inputs.repo, remote.pr, remote.client.listRepoFiles);
    } catch (error) {
      if (!(error instanceof GitHubClientError)) throw error;
      warn(`skive: could not read the PR head tree, using workspace files for lockfile checks: ${error.message}`);
      headFiles = readLocalWorkspace(inputs.workspace).repoFiles;
    }
  } else {
    headFiles = head?.repoFiles ?? new Set<string>();
  }
  let baseFiles: ReadonlySet<string> | undefined;
  const analyze = (workflowPath: WorkflowPath, raw: string, repoFiles: ReadonlySet<string>) =>
    analyzeWorkflows([{ path: workflowPath, raw }], repoFiles, telemetry, { includeAdvisory: false }).workflows;
  const files: FileReport[] = [];
  const skipped: SkippedWorkflow[] = [];
  for (const change of changed) {
    let analysis: WorkflowAnalysis | undefined;
    try {
      const headRaw = remote
        ? await readHead(inputs.repo, remote.pr, (repo, sha) => remote.client.fetchWorkflowContent(repo, change.path, sha))
        : headByPath.get(change.path);
      if (headRaw === undefined) {
        const reason = "is not in GITHUB_WORKSPACE; check out the pull request before running skive.";
        skipped.push({ path: change.path, reason });
        warn(`skive: ${change.path} ${reason}`);
        continue;
      }
      [analysis] = analyze(change.path, headRaw, headFiles);
      if (!analysis) throw new Error("no workflow analysis returned");
    } catch (error) {
      skipped.push({ path: change.path, reason: errorMessage(error) });
      warn(`skive: skipped ${change.path}: ${errorMessage(error)}`);
      continue;
    }
    const baseContent = await readBase(base, change.basePath);
    let baseFindings: readonly Finding[] = [];
    if (baseContent.kind === "unavailable") {
      warn(`skive: could not read the base version of ${change.path}, so it is not checked for regressions: ${baseContent.reason}`);
      baseFindings = safeFindings(analysis);
    } else if (baseContent.kind === "found") {
      baseFiles ??= await baseRepoFiles(base, headFiles, warn);
      try {
        // Use the new path for identity across renames, but the base tree for lockfile checks.
        baseFindings = analyze(change.path, baseContent.raw, baseFiles).flatMap(safeFindings);
      } catch (error) {
        warn(`skive: the base version of ${change.path} does not parse, so all its findings count as new: ${errorMessage(error)}`);
      }
    }
    files.push({ analysis, regressions: detectRegressions(baseFindings, safeFindings(analysis)) });
  }

  const regressionLevel: Level = inputs.failOnRegression ? "error" : "warning";
  for (const file of files) {
    const regressions = new Set(file.regressions);
    for (const finding of safeFindings(file.analysis)) {
      stdout(regressions.has(finding)
        ? workflowCommand(regressionLevel, { file: finding.path, title: `skive regression (${finding.ruleId})` }, finding.message)
        : workflowCommand("notice", { file: finding.path, title: `skive (${finding.ruleId})` }, finding.message));
    }
  }

  const report: ActionReport = { files, skipped, telemetry, pullRequest: inputs.pullRequest };
  const totals = totalsOf(files);
  const markdown = renderReport(report);
  if (inputs.summaryPath) appendFileSync(inputs.summaryPath, markdown);
  writeOutputs(totals);
  stdout(`skive: ${plural(changed.length, "changed workflow")} · ${plural(totals.regressions, "regression")} · `
    + `${totals.safe} safe, ${totals.advisory} advisory\n`);

  if (!inputs.comment) {
    stdout("skive: PR comment disabled by the comment input.\n");
  } else if (inputs.dryRun) {
    stdout("skive: dry run; skipped the PR comment.\n");
  } else if (network.kind === "offline" || !inputs.pullRequest || !inputs.token) {
    stdout("skive: no pull request or token; skipped the PR comment.\n");
  } else {
    try {
      const result = await upsertComment(network.api, inputs.repo, inputs.pullRequest.number, markdown);
      stdout(`skive: PR comment ${result}.\n`);
    } catch (error) {
      if (!(error instanceof GitHubClientError)) throw error;
      // Fork pull requests get a read-only token, so a failed comment must not fail the check.
      warn(`skive could not update the PR comment; the report is in the job summary. ${error.message}`);
    }
  }
  return inputs.failOnRegression && totals.regressions > 0 ? 1 : 0;
}

export async function runAction(options: ActionOptions = {}): Promise<number> {
  const stdout = options.stdout ?? (text => { process.stdout.write(text); });
  const stderr = options.stderr ?? (text => { process.stderr.write(text); });
  try {
    return await execute(parseInputs(options.env ?? process.env), options.fetch ?? globalThis.fetch, stdout);
  } catch (error) {
    stderr(workflowCommand("error", {}, `skive: ${errorMessage(error)}`));
    return 1;
  }
}

function isEntrypoint() {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) process.exitCode = await runAction();
