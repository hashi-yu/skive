import { describe, expect, it } from "vitest";
import {
  analyzeWorkflows, type AnalysisResult, type EngineTelemetry, type WorkflowInput,
} from "../src/engine/analyze.js";
import { ADVISORY_RULES, ALL_RULES, getRuleById, SAFE_RULES } from "../src/rules/index.js";
import { missingTimeoutMinutes } from "../src/rules/missing-timeout-minutes.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseRuleId, parseWorkflowPath, type Rule, type WorkflowProfile,
} from "../src/types.js";
import { createUnifiedDiff, parseWorkflow } from "../src/yaml/document.js";

const offline: EngineTelemetry = { kind: "offline" };
const repoFiles = new Set(["package.json", "package-lock.json", "requirements.txt", "Cargo.toml", "go.mod", "go.sum"]);

function input(file: string, raw: string): WorkflowInput {
  return { path: parseWorkflowPath(`.github/workflows/${file}`), raw };
}

const ci = input("ci.yml", `# Main CI
name: CI
on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # full history
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm install
      - run: npm test
`);

const python = input("python.yml", `name: Python
on: pull_request
jobs:
  pytest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - run: pip install -r requirements.txt
      - run: pytest
`);

const rust = input("rust.yml", `name: Rust
on: [push, pull_request]
jobs:
  cargo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cargo test --all
`);

const go = input("go.yml", `name: Go
on:
  pull_request:
    branches: [main]
jobs:
  gotest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v3
        with:
          go-version: "1.22"
      - run: go test ./...
`);

const nightly = input("nightly.yml", `name: Nightly
on:
  schedule:
    - cron: "0 3 * * *"
jobs:
  e2e:
    runs-on: macos-14
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: ./scripts/e2e.sh
`);

const fixture = [ci, python, rust, go, nightly];

function ruleIds(findings: AnalysisResult["findings"]) {
  return [...new Set(findings.map(finding => finding.ruleId))].sort();
}

function rerun(result: AnalysisResult, includeAdvisory: boolean) {
  const inputs = result.workflows.map(({ path, patchedRaw }) => ({ path, raw: patchedRaw }));
  return analyzeWorkflows(inputs, repoFiles, offline, { includeAdvisory });
}

function workflowAt(result: AnalysisResult, index: number) {
  const workflow = result.workflows[index];
  if (workflow === undefined) throw new Error(`Missing workflow analysis ${index}`);
  return workflow;
}

