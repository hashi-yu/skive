import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { percentile, profileWorkflowRuns } from "../src/profiler/metrics.js";
import { renderJsonReport, renderMarkdownReport, renderTerminalWaterfall } from "../src/profiler/waterfall.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseRuleId, parseWorkflowPath,
  type Finding, type JobRun, type RunnerOs, type RunnerPricing, type StepRun, type WorkflowPath,
  type WorkflowProfile, type WorkflowRun,
} from "../src/types.js";

const MINUTE = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5, 12);
const repo = parseRepoSlug("hashi-yu/skive");
const ci = parseWorkflowPath(".github/workflows/ci.yml");
const lint = parseWorkflowPath(".github/workflows/lint.yml");

/** Minutes after T0 as epoch ms, so fixtures read like a timeline. */
const at = (minutes: number) => T0 + minutes * MINUTE;

let nextId = 1;

function job(options: {
  readonly start: number;
  readonly end: number;
  readonly name?: string;
  readonly os?: RunnerOs;
  readonly id?: number;
  readonly steps?: readonly StepRun[];
}): JobRun {
  return {
    id: options.id ?? nextId++,
    name: options.name ?? "test",
    runnerOs: options.os ?? "linux",
    startedAtMs: at(options.start),
    completedAtMs: at(options.end),
    steps: options.steps ?? [],
  };
}

function run(options: {
  readonly created: number;
  readonly completed: number;
  readonly started?: number;
  readonly event?: string;
  readonly pr?: number;
  readonly branch?: string;
  readonly conclusion?: string;
  readonly workflowId?: number;
  readonly path?: WorkflowPath;
  readonly jobs?: readonly JobRun[];
}): WorkflowRun {
  const started = options.started ?? options.created;
  return {
    id: nextId++,
    workflowId: options.workflowId ?? 1,
    path: options.path ?? ci,
    event: options.event ?? "pull_request",
    headBranch: options.branch ?? "feature",
    ...(options.pr === undefined ? {} : { prNumber: options.pr }),
    ...(options.conclusion === undefined ? {} : { conclusion: options.conclusion }),
    createdAtMs: at(options.created),
    startedAtMs: at(started),
    completedAtMs: at(options.completed),
    jobs: options.jobs ?? [job({ start: started, end: options.completed })],
  };
}

function only(runs: readonly WorkflowRun[], pricing?: RunnerPricing): WorkflowProfile {
  const [workflow, ...rest] = profileWorkflowRuns(repo, runs, pricing).workflows;
  expect(rest).toEqual([]);
  if (!workflow) throw new Error("expected one workflow profile");
  return workflow;
}

describe("percentile", () => {
  it("returns 0 for no samples", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([], 95)).toBe(0);
  });

  it("ignores 0-job runs when computing queue, execution P50, and executedRunCount", () => {
    const workflow = only([
      run({ created: 0, started: 1, completed: 11, jobs: [job({ start: 1, end: 11 })] }),
      run({ created: 20, started: 20, completed: 20, jobs: [] }),
      run({ created: 30, started: 30, completed: 30, jobs: [] }),
    ]);
    expect(workflow.runCount).toBe(3);
    expect(workflow.executedRunCount).toBe(1);
    expect(workflow.queueMs).toBe(1 * MINUTE);
    expect(workflow.executionMs).toBe(10 * MINUTE);
  });

  it("interpolates linearly between closest ranks", () => {
    const values = [40, 10, 30, 20];
    expect(percentile(values, 0)).toBe(10);
    expect(percentile(values, 50)).toBe(25);
    expect(percentile(values, 95)).toBeCloseTo(38.5, 10);
    expect(percentile(values, 100)).toBe(40);
    expect(percentile([7], 95)).toBe(7);
    expect(values).toEqual([40, 10, 30, 20]);
  });

  it.each([-1, 101, Number.NaN])("rejects percentile %d", p => {
    expect(() => percentile([1, 2], p)).toThrow(RangeError);
  });
});

