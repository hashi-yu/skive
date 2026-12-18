import { describe, expect, it } from "vitest";
import { npmInstallToCi as rule } from "../../src/rules/npm-install-to-ci.js";
import { hasFileInDir, hasMatchingFileInDir, normalizeRepoDir } from "../../src/rules/types.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type StepMetrics, type TelemetryContext,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };
const rootFiles = ["package.json", "package-lock.json"];

function live(steps: StepMetrics[]): TelemetryContext {
  return {
    kind: "live",
    repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    workflowProfile: {
      workflowId: 1, path, runCount: 20, observedSpanDays: 14, queueMs: 0, executionMs: 300_000, steps,
      supersededWaste: { minutes: 0, usd: 0 },
    },
  };
}

function run(raw: string, files: readonly string[] = rootFiles, telemetry = offline) {
  const repoFiles = new Set(files);
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles, telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles, telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

function workflow(steps: string, defaults = "") {
  return `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest${defaults}
    steps:
      - uses: actions/checkout@v4
${steps}`;
}

describe("npm-install-to-ci", () => {
  it("replaces a bare npm install and is idempotent", () => {
    const raw = workflow(`      # install
      - name: Install
        run: |
          npm install
          npm test
`);
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "npm-install-to-ci", tier: "safe", path,
      message: 'Use `npm ci` instead of `npm install` in job "build" step 2',
      ops: [{ kind: "replace-step-run", anchor: { jobId: "build", stepIndex: 1 }, find: "npm install", replace: "npm ci" }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(result.skippedOps).toEqual([]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -8,5 +8,5 @@
       # install
       - name: Install
         run: |
-          npm install
+          npm ci
           npm test
`);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps[1]?.run).toBe("npm ci\nnpm test\n");
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it.each([
    "npm install && npm test",
    "npm install || exit 1",
    "npm install; npm test",
    "npm install | tee install.log",
    "npm install # YAML comment",
    "|\n          npm install # shell comment\n          npm test",
    "CI=true npm install",
  ])("accepts bare install in %j", command => {
    const { findings, result } = run(workflow(`      - run: ${command}\n`));
    expect(findings).toHaveLength(1);
    expect(result.raw).toBe(workflow(`      - run: ${command.replace("npm install", "npm ci")}\n`));
  });

  it.each([
    ["package arguments", "npm install express"],
    ["global installs", "npm install -g npm@10"],
    ["--global", "npm install --global yarn"],
    ["--no-save", "npm install --no-save left-pad"],
    ["--save-dev", "npm install --save-dev vitest"],
    ["-D", "npm install -D vitest"],
    ["-S", "npm install -S react"],
    ["--package-lock-only", "npm install --package-lock-only"],
    ["npm ci", "npm ci"],
    ["comment lines", "|\n          # npm install\n          npm test"],
    ["pnpm install", "pnpm install"],
    ["npm install-test", "npm install-test"],
    ["quoted text", "echo \"npm install\""],
    ["a bare install next to a global one", "|\n          npm install\n          npm install -g serve"],
    ["a bare install next to pnpm install", "|\n          npm install\n          pnpm install"],
    ["a cd before the install", "cd web && npm install"],
    ["a cd between installs", "npm install && (cd docs && npm install)"],
    ["a pushd anywhere in the script", "|\n          npm install\n          pushd e2e"],
  ])("skips %s", (_, command) => {
    expect(run(workflow(`      - run: ${command}\n`)).findings).toEqual([]);
  });

  it("requires both package.json and package-lock.json", () => {
    const raw = workflow("      - run: npm install\n");
    expect(run(raw, ["package.json"]).findings).toEqual([]);
    expect(run(raw, ["package-lock.json"]).findings).toEqual([]);
    expect(run(raw, ["package.json", "yarn.lock"]).findings).toEqual([]);
  });

  it("checks the step working-directory before the job default", () => {
    const step = "      - run: npm install\n        working-directory: ./web/\n";
    expect(run(workflow(step), rootFiles).findings).toEqual([]);
    expect(run(workflow(step), ["web/package.json"]).findings).toEqual([]);
    const { findings, result } = run(workflow(step), ["web/package.json", "web/package-lock.json"]);
    expect(findings).toHaveLength(1);
    expect(result.raw).toContain("      - run: npm ci\n        working-directory: ./web/\n");
  });

  it("checks the job and workflow defaults.run.working-directory", () => {
    const job = workflow("      - run: npm install\n", "\n    defaults:\n      run:\n        working-directory: app");
    expect(run(job, rootFiles).findings).toEqual([]);
    expect(run(job, ["app/package.json", "app/package-lock.json"]).findings).toHaveLength(1);
    const top = "defaults:\n  run:\n    working-directory: app\n" + workflow("      - run: npm install\n");
    expect(run(top, rootFiles).findings).toEqual([]);
    expect(run(top, ["app/package.json", "app/package-lock.json"]).findings).toHaveLength(1);
  });

  it("skips jobs that restore node_modules from actions/cache", () => {
    const raw = workflow(`      - uses: actions/cache@v4
        with:
          path: node_modules
          key: deps
      - run: npm install
`);
    expect(run(raw).findings).toEqual([]);
  });

  it("estimates live savings from the measured install step", () => {
    const raw = workflow("      - run: npm install\n");
    const telemetry = live([
      { jobName: "build", stepName: "Run npm install", sampleCount: 20, p50Ms: 120_000, p95Ms: 150_000 },
      { jobName: "build", stepName: "Run npm test", sampleCount: 20, p50Ms: 600_000, p95Ms: 700_000 },
    ]);
    const [finding] = run(raw, rootFiles, telemetry).findings;
    const minutes = 2 * 0.2 * 20 * (30 / 14);
    expect(finding?.savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 6), usd: expect.closeTo(minutes * 0.008, 6) },
      basis: expect.stringContaining("measured p50 120.0s across 1 step(s) over 20 runs"),
    });
    expect(run(raw, rootFiles, live([])).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
    expect(run(raw, rootFiles, offline).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
  });
});

describe("repository file helpers", () => {
  it.each([
    [undefined, ""], [".", ""], ["./", ""], ["app", "app"], ["app/", "app"], ["./app/", "app"],
    ["./packages/./web//", "packages/web"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeRepoDir(input)).toBe(expected);
  });

  it("matches files only directly inside the directory", () => {
    const files = new Set(["package.json", "app/requirements-dev.txt", "app/nested/requirements.txt"]);
    expect(hasFileInDir(files, "./", "package.json")).toBe(true);
    expect(hasFileInDir(files, "app", "package.json")).toBe(false);
    expect(hasMatchingFileInDir(files, "./app/", /^requirements.*\.txt$/)).toBe(true);
    expect(hasMatchingFileInDir(files, undefined, /^requirements.*\.txt$/)).toBe(false);
  });
});

it.each([
  "cat <<'END'\nnpm install\nEND",
  "cat <<-\"END\"\n\tnpm install\n\tEND",
  "echo ok # npm install",
  "echo npm install",
  "echo 'text; npm install && more'",
  'echo "text; npm install && more"',
  "npm install # npm install",
  "npm ins\\\ntall\necho npm install",
  "npm install\ncat <<END\nnpm install\nEND",
  "echo 'text\nnpm install\nmore'",
])("leaves non-command install text unchanged in %j", script => {
  const source = workflow("      - run: " + JSON.stringify(script) + "\n");
  expect(run(source).findings).toEqual([]);
});
