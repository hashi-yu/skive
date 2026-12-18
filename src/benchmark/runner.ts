import { analyzeWorkflows, type WorkflowAnalysis, type WorkflowInput } from "../engine/analyze.js";
import type { GitHubAuth } from "../github/auth.js";
import { createGitHubClient, type GitHubClient } from "../github/client.js";
import { profileWorkflowRuns } from "../profiler/metrics.js";
import {
  isWorkflowPath, type Finding, type RepoProfile, type RepoSlug, type RuleId, type SavingsEstimate,
  type WorkflowProfile,
} from "../types.js";

type Savings = WorkflowProfile["supersededWaste"];

export interface BenchmarkRepoOk {
  readonly kind: "ok";
  readonly repo: RepoSlug;
  readonly runsSampled: number;
  readonly workflowsAnalyzed: number;
  readonly safeFindings: number;
  readonly advisoryFindings: number;
  readonly observedWasteMinutes: number;
  readonly monthlySavingsMinutes?: number;
  readonly monthlySavingsUsd?: number;
  readonly topRules: readonly string[];
  readonly requestCount: number;
}

export interface BenchmarkRepoError {
  readonly kind: "error";
  readonly repo: RepoSlug;
  readonly error: string;
}

export type BenchmarkRepoResult = BenchmarkRepoOk | BenchmarkRepoError;

export interface BenchmarkReport {
  readonly runsRequested: number;
  readonly results: readonly BenchmarkRepoResult[];
  /** Every GitHub API request attempted, including those for repositories that failed. */
  readonly totalRequests: number;
}

const DEFAULT_CONCURRENCY = 2;
const FETCH_CONCURRENCY = 5;
const TOP_RULES = 3;
const COLUMNS = ["Repo", "Runs", "Workflows", "Safe", "Advisory", "Est. Min/mo", "Est. USD/mo", "Top Rules"] as const;
const RIGHT_ALIGNED: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6]);
const NONE = "—";

/**
 * Maps with at most `limit` calls in flight, preserving order. After a failure it starts no new
 * calls and waits for the running ones, so no request outlives the returned promise.
 */
