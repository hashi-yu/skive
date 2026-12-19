import { describe, expect, it } from "vitest";
import { missingPathsIgnore as rule } from "../../src/rules/missing-paths-ignore.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type TelemetryContext, type WorkflowProfile,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const ci = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };
const profile: WorkflowProfile = {
  workflowId: 1, path: ci, runCount: 30, observedSpanDays: 7, queueMs: 5_000, executionMs: 600_000, steps: [],
  supersededWaste: { minutes: 0, usd: 0 },
};
const repoProfile = { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [profile] };

function live(overrides: Partial<WorkflowProfile> = {}): TelemetryContext {
  return { kind: "live", repoProfile, workflowProfile: { ...profile, ...overrides } };
}

function run(raw: string, telemetry = offline, path = ci) {
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles: new Set(), telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles: new Set(), telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

const testJob = "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n";

function workflow(on: string, jobs = testJob, name = "CI") {
  return `name: ${name}\non:${on}\n${jobs}`;
}

function op(triggers: readonly ("push" | "pull_request")[]) {
  return { kind: "set-on-trigger-field", triggers, key: "paths-ignore", value: ["**/*.md", "docs/**"] };
}

describe("missing-paths-ignore", () => {
  it("adds paths-ignore to a scalar push trigger as an advisory finding and is idempotent", () => {
    const raw = workflow(" push # events");
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "missing-paths-ignore", tier: "advisory", path: ci,
      message: "Skip push runs that only change Markdown or docs/ files, unless a required status check depends on this workflow",
      ops: [op(["push"])],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(result.skippedOps).toEqual([]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -1,5 +1,9 @@
 name: CI
-on: push # events
+on: # events
+  push:
+    paths-ignore:
+      - "**/*.md"
+      - docs/**
 jobs:
   test:
     runs-on: ubuntu-latest
`);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("expands a sequence trigger and leaves other events unfiltered", () => {
    const { findings, result, again, replay } = run(workflow(" [push, pull_request, workflow_dispatch]"));
    expect(findings.map(finding => finding.ops)).toEqual([[op(["push", "pull_request"])]]);
    expect(parseWorkflow(ci, result.raw).triggers).toEqual([
      { name: "push", hasPaths: false, hasPathsIgnore: true },
      { name: "pull_request", hasPaths: false, hasPathsIgnore: true },
      { name: "workflow_dispatch", hasPaths: false, hasPathsIgnore: false },
    ]);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("fills null trigger entries in a map", () => {
    const { findings, diff, again, replay, result } = run(workflow("\n  push:\n  pull_request:"));
    expect(findings.map(finding => finding.ops)).toEqual([[op(["push", "pull_request"])]]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -1,7 +1,13 @@
 name: CI
 on:
   push:
+    paths-ignore:
+      - "**/*.md"
+      - docs/**
   pull_request:
+    paths-ignore:
+      - "**/*.md"
+      - docs/**
 jobs:
   test:
     runs-on: ubuntu-latest
`);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("targets only nested triggers that lack both path filters", () => {
    const raw = workflow("\n  push:\n    branches: [main] # trunk\n  pull_request:\n    paths-ignore: ['*.txt']");
    const { findings, diff, again, replay, result } = run(raw);
    expect(findings.map(finding => finding.ops)).toEqual([[op(["push"])]]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -2,6 +2,9 @@
 on:
   push:
     branches: [main] # trunk
+    paths-ignore:
+      - "**/*.md"
+      - docs/**
   pull_request:
     paths-ignore: ['*.txt']
 jobs:
`);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("names pull_request alone when push already filters paths", () => {
    const raw = workflow("\n  push:\n    paths: [src/**]\n  pull_request:\n    types: [opened, synchronize]");
    const { findings, result } = run(raw);
    expect(findings[0]?.message).toMatch(/^Skip pull_request runs /);
    expect(findings[0]?.ops).toEqual([op(["pull_request"])]);
    expect(result.raw).toContain("    types: [opened, synchronize]\n    paths-ignore:\n");
  });

  it.each([
    ["both triggers filter paths", workflow("\n  push:\n    paths: [src/**]\n  pull_request:\n    paths-ignore: [docs/**]")],
    ["the only trigger is a schedule", workflow("\n  schedule:\n    - cron: '0 3 * * *'")],
    ["the triggers are not push or pull_request", workflow(" [pull_request_target, workflow_dispatch]")],
    ["no job runs a command", workflow(" pull_request", "jobs:\n  label:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/labeler@v5\n")],
    ["every job calls a reusable workflow", workflow(" push", "jobs:\n  test:\n    uses: ./.github/workflows/test.yml\n")],
    ["the name mentions docs", workflow(" push", testJob, "Build docs")],
    ["the name mentions deploy", workflow(" push", testJob, "Deploy preview")],
  ])("skips when %s", (_, raw) => {
    expect(run(raw).findings).toEqual([]);
  });

  it.each([
    ".github/workflows/docs.yml",
    ".github/workflows/release.yaml",
    ".github/workflows/publish_npm.yml",
    ".github/workflows/gh-pages.yml",
    ".github/workflows/stale.yml",
    ".github/workflows/triage.yml",
    ".github/workflows/label.yml",
  ])("skips %s", file => {
    expect(run(workflow(" push"), offline, parseWorkflowPath(file)).findings).toEqual([]);
  });

  it("matches exempt words only as whole words", () => {
    expect(run(workflow(" push", testJob, "Dockerfile lint"), offline, parseWorkflowPath(".github/workflows/released-tests.yml"))
      .findings).toHaveLength(1);
  });

  it("estimates live savings from the measured execution p50", () => {
    const savings = run(workflow(" [push, pull_request]"), live()).findings[0]?.savings;
    // 30 runs over 7 days extrapolate to 30 * 30 / 7 runs per month; 10% of them skip 10 minutes.
    const minutes = 0.1 * 10 * (30 * 30 / 7);
    expect(savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 10), usd: expect.closeTo(minutes * 0.008, 10) },
      basis: "assumes 10% of runs only change Markdown or docs/ files; measured execution p50 600.0s over 30 runs at linux runner rates",
    });
  });

  it("prices the runner most jobs use and breaks ties toward the cheaper runner", () => {
    const job = (id: string, runner: string) => `  ${id}:\n    runs-on: ${runner}\n    steps:\n      - run: make\n`;
    const mostlyMac = workflow(" push", `jobs:\n${job("a", "macos-14")}${job("b", "macos-latest")}${job("c", "ubuntu-latest")}`);
    expect(run(mostlyMac, live()).findings[0]?.savings).toMatchObject({
      monthly: { usd: expect.closeTo(0.1 * 10 * (30 * 30 / 7) * 0.08, 10) },
      basis: expect.stringMatching(/at macos runner rates$/),
    });
    const tied = workflow(" push", `jobs:\n${job("a", "macos-14")}${job("b", "windows-latest")}`);
    expect(run(tied, live()).findings[0]?.savings).toMatchObject({ basis: expect.stringMatching(/at windows runner rates$/) });
  });

  it("stays unmeasured offline, without a profile, or without enough runs or execution time", () => {
    const raw = workflow(" push");
    const unmeasured = { kind: "offline-unmeasured" };
    expect(run(raw).findings[0]?.savings).toEqual(unmeasured);
    expect(run(raw, { kind: "live", repoProfile }).findings[0]?.savings).toEqual(unmeasured);
    expect(run(raw, live({ runCount: 1 })).findings[0]?.savings).toEqual(unmeasured);
    expect(run(raw, live({ runCount: 10, executedRunCount: 1 })).findings[0]?.savings).toEqual(unmeasured);
    expect(run(raw, live({ executionMs: 0 })).findings[0]?.savings).toEqual(unmeasured);
  });

  it("scales monthly savings by executedRunCount rather than 0-job runs", () => {
    const savings = run(workflow(" push"), live({ runCount: 10, executedRunCount: 2, observedSpanDays: 7 })).findings[0]?.savings;
    const minutes = 0.1 * 10 * (2 * 30 / 7);
    expect(savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 10), usd: expect.closeTo(minutes * 0.008, 10) },
      basis: "assumes 10% of runs only change Markdown or docs/ files; measured execution p50 600.0s over 2 runs at linux runner rates",
    });
  });
});
