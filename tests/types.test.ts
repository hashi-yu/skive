import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUNNER_PRICING,
  isRepoSlug, isRuleId, isWorkflowPath,
  parseRepoSlug, parseRuleId, parseWorkflowPath,
  type SavingsEstimate, type YamlPatchOp,
} from "../src/types.js";

describe("parseRepoSlug", () => {
  it.each(["hashi-yu/skive", "Org42/repo_v1.2", "a/.github"])("accepts %s", input => {
    expect(isRepoSlug(input)).toBe(true);
    expect(parseRepoSlug(input)).toBe(input);
  });

  it.each([
    null, 42, "", "owner", "/repo", "owner/", "a/b/c", "a/.", "a/..", "a/b..c",
    "a/a b", "a/b\n", "a\\b", "a/b?ref=x", "a/b%2Fc", "-a/b", "a-/b", "a_b/c",
    "a".repeat(40) + "/b", "a/" + "b".repeat(101),
  ])("rejects %j", input => {
    expect(isRepoSlug(input)).toBe(false);
    expect(() => parseRepoSlug(input)).toThrow(TypeError);
  });
});

describe("parseWorkflowPath", () => {
  it.each([".github/workflows/ci.yml", ".github/workflows/Build v2.1.yaml"])(
    "accepts %s", input => {
      expect(isWorkflowPath(input)).toBe(true);
      expect(parseWorkflowPath(input)).toBe(input);
    },
  );

  it.each([
    undefined, "", "ci.yml", ".github/actions/ci.yml", "/.github/workflows/ci.yml",
    ".github/workflows/../ci.yml", ".github/workflows/sub/ci.yml",
    ".github/workflows/a..b.yml", ".github/workflows/a\\b.yaml",
    ".github/workflows/.yml", ".github/workflows/ci.json", ".github/workflows/a\0.yml",
  ])("rejects %j", input => {
    expect(isWorkflowPath(input)).toBe(false);
    expect(() => parseWorkflowPath(input)).toThrow(TypeError);
  });
});

describe("parseRuleId", () => {
  it.each(["a", "missing-node-cache", "npm2-ci"])("accepts %s", input => {
    expect(isRuleId(input)).toBe(true);
    expect(parseRuleId(input)).toBe(input);
  });

  it.each([false, "", "1a", "-a", "Missing", "a_b", "a b", "a/b", "a\n"])(
    "rejects %j", input => {
      expect(isRuleId(input)).toBe(false);
      expect(() => parseRuleId(input)).toThrow(TypeError);
    },
  );
});

it("handles every YAML operation using its target or payload", () => {
  const anchor = { jobId: "build", stepIndex: 0 };
  const ops: YamlPatchOp[] = [
    { kind: "set-top-level-entry", key: "concurrency", value: { group: "ci" }, afterKey: "on" },
    { kind: "set-on-trigger-field", triggers: ["push"], key: "paths-ignore", value: ["docs/**"] },
    { kind: "set-job-field", jobId: "build", key: "timeout-minutes", value: 30 },
    { kind: "set-step-with-entry", anchor, key: "cache", value: "npm" },
    { kind: "delete-step-with-entry", anchor, key: "fetch-depth" },
    { kind: "insert-step-before", anchor, step: { uses: "Swatinem/rust-cache@v2" } },
    { kind: "replace-step-run", anchor, find: "npm install", replace: "npm ci" },
  ];

  expect(ops.map(op => {
    switch (op.kind) {
      case "set-top-level-entry": return op.key;
      case "set-on-trigger-field": return op.triggers.join(",");
      case "set-job-field": return op.jobId;
      case "set-step-with-entry": return op.value;
      case "delete-step-with-entry": return op.key;
      case "insert-step-before": return op.step.uses;
      case "replace-step-run": return op.replace;
      default: {
        const exhaustive: never = op;
        return exhaustive;
      }
    }
  })).toEqual(["concurrency", "push", "build", "npm", "fetch-depth", "Swatinem/rust-cache@v2", "npm ci"]);
});

it("distinguishes observed savings from projections and unquantified findings", () => {
  const estimates: SavingsEstimate[] = [
    { kind: "measured", observed: { minutes: 5, usd: 0.04 } },
    { kind: "estimated", monthly: { minutes: 20, usd: 0.16 }, basis: "cache hits" },
    { kind: "risk-guard", reason: "runaway job" },
    { kind: "offline-unmeasured" },
  ];

  expect(estimates.map(estimate => {
    switch (estimate.kind) {
      case "measured": return estimate.observed.minutes;
      case "estimated": return estimate.monthly.minutes;
      case "risk-guard": return estimate.reason;
      case "offline-unmeasured": return null;
      default: {
        const exhaustive: never = estimate;
        return exhaustive;
      }
    }
  })).toEqual([5, 20, "runaway job", null]);
});

it("provides the default runner multipliers and per-minute USD rates", () => {
  expect(DEFAULT_RUNNER_PRICING).toEqual({
    linux: { multiplier: 1, usdPerMinute: 0.008 },
    windows: { multiplier: 2, usdPerMinute: 0.016 },
    macos: { multiplier: 10, usdPerMinute: 0.08 },
  });
});
