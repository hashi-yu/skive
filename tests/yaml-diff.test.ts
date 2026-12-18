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

const prefix = "jobs:\n  build:\n    steps:\n";
const setup = "      - uses: actions/setup-node@v4\n";
const firstInsert = { ...insert, anchor };

describe("source-preserving edits", () => {
  it.each([2, 3, 4])("adds only the requested line at %i-space indentation", width => {
    const pad = " ".repeat(width);
    const header = 'name: CI\r\nenv: {A: 0x1F, B: 1e3, C: +1, D: "\\u00e9"}\n\n\njobs:\n';
    const job = [
      " build:", "  if: >-", "   github.ref ==", "   'main'", "  steps:",
      "  - run: >", "    echo", "    one", "", "", '  - run: "echo', '    two"',
      "  - uses: test@v1", "  - run: echo done",
    ].map(line => line.replace(/^ +/, spaces => pad.repeat(spaces.length))).join("\n") + "\n";
    const tail = "\n # between jobs\n".replace(" #", pad + "#") + pad + "other: {}\n\n\n";
    const input = header + job + tail;
    expect(applyPatchOps(input, [timeout]).raw)
      .toBe(header + job + pad.repeat(2) + "timeout-minutes: 20\n" + tail);
  });

  it("inserts a step in an indentless sequence and keeps local CRLF", () => {
    const input = "name: CI\njobs:\r\n   build:\r\n      steps:\r\n      - uses: x\r\n";
    expect(applyPatchOps(input, [firstInsert, set]).raw).toBe(input.replace("      - uses: x",
      "      - uses: Swatinem/rust-cache@v2\r\n      - uses: x\r\n        with:\r\n           cache: npm"));
  });

  it.each(["", "\n", "\n        env: {A: b}\n"])("updates with in place before %j", ending => {
    const input = prefix + setup + "        with: # inputs\n          depth: 0" + ending;
    for (const ops of [[remove, set], [set, remove]]) {
      expect(applyPatchOps(input, ops).raw).toBe(input.replace("depth: 0", "cache: npm"));
    }
  });

  it.each(["", " null", " ~"])("keeps a null input comment for with:%s", value => {
    const input = prefix + setup + "        with:" + value + " # inputs\n";
    const result = applyPatchOps(input, [set]);
    expect(result.raw).toBe(prefix + setup + "        with: # inputs\n          cache: npm\n");
    expect(applyPatchOps(result.raw, [{ ...remove, key: "cache" }]).raw)
      .toBe(prefix + setup + "        # inputs\n");
  });

  it("keeps flow siblings, spelling and inline comments", () => {
    const input = prefix + setup + "        with: {depth: 0, os: ubuntu, n: 0x1F} # inputs\n";
    expect(applyPatchOps(input, [remove, set]).raw)
      .toBe(input.replace("depth: 0, ", "").replace("0x1F}", "0x1F, cache: npm}"));
  });
});

