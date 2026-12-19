import { describe, expect, it } from "vitest";
import { missingPythonCache as rule } from "../../src/rules/missing-python-cache.js";
import {
  DEFAULT_RUNNER_PRICING, parseRepoSlug, parseWorkflowPath, type StepMetrics, type TelemetryContext,
} from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };

function live(steps: StepMetrics[]): TelemetryContext {
  return {
    kind: "live",
    repoProfile: { repo: parseRepoSlug("acme/app"), pricing: DEFAULT_RUNNER_PRICING, workflows: [] },
    workflowProfile: {
      workflowId: 1, path, runCount: 14, observedSpanDays: 7, queueMs: 0, executionMs: 300_000, steps,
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

function workflow(setup: string, steps = "      - run: pip install -r requirements.txt\n") {
  return `name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
${setup}${steps}`;
}

const setupPython = "      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.12' # pinned\n";
const setupUv = "      - uses: astral-sh/setup-uv@v5\n";

describe("missing-python-cache", () => {
  it("enables the pip cache for requirements.txt and is idempotent", () => {
    const raw = workflow(setupPython);
    const { findings, result, diff, again, replay } = run(raw, ["requirements.txt"]);
    expect(findings).toEqual([{
      ruleId: "missing-python-cache", tier: "safe", path,
      message: 'Enable actions/setup-python\'s built-in dependency cache in job "test"',
      ops: [{ kind: "set-step-with-entry", anchor: { jobId: "test", stepIndex: 1 }, key: "cache", value: "pip" }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -8,4 +8,5 @@
       - uses: actions/setup-python@v5
         with:
           python-version: '3.12' # pinned
+          cache: pip
       - run: pip install -r requirements.txt
`);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps[1]?.with).toEqual({ "python-version": "3.12", cache: "pip" });
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it.each([
    [["pyproject.toml"], "pip", "      - run: pip install -e .\n"],
    [["pyproject.toml"], "pip", "      - run: python -m pip install -e .\n"],
    [["requirements-dev.txt", "pyproject.toml"], "pip", "      - run: pip3 install -r requirements-dev.txt\n"],
    [["Pipfile", "Pipfile.lock"], "pipenv", "      - run: pipenv install --dev\n"],
  ])("detects %j as %s", (files, manager, steps) => {
    expect(run(workflow(setupPython, steps), files).findings[0]?.ops[0]).toMatchObject({ key: "cache", value: manager });
  });

  it("skips setup-python when no later step installs with the matched manager", () => {
    const uvWorkflow = workflow(setupPython, "      - uses: astral-sh/setup-uv@v7\n      - run: uv sync --locked\n");
    expect(run(uvWorkflow, ["pyproject.toml", "uv.lock"]).findings).toEqual([]);
    expect(run(workflow(setupPython, "      - run: uv pip install -r requirements.txt\n"), ["requirements.txt"]).findings).toEqual([]);
    expect(run(workflow(setupPython, "      - run: pytest\n"), ["pyproject.toml"]).findings).toEqual([]);
    expect(run(workflow(setupPython, "      - run: pytest\n"), ["Pipfile", "Pipfile.lock"]).findings).toEqual([]);
  });

  it("skips pip when setup-python's default globs would match nothing", () => {
    expect(run(workflow(setupPython), ["requirements-dev.txt"]).findings).toEqual([]);
    const explicit = setupPython + "          cache-dependency-path: requirements-dev.txt\n";
    expect(run(workflow(explicit), ["requirements-dev.txt"]).findings[0]?.ops[0]).toMatchObject({ value: "pip" });
  });

  it("requires poetry on PATH before setup-python", () => {
    const files = ["pyproject.toml", "poetry.lock"];
    expect(run(workflow(setupPython, "      - run: poetry install\n"), files).findings).toEqual([]);
    const pipx = workflow("      - run: pipx install poetry\n" + setupPython, "      - run: poetry install\n");
    expect(run(pipx, files).findings[0]?.ops[0]).toMatchObject({ key: "cache", value: "poetry" });
    const action = workflow("      - uses: snok/install-poetry@v1\n" + setupPython, "      - run: poetry install\n");
    expect(run(action, files).findings[0]?.ops[0]).toMatchObject({ value: "poetry" });
    const sync = workflow("      - run: pipx install poetry\n" + setupPython, "      - run: poetry sync\n");
    expect(run(sync, files).findings[0]?.ops[0]).toMatchObject({ value: "poetry" });
    expect(run(workflow("      - uses: snok/install-poetry@v1\n" + setupPython, "      - run: pytest\n"), files).findings).toEqual([]);
  });

  it("looks for project files in the working directory", () => {
    const raw = "defaults:\n  run:\n    working-directory: api\n" + workflow(setupPython);
    expect(run(raw, ["pyproject.toml"]).findings).toEqual([]);
    expect(run(raw, ["api/pyproject.toml"]).findings).toHaveLength(1);
  });

  it.each([
    ["cache is set", setupPython + "          cache: pipenv\n"],
    ["cache is explicitly empty", setupPython + "          cache: ''\n"],
    ["cache-dependency-path is a glob", setupPython + "          cache-dependency-path: '**/requirements*.txt'\n"],
  ])("skips setup-python when %s", (_, setup) => {
    expect(run(workflow(setup), ["requirements.txt"]).findings).toEqual([]);
  });

  it("skips setup-python without Python project files", () => {
    expect(run(workflow(setupPython), ["setup.py", "docs/requirements.txt"]).findings).toEqual([]);
  });

  it("enables the setup-uv cache and is idempotent", () => {
    const raw = workflow(setupUv, "      - run: uv sync --locked\n");
    const { findings, diff, again, replay, result } = run(raw, ["pyproject.toml", "uv.lock"]);
    expect(findings[0]?.ops).toEqual([
      { kind: "set-step-with-entry", anchor: { jobId: "test", stepIndex: 1 }, key: "enable-cache", value: true },
    ]);
    expect(findings[0]?.message).toBe('Enable astral-sh/setup-uv\'s built-in dependency cache in job "test"');
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -6,4 +6,6 @@
     steps:
       - uses: actions/checkout@v4
       - uses: astral-sh/setup-uv@v5
+        with:
+          enable-cache: true
       - run: uv sync --locked
`);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it.each([["uv.lock"], ["requirements-ci.txt"]])("detects setup-uv projects from %s", file => {
    expect(run(workflow(setupUv, "      - run: uv pip install -r requirements-ci.txt\n"), [file]).findings).toHaveLength(1);
  });

  it("skips setup-uv when no later step runs uv", () => {
    expect(run(workflow(setupUv, "      - run: make lint\n"), ["uv.lock"]).findings).toEqual([]);
    expect(run(workflow("      - run: uv sync\n" + setupUv, ""), ["uv.lock"]).findings).toEqual([]);
  });

  it.each([
    ["explicitly false", "false"],
    ["explicitly true", "true"],
    ["auto", "auto"],
  ])("skips setup-uv when enable-cache is %s", (_, value) => {
    const setup = `      - uses: astral-sh/setup-uv@v5\n        with:\n          enable-cache: ${value}\n`;
    expect(run(workflow(setup), ["uv.lock"]).findings).toEqual([]);
  });

  it.each(["v1", "v5", "v5.4.0"])(
    "detects setup-uv@%s, which does not cache by default",
    ref => {
      const raw = workflow(`      - uses: astral-sh/setup-uv@${ref}\n`, "      - run: uv sync\n");
      expect(run(raw, ["uv.lock"]).findings).toHaveLength(1);
    },
  );

  it.each(["v6", "v6.1.0", "v7", "V6", "0c5e2b8115b80b4c7c5ddf6ffdd634974642d182", "main"])(
    "skips setup-uv@%s, which caches by default or cannot be proven pre-v6",
    ref => {
      const raw = workflow(`      - uses: astral-sh/setup-uv@${ref}\n`, "      - run: uv sync\n");
      expect(run(raw, ["uv.lock"]).findings).toEqual([]);
    },
  );

  it("does not gate setup-python on the setup-uv version cutoff", () => {
    const raw = workflow("      - uses: actions/setup-python@v6\n");
    expect(run(raw, ["requirements.txt"]).findings[0]?.ops[0]).toMatchObject({ key: "cache", value: "pip" });
  });

  it("honors the setup-uv working-directory input", () => {
    const raw = workflow("      - uses: astral-sh/setup-uv@v5\n        with:\n          working-directory: ./svc\n",
      "      - run: uvx ruff check\n");
    expect(run(raw, ["uv.lock"]).findings).toEqual([]);
    expect(run(raw, ["svc/uv.lock"]).findings).toHaveLength(1);
  });

  it("estimates live savings from install steps only", () => {
    const raw = workflow(setupPython, "      - run: pip install -r requirements.txt\n      - run: pytest\n");
    const telemetry = live([
      { jobName: "test", stepName: "Run pip install -r requirements.txt", sampleCount: 14, p50Ms: 60_000, p95Ms: 80_000 },
      { jobName: "test", stepName: "Run pytest", sampleCount: 14, p50Ms: 600_000, p95Ms: 700_000 },
    ]);
    const minutes = 1 * 0.3 * 14 * (30 / 7);
    expect(run(raw, ["requirements.txt"], telemetry).findings[0]?.savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 6), usd: expect.closeTo(minutes * 0.008, 6) },
      basis: expect.stringContaining("measured p50 60.0s across 1 step(s) over 14 runs"),
    });
    expect(run(raw, ["requirements.txt"]).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
  });
});
