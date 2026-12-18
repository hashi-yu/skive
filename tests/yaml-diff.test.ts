import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { parseWorkflowPath, type SkippedPatchReason, type YamlPatchOp } from "../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const anchor = { jobId: "build", stepIndex: 0 };
const top = {
  kind: "set-top-level-entry", key: "concurrency", afterKey: "on",
  value: { group: "ci", "cancel-in-progress": true },
} satisfies YamlPatchOp;
const filters = {
  kind: "set-on-trigger-field", triggers: ["push", "pull_request"],
  key: "paths-ignore", value: ["**.md"],
} satisfies YamlPatchOp;
const timeout = {
  kind: "set-job-field", jobId: "build", key: "timeout-minutes", value: 20,
} satisfies YamlPatchOp;
const set = { kind: "set-step-with-entry", anchor, key: "cache", value: "npm" } satisfies YamlPatchOp;
const remove = { kind: "delete-step-with-entry", anchor, key: "depth" } satisfies YamlPatchOp;
const insert = {
  kind: "insert-step-before", anchor: { ...anchor, stepIndex: 1 },
  step: { uses: "Swatinem/rust-cache@v2" },
} satisfies YamlPatchOp;
const replace = {
  kind: "replace-step-run", anchor: insert.anchor, find: "npm install", replace: "npm ci",
} satisfies YamlPatchOp;
const raw = `# workflow
name: CI
on: [push, pull_request, workflow_dispatch] # events

# jobs
jobs:
    build:
        runs-on: ubuntu-latest
        steps:
            # setup
            - uses: actions/setup-node@v4 # inline
              with:
                  depth: 0

            # install
            - run: |
                  npm install
                  npm test
`;
const ops = [insert, replace, timeout, remove, set, top, filters];

function skipped(input: string, operations: YamlPatchOp[], reason: SkippedPatchReason) {
  expect(applyPatchOps(input, operations)).toEqual({
    raw: input, appliedOps: [], skippedOps: operations.map(op => ({ op, reason })),
  });
}

describe("workflow events", () => {
  it.each([
    [" pull_request # note", ["pull_request"]],
    [" [push, pull_request, workflow_dispatch] # note", ["push", "pull_request", "workflow_dispatch"]],
    ["\n  push: # note\n  pull_request:", ["push", "pull_request"]],
    ["\n  pull_request:\n    branches: [main] # note\n  push:\n    paths: [src]", ["pull_request", "push"]],
  ] satisfies [string, string[]][])("reads and edits on:%s", (value, names) => {
    const input = "on:" + value + "\n";
    const initial = parseWorkflow(path, input).triggers;
    expect(initial.map(t => t.name)).toEqual(names);
    expect(initial.every(t => !t.hasPathsIgnore)).toBe(true);
    const result = applyPatchOps(input, [filters]);
    expect(result.raw).toContain("# note");
    if (value.includes("branches")) expect(result.raw).toContain("branches: [main]");
    expect(parseWorkflow(path, result.raw).triggers).toEqual(names.map(name => {
      const hasPaths = value.includes("paths:") && name === "push";
      return { name, hasPaths, hasPathsIgnore: !hasPaths && name !== "workflow_dispatch" };
    }));
    skipped(result.raw, [filters], "already-present");
  });

  it("reads jobs, reusable workflows, defaults and primitive inputs", () => {
    const input = `name: CI
concurrency: ci
jobs:
  reuse:
    uses: ./.github/workflows/build.yml
  build:
    name: Build
    runs-on: [self-hosted, linux]
    timeout-minutes: 10
    concurrency: build
    defaults:
      run:
        working-directory: app
    steps:
      - name: Prepare
        uses: foo/bar@v1
        with: {flag: false, n: 3, text: abc, ignored: [x]}
      - run: npm test
        working-directory: lib
`;
    expect(parseWorkflow(path, input)).toEqual({
      path, raw: input, name: "CI", hasTopLevelConcurrency: true, triggers: [],
      jobs: [
        { id: "reuse", uses: "./.github/workflows/build.yml", hasConcurrency: false, steps: [] },
        {
          id: "build", name: "Build", runsOn: ["self-hosted", "linux"], timeoutMinutes: 10,
          hasConcurrency: true, workingDirectory: "app", steps: [
            { anchor, name: "Prepare", uses: "foo/bar@v1", with: { flag: false, n: 3, text: "abc" } },
            { anchor: insert.anchor, run: "npm test", workingDirectory: "lib" },
          ],
        },
      ],
    });
  });

  it("reports malformed documents", () => {
    expect(() => parseWorkflow(path, "jobs: [")).toThrow(/Invalid workflow YAML/);
    expect(() => applyPatchOps("jobs: [", [top])).toThrow(/Invalid workflow YAML/);
  });
});