describe("analyzeWorkflows", () => {
  it("never writes advisory edits in safe-only mode", () => {
    const result = analyzeWorkflows(fixture, repoFiles, offline);
    expect(ruleIds(result.findings)).toEqual(ALL_RULES.map(rule => rule.id).sort());
    expect(result.appliedFindings.length).toBeGreaterThan(0);
    expect(result.appliedFindings.every(finding => finding.tier === "safe")).toBe(true);
    expect(ruleIds(result.suggestedFindings)).toEqual(["missing-paths-ignore", "redundant-full-checkout"]);
    expect(result.suggestedFindings.every(finding => finding.tier === "advisory")).toBe(true);
    expect(result.appliedFindings.length + result.suggestedFindings.length).toBe(result.findings.length);

    for (const workflow of result.workflows) {
      const ops = workflow.appliedOps.map(op => op.kind);
      expect(ops).not.toContain("delete-step-with-entry");
      expect(ops).not.toContain("set-on-trigger-field");
      expect(workflow.skippedOps).toEqual([]);
      expect(workflow.patchedRaw).not.toContain("paths-ignore");
      expect(workflow.diff).toBe(createUnifiedDiff(workflow.path, workflow.raw, workflow.patchedRaw));
      // The advisory rules still fire on the safe output because none of their edits were written.
      const context = { workflow: parseWorkflow(workflow.path, workflow.patchedRaw), repoFiles, telemetry: offline };
      expect(ADVISORY_RULES.flatMap(rule => rule.evaluate(context)).map(finding => finding.ops))
        .toEqual(workflow.suggestedFindings.map(finding => finding.ops));
    }

    const main = workflowAt(result, 0);
    expect(main.diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -4,6 +4,9 @@
   push:
     branches: [main]
   pull_request:
+concurrency:
+  group: \${{ github.workflow }}-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.run_id }}
+  cancel-in-progress: \${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}
 
 jobs:
   test:
@@ -15,5 +18,7 @@
       - uses: actions/setup-node@v4
         with:
           node-version: 20
-      - run: npm install
+          cache: npm
+      - run: npm ci
       - run: npm test
+    timeout-minutes: 30
`);
    expect(main.advisoryPreviewDiff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -3,7 +3,13 @@
 on:
   push:
     branches: [main]
+    paths-ignore:
+      - "**/*.md"
+      - docs/**
   pull_request:
+    paths-ignore:
+      - "**/*.md"
+      - docs/**
 concurrency:
   group: \${{ github.workflow }}-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.run_id }}
   cancel-in-progress: \${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}
@@ -13,8 +19,6 @@
     runs-on: ubuntu-latest
     steps:
       - uses: actions/checkout@v4
-        with:
-          fetch-depth: 0 # full history
       - uses: actions/setup-node@v4
         with:
           node-version: 20
`);
  });

  it("applies both tiers with includeAdvisory, and safe mode previews exactly that difference", () => {
    const safe = analyzeWorkflows(fixture, repoFiles, offline);
    const unsafe = analyzeWorkflows(fixture, repoFiles, offline, { includeAdvisory: true });
    expect(unsafe.findings).toEqual(safe.findings);
    expect(unsafe.appliedFindings).toEqual(unsafe.findings);
    expect(unsafe.suggestedFindings).toEqual([]);
    for (const [i, workflow] of unsafe.workflows.entries()) {
      const safeWorkflow = workflowAt(safe, i);
      expect(workflow.advisoryPreviewDiff).toBe("");
      expect(workflow.skippedOps).toEqual([]);
      const ops = workflow.findings.flatMap(finding => finding.ops);
      expect(workflow.appliedOps).toHaveLength(ops.length);
      expect(workflow.appliedOps).toEqual(expect.arrayContaining(ops));
      expect(workflow.patchedRaw).not.toMatch(/fetch-depth: 0/);
      expect(safeWorkflow.advisoryPreviewDiff)
        .toBe(createUnifiedDiff(workflow.path, safeWorkflow.patchedRaw, workflow.patchedRaw));
    }
    expect(workflowAt(unsafe, 0).patchedRaw).toContain("    paths-ignore:\n      - \"**/*.md\"\n      - docs/**\n");
    expect(workflowAt(safe, 4).advisoryPreviewDiff).toContain("-          fetch-depth: 0\n");
  });

  it("finds nothing more to apply on a second pass across all nine rules", () => {
    const unsafe = analyzeWorkflows(fixture, repoFiles, offline, { includeAdvisory: true });
    const unsafeAgain = rerun(unsafe, true);
    expect(unsafeAgain.findings).toEqual([]);
    expect(unsafeAgain.workflows.map(workflow => workflow.diff)).toEqual(fixture.map(() => ""));

    const safe = analyzeWorkflows(fixture, repoFiles, offline);
    const safeAgain = rerun(safe, false);
    expect(safeAgain.appliedFindings).toEqual([]);
    expect(safeAgain.workflows.map(workflow => workflow.diff)).toEqual(fixture.map(() => ""));
    expect(safeAgain.suggestedFindings.map(finding => finding.ops))
      .toEqual(safe.suggestedFindings.map(finding => finding.ops));
  });

  it("previews advisory edits at their original anchors when a safe insertion shifts steps", () => {
    const raw = `name: Rust
on: workflow_dispatch
jobs:
  cargo:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - run: cargo build
      - uses: actions/checkout@v4
        with:
          repository: acme/fixtures
          fetch-depth: 0
      - run: cargo test
`;
    const [workflow] = analyzeWorkflows([input("rust.yml", raw)], repoFiles, offline).workflows;
    expect(workflow?.suggestedFindings.map(finding => finding.ops)).toEqual([
      [{ kind: "delete-step-with-entry", anchor: { jobId: "cargo", stepIndex: 2 }, key: "fetch-depth" }],
    ]);
    expect(workflow?.patchedRaw).toContain("      - uses: Swatinem/rust-cache@v2\n      - run: cargo build\n");
    expect(workflow?.advisoryPreviewDiff).toBe(`--- a/.github/workflows/rust.yml
+++ b/.github/workflows/rust.yml
@@ -11,5 +11,4 @@
       - uses: actions/checkout@v4
         with:
           repository: acme/fixtures
-          fetch-depth: 0
       - run: cargo test
`);
  });

  it("does not write anything when only advisory rules run in safe-only mode", () => {
    const result = analyzeWorkflows(fixture, repoFiles, offline, { rules: ADVISORY_RULES });
    expect(result.appliedFindings).toEqual([]);
    expect(result.suggestedFindings).toEqual(result.findings);
    expect(result.findings.length).toBeGreaterThan(0);
    for (const workflow of result.workflows) {
      expect(workflow.patchedRaw).toBe(workflow.raw);
      expect(workflow.diff).toBe("");
      expect(workflow.appliedOps).toEqual([]);
    }
    expect(workflowAt(result, 0).advisoryPreviewDiff).toContain("+    paths-ignore:\n");
  });

  it("leaves the preview empty when the selected rules are all safe", () => {
    const result = analyzeWorkflows(fixture, repoFiles, offline, { rules: SAFE_RULES });
    expect(result.suggestedFindings).toEqual([]);
    expect(result.workflows.map(workflow => workflow.advisoryPreviewDiff)).toEqual(fixture.map(() => ""));
  });

  it("surfaces ops skipped on YAML aliases", () => {
    const aliasedJob = input("matrix.yml", `name: Matrix
on: workflow_dispatch
jobs:
  linux: &job
    runs-on: ubuntu-latest
    steps:
      - run: make test
  again: *job
`);
    const [safe] = analyzeWorkflows([aliasedJob], repoFiles, offline).workflows;
    expect(safe?.appliedFindings.map(finding => finding.ruleId)).toEqual(["missing-timeout-minutes", "missing-timeout-minutes"]);
    expect(safe?.appliedOps).toEqual([]);
    expect(safe?.skippedOps.map(skipped => skipped.reason)).toEqual(["alias-or-merge-key", "alias-or-merge-key"]);
    expect(safe?.patchedRaw).toBe(aliasedJob.raw);
    expect(safe?.diff).toBe("");

    const aliasedCheckout = input("e2e.yml", `name: E2E
on: workflow_dispatch
jobs:
  e2e:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - &checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: make e2e
`);
    const [unsafe] = analyzeWorkflows([aliasedCheckout], repoFiles, offline, { includeAdvisory: true }).workflows;
    expect(unsafe?.skippedOps).toEqual([{
      op: { kind: "delete-step-with-entry", anchor: { jobId: "e2e", stepIndex: 0 }, key: "fetch-depth" },
      reason: "alias-or-merge-key",
    }]);
    expect(unsafe?.patchedRaw).toBe(aliasedCheckout.raw);
    const [preview] = analyzeWorkflows([aliasedCheckout], repoFiles, offline).workflows;
    expect(preview?.skippedOps).toEqual(unsafe?.skippedOps);
    expect(preview?.appliedOps).toEqual([]);
    expect(preview?.appliedFindings).toEqual([]);
    expect(preview?.patchedRaw).toBe(aliasedCheckout.raw);
    expect(preview?.diff).toBe("");

    const both = { ...aliasedCheckout, raw: aliasedCheckout.raw.replace("  e2e:", "  e2e: &job")
      .replace("    timeout-minutes: 15\n", "") };
    const [mixed] = analyzeWorkflows([both], repoFiles, offline).workflows;
    expect(mixed?.skippedOps.map(({ op }) => op.kind)).toEqual(["set-job-field", "delete-step-with-entry"]);
  });

  it("surfaces ops skipped on conflicting findings", () => {
    const longTimeout: Rule = {
      id: parseRuleId("long-timeout"),
      tier: "safe",
      description: "Test rule that disagrees with missing-timeout-minutes",
      evaluate: ({ workflow }) => workflow.jobs.map(job => ({
        ruleId: parseRuleId("long-timeout"), tier: "safe", path: workflow.path, message: "Allow 45 minutes",
        ops: [{ kind: "set-job-field", jobId: job.id, key: "timeout-minutes", value: 45 }],
        savings: { kind: "offline-unmeasured" },
      })),
    };
    const [workflow] = analyzeWorkflows([rust], repoFiles, offline, { rules: [missingTimeoutMinutes, longTimeout] }).workflows;
    expect(workflow?.appliedOps).toEqual([]);
    expect(workflow?.skippedOps).toEqual([
      { op: { kind: "set-job-field", jobId: "cargo", key: "timeout-minutes", value: 30 }, reason: "conflicting-op" },
      { op: { kind: "set-job-field", jobId: "cargo", key: "timeout-minutes", value: 45 }, reason: "conflicting-op" },
    ]);
    expect(workflow?.patchedRaw).toBe(rust.raw);
  });

  it("binds each workflow to the highest workflow ID for its path", () => {
    const profile: WorkflowProfile = {
      workflowId: 7, path: ci.path, runCount: 30, observedSpanDays: 7, queueMs: 0, executionMs: 20 * 60_000,
      steps: [], supersededWaste: { minutes: 12, usd: 0.096 },
    };
    const telemetry: EngineTelemetry = {
      kind: "live",
      repoProfile: {
        repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING,
        workflows: [
          { ...profile, workflowId: 8, path: parseWorkflowPath(".github/workflows/other.yml") },
          { ...profile, workflowId: 4, executionMs: 0 }, profile, { ...profile, workflowId: 6, executionMs: 0 },
        ],
      },
    };
    const result = analyzeWorkflows([ci, python], repoFiles, telemetry);
    const savings = (index: number, ruleId: string) =>
      workflowAt(result, index).findings.find(finding => finding.ruleId === ruleId)?.savings;
    const timeouts = (index: number) => workflowAt(result, index).appliedOps.flatMap(op =>
      op.kind === "set-job-field" ? [op.value] : []);

    expect(timeouts(0)).toEqual([60]);
    expect(timeouts(1)).toEqual([30]);
    expect(savings(0, "missing-concurrency-cancel")).toEqual({ kind: "measured", observed: { minutes: 12, usd: 0.096 } });
    expect(savings(1, "missing-concurrency-cancel")).toEqual({ kind: "offline-unmeasured" });
    expect(savings(0, "missing-paths-ignore")).toMatchObject({ kind: "estimated", basis: expect.stringContaining("over 30 runs") });
    expect(savings(1, "missing-paths-ignore")).toEqual({ kind: "offline-unmeasured" });
  });

  it("returns per-workflow analyses in input order", () => {
    const result = analyzeWorkflows(fixture, repoFiles, offline);
    expect(result.workflows.map(workflow => workflow.path)).toEqual(fixture.map(workflow => workflow.path));
    expect(result.workflows.map(workflow => workflow.raw)).toEqual(fixture.map(workflow => workflow.raw));
    expect(result.findings).toEqual(result.workflows.flatMap(workflow => workflow.findings));
    expect(analyzeWorkflows([], repoFiles, offline)).toEqual({
      workflows: [], findings: [], appliedFindings: [], suggestedFindings: [],
    });
  });
});

describe("rule registry", () => {
  it("registers the seven safe rules then the two advisory rules", () => {
    expect(ADVISORY_RULES.map(rule => rule.id)).toEqual(["redundant-full-checkout", "missing-paths-ignore"]);
    expect(ADVISORY_RULES.every(rule => rule.tier === "advisory" && rule.description.length > 0)).toBe(true);
    expect(ALL_RULES).toEqual([...SAFE_RULES, ...ADVISORY_RULES]);
    expect(new Set(ALL_RULES.map(rule => rule.id)).size).toBe(9);
    for (const rule of ALL_RULES) expect(getRuleById(rule.id)).toBe(rule);
  });

  it("tags every finding with its rule's tier", () => {
    for (const { path, raw } of fixture) {
      const context = { workflow: parseWorkflow(path, raw), repoFiles, telemetry: offline };
      for (const rule of ALL_RULES) {
        expect(rule.evaluate(context).every(finding => finding.tier === rule.tier && finding.ruleId === rule.id)).toBe(true);
      }
    }
  });
});
