import { describe, expect, it } from "vitest";
import { missingTimeoutMinutes as rule } from "../../src/rules/missing-timeout-minutes.js";
import { DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type TelemetryContext } from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };
const riskGuard = { kind: "risk-guard", reason: "Caps runaway jobs that otherwise default to 360 billable minutes" };

function live(executionMs: number): TelemetryContext {
  return {
    kind: "live",
    repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    workflowProfile: {
      workflowId: 1, path, runCount: 10, observedSpanDays: 7, queueMs: 0, executionMs, steps: [],
      supersededWaste: { minutes: 0, usd: 0 },
    },
  };
}

function run(raw: string, telemetry = offline) {
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles: new Set(), telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles: new Set(), telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

const raw = `name: CI
on: push
jobs:
  lint:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: npm run lint
  test:
    runs-on: ubuntu-latest # runner
    steps:
      - run: npm test

  release:
    uses: ./.github/workflows/release.yml
    secrets: inherit
`;

describe("missing-timeout-minutes", () => {
  it("adds a 30-minute cap to jobs without one and is idempotent", () => {
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "missing-timeout-minutes", tier: "safe", path,
      message: 'Job "test" has no timeout-minutes, so a hung run bills up to 360 minutes',
      ops: [{ kind: "set-job-field", jobId: "test", key: "timeout-minutes", value: 30 }],
      savings: riskGuard,
    }]);
    expect(result.skippedOps).toEqual([]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -10,6 +10,7 @@
     runs-on: ubuntu-latest # runner
     steps:
       - run: npm test
+    timeout-minutes: 30
 
   release:
     uses: ./.github/workflows/release.yml
`);
    expect(parseWorkflow(path, result.raw).jobs.map(job => job.timeoutMinutes)).toEqual([5, 30, undefined]);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("skips reusable workflow callers and expression timeouts", () => {
    const callers = "on: push\njobs:\n  call:\n    uses: acme/shared/.github/workflows/ci.yml@v1\n";
    expect(run(callers).findings).toEqual([]);
    const expression = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: ${{ inputs.timeout }}\n";
    expect(run(expression).findings).toEqual([]);
  });

  it.each([
    [5 * 60_000, 30],
    [10 * 60_000, 30],
    [12 * 60_000, 40],
    [20 * 60_000, 60],
    [45 * 60_000, 135],
    [90 * 60_000, 180],
  ])("sizes the cap from %ims of live execution to %i minutes", (executionMs, minutes) => {
    const [finding] = run(raw, live(executionMs)).findings;
    expect(finding?.ops).toEqual([{ kind: "set-job-field", jobId: "test", key: "timeout-minutes", value: minutes }]);
    expect(finding?.savings).toEqual(riskGuard);
  });

  it("keeps the 30-minute default when live telemetry has no workflow profile", () => {
    const telemetry: TelemetryContext = {
      kind: "live", repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    };
    expect(run(raw, telemetry).findings[0]?.ops).toEqual(run(raw).findings[0]?.ops);
  });
});

it("requires 50% headroom for the capped timeout", () => {
  expect(run(raw, live(120 * 60_000)).findings[0]?.ops[0]).toMatchObject({ value: 180 });
  for (const ms of [120 * 60_000 + 1, 180 * 60_000, 200 * 60_000]) {
    expect(run(raw, live(ms)).findings).toEqual([]);
  }
});