describe("patches", () => {
  it.each(ops.map(op => [op.kind, op] satisfies [string, YamlPatchOp]))("applies %s individually", (_, op) => {
    const result = applyPatchOps(raw, [op]);
    expect(result.appliedOps).toEqual([op]);
    expect(result.raw).not.toBe(raw);
    expect(parseDocument(result.raw).errors).toEqual([]);
    expect(applyPatchOps(result.raw, [op]).raw).toBe(result.raw);
    if (op === remove) expect(result.raw).not.toContain("with:");
  });

  it.each(["\n", "\r\n"])("combines all operations and preserves formatting with %j", ending => {
    const result = applyPatchOps(raw.replaceAll("\n", ending), ops);
    expect(result.skippedOps).toEqual([]);
    expect(result.appliedOps).toHaveLength(7);
    expect(result.appliedOps.at(-1)).toEqual(insert);
    const lf = result.raw.replaceAll("\r\n", "\n");
    expect(lf.replaceAll("\n", ending)).toBe(result.raw);
    expect(lf).toMatch(/^# workflow\nname: CI\non:[\s\S]*\nconcurrency:[\s\S]*\n\n# jobs\njobs:\n    build:/);
    expect(lf).toContain("# setup\n            - uses: actions/setup-node@v4 # inline");
    expect(lf).toContain("\n\n            # install\n            - run: |\n                  npm ci\n                  npm test");
    expect(lf).toContain("# events");
    const workflow = parseWorkflow(path, result.raw);
    expect(workflow.hasTopLevelConcurrency).toBe(true);
    expect(workflow.jobs[0]?.timeoutMinutes).toBe(20);
    expect(workflow.jobs[0]?.steps.map(s => s.with ?? s.uses ?? s.run))
      .toEqual([{ cache: "npm" }, insert.step.uses, "npm ci\nnpm test\n"]);
    const second = applyPatchOps(result.raw, ops);
    expect(second.appliedOps).toHaveLength(0);
    expect(second.raw).toBe(result.raw);
    expect(createUnifiedDiff(path, result.raw, second.raw)).toBe("");
  });

  it("does not add inputs to the inserted action when replaying the batch", () => {
    const batch = [{ ...insert, anchor }, set, remove];
    const first = applyPatchOps(raw, batch);
    expect(first.appliedOps).toHaveLength(3);
    expect(parseWorkflow(path, first.raw).jobs[0]?.steps.map(s => s.with))
      .toEqual([undefined, { cache: "npm" }, undefined]);
    skipped(first.raw, batch, "already-present");
  });

  it("updates existing scalar entries without changing their comments", () => {
    const input = raw.replace("name: CI", "name: CI # title");
    const result = applyPatchOps(input, [
      { ...top, key: "name", value: "Checks" }, { ...set, key: "depth", value: 1 },
    ]);
    expect(result.raw).toContain("name: Checks # title");
    expect(result.raw).toContain("depth: 1");
  });

  it("resolves the second identical step before inserting at both anchors", () => {
    const input = "jobs:\n  build:\n    steps:\n" + "      - run: npm install\n".repeat(2);
    const result = applyPatchOps(input, [insert, { ...insert, anchor, step: { uses: "foo/bar@v1" } }, replace]);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps.map(s => s.uses ?? s.run))
      .toEqual(["foo/bar@v1", "npm install", insert.step.uses, "npm ci"]);
  });

  it.each(["'npm install'", '"npm install"', ">-\n          npm install"])("retains %s scalar style", value => {
    const input = "jobs:\n  build:\n    steps:\n      - run: " + value + "\n";
    expect(applyPatchOps(input, [{ ...replace, anchor }]).raw).toBe(input.replace("npm install", "npm ci"));
  });

  it("edits disjoint spans using original offsets and literal replacement strings", () => {
    const result = applyPatchOps(raw, [replace, { ...replace, find: "test", replace: "run $&" }]);
    expect(result.raw).toContain("npm ci\n                  npm run $&");
  });

  it("reports duplicate operations once per additional occurrence", () => {
    const result = applyPatchOps(raw, [set, { ...set }]);
    expect(result.appliedOps).toEqual([set]);
    expect(result.skippedOps).toEqual([{ op: set, reason: "duplicate-op" }]);
  });

  it("rejects every member of conflicting groups", () => {
    skipped(raw, [
      timeout, { ...timeout, value: 10 }, set, { ...set, value: "yarn" }, { ...remove, key: "cache" },
      replace, { ...replace, find: "install" }, top, { ...top, value: "ci" },
      filters, { ...filters, triggers: ["push"], value: ["docs"] },
    ], "conflicting-op");
  });

  it("rejects aliases and merges at different depths", () => {
    const base = "base: &base {name: test}\njobs:\n  build:\n    steps:\n      - ";
    for (const value of ["*base", "<<: *base", "with: *base", "with: {<<: *base}", "with: {cache: *base}"]) {
      skipped(base + value, [set], "alias-or-merge-key");
    }
    skipped("base: &base {}\njobs: {build: *base}", [timeout, set], "alias-or-merge-key");
    skipped("base: &base {}\non: {push: *base, pull_request: null}", [filters], "alias-or-merge-key");
  });

  it("returns untouched bytes and exact skip reasons", () => {
    skipped(raw, [{ ...timeout, jobId: "missing" }, { ...set, anchor: { ...anchor, stepIndex: 5 } }], "anchor-not-found");
    skipped("on: schedule", [filters], "anchor-not-found");
    skipped(raw, [{ ...replace, anchor }, { ...replace, find: "absent" }], "target-text-not-found");
    skipped("concurrency: custom", [top], "already-present");
    skipped(raw.replace("actions/setup-node@v4", "swatinem/rust-cache@v1"), [insert], "already-present");
    skipped("on: {push: {paths: [a]}, pull_request: {paths-ignore: [b]}}", [filters], "already-present");
  });
});