describe("batch replay", () => {
  it("does not infer an insertion from duplicate action repositories", () => {
    const input = prefix + setup + setup + "        with: {cache: npm}\n";
    const result = applyPatchOps(input, [{ ...firstInsert, step: { uses: "actions/setup-node@v4" } }, set]);
    expect(result.appliedOps).toEqual([set]);
    expect(result.raw).toBe(input.replace(setup, setup + "        with:\n          cache: npm\n"));
  });

  it("counts later insertions after a skipped insert for both delete and set", () => {
    const input = prefix + setup + setup + "        with: {depth: 1}\n      - uses: Swatinem/rust-cache@v1\n";
    const second = { ...insert, step: { uses: "foo/bar@v1", with: { depth: 2 } } };
    const batch = [firstInsert, second, { ...remove, anchor: insert.anchor }, { ...set, anchor: insert.anchor }];
    const result = applyPatchOps(input, batch);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps.map(s => s.with))
      .toEqual([undefined, { depth: 2 }, { cache: "npm" }, undefined]);
    skipped(result.raw, batch, "already-present");
  });

  it("counts only successful insertions sharing one anchor", () => {
    const input = prefix + "      - run: echo first\n" + setup;
    const batch = [firstInsert, { ...firstInsert, step: { uses: "actions/setup-node@v1" } },
      { ...set, anchor: insert.anchor }];
    const first = applyPatchOps(input, batch);
    expect(first.appliedOps).toHaveLength(2);
    skipped(first.raw, batch, "already-present");
  });

  it.each([
    [setup, { ...insert, step: { uses: "another/action@v1" } }, "anchor-not-found"],
    [setup, { ...set, anchor: insert.anchor }, "anchor-not-found"],
    ["      - run: npm install\n      - run: echo hi\n", replace, "target-text-not-found"],
    [setup + "        with: *base\n", set, "alias-or-merge-key"],
    [setup + "      - *base\n", { ...set, anchor: insert.anchor }, "alias-or-merge-key"],
    [setup + "      - <<: *base\n", { ...set, anchor: insert.anchor }, "alias-or-merge-key"],
  ] satisfies [string, YamlPatchOp, SkippedPatchReason][])("keeps skipped targets after insertion %j %j", (steps, op, reason) => {
    const batch = [firstInsert, op];
    const first = applyPatchOps("base: &base {cache: yarn}\n" + prefix + steps, batch);
    expect(first.appliedOps).toEqual([firstInsert]);
    expect(first.skippedOps).toEqual([{ op, reason }]);
    expect(applyPatchOps(first.raw, batch)).toEqual({
      raw: first.raw, appliedOps: [], skippedOps: [{ op: firstInsert, reason: "already-present" }, { op, reason }],
    });
  });

  it("uses the shifted step for a still-needed edit", () => {
    const input = prefix + "      - uses: Swatinem/rust-cache@v2\n" + setup;
    expect(applyPatchOps(input, [firstInsert, set]).raw).toBe(input + "        with:\n          cache: npm\n");
  });
});

describe("run spans", () => {
  it.each(["npm ci", "npm install --prefer-offline", "wrap(npm install)"])("converges with %s", command => {
    const op = { ...replace, replace: command };
    const input = prefix + "      - run: npm install\n      - run: npm install && " + command + " && npm install\n";
    const batch = [firstInsert, op];
    const result = applyPatchOps(input, batch);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps.map(s => s.run))
      .toEqual([undefined, "npm install", [command, command, command].join(" && ")]);
    skipped(result.raw, batch, "already-present");
  });

  it("detects a conflict at a later occurrence on the shifted step", () => {
    const input = prefix + "      - uses: Swatinem/rust-cache@v2\n      - run: npm test && npm install\n";
    const changes = [{ ...replace, anchor }, { ...replace, anchor, find: "npm", replace: "pnpm" }];
    const result = applyPatchOps(input, [firstInsert, ...changes]);
    expect(result.raw).toBe(input);
    expect(result.skippedOps.map(s => s.reason)).toEqual(["already-present", "conflicting-op", "conflicting-op"]);
  });
});

