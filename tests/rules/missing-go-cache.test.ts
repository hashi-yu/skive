import { describe, expect, it } from "vitest";
import { missingGoCache as rule } from "../../src/rules/missing-go-cache.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type StepMetrics, type TelemetryContext,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };
const goFiles = ["go.mod", "go.sum"];

function live(steps: StepMetrics[], runCount = 8, executedRunCount?: number): TelemetryContext {
  return {
    kind: "live",
    repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    workflowProfile: {
      workflowId: 1, path, runCount, ...(executedRunCount === undefined ? {} : { executedRunCount }),
      observedSpanDays: 10, queueMs: 0, executionMs: 300_000, steps,
      supersededWaste: { minutes: 0, usd: 0 },
    },
  };
}

function run(raw: string, files: readonly string[] = goFiles, telemetry = offline) {
  const repoFiles = new Set(files);
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles, telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles, telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

function workflow(setup: string, defaults = "") {
  return `name: Go
on: push
jobs:
  test:
    runs-on: ubuntu-latest${defaults}
    steps:
      - uses: actions/checkout@v4
${setup}      - run: go test ./...
`;
}

const setupGo = "      - uses: actions/setup-go@v3\n        with:\n          go-version: '1.22'\n";

describe("missing-go-cache", () => {
  it("enables the setup-go cache and is idempotent", () => {
    const raw = workflow(setupGo);
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "missing-go-cache", tier: "safe", path,
      message: 'Enable setup-go\'s built-in module and build cache in job "test"',
      ops: [{ kind: "set-step-with-entry", anchor: { jobId: "test", stepIndex: 1 }, key: "cache", value: true }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -8,4 +8,5 @@
       - uses: actions/setup-go@v3
         with:
           go-version: '1.22'
+          cache: true
       - run: go test ./...
`);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps[1]?.with).toEqual({ "go-version": "1.22", cache: true });
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("adds a with block to a bare setup-go step", () => {
    const { result } = run(workflow("      - uses: actions/setup-go@v3\n"));
    expect(result.raw).toContain("      - uses: actions/setup-go@v3\n        with:\n          cache: true\n      - run: go test");
  });

  it.each(["v1", "v2", "v3", "v3.5.0", "V3"])(
    "detects setup-go@%s, which does not cache by default",
    ref => {
      expect(run(workflow(`      - uses: actions/setup-go@${ref}\n`)).findings).toHaveLength(1);
    },
  );

  it.each(["v4", "v4.1.0", "v5", "V5", "v10", "0aaccfd150d50ccaeb58ebd88d36e91967a5f35b", "main", "v4-beta"])(
    "skips setup-go@%s, which caches by default or cannot be proven pre-v4",
    ref => {
      expect(run(workflow(`      - uses: actions/setup-go@${ref}\n`)).findings).toEqual([]);
    },
  );

  it("points cache-dependency-path at go.sum under the working directory", () => {
    const raw = workflow(setupGo, "\n    defaults:\n      run:\n        working-directory: ./svc");
    expect(run(raw).findings).toEqual([]);
    const { findings, result, again } = run(raw, ["svc/go.mod", "svc/go.sum"]);
    expect(findings[0]?.ops).toEqual([
      { kind: "set-step-with-entry", anchor: { jobId: "test", stepIndex: 1 }, key: "cache", value: true },
      { kind: "set-step-with-entry", anchor: { jobId: "test", stepIndex: 1 }, key: "cache-dependency-path", value: "svc/go.sum" },
    ]);
    expect(result.raw).toContain("          cache: true\n          cache-dependency-path: svc/go.sum\n");
    expect(again).toEqual([]);
  });

  it("uses an explicit cache-dependency-path directory", () => {
    const setup = setupGo + "          cache-dependency-path: tools/go.sum\n";
    expect(run(workflow(setup)).findings).toEqual([]);
    expect(run(workflow(setup), ["tools/go.mod", "tools/go.sum"]).findings[0]?.ops).toEqual([
      { kind: "set-step-with-entry", anchor: { jobId: "test", stepIndex: 1 }, key: "cache", value: true },
    ]);
  });

  it.each([
    ["cache is explicitly false", setupGo + "          cache: false\n", goFiles],
    ["cache is explicitly true", setupGo + "          cache: true\n", goFiles],
    ["go.mod is missing", setupGo, ["go.sum"]],
    ["go.sum is missing", setupGo, ["go.mod"]],
    ["the module lives elsewhere", setupGo, ["svc/go.mod", "svc/go.sum"]],
  ])("skips when %s", (_, setup, files) => {
    expect(run(workflow(setup), files).findings).toEqual([]);
  });

  it("estimates live savings from go steps", () => {
    const telemetry = live([
      { jobName: "test", stepName: "Run go test ./...", sampleCount: 8, p50Ms: 180_000, p95Ms: 200_000 },
    ]);
    const minutes = 3 * 0.3 * 8 * (30 / 10);
    expect(run(workflow(setupGo), goFiles, telemetry).findings[0]?.savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 6), usd: expect.closeTo(minutes * 0.008, 6) },
      basis: expect.stringContaining("measured p50 180.0s across 1 step(s) over 8 runs"),
    });
    expect(run(workflow(setupGo), goFiles, live([], 1)).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
    expect(run(workflow(setupGo), goFiles, live([
      { jobName: "test", stepName: "Run go test ./...", sampleCount: 1, p50Ms: 180_000, p95Ms: 180_000 },
    ], 10, 1)).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
    const twoExecuted = 3 * 0.3 * 2 * (30 / 10);
    expect(run(workflow(setupGo), goFiles, live([
      { jobName: "test", stepName: "Run go test ./...", sampleCount: 2, p50Ms: 180_000, p95Ms: 200_000 },
    ], 10, 2)).findings[0]?.savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(twoExecuted, 6), usd: expect.closeTo(twoExecuted * 0.008, 6) },
      basis: expect.stringContaining("over 2 runs"),
    });
    expect(run(workflow(setupGo)).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
  });
});
