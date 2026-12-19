import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ALL_RULES, getRuleById, SAFE_RULES } from "../../src/rules/index.js";
import { missingConcurrencyCancel as rule } from "../../src/rules/missing-concurrency-cancel.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseRuleId, parseWorkflowPath, type TelemetryContext,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };
const repoProfile = { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] };
const observed = { minutes: 42, usd: 0.336 };
const monthly = { minutes: 180, usd: 1.44 };
const profile = {
  workflowId: 1, path, runCount: 30, observedSpanDays: 7, queueMs: 0, executionMs: 300_000, steps: [],
  supersededWaste: observed,
};

function run(raw: string, telemetry = offline) {
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles: new Set(), telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles: new Set(), telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

function workflow(on: string, jobs = "  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n") {
  return `name: CI\non:${on}\n\njobs:\n${jobs}`;
}

describe("missing-concurrency-cancel", () => {
  it("cancels every superseded run of a pull_request-only workflow", () => {
    const raw = workflow("\n  pull_request:\n    branches: [main] # base");
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "missing-concurrency-cancel", tier: "safe", path,
      message: "Cancel in-progress runs superseded by a newer push to the same pull request",
      ops: [{
        kind: "set-top-level-entry", key: "concurrency", afterKey: "on",
        value: { group: "${{ github.workflow }}-${{ github.ref }}", "cancel-in-progress": true },
      }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -2,6 +2,9 @@
 on:
   pull_request:
     branches: [main] # base
+concurrency:
+  group: \${{ github.workflow }}-\${{ github.ref }}
+  cancel-in-progress: true
 
 jobs:
   test:
`);
    expect(parse(result.raw).concurrency).toEqual(findings[0]?.ops[0]?.kind === "set-top-level-entry"
      ? findings[0].ops[0].value : undefined);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it.each([
    [" [push, pull_request]"],
    ["\n  push:\n    branches: [main]\n    tags: ['v*']\n  pull_request:"],
    ["\n  workflow_dispatch:\n  pull_request:"],
    ["\n  release:\n    types: [published]\n  pull_request_target:"],
    [" [pull_request_target]"],
    [" [pull_request, pull_request_target]"],
  ])("never cancels or queues non-PR runs for on:%s", on => {
    const { findings, result, again } = run(workflow(on));
    expect(findings).toHaveLength(1);
    expect(parse(result.raw).concurrency).toEqual({
      group: "${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}",
    });
    expect(again).toEqual([]);
  });

  it("renders the mixed-event patch as plain YAML expressions", () => {
    const { diff } = run(workflow(" [push, pull_request] # events"));
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -1,5 +1,8 @@
 name: CI
 on: [push, pull_request] # events
+concurrency:
+  group: \${{ github.workflow }}-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.run_id }}
+  cancel-in-progress: \${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}
 
 jobs:
   test:
`);
  });

  it.each([
    ["push-only workflows", workflow(" push")],
    ["schedule-only workflows", workflow("\n  schedule:\n    - cron: '0 0 * * *'")],
    ["reusable workflows that a caller could deadlock", workflow("\n  workflow_call:\n  pull_request:")],
    ["review-triggered workflows", workflow(" [pull_request, pull_request_review]")],
    ["review-comment-triggered workflows", workflow(" [pull_request, pull_request_review_comment]")],
    ["pull_request triggers without synchronize", workflow("\n  pull_request:\n    types: [closed]")],
    ["pull_request scalar type without synchronize", workflow("\n  pull_request:\n    types: labeled")],
    ["pull_request_target triggers without synchronize", workflow("\n  pull_request_target:\n    types: [opened, reopened, labeled]")],
    ["mixed PR triggers where one omits synchronize", workflow("\n  pull_request:\n    types: [opened, synchronize]\n  pull_request_target:\n    types: [labeled]")],
    ["existing top-level concurrency", "concurrency: ci\n" + workflow(" pull_request")],
    ["workflows without jobs", "name: CI\non: pull_request\njobs: {}\n"],
    ["jobs that all set concurrency", workflow(" pull_request",
      "  a:\n    concurrency: a\n    runs-on: ubuntu-latest\n  b:\n    concurrency: b\n    runs-on: ubuntu-latest\n")],
  ])("skips %s", (_, raw) => {
    expect(run(raw).findings).toEqual([]);
  });

  it("still applies when pull_request types include synchronize", () => {
    const raw = workflow("\n  pull_request:\n    types: [opened, synchronize, labeled]");
    expect(run(raw).findings).toHaveLength(1);
  });

  it("still applies when only some jobs set concurrency", () => {
    const raw = workflow(" pull_request",
      "  a:\n    concurrency: a\n    runs-on: ubuntu-latest\n  b:\n    runs-on: ubuntu-latest\n");
    expect(run(raw).findings).toHaveLength(1);
  });

  it("reports measured superseded waste from live telemetry", () => {
    const raw = workflow(" pull_request");
    expect(run(raw, { kind: "live", repoProfile, workflowProfile: { ...profile, monthlySupersededWaste: monthly } })
      .findings[0]?.savings).toEqual({ kind: "measured", observed, monthly });
    expect(run(raw, { kind: "live", repoProfile, workflowProfile: profile }).findings[0]?.savings)
      .toEqual({ kind: "measured", observed });
    expect(run(raw, { kind: "live", repoProfile }).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
    expect(run(raw).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
  });
});

describe("rule registry", () => {
  it("lists the seven safe rules in spec order", () => {
    expect(SAFE_RULES.map(safe => safe.id)).toEqual([
      "missing-concurrency-cancel", "missing-node-cache", "missing-python-cache", "missing-rust-cache",
      "missing-go-cache", "npm-install-to-ci", "missing-timeout-minutes",
    ]);
    expect(SAFE_RULES.every(safe => safe.tier === "safe" && safe.description.length > 0)).toBe(true);
    expect(new Set(ALL_RULES.map(registered => registered.id)).size).toBe(ALL_RULES.length);
  });

  it("looks rules up by id", () => {
    expect(getRuleById(parseRuleId("missing-concurrency-cancel"))).toBe(rule);
    expect(getRuleById(parseRuleId("not-a-rule"))).toBeUndefined();
  });
});

it("does not claim a measured zero without PR samples", () => {
  const telemetry = {
    kind: "live", repoProfile,
    workflowProfile: { ...profile, prRunCount: 0, supersededWaste: { minutes: 0, usd: 0 } },
  } satisfies TelemetryContext;
  expect(run(workflow(" pull_request"), telemetry).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
});
