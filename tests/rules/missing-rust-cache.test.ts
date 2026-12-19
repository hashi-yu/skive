import { describe, expect, it } from "vitest";
import { missingRustCache as rule } from "../../src/rules/missing-rust-cache.js";
import { actionRepo } from "../../src/rules/types.js";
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
      workflowId: 1, path, runCount: 10, observedSpanDays: 30, queueMs: 0, executionMs: 900_000, steps,
      supersededWaste: { minutes: 0, usd: 0 },
    },
  };
}

function run(raw: string, telemetry = offline) {
  const repoFiles = new Set(["Cargo.toml", "Cargo.lock"]);
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles, telemetry });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  const again = rule.evaluate({ workflow: parseWorkflow(path, result.raw), repoFiles, telemetry });
  const replay = applyPatchOps(result.raw, again.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw), again, replay };
}

function workflow(steps: string, runsOn = "ubuntu-latest") {
  return `name: Rust
on: push
jobs:
  test:
    name: Test
    runs-on: ${runsOn}
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
${steps}`;
}

const cargo = `      # build
      - name: Build
        run: cargo build --locked
      - run: cargo test
`;

describe("missing-rust-cache", () => {
  it("inserts Swatinem/rust-cache before the first cargo step and is idempotent", () => {
    const raw = workflow(cargo);
    const { findings, result, diff, again, replay } = run(raw);
    expect(findings).toEqual([{
      ruleId: "missing-rust-cache", tier: "safe", path,
      message: 'Cache cargo builds with Swatinem/rust-cache in job "test"',
      ops: [{
        kind: "insert-step-before", anchor: { jobId: "test", stepIndex: 2 },
        step: { uses: "Swatinem/rust-cache@v2" },
      }],
      savings: { kind: "offline-unmeasured" },
    }]);
    expect(diff).toBe(`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -7,6 +7,7 @@
     steps:
       - uses: actions/checkout@v4
       - uses: dtolnay/rust-toolchain@stable
+      - uses: Swatinem/rust-cache@v2
       # build
       - name: Build
         run: cargo build --locked
`);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps.map(step => step.uses ?? step.run)).toEqual([
      "actions/checkout@v4", "dtolnay/rust-toolchain@stable", "Swatinem/rust-cache@v2", "cargo build --locked", "cargo test",
    ]);
    expect(again).toEqual([]);
    expect(replay.raw).toBe(result.raw);
  });

  it("ignores cargo mentioned only in comments", () => {
    const raw = workflow("      - run: |\n          # cargo test runs elsewhere\n          make docs\n      - run: cargo clippy --all-targets\n");
    expect(run(raw).findings[0]?.ops[0]).toMatchObject({ anchor: { jobId: "test", stepIndex: 3 } });
    expect(run(workflow("      - run: |\n          # cargo build\n          make\n")).findings).toEqual([]);
  });

  it.each([
    "cargo fmt --all --check",
    "cargo hawk check",
    "cargo spellcheck --code 1",
    "cargo audit",
    "cargo deny check",
    "cargo metadata --format-version 1",
    "cargo --version",
    "cargo --locked fmt --all --check",
    "cargo -- test",
  ])("skips non-compiling cargo command %j", script => {
    expect(run(workflow(`      - run: ${script}\n`)).findings).toEqual([]);
  });

  it.each([
    ["Swatinem/rust-cache", "      - uses: Swatinem/rust-cache@v2\n"],
    ["actions/cache", "      - uses: actions/cache@v4\n        with:\n          path: target\n          key: cargo\n"],
    ["actions/cache/restore", "      - uses: actions/cache/restore@v4\n"],
    ["sccache", "      - uses: mozilla-actions/sccache-action@v0.0.9\n"],
    ["cache-cargo-install-action", "      - uses: taiki-e/cache-cargo-install-action@v2\n"],
    ["setup-rust-toolchain's built-in cache", "      - uses: actions-rust-lang/setup-rust-toolchain@v1\n"],
  ])("skips jobs that already use %s", (_, step) => {
    expect(run(workflow(step + cargo)).findings).toEqual([]);
    expect(run(workflow(cargo + step)).findings).toEqual([]);
  });

  it("skips jobs without cargo and reusable workflow callers", () => {
    expect(run(workflow("      - run: make\n")).findings).toEqual([]);
    expect(run("on: push\njobs:\n  rust:\n    uses: acme/ci/.github/workflows/cargo.yml@v1\n").findings).toEqual([]);
  });

  it("estimates live savings from cargo steps priced by runner OS", () => {
    const telemetry = live([
      { jobName: "Test", stepName: "Build", sampleCount: 10, p50Ms: 240_000, p95Ms: 300_000 },
      { jobName: "Test", stepName: "Run cargo test", sampleCount: 10, p50Ms: 120_000, p95Ms: 130_000 },
      { jobName: "Test", stepName: "Run actions/checkout@v4", sampleCount: 10, p50Ms: 5_000, p95Ms: 6_000 },
    ]);
    const minutes = 6 * 0.4 * 10 * (30 / 30);
    expect(run(workflow(cargo, "windows-latest"), telemetry).findings[0]?.savings).toEqual({
      kind: "estimated",
      monthly: { minutes: expect.closeTo(minutes, 6), usd: expect.closeTo(minutes * 0.016, 6) },
      basis: "assumes a warm cargo cache shortens cargo steps by 40%; measured p50 360.0s across 2 step(s) over 10 runs",
    });
    expect(run(workflow(cargo)).findings[0]?.savings).toEqual({ kind: "offline-unmeasured" });
  });
});

describe("actionRepo", () => {
  it.each([
    ["Swatinem/rust-cache@v2", "swatinem/rust-cache"],
    ["actions/cache/restore@v4", "actions/cache"],
    ["actions/setup-node@0a44ba7841725637a19e28fa30b79a866c81b0a6", "actions/setup-node"],
    ["./.github/actions/setup", undefined],
    ["docker://alpine:3", undefined],
    [undefined, undefined],
  ])("reads %j as %j", (uses, expected) => {
    expect(actionRepo(uses)).toBe(expected);
  });
});

it.each([
  "echo cargo", "echo ok # cargo test", "echo 'a; cargo test'", 'echo "a | cargo test"',
  "cat <<END\ncargo build\nEND", "cat <<-'END'\n\tcargo test\n\tEND", "cargo-helper test",
])("ignores cargo outside command position in %j", script => {
  expect(run(workflow("      - run: " + JSON.stringify(script) + "\n")).findings).toEqual([]);
});

it.each([
  "echo ok; cargo test", "true && cargo build", "false || cargo test", "fmt | cargo run",
  "echo $(cargo test)", "echo `cargo test`", "FOO=bar cargo test", "env X=y cargo test",
  "sudo cargo test", "time cargo test", "exec cargo test", "cat <<END\nhello\nEND\ncargo test",
  "cargo +nightly check --target x86_64-unknown-redox", "cargo nextest run",
  "cargo --locked test", "cargo -v build", "cargo +nightly --locked build",
  "cargo -Zunstable-options build", "cargo -Z unstable-options build",
  "cargo -C crates/app check", "cargo fix --check",
])("detects executable cargo commands in %j", script => {
  expect(run(workflow("      - run: " + JSON.stringify(script) + "\n")).findings).toHaveLength(1);
});