describe("unified diff", () => {
  const header = "--- a/ci\n+++ b/ci\n";
  it("omits unchanged files", () => expect(createUnifiedDiff("ci", raw, raw)).toBe(""));
  it("emits one hunk with three context lines", () => {
    const text = "0\n1\n2\n3\n4\n5\n6\n7\n8\n";
    expect(createUnifiedDiff("ci", text, text.replace("4", "x")))
      .toBe(header + "@@ -2,7 +2,7 @@\n 1\n 2\n 3\n-4\n+x\n 5\n 6\n 7\n");
  });
  it("adjusts the next hunk after an insertion", () => {
    const text = "1\n2\n3\n4\n5\n6\n7\n8\n";
    expect(createUnifiedDiff("ci", text, "a\n" + text.replace("8", "b")))
      .toBe(header + "@@ -1,3 +1,4 @@\n+a\n 1\n 2\n 3\n@@ -5,4 +6,4 @@\n 5\n 6\n 7\n-8\n+b\n");
  });
  it("handles empty files and missing final newlines", () => {
    expect(createUnifiedDiff("ci", "", "x")).toBe(header + "@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file\n");
    expect(createUnifiedDiff("ci", "x\n", "")).toBe(header + "@@ -1,1 +0,0 @@\n-x\n");
  });
});
