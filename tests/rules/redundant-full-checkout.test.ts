import { describe, expect, it } from "vitest";
import { redundantFullCheckout as rule } from "../../src/rules/redundant-full-checkout.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type StepMetrics, type TelemetryContext,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const ci = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };

function live(steps: StepMetrics[], runCount = 20, observedSpanDays = 14): TelemetryContext {
  return {
    kind: "live",
    repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    workflowProfile: {
      workflowId: 1, path: ci, runCount, observedSpanDays, queueMs: 0, executionMs: 300_000, steps,
      supersededWaste: { minutes: 0, usd: 0 },
    },
  };
}

function run(raw: string, telemetry = offline, path = ci) {
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles: new Set(), telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles: new Set(), telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

const fullCheckout = "      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n";

function workflow({ checkout = fullCheckout, steps = "      - run: npm test\n", name = "CI", on = "push", job = "build" } = {}) {
  return `name: ${name}
on: ${on}
jobs:
  ${job}:
    runs-on: ubuntu-latest
    steps:
${checkout}${steps}`;
}

describe("redundant-full-checkout", () => {
  it("drops fetch-depth: 0 as an advisory finding and is idempotent", () => {
    const raw = workflow();
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "redundant-full-checkout", tier: "advisory", path: ci,
      message: 'Shallow-clone actions/checkout in job "build" unless a step needs older commits or tags',
      ops: [{ kind: "delete-step-with-entry", anchor: { jobId: "build", stepIndex: 0 }, key: "fetch-depth" }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(result.skippedOps).toEqual([]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -5,6 +5,4 @@
     runs-on: ubuntu-latest
     steps:
       - uses: actions/checkout@v4
-        with:
-          fetch-depth: 0
       - run: npm test
`);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("drops a quoted '0' and keeps the other checkout inputs", () => {
    const checkout = "      - name: Checkout\n        uses: actions/checkout@v4\n        with:\n"
      + "          fetch-depth: '0' # all history\n          submodules: true\n";
    const { result, diff, again, replay } = run(workflow({ checkout }));
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -7,6 +7,5 @@
       - name: Checkout
         uses: actions/checkout@v4
         with:
-          fetch-depth: '0' # all history
           submodules: true
       - run: npm test
`);
    expect(parseWorkflow(ci, result.raw).jobs[0]?.steps[0]?.with).toEqual({ submodules: true });
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("flags every full checkout in jobs that do not read history", () => {
    const raw = `on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - run: npm run lint
  history:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: git log --oneline -5
`;
    const { findings, result, again } = run(raw);
    expect(findings.map(finding => finding.ops)).toEqual([
      [{ kind: "delete-step-with-entry", anchor: { jobId: "lint", stepIndex: 0 }, key: "fetch-depth" }],
    ]);
    expect(result.raw).toContain("      - uses: actions/checkout@v4\n      - run: npm run lint\n");
    expect(result.raw).toContain("          fetch-depth: 0\n      - run: git log --oneline -5\n");
    expect(again).toEqual([]);
  });

  it.each([
    ["a shallow fetch-depth", { checkout: "      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 1\n" }],
    ["a deeper fetch-depth", { checkout: "      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 50\n" }],
    ["no fetch-depth", { checkout: "      - uses: actions/checkout@v4\n" }],
    ["another action", { checkout: "      - uses: actions/checkout-fork@v4\n        with:\n          fetch-depth: 0\n" }],
  ])("ignores %s", (_, options) => {
    expect(run(workflow(options)).findings).toEqual([]);
  });

  it.each([
    ["a release workflow file", ".github/workflows/release.yml", {}],
    ["an underscore-joined workflow file", ".github/workflows/deploy_site.yml", {}],
    ["a publish workflow name", ".github/workflows/ci.yml", { name: "Publish package" }],
    ["a release job id", ".github/workflows/ci.yml", { job: "release" }],
    ["a changelog job id", ".github/workflows/ci.yml", { job: "changelog" }],
    ["a tag job id", ".github/workflows/ci.yml", { job: "tag_main" }],
    ["a release trigger", ".github/workflows/ci.yml", { on: "\n  release:\n    types: [published]" }],
  ])("skips %s", (_, file, options) => {
    expect(run(workflow(options), offline, parseWorkflowPath(file)).findings).toEqual([]);
  });

  it("skips a job whose display name mentions publishing", () => {
    const raw = workflow({ job: "npm" }).replace("  npm:\n", "  npm:\n    name: Publish to npm\n");
    expect(run(raw).findings).toEqual([]);
  });

  it("matches release words only as whole words", () => {
    expect(run(workflow({ name: "Prerelease checks", job: "tagged_tests" })).findings).toHaveLength(1);
  });

  it.each([
    "changesets/action@v1",
    "softprops/action-gh-release@v2",
    "cycjimmy/semantic-release-action@v4",
    "google-github-actions/release-please-action@v4",
    "SonarSource/sonarqube-scan-action@v5",
    "codecov/codecov-action@v5",
  ])("skips jobs that use %s", uses => {
    expect(run(workflow({ steps: `      - uses: ${uses}\n` })).findings).toEqual([]);
  });

  it.each([
    "git describe --tags --always",
    "git --no-pager log --format=%H -1",
    "git diff --name-only origin/main...HEAD",
    "git rev-list --count HEAD",
    "git merge-base HEAD origin/main",
    "git tag --list 'v*'",
    "npx semantic-release",
    "npx --no-install semantic-release",
    "pnpm changeset version",
    "pnpm exec changeset publish",
    "yarn run release-it",
    "npx release-it --ci",
    'VERSION="$(git describe --tags)"',
    'echo "tag=$(git describe --tags)" >> "$GITHUB_OUTPUT"',
    "if git describe --tags --exact-match; then echo tagged; fi",
    "(git log --oneline -5)",
    "echo $((1 << 2))\n          git describe --tags",
  ])("skips jobs that run `%s`", command => {
    expect(run(workflow({ steps: `      - run: |\n          npm ci\n          ${command}\n` })).findings).toEqual([]);
  });

  it("ignores history commands that are commented out", () => {
    expect(run(workflow({ steps: "      - run: |\n          # git describe --tags\n          npm test\n" })).findings)
      .toHaveLength(1);
  });

  it("estimates live savings from the checkout step's measured p50", () => {
    const checkout = "      - name: Checkout\n        uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n";
    const steps: StepMetrics[] = [
      { jobName: "build", stepName: "Checkout", sampleCount: 20, p50Ms: 24_000, p95Ms: 30_000 },
      { jobName: "build", stepName: "Run npm test", sampleCount: 20, p50Ms: 90_000, p95Ms: 120_000 },
    ];
    const savings = run(workflow({ checkout }), live(steps)).findings[0]?.savings;
    // 20 runs over 14 days extrapolate to 20 * 30 / 14 runs per month.
    const minutes = (24_000 / 60_000) * 0.5 * (20 * 30 / 14);
    expect(savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 10), usd: expect.closeTo(minutes * 0.008, 10) },
      basis: "assumes a shallow clone shortens a full-history checkout by 50%; measured p50 24.0s across 1 step(s) over 20 runs",
    });
  });

  it("matches an unnamed checkout by its telemetry name and prices the job's runner", () => {
    const raw = workflow().replace("ubuntu-latest", "macos-14");
    const steps: StepMetrics[] = [
      { jobName: "build", stepName: "Run actions/checkout@v4", sampleCount: 9, p50Ms: 60_000, p95Ms: 60_000 },
    ];
    const minutes = 1 * 0.5 * (10 * 30 / 7);
    expect(run(raw, live(steps, 10, 7)).findings[0]?.savings).toMatchObject({
      kind: "estimated", monthly: { minutes: expect.closeTo(minutes, 10), usd: expect.closeTo(minutes * 0.08, 10) },
    });
  });

  it("stays unmeasured offline, without a matching step, or with fewer than two runs", () => {
    const step: StepMetrics = {
      jobName: "build", stepName: "Run actions/checkout@v4", sampleCount: 1, p50Ms: 24_000, p95Ms: 24_000,
    };
    const unmeasured = { kind: "offline-unmeasured" };
    expect(run(workflow()).findings[0]?.savings).toEqual(unmeasured);
    expect(run(workflow(), live([step], 1)).findings[0]?.savings).toEqual(unmeasured);
    expect(run(workflow(), live([{ ...step, stepName: "Checkout" }])).findings[0]?.savings).toEqual(unmeasured);
  });
});