async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>) {
  const results: R[] = [];
  const queue = items.entries();
  let failure: { readonly error: unknown } | undefined;
  const worker = async () => {
    for (const [index, item] of queue) {
      if (failure) return;
      try {
        results[index] = await map(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

/** Waits for both calls even when one fails, so the client's request count is final afterwards. */
async function both<A, B>(a: Promise<A>, b: Promise<B>): Promise<[A, B]> {
  const [first, second] = await Promise.allSettled([a, b]);
  if (first.status === "rejected") throw first.reason;
  if (second.status === "rejected") throw second.reason;
  return [first.value, second.value];
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function addSavings(a: Savings, b: Savings): Savings {
  return { minutes: a.minutes + b.minutes, usd: a.usd + b.usd };
}

/** Same source as the single-repo headline: superseded waste reaches it only through its finding. */
function monthlySavings(savings: SavingsEstimate): Savings | undefined {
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

function topRules(findings: readonly Finding[]): RuleId[] {
  const counts = new Map<RuleId, number>();
  for (const { ruleId } of findings) counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1);
  return [...counts]
    .sort(([a, countA], [b, countB]) => countB - countA || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, TOP_RULES)
    .map(([ruleId]) => ruleId);
}

/** Analyzes each file on its own so one unparseable workflow is skipped instead of failing the repository. */
function analyze(
  workflows: readonly WorkflowInput[],
  repoFiles: ReadonlySet<string>,
  repoProfile: RepoProfile,
): WorkflowAnalysis[] {
  return workflows.flatMap(workflow => {
    try {
      return analyzeWorkflows([workflow], repoFiles, { kind: "live", repoProfile }, { includeAdvisory: false }).workflows;
    } catch {
      return [];
    }
  });
}

async function auditRepo(client: GitHubClient, repo: RepoSlug, runs: number): Promise<BenchmarkRepoOk> {
  const [repoFiles, workflowRuns] = await both(client.listRepoFiles(repo), client.fetchWorkflowRuns(repo, { runs }));
  // The tree is authoritative: the workflows API also lists deleted workflows, whose files 404.
  const paths = [...repoFiles].filter(isWorkflowPath).sort();
  const workflows = await mapBounded(paths, FETCH_CONCURRENCY, async path =>
    ({ path, raw: await client.fetchWorkflowContent(repo, path) }));
  const repoProfile = profileWorkflowRuns(repo, workflowRuns);
  const analyses = analyze(workflows, repoFiles, repoProfile);
  const findings = analyses.flatMap(analysis => analysis.findings);
  const monthly = findings.flatMap(finding => monthlySavings(finding.savings) ?? []);
  const total = monthly.reduce(addSavings, { minutes: 0, usd: 0 });
  const safeFindings = findings.filter(finding => finding.tier === "safe").length;
  return {
    kind: "ok",
    repo,
    runsSampled: workflowRuns.length,
    workflowsAnalyzed: analyses.length,
    safeFindings,
    advisoryFindings: findings.length - safeFindings,
    observedWasteMinutes: repoProfile.workflows.reduce((sum, workflow) => sum + workflow.supersededWaste.minutes, 0),
    ...(monthly.length ? { monthlySavingsMinutes: total.minutes, monthlySavingsUsd: total.usd } : {}),
    topRules: topRules(findings),
    requestCount: client.requestCount,
  };
}

/**
 * Profiles and analyzes each repository with its own client, so each `requestCount` is exact.
 * A repository that fails becomes an error row; the others still run.
 */
export async function runBenchmark(options: {
  readonly repos: readonly RepoSlug[];
  readonly runs: number;
  readonly concurrency?: number;
  readonly auth: GitHubAuth;
  readonly fetch?: typeof globalThis.fetch;
  readonly apiBaseUrl?: string;
}): Promise<BenchmarkReport> {
  const { repos, runs, auth } = options;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isSafeInteger(runs) || runs < 1) throw new RangeError("runs must be a positive integer");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive integer");
  const audited = await mapBounded(repos, concurrency, async (repo): Promise<[BenchmarkRepoResult, number]> => {
    const client = createGitHubClient({
      auth,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
    });
    try {
      return [await auditRepo(client, repo, runs), client.requestCount];
    } catch (error) {
      return [{ kind: "error", repo, error: errorMessage(error) }, client.requestCount];
    }
  });
  return {
    runsRequested: runs,
    results: audited.map(([result]) => result),
    totalRequests: audited.reduce((sum, [, requests]) => sum + requests, 0),
  };
}

type Counts = Pick<BenchmarkRepoOk,
  "runsSampled" | "workflowsAnalyzed" | "safeFindings" | "advisoryFindings" | "monthlySavingsMinutes" | "monthlySavingsUsd">;

function partition(report: BenchmarkReport) {
  const ok: BenchmarkRepoOk[] = [];
  const errors: BenchmarkRepoError[] = [];
  for (const result of report.results) {
    if (result.kind === "ok") ok.push(result);
    else errors.push(result);
  }
  return { ok, errors };
}

/** Monthly totals add up only the repositories that have a monthly figure, and are absent when none does. */
function totals(ok: readonly BenchmarkRepoOk[]): Counts {
  const sum = (count: (result: BenchmarkRepoOk) => number) => ok.reduce((total, result) => total + count(result), 0);
  const monthly = ok.flatMap(result =>
    result.monthlySavingsMinutes === undefined || result.monthlySavingsUsd === undefined
      ? []
      : [{ minutes: result.monthlySavingsMinutes, usd: result.monthlySavingsUsd }]);
  const total = monthly.reduce(addSavings, { minutes: 0, usd: 0 });
  return {
    runsSampled: sum(result => result.runsSampled),
    workflowsAnalyzed: sum(result => result.workflowsAnalyzed),
    safeFindings: sum(result => result.safeFindings),
    advisoryFindings: sum(result => result.advisoryFindings),
    ...(monthly.length ? { monthlySavingsMinutes: total.minutes, monthlySavingsUsd: total.usd } : {}),
  };
}

function formatUsd(usd: number | undefined) {
  if (usd === undefined) return "n/a";
  return usd > 0 && usd < 0.005 ? "<$0.01" : "$" + usd.toFixed(2);
}

function countCells(counts: Counts) {
  return [
    String(counts.runsSampled),
    String(counts.workflowsAnalyzed),
    String(counts.safeFindings),
    String(counts.advisoryFindings),
    counts.monthlySavingsMinutes === undefined ? "n/a" : counts.monthlySavingsMinutes.toFixed(1),
    formatUsd(counts.monthlySavingsUsd),
  ];
}

function plural(count: number, singular: string, plural = singular + "s") {
  return `${count} ${count === 1 ? singular : plural}`;
}

function summary(report: BenchmarkReport, ok: number, failed: number) {
  return `${plural(ok, "repository", "repositories")} profiled${failed ? `, ${failed} failed` : ""}`
    + ` · last ${plural(report.runsRequested, "completed run")} each · ${plural(report.totalRequests, "GitHub API request")}`;
}

function oneLine(text: string) {
  return text.replace(/\s*\r?\n\s*/g, " ");
}

function code(text: string) {
  return "`" + text.replaceAll("`", "'") + "`";
}

function markdownCell(text: string) {
  return oneLine(text).replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

function markdownRow(cells: readonly string[]) {
  return `| ${cells.map(markdownCell).join(" | ")} |`;
}

export function renderBenchmarkMarkdown(report: BenchmarkReport): string {
  const { ok, errors } = partition(report);
  const lines = ["## skive benchmark", "", summary(report, ok.length, errors.length), ""];
  if (ok.length) {
    lines.push(
      markdownRow(COLUMNS),
      markdownRow(COLUMNS.map((_, column) => RIGHT_ALIGNED.has(column) ? "---:" : ":---")),
      ...ok.map(result =>
        markdownRow([code(result.repo), ...countCells(result), result.topRules.map(code).join(", ") || NONE])),
      markdownRow(["**Total**", ...countCells(totals(ok)).map(text => `**${text}**`), ""]),
    );
  } else {
    lines.push("No repository could be profiled.");
  }
  if (errors.length) {
    lines.push("", "### Errors", "", ...errors.map(result => `- ${code(result.repo)}: ${oneLine(result.error)}`));
  }
  const repos = report.results.map(result => result.repo).join(" ");
  lines.push("", `Reproduce with ${code(`npx skive benchmark ${repos} --runs ${report.runsRequested} --format md`)}.`);
  return lines.join("\n") + "\n";
}

function textTable(table: readonly (readonly string[])[]) {
  const widths = table.reduce<number[]>(
    (max, row) => row.map((text, column) => Math.max(max[column] ?? 0, text.length)), []);
  return table.map(row => row
    .map((text, column) => RIGHT_ALIGNED.has(column)
      ? text.padStart(widths[column] ?? 0)
      : text.padEnd(widths[column] ?? 0))
    .join("  ")
    .trimEnd());
}

export function renderBenchmarkText(report: BenchmarkReport): string {
  const { ok, errors } = partition(report);
  const lines = [`skive benchmark · ${summary(report, ok.length, errors.length)}`, ""];
  if (ok.length) {
    lines.push(...textTable([
      COLUMNS,
      ...ok.map(result => [result.repo, ...countCells(result), result.topRules.join(", ") || NONE]),
      ["Total", ...countCells(totals(ok)), ""],
    ]));
  } else {
    lines.push("No repository could be profiled.");
  }
  if (errors.length) lines.push("", "Errors", ...errors.map(result => ` ${result.repo} · ${oneLine(result.error)}`));
  return lines.join("\n") + "\n";
}

export function renderBenchmarkJson(report: BenchmarkReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}
