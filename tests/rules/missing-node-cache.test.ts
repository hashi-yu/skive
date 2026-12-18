import { describe, expect, it } from "vitest";
import { missingNodeCache as rule } from "../../src/rules/missing-node-cache.js";
import { estimateStepCacheSavings } from "../../src/rules/types.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type StepMetrics, type TelemetryContext,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };

function live(steps: StepMetrics[], runCount = 20, observedSpanDays = 14): TelemetryContext {
  return {
    kind: "live",
    repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    workflowProfile: {
      workflowId: 1, path, runCount, observedSpanDays, queueMs: 0, executionMs: 300_000, steps,
      supersededWaste: { minutes: 0, usd: 0 },
    },
  };
}

function run(raw: string, files: readonly string[], telemetry = offline) {
  const repoFiles = new Set(files);
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles, telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles, telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

function workflow(steps: string, setup = "      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n") {
  return `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
${setup}${steps}`;
}

const pnpmSetup = "      - uses: pnpm/action-setup@v4\n";

describe("missing-node-cache", () => {
  it("enables the npm cache for a root package-lock.json and is idempotent", () => {
    const raw = workflow("      - run: npm ci\n      - run: npm test\n");
    const { findings, result, diff, again, replay } = run(raw, ["package.json", "package-lock.json"]);
    expect(findings).toEqual([{
      ruleId: "missing-node-cache", tier: "safe", path,
      message: 'Enable setup-node\'s built-in npm cache in job "build"',
      ops: [{ kind: "set-step-with-entry", anchor: { jobId: "build", stepIndex: 1 }, key: "cache", value: "npm" }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -8,5 +8,6 @@
       - uses: actions/setup-node@v4
         with:
           node-version: 20
+          cache: npm
       - run: npm ci
       - run: npm test
`);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps[1]?.with).toEqual({ "node-version": 20, cache: "npm" });
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it.each([
    ["yarn.lock", "yarn"],
    ["npm-shrinkwrap.json", "npm"],
  ])("detects %s as %s", (lockfile, manager) => {
    const { result } = run(workflow("      - run: yarn\n"), [lockfile]);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps[1]?.with?.["cache"]).toBe(manager);
  });

  it("requires pnpm on PATH before setup-node", () => {
    const files = ["pnpm-lock.yaml"];
    expect(run(workflow("      - run: pnpm install\n"), files).findings).toEqual([]);
    expect(run(workflow("", "      - uses: actions/setup-node@v4\n" + pnpmSetup), files).findings).toEqual([]);
    const corepack = workflow("      - run: pnpm install\n", "      - run: corepack enable\n      - uses: actions/setup-node@v4\n");
    expect(run(corepack, files).findings[0]?.ops).toEqual([
      { kind: "set-step-with-entry", anchor: { jobId: "build", stepIndex: 2 }, key: "cache", value: "pnpm" },
    ]);
    const { result } = run(workflow("      - run: pnpm install\n", pnpmSetup + "      - uses: actions/setup-node@v4\n"), files);
    expect(result.raw).toContain("      - uses: actions/setup-node@v4\n        with:\n          cache: pnpm\n");
  });

  it("points cache-dependency-path at a lockfile under the working directory", () => {
    const raw = "defaults:\n  run:\n    working-directory: ./web/\n" + workflow("      - run: npm ci\n");
    expect(run(raw, ["package-lock.json"]).findings).toEqual([]);
    const { findings, result, again } = run(raw, ["web/package-lock.json"]);
    expect(findings[0]?.ops).toEqual([
      { kind: "set-step-with-entry", anchor: { jobId: "build", stepIndex: 1 }, key: "cache", value: "npm" },
      {
        kind: "set-step-with-entry", anchor: { jobId: "build", stepIndex: 1 },
        key: "cache-dependency-path", value: "web/package-lock.json",
      },
    ]);
    expect(result.raw).toContain("          cache: npm\n          cache-dependency-path: web/package-lock.json\n");
    expect(again).toEqual([]);
  });

  it("reads the manager from an explicit cache-dependency-path", () => {
    const setup = "      - uses: actions/setup-node@v4\n        with:\n          cache-dependency-path: app/yarn.lock\n";
    const { findings } = run(workflow("      - run: yarn install\n", setup), ["yarn.lock", "package-lock.json", "app/yarn.lock"]);
    expect(findings[0]?.ops).toEqual([
      { kind: "set-step-with-entry", anchor: { jobId: "build", stepIndex: 1 }, key: "cache", value: "yarn" },
    ]);
    const glob = setup.replace("app/yarn.lock", "'**/yarn.lock'");
    expect(run(workflow("", glob), ["app/yarn.lock"]).findings).toEqual([]);
  });

  it("disambiguates several lockfiles by the commands the job runs", () => {
    const files = ["yarn.lock", "package-lock.json"];
    expect(run(workflow("      - run: yarn install --frozen-lockfile\n"), files).findings[0]?.ops[0])
      .toMatchObject({ value: "yarn" });
    expect(run(workflow("      - run: npm ci\n      - run: yarn test\n"), files).findings).toEqual([]);
    expect(run(workflow("      - run: make\n"), files).findings).toEqual([]);
    expect(run(workflow("      - run: pnpm install\n", pnpmSetup + "      - uses: actions/setup-node@v4\n"),
      ["pnpm-lock.yaml", "package-lock.json"]).findings[0]?.ops[0]).toMatchObject({ value: "pnpm" });
  });

  it.each([
    ["cache is already set", "          cache: npm\n"],
    ["cache is explicitly empty", "          cache: ''\n"],
    ["cache is explicitly false", "          cache: false\n"],
    ["package-manager-cache is set", "          package-manager-cache: false\n"],
  ])("skips when %s", (_, input) => {
    const setup = `      - uses: actions/setup-node@v4\n        with:\n${input}`;
    expect(run(workflow("      - run: npm ci\n", setup), ["package-lock.json"]).findings).toEqual([]);
  });

  it("skips without a lockfile and ignores other actions", () => {
    expect(run(workflow("      - run: npm install\n"), ["package.json"]).findings).toEqual([]);
    expect(run(workflow("      - run: npm ci\n", "      - uses: actions/setup-node-fork@v4\n"), ["package-lock.json"])
      .findings).toEqual([]);
  });

  it("skips jobs that never install after setup-node", () => {
    const files = ["package-lock.json"];
    expect(run(workflow("      - run: node scripts/check.js\n"), files).findings).toEqual([]);
    expect(run(workflow("", "      - run: npm ci\n      - uses: actions/setup-node@v4\n"), files).findings).toEqual([]);
  });

  it("requires corepack or a committed release for Yarn 2+ projects", () => {
    const raw = workflow("      - run: corepack enable\n      - run: yarn install --immutable\n");
    expect(run(raw, ["yarn.lock", ".yarnrc.yml"]).findings).toEqual([]);
    expect(run(raw, ["yarn.lock", ".yarnrc.yml", ".yarn/releases/yarn-3.6.4.cjs"]).findings[0]?.ops[0])
      .toMatchObject({ value: "yarn" });
    const enabled = workflow("      - run: yarn install --immutable\n",
      "      - run: corepack enable\n      - uses: actions/setup-node@v4\n");
    expect(run(enabled, ["yarn.lock", ".yarnrc.yml"]).findings[0]?.ops[0]).toMatchObject({ value: "yarn" });
  });

  it("estimates live savings from the job's install steps only", () => {
    const raw = workflow("      - name: Install\n        run: npm ci\n      - run: npm test\n");
    const telemetry = live([
      { jobName: "build", stepName: "Install", sampleCount: 20, p50Ms: 90_000, p95Ms: 120_000 },
      { jobName: "build", stepName: "Run npm test", sampleCount: 20, p50Ms: 300_000, p95Ms: 320_000 },
      { jobName: "lint", stepName: "Install", sampleCount: 20, p50Ms: 60_000, p95Ms: 70_000 },
    ]);
    const minutes = 1.5 * 0.3 * 20 * (30 / 14);
    expect(run(raw, ["package-lock.json"], telemetry).findings[0]?.savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 6), usd: expect.closeTo(minutes * 0.008, 6) },
      basis: "assumes a warm npm cache shortens dependency installs by 30%; measured p50 90.0s across 1 step(s) over 20 runs",
    });
    expect(run(raw, ["package-lock.json"]).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
  });
});

describe("estimateStepCacheSavings", () => {
  const steps: StepMetrics[] = [
    { jobName: "test (ubuntu-latest, 20)", stepName: "Install", sampleCount: 10, p50Ms: 60_000, p95Ms: 60_000 },
    { jobName: "test (ubuntu-latest, 22)", stepName: "Install", sampleCount: 10, p50Ms: 120_000, p95Ms: 120_000 },
    { jobName: "tests", stepName: "Install", sampleCount: 10, p50Ms: 600_000, p95Ms: 600_000 },
  ];

  it("sums matrix legs and clamps the observed span to at least seven days", () => {
    const estimate = estimateStepCacheSavings(live(steps, 10, 2), "test", /^Install$/, 0.5, "basis", "macos");
    const minutes = 3 * 0.5 * 10 * (30 / 7);
    expect(estimate).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 6), usd: expect.closeTo(minutes * 0.08, 6) },
      basis: "basis; measured p50 180.0s across 2 step(s) over 10 runs",
    });
  });

  it("never invents numbers without enough measured data", () => {
    expect(estimateStepCacheSavings(offline, "test", /Install/, 0.5, "basis")).toEqual({ kind: "offline-unmeasured" });
    expect(estimateStepCacheSavings(live(steps, 1), "test", /Install/, 0.5, "basis")).toEqual({ kind: "offline-unmeasured" });
    expect(estimateStepCacheSavings(live(steps), "build", /Install/, 0.5, "basis")).toEqual({ kind: "offline-unmeasured" });
    expect(estimateStepCacheSavings(live(steps), "test", /Cache/, 0.5, "basis")).toEqual({ kind: "offline-unmeasured" });
  });
});

it("prices each matrix leg by its measured OS and falls back for older samples", () => {
  const step = { stepName: "Install", jobName: "build (macos)", sampleCount: 10, p50Ms: 60_000, p95Ms: 90_000 };
  const telemetry = live([
    { ...step, runnerOs: "macos" },
    { ...step, runnerOs: "linux", jobName: "build (linux)", p50Ms: 120_000 },
    { ...step, jobName: "build (windows)" },
  ], 10, 30);
  const rates = DEFAULT_RUNNER_PRICING;
  const usd = 5 * (rates.macos.usdPerMinute + 2 * rates.linux.usdPerMinute + rates.windows.usdPerMinute);
  expect(estimateStepCacheSavings(telemetry, "build", /^Install$/, 0.5, "cache", "windows"))
    .toMatchObject({ monthly: { minutes: 20, usd: expect.closeTo(usd, 8) } });
});
