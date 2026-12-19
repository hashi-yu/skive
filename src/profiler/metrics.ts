import {
  DEFAULT_RUNNER_PRICING,
  type JobRun, type RepoProfile, type RepoSlug, type RunnerOs, type RunnerPricing,
  type StepMetrics, type WorkflowProfile, type WorkflowRun,
} from "../types.js";

type Savings = WorkflowProfile["supersededWaste"];
type NonEmpty<T> = [T, ...T[]];

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const PR_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"]);

/** Linear interpolation between closest ranks (numpy's default). `p` is in [0, 100]. */
export function percentile(values: readonly number[], p: number): number {
  if (!(p >= 0 && p <= 100)) throw new RangeError("Percentile must be between 0 and 100");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lower = sorted[Math.floor(rank)];
  const upper = sorted[Math.ceil(rank)];
  if (lower === undefined || upper === undefined) return 0;
  return lower + (upper - lower) * (rank - Math.floor(rank));
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string | number) {
  const groups = new Map<string | number, NonEmpty<T>>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byCreation(a: WorkflowRun, b: WorkflowRun) {
  return a.createdAtMs - b.createdAtMs || a.id - b.id;
}

const RUNNER_OS_RANK: Readonly<Record<RunnerOs, number>> = { linux: 0, windows: 1, macos: 2 };

/** Most common OS in a job's samples; ties go to the most expensive OS (macos > windows > linux). */
function representativeRunnerOs(samples: readonly { readonly runnerOs: RunnerOs }[]): RunnerOs {
  const counts = new Map<RunnerOs, number>();
  for (const sample of samples) counts.set(sample.runnerOs, (counts.get(sample.runnerOs) ?? 0) + 1);
  let best: RunnerOs | undefined;
  let bestCount = -1;
  for (const [os, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== undefined && RUNNER_OS_RANK[os] > RUNNER_OS_RANK[best])) {
      best = os;
      bestCount = count;
    }
  }
  return best ?? "linux";
}

function stepMetrics(runs: readonly WorkflowRun[]): StepMetrics[] {
  const samples = runs.flatMap(run => run.jobs.flatMap(job => job.steps.map(step => ({
    jobName: job.name,
    stepName: step.name,
    runnerOs: job.runnerOs,
    durationMs: Math.max(0, step.completedAtMs - step.startedAtMs),
  }))));
  return [...groupBy(samples, sample => JSON.stringify([sample.jobName, sample.stepName])).values()]
    .map(group => {
      const durations = group.map(sample => sample.durationMs);
      return {
        jobName: group[0].jobName,
        stepName: group[0].stepName,
        runnerOs: representativeRunnerOs(group),
        sampleCount: durations.length,
        p50Ms: percentile(durations, 50),
        p95Ms: percentile(durations, 95),
      };
    })
    .sort((a, b) => b.p95Ms - a.p95Ms || b.p50Ms - a.p50Ms
      || compareText(a.jobName, b.jobName) || compareText(a.stepName, b.stepName));
}

/** Billable time of `jobs` after `supersededAtMs`, merged per (job name, runner OS) so no minute counts twice. */
function postSupersedeMs(jobs: readonly JobRun[], supersededAtMs: number): [RunnerOs, number][] {
  const unique = [...new Map(jobs.map(job => [job.id, job])).values()];
  return [...groupBy(unique, job => JSON.stringify([job.name, job.runnerOs])).values()].map(group => {
    const intervals = group
      .filter(job => job.completedAtMs > supersededAtMs)
      .map((job): [number, number] => [Math.max(job.startedAtMs, supersededAtMs), job.completedAtMs])
      .sort((a, b) => a[0] - b[0]);
    let totalMs = 0;
    let coveredUntil = -Infinity;
    for (const [start, end] of intervals) {
      totalMs += Math.max(0, end - Math.max(start, coveredUntil));
      coveredUntil = Math.max(coveredUntil, end);
    }
    return [group[0].runnerOs, totalMs];
  });
}

/**
 * Time that `cancel-in-progress` would have saved: for each PR run, the part of each job that
 * kept running after the earliest newer run for the same PR (or head branch) was created.
 * A run that was cancelled already stopped early (e.g. by an existing `cancel-in-progress`), so its
 * tail is cancellation latency, not waste; it still supersedes the runs before it.
 * `ordered` must be sorted by creation time.
 */
function supersededWaste(ordered: readonly WorkflowRun[], pricing: RunnerPricing): Savings {
  const prRuns = ordered.filter(run => PR_EVENTS.has(run.event)
    && !(run.prNumber === undefined && run.headBranch === ""));
  const groups = groupBy(prRuns, run =>
    run.prNumber !== undefined ? "pr:" + run.prNumber : "branch:" + run.headBranch);
  let minutes = 0;
  let usd = 0;
  for (const group of groups.values()) {
    for (const run of group) {
      if (run.conclusion === "cancelled") continue;
      const next =group.find(later => later.createdAtMs > run.createdAtMs);
      if (!next || next.createdAtMs >= run.completedAtMs) continue;
      for (const [os, ms] of postSupersedeMs(run.jobs, next.createdAtMs)) {
        minutes += ms / MINUTE_MS;
        usd += (ms / MINUTE_MS) * pricing[os].usdPerMinute;
      }
    }
  }
  return { minutes, usd };
}

function profileWorkflow(ordered: NonEmpty<WorkflowRun>, pricing: RunnerPricing): WorkflowProfile {
  const first = ordered[0];
  const latest = ordered.at(-1) ?? first;
  const observedSpanDays = ordered.length >= 2 ? (latest.createdAtMs - first.createdAtMs) / DAY_MS : 0;
  const waste = supersededWaste(ordered, pricing);
  const monthly = 30 / Math.max(7, observedSpanDays);
  const executed = ordered.filter(run => run.jobs.length > 0);
  return {
    workflowId: latest.workflowId,
    path: latest.path,
    runCount: ordered.length,
    executedRunCount: executed.length,
    prRunCount: ordered.filter(run => PR_EVENTS.has(run.event)).length,
    observedSpanDays,
    queueMs: percentile(executed.map(run => Math.max(0, run.startedAtMs - run.createdAtMs)), 50),
    executionMs: percentile(executed.map(run => Math.max(0, run.completedAtMs - run.startedAtMs)), 50),
    steps: stepMetrics(ordered),
    supersededWaste: waste,
    ...(ordered.length >= 2
      ? { monthlySupersededWaste: { minutes: waste.minutes * monthly, usd: waste.usd * monthly } }
      : {}),
  };
}

export function profileWorkflowRuns(
  repo: RepoSlug,
  runs: readonly WorkflowRun[],
  pricing: RunnerPricing = DEFAULT_RUNNER_PRICING,
): RepoProfile {
  const ordered = [...runs].sort(byCreation);
  const workflows = [...groupBy(ordered, run => run.workflowId).values()]
    .map(group => profileWorkflow(group, pricing))
    .sort((a, b) => compareText(a.path, b.path) || b.workflowId - a.workflowId);
  return { repo, pricing, workflows };
}