describe("superseded PR waste", () => {
  it("counts only the part of a run that kept going after the next commit", () => {
    const workflow = only([
      run({ created: 0, completed: 11, pr: 1, jobs: [job({ start: 1, end: 11 })] }),
      run({ created: 5, completed: 16, pr: 1, jobs: [job({ start: 6, end: 16 })] }),
    ]);
    expect(workflow.supersededWaste.minutes).toBeCloseTo(6, 10);
    expect(workflow.supersededWaste.usd).toBeCloseTo(0.048, 10);
  });

  it("charges a run superseded by several commits once, from the earliest newer commit", () => {
    // A is overtaken by B at 5 and C at 8; B is overtaken by C at 8.
    // A wastes 5..20 (15 min), B wastes 8..30 (22 min). Counting A against C too would add 12.
    const workflow = only([
      run({ created: 0, completed: 20, pr: 7, jobs: [job({ start: 1, end: 20 })] }),
      run({ created: 5, completed: 30, pr: 7, jobs: [job({ start: 6, end: 30 })] }),
      run({ created: 8, completed: 35, pr: 7, jobs: [job({ start: 9, end: 35 })] }),
    ]);
    expect(workflow.supersededWaste.minutes).toBeCloseTo(37, 10);
    expect(workflow.supersededWaste.usd).toBeCloseTo(0.296, 10);
  });

  it("counts jobs that end before, straddle, or start after the supersede time correctly", () => {
    const workflow = only([
      run({
        created: 0, completed: 12, pr: 1, jobs: [
          job({ name: "lint", start: 1, end: 4 }),
          job({ name: "test", start: 2, end: 10 }),
          job({ name: "deploy", start: 7, end: 12 }),
        ],
      }),
      run({ created: 5, completed: 20, pr: 1 }),
    ]);
    expect(workflow.supersededWaste.minutes).toBeCloseTo(0 + 5 + 5, 10);
  });

  it("bills parallel jobs separately but merges duplicate records of one job", () => {
    const workflow = only([
      run({
        created: 0, completed: 13, pr: 1, jobs: [
          job({ id: 70, name: "test", start: 1, end: 11 }),
          job({ id: 70, name: "test", start: 1, end: 11 }),
          job({ id: 71, name: "test", start: 3, end: 13 }),
          job({ id: 72, name: "build", start: 1, end: 11 }),
        ],
      }),
      run({ created: 5, completed: 20, pr: 1 }),
    ]);
    // test: 5..11 and 5..13 merge to 8 min; build runs in parallel for 6 min.
    expect(workflow.supersededWaste.minutes).toBeCloseTo(14, 10);
  });

  it("finds no waste when commits do not overlap", () => {
    const workflow = only([
      run({ created: 0, completed: 10, pr: 1 }),
      run({ created: 15, completed: 25, pr: 1 }),
    ]);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("ignores push runs even when they overlap on one branch", () => {
    const workflow = only([
      run({ created: 0, completed: 10, event: "push", branch: "main" }),
      run({ created: 5, completed: 15, event: "push", branch: "main" }),
    ]);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("ignores PR runs that have neither a PR number nor a head branch", () => {
    const workflow = only([
      run({ created: 0, completed: 20, event: "pull_request", branch: "", jobs: [job({ start: 1, end: 20 })] }),
      run({ created: 5, completed: 15, event: "pull_request", branch: "", jobs: [job({ start: 6, end: 15 })] }),
    ]);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("counts pull_request_target runs", () => {
    const workflow = only([
      run({ created: 0, completed: 10, event: "pull_request_target", pr: 3 }),
      run({ created: 4, completed: 14, event: "pull_request_target", pr: 3 }),
    ]);
    expect(workflow.supersededWaste.minutes).toBeCloseTo(6, 10);
  });

  it("never lets one PR supersede another", () => {
    const workflow = only([
      run({ created: 0, completed: 10, pr: 1, branch: "same" }),
      run({ created: 5, completed: 15, pr: 2, branch: "same" }),
    ]);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("groups by head branch when the PR number is missing", () => {
    const sameBranch = only([
      run({ created: 0, completed: 10, branch: "fix" }),
      run({ created: 5, completed: 15, branch: "fix" }),
    ]);
    expect(sameBranch.supersededWaste.minutes).toBeCloseTo(5, 10);

    const otherBranches = only([
      run({ created: 0, completed: 10, branch: "fix-a" }),
      run({ created: 5, completed: 15, branch: "fix-b" }),
    ]);
    expect(otherBranches.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("does not count a run that was already cancelled as waste", () => {
    // cancel-in-progress stopped the first run at 7, two minutes after the next commit at 5.
    const workflow = only([
      run({ created: 0, completed: 7, pr: 1, conclusion: "cancelled", jobs: [job({ start: 1, end: 7 })] }),
      run({ created: 5, completed: 16, pr: 1, conclusion: "success", jobs: [job({ start: 6, end: 16 })] }),
    ]);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("lets a cancelled run supersede earlier runs without counting its own tail", () => {
    // A is overtaken by cancelled B at 5 and wastes 5..20 (15 min); measured from C at 8 it would be 12.
    // B ran past C's creation (8..12) but was cancelled, so it adds nothing.
    const workflow = only([
      run({ created: 0, completed: 20, pr: 7, conclusion: "success", jobs: [job({ start: 1, end: 20 })] }),
      run({ created: 5, completed: 12, pr: 7, conclusion: "cancelled", jobs: [job({ start: 6, end: 12 })] }),
      run({ created: 8, completed: 30, pr: 7, conclusion: "success", jobs: [job({ start: 9, end: 30 })] }),
    ]);
    expect(workflow.supersededWaste.minutes).toBeCloseTo(15, 10);
    expect(workflow.supersededWaste.usd).toBeCloseTo(0.12, 10);
  });

  it("does not treat runs created at the same instant as superseding each other", () => {
    const workflow = only([
      run({ created: 0, completed: 10, pr: 1 }),
      run({ created: 0, completed: 10, pr: 1 }),
    ]);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
  });

  it("keeps workflows apart", () => {
    const { workflows } = profileWorkflowRuns(repo, [
      run({ created: 0, completed: 10, pr: 1, workflowId: 1, path: ci }),
      run({ created: 5, completed: 15, pr: 1, workflowId: 2, path: lint }),
    ]);
    expect(workflows.map(workflow => [workflow.path, workflow.supersededWaste.minutes]))
      .toEqual([[ci, 0], [lint, 0]]);
  });
});

describe("runner pricing", () => {
  const tenMinutesOn = (os: RunnerOs) => [
    run({ created: 0, completed: 15, pr: 1, jobs: [job({ os, start: 0, end: 15 })] }),
    run({ created: 5, completed: 20, pr: 1 }),
  ];

  it.each([
    ["linux", 0.08],
    ["windows", 0.16],
    ["macos", 0.8],
  ] as const)("prices %s minutes at the default multiplier", (os, usd) => {
    const workflow = only(tenMinutesOn(os));
    expect(workflow.supersededWaste.minutes).toBeCloseTo(10, 10);
    expect(workflow.supersededWaste.usd).toBeCloseTo(usd, 10);
  });

  it("uses custom pricing and reports it", () => {
    const pricing: RunnerPricing = {
      linux: { multiplier: 1, usdPerMinute: 0.002 },
      windows: { multiplier: 2, usdPerMinute: 0.004 },
      macos: { multiplier: 10, usdPerMinute: 0.02 },
    };
    expect(only(tenMinutesOn("macos"), pricing).supersededWaste.usd).toBeCloseTo(0.2, 10);
    expect(profileWorkflowRuns(repo, [], pricing).pricing).toBe(pricing);
    expect(profileWorkflowRuns(repo, []).pricing).toBe(DEFAULT_RUNNER_PRICING);
  });
});

describe("monthly extrapolation", () => {
  // 6 wasted minutes, then one more run `spanDays` after the first.
  const history = (spanDays: number) => [
    run({ created: 0, completed: 11, pr: 1, jobs: [job({ start: 1, end: 11 })] }),
    run({ created: 5, completed: 16, pr: 1 }),
    run({ created: spanDays * 24 * 60, completed: spanDays * 24 * 60 + 10, event: "push", branch: "main" }),
  ];

  it("omits the monthly figure with fewer than two runs", () => {
    const workflow = only([run({ created: 0, completed: 10, pr: 1 })]);
    expect(workflow.observedSpanDays).toBe(0);
    expect(workflow.supersededWaste).toEqual({ minutes: 0, usd: 0 });
    expect("monthlySupersededWaste" in workflow).toBe(false);
  });

  it("clamps spans shorter than a week to 30 / 7", () => {
    const workflow = only(history(2));
    expect(workflow.observedSpanDays).toBeCloseTo(2, 10);
    expect(workflow.monthlySupersededWaste?.minutes).toBeCloseTo(6 * 30 / 7, 10);
    expect(workflow.monthlySupersededWaste?.usd).toBeCloseTo(0.048 * 30 / 7, 10);
  });

  it("scales spans of a week or more by 30 / span", () => {
    expect(only(history(7)).monthlySupersededWaste?.minutes).toBeCloseTo(6 * 30 / 7, 10);
    const workflow = only(history(10));
    expect(workflow.observedSpanDays).toBeCloseTo(10, 10);
    expect(workflow.monthlySupersededWaste?.minutes).toBeCloseTo(18, 10);
  });

  it("reports a zero monthly figure when two runs show no waste", () => {
    const workflow = only([
      run({ created: 0, completed: 10, pr: 1 }),
      run({ created: 20, completed: 30, pr: 1 }),
    ]);
    expect(workflow.monthlySupersededWaste).toEqual({ minutes: 0, usd: 0 });
  });
});

describe("workflow timing", () => {
  const step = (name: string, start: number, seconds: number): StepRun =>
    ({ name, number: 1, startedAtMs: at(start), completedAtMs: at(start) + seconds * 1000 });

  it("splits queue from execution by P50 and clamps clock skew to zero", () => {
    const workflow = only([
      run({ created: 0, started: 1, completed: 11, event: "push" }),
      run({ created: 20, started: 22, completed: 26, event: "push" }),
      run({ created: 40, started: 39, completed: 45, event: "push" }),
    ]);
    // Queue samples 1, 2, 0 min; execution samples 10, 4, 6 min.
    expect(workflow.queueMs).toBe(1 * MINUTE);
    expect(workflow.executionMs).toBe(6 * MINUTE);
    expect(workflow.runCount).toBe(3);
  });

  it("reports per-step P50/P95 keyed by job and step, slowest P95 first", () => {
    const runs = [10, 20, 30, 40].map((installSeconds, index) => run({
      created: index * 60, completed: index * 60 + 10, event: "push", jobs: [
        job({
          name: "build", start: index * 60, end: index * 60 + 10, steps: [
            step("install", index * 60, installSeconds),
            step("test", index * 60 + 1, 35),
          ],
        }),
        job({ name: "lint", start: index * 60, end: index * 60 + 1, steps: [step("install", index * 60, 5)] }),
      ],
    }));
    expect(only(runs).steps).toEqual([
      { jobName: "build", stepName: "install", runnerOs: "linux", sampleCount: 4, p50Ms: 25_000, p95Ms: expect.closeTo(38_500, 6) },
      { jobName: "build", stepName: "test", runnerOs: "linux", sampleCount: 4, p50Ms: 35_000, p95Ms: 35_000 },
      { jobName: "lint", stepName: "install", runnerOs: "linux", sampleCount: 4, p50Ms: 5_000, p95Ms: 5_000 },
    ]);
  });

  it("records the runner OS on each step metric", () => {
    const runs = [run({
      created: 0, completed: 10, event: "push", jobs: [
        job({
          name: "build (ubuntu-latest)", os: "linux", start: 0, end: 10,
          steps: [step("install", 0, 10)],
        }),
        job({
          name: "build (macos-latest)", os: "macos", start: 0, end: 10,
          steps: [step("install", 0, 20)],
        }),
      ],
    })];
    expect(only(runs).steps.map(({ jobName, stepName, runnerOs }) => [jobName, stepName, runnerOs])).toEqual([
      ["build (macos-latest)", "install", "macos"],
      ["build (ubuntu-latest)", "install", "linux"],
    ]);
  });

  it("reports the PR run count on each workflow profile", () => {
    const workflow = only([
      run({ created: 0, completed: 5, event: "pull_request", pr: 1 }),
      run({ created: 1, completed: 6, event: "pull_request_target", pr: 2 }),
      run({ created: 2, completed: 7, event: "push", branch: "main" }),
    ]);
    expect(workflow.runCount).toBe(3);
    expect(workflow.prRunCount).toBe(2);
  });

  it("orders workflows by path and names each by its latest run", () => {
    const renamed = parseWorkflowPath(".github/workflows/ci-v2.yml");
    const { workflows } = profileWorkflowRuns(repo, [
      run({ created: 10, completed: 20, workflowId: 1, path: renamed }),
      run({ created: 0, completed: 5, workflowId: 1, path: ci }),
      run({ created: 0, completed: 5, workflowId: 2, path: lint }),
    ]);
    expect(workflows.map(workflow => [workflow.workflowId, workflow.path, workflow.runCount]))
      .toEqual([[1, renamed, 2], [2, lint, 1]]);
  });

  it("orders workflows with the same path by newest workflow ID first", () => {
    const { workflows } = profileWorkflowRuns(repo, [
      run({ created: 0, completed: 5, workflowId: 1, path: ci, event: "push" }),
      run({ created: 10, completed: 15, workflowId: 2, path: ci, event: "push" }),
    ]);
    expect(workflows.map(workflow => [workflow.workflowId, workflow.path])).toEqual([[2, ci], [1, ci]]);
  });
});

describe("renderers", () => {
  const steps = (start: number) => [
    { name: "Run tests | unit", number: 1, startedAtMs: at(start), completedAtMs: at(start + 6) },
    { name: "Install", number: 2, startedAtMs: at(start), completedAtMs: at(start) + 45_000 },
  ];
  const profile = profileWorkflowRuns(repo, [
    run({ created: 0, started: 1, completed: 11, pr: 1, jobs: [job({ start: 1, end: 11, steps: steps(1) })] }),
    run({ created: 5, started: 6, completed: 16, pr: 1, jobs: [job({ start: 6, end: 16, steps: steps(6) })] }),
    run({ created: 0, completed: 2, workflowId: 2, path: lint, event: "push" }),
  ]);
  const findings: readonly Finding[] = [
    {
      ruleId: parseRuleId("missing-concurrency-cancel"),
      tier: "safe",
      path: ci,
      message: "Cancel superseded PR runs.",
      ops: [],
      savings: { kind: "measured", observed: { minutes: 6, usd: 0.048 }, monthly: { minutes: 25.7, usd: 0.21 } },
    },
    {
      ruleId: parseRuleId("missing-node-cache"),
      tier: "safe",
      path: ci,
      message: "Cache pnpm store.",
      ops: [],
      savings: { kind: "estimated", monthly: { minutes: 30, usd: 0.24 }, basis: "Install step P50" },
    },
    {
      ruleId: parseRuleId("redundant-full-checkout"),
      tier: "advisory",
      path: lint,
      message: "Use a shallow clone.",
      ops: [],
      savings: { kind: "risk-guard", reason: "git describe needs tags" },
    },
  ];

  it("renders a terminal waterfall that leads with monthly savings", () => {
    const text = renderTerminalWaterfall(profile, findings);
    const lines = text.split("\n");
    expect(lines[0]).toBe("skive · hashi-yu/skive · 2 workflows · 3 runs");
    expect(lines[1]).toBe("Potential savings: 55.7 min/mo (~$0.45/mo) across 2 findings");
    expect(text).toMatch(/\.github\/workflows\/ci\.yml\s+2\s+1m 00s\s+10m 00s\s+6\.0 min \(~\$0\.05\) → 25\.7 min\/mo/);
    expect(text).toContain("Slowest steps · .github/workflows/ci.yml");
    expect(text).toMatch(/test › Run tests \| unit\s+█{24}\s+6m 00s\s+6m 00s\s+×2/);
    expect(text).toMatch(/test › Install\s+█{3}\s+45\.0s\s+45\.0s\s+×2/);
    expect(text).toMatch(/lint\.yml\s+1\s+0\.0s\s+2m 00s\s+0\.0 min \(\$0\.00\)\n/);
    expect(text).toContain("[advisory] redundant-full-checkout · .github/workflows/lint.yml · risk guard: git describe needs tags");
    expect(text).not.toMatch(/NaN|undefined|Infinity/);
  });

  it("falls back to superseded waste, then to an explicit no-history headline", () => {
    expect(renderTerminalWaterfall(profile).split("\n")[1])
      .toBe("Superseded PR runs: 25.7 min/mo (~$0.21/mo) spent after a newer commit landed");
    const sparse = profileWorkflowRuns(repo, [run({ created: 0, completed: 5 })]);
    expect(renderTerminalWaterfall(sparse).split("\n")[1])
      .toBe("Monthly savings: not enough run history (need 2+ runs of a workflow)");
    const empty = renderTerminalWaterfall(profileWorkflowRuns(repo, []));
    expect(empty).toBe("skive · hashi-yu/skive · 0 workflows · 0 runs\n"
      + "Monthly savings: not enough run history (need 2+ runs of a workflow)\n");
  });

  it("shows sub-cent costs as <$0.01", () => {
    const cheap: RunnerPricing = { ...DEFAULT_RUNNER_PRICING, linux: { multiplier: 1, usdPerMinute: 0.001 } };
    const text = renderTerminalWaterfall(profileWorkflowRuns(repo, [
      run({ created: 0, completed: 6, pr: 1 }),
      run({ created: 5, completed: 10, pr: 1 }),
    ], cheap));
    expect(text).toContain("1.0 min (<$0.01) → 4.3 min/mo (<$0.01/mo)");
  });

  it("renders GFM tables with escaped cells", () => {
    const markdown = renderMarkdownReport(profile, findings);
    expect(markdown).toContain("**Potential savings: 55.7 min/mo (~$0.45/mo) across 2 findings**");
    expect(markdown).toContain([
      "| Workflow | Runs | Span (days) | Queue P50 | Exec P50 |",
      "| :--- | ---: | ---: | ---: | ---: |",
      "| `.github/workflows/ci.yml` | 2 | 0.0 | 1m 00s | 10m 00s |",
      "| `.github/workflows/lint.yml` | 1 | 0.0 | 0.0s | 2m 00s |",
    ].join("\n"));
    expect(markdown).toContain("| `.github/workflows/ci.yml` | test | Run tests \\| unit | 2 | 6m 00s | 6m 00s |");
    expect(markdown).toContain("| `.github/workflows/ci.yml` | 6.0 min (~$0.05) | 25.7 min (~$0.21) |");
    expect(markdown).toContain("| `missing-node-cache` | safe | `.github/workflows/ci.yml` | est. 30.0 min/mo (~$0.24/mo) | Cache pnpm store. (basis: Install step P50) |");
    expect(markdown).not.toMatch(/NaN|undefined|Infinity/);
  });

  it("says so when no superseded runs exist", () => {
    const markdown = renderMarkdownReport(profileWorkflowRuns(repo, []));
    expect(markdown).toContain("No completed workflow runs found.");
    expect(markdown).toContain("No superseded PR runs observed.");
  });

  it("renders JSON that round-trips the profile and findings", () => {
    const parsed: unknown = JSON.parse(renderJsonReport(profile, findings));
    expect(parsed).toEqual({
      repo: "hashi-yu/skive",
      totals: {
        supersededWaste: profile.workflows[0]?.supersededWaste,
        monthlySupersededWaste: profile.workflows[0]?.monthlySupersededWaste,
      },
      pricing: DEFAULT_RUNNER_PRICING,
      workflows: JSON.parse(JSON.stringify(profile.workflows)),
      findings: JSON.parse(JSON.stringify(findings)),
    });
  });
});

describe("profiling cost", () => {
  it("profiles 100 runs x 3 jobs x 10 steps well under 100ms", () => {
    const os: readonly RunnerOs[] = ["linux", "windows", "macos"];
    const runs = Array.from({ length: 100 }, (_, index) => {
      // Runs of one PR start 30 min apart and last 40, so every PR run is superseded.
      const created = index * 15;
      return run({
        created,
        started: created + 1,
        completed: created + 40,
        pr: Math.floor(index / 6),
        event: index % 6 === 5 ? "push" : "pull_request",
        workflowId: (index % 2) + 1,
        path: index % 2 ? lint : ci,
        jobs: os.map((runnerOs, jobIndex) => job({
          name: "job-" + jobIndex,
          os: runnerOs,
          start: created + 1,
          end: created + 40,
          steps: Array.from({ length: 10 }, (_, stepIndex) => ({
            name: "step-" + stepIndex,
            number: stepIndex + 1,
            startedAtMs: at(created + 1 + stepIndex * 3),
            completedAtMs: at(created + 1 + stepIndex * 3) + (stepIndex + 1) * 7_000 + index * 13,
          })),
        })),
      });
    });
    const started = performance.now();
    const profile = profileWorkflowRuns(repo, runs);
    const elapsedMs = performance.now() - started;
    expect(profile.workflows).toHaveLength(2);
    expect(profile.workflows.every(workflow => workflow.steps.length === 30)).toBe(true);
    expect(profile.workflows.every(workflow => workflow.supersededWaste.minutes > 0)).toBe(true);
    expect(elapsedMs).toBeLessThan(100);
  });
});