describe("alias and default boundaries", () => {
  it.each(["&k cache: npm", "cache: [{foo: &k npm}]", "cache: {nested: {<<: *k}}", "cache: [*k]"])(
    "protects keys and descendants for %s", entry => {
      const input = (entry.includes("&k") ? "" : "base: &k {foo: bar}\n") +
        prefix + setup + "        with:\n          " + entry + "\n      - run: *k\n";
      skipped(input, [set], "alias-or-merge-key");
      skipped(input, [{ ...remove, key: "cache" }], "alias-or-merge-key");
    });

  it("protects a top-level anchored key and nested definitions", () => {
    const rename = { ...top, key: "name", value: "CI" };
    skipped("&k name: old\ncopy: *k\n", [rename], "alias-or-merge-key");
    skipped("name: [{inner: &k old}]\ncopy: *k\n", [rename], "alias-or-merge-key");
  });

  it("reads aliased jobs, runners, triggers, defaults, steps and fields at the use site", () => {
    const input = `events: &events {push: {paths: [src]}}
on: *events
directory: &dir packages/app
options: &options {run: {working-directory: *dir}}
defaults: *options
runner: &runner ubuntu-latest
command: &command npm test
suite: &steps
  - &step {run: *command, working-directory: *dir}
  - *step
definitions: &jobs
  build: {runs-on: *runner, steps: *steps}
  lint: {defaults: {run: {working-directory: lib}}, steps: *steps}
jobs: *jobs
`;
    const parsed = parseWorkflow(path, input);
    expect(parsed.triggers).toEqual([{ name: "push", hasPaths: true, hasPathsIgnore: false }]);
    expect(parsed.jobs.map(job => job.workingDirectory)).toEqual(["packages/app", "lib"]);
    expect(parsed.jobs[0]?.runsOn).toBe("ubuntu-latest");
    expect(parsed.jobs[0]?.steps).toEqual([anchor, insert.anchor].map(anchor =>
      ({ anchor, run: "npm test", workingDirectory: "packages/app" })));
    skipped(input, [timeout, set, filters], "alias-or-merge-key");
  });

  it("does not recursively expand cycles", () => {
    expect(parseWorkflow(path, "on: &events [push, *events]").triggers.map(t => t.name)).toEqual(["push"]);
  });

  it("rejects unresolved aliases even in unrelated fields", () => {
    for (const input of ["on: *missing", "env: {x: [*missing]}"]) {
      expect(() => parseWorkflow(path, input)).toThrow(/Invalid workflow YAML: Unresolved alias/);
      expect(() => applyPatchOps(input, [top])).toThrow(/Invalid workflow YAML: Unresolved alias/);
    }
  });
});

describe("adjacent edits", () => {
  it("retains the next sequence item when removing the only property of a compact step", () => {
    const input = prefix + "      - with: # note\n          depth: 1\n" + setup;
    expect(applyPatchOps(input, [remove]).raw).toBe(prefix + "      - {}\n        # note\n" + setup);
  });

  it("keeps folded lines and header comments when editing a command", () => {
    const input = prefix + "      - run: >- # build\n          npm install\n          --offline\n";
    expect(applyPatchOps(input, [{ ...replace, anchor }]).raw).toBe(input.replace("npm install", "npm ci"));
  });

  it("emits nested appends in scope order without adding a terminal newline", () => {
    const input = prefix + setup.trimEnd();
    expect(applyPatchOps(input, [timeout, set, { ...top, key: "name", value: "CI" }]).raw)
      .toBe(input + "\n        with:\n          cache: npm\n    timeout-minutes: 20\nname: CI");
  });

  it("preserves order for two inserted actions in a flow sequence", () => {
    const input = "jobs: {build: {steps: [{run: echo}]}}";
    const batch = [firstInsert, { ...firstInsert, step: { uses: "foo/bar@v2" } }, set];
    const result = applyPatchOps(input, batch);
    expect(parseWorkflow(path, result.raw).jobs[0]?.steps.map(s => s.uses ?? s.with))
      .toEqual([firstInsert.step.uses, "foo/bar@v2", { cache: "npm" }]);
    skipped(result.raw, batch, "already-present");
  });
});

it.each(["\n", "\r\n"])("keeps a leading BOM outside YAML indentation with %j", newline => {
  const source = "on:\n  push:\n  pull_request:\njobs:\n  build:\n    steps:\n      - uses: actions/setup-node@v4\n"
    .replaceAll("\n", newline);
  const ops = [top, filters, timeout, set];
  const patched = applyPatchOps("\uFEFF" + source, ops);
  expect(patched.appliedOps).toHaveLength(4);
  expect(patched.raw).toBe("\uFEFF" + applyPatchOps(source, ops).raw);
  expect(parseWorkflow(path, patched.raw).jobs[0]?.timeoutMinutes).toBe(20);
  expect(applyPatchOps(patched.raw, ops).raw).toBe(patched.raw);
});
