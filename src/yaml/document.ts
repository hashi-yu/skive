import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, YAMLMap } from "yaml";
import type {
  ParsedJob, ParsedStep, ParsedWorkflow, PatchApplyResult, SkippedPatchOp,
  SkippedPatchReason, WorkflowPath, WorkflowTrigger, YamlPatchOp,
} from "../types.js";

function readDocument(raw: string) {
  const doc = parseDocument(raw);
  if (doc.errors.length) throw new Error("Invalid workflow YAML: " + doc.errors.join("\n"));
  return doc;
}

function field(node: unknown, key: string): unknown {
  return isMap(node) ? node.get(key, true) : undefined;
}

function stringValue(node: unknown) {
  return isScalar(node) && typeof node.value === "string" ? node.value : undefined;
}

function entries(node: unknown): [string, unknown][] {
  if (!isMap(node)) return [];
  return node.items.flatMap(({ key, value }): [string, unknown][] => {
    const name = stringValue(key);
    return name === undefined ? [] : [[name, value]];
  });
}

function optional<K extends string, V>(key: K, value: V | undefined) {
  return value === undefined ? {} : { [key]: value };
}

function parseStep(node: unknown, jobId: string, stepIndex: number): ParsedStep {
  const inputs = field(node, "with");
  const values = new Map<string, NonNullable<ParsedStep["with"]>[string]>();
  for (const [key, input] of entries(inputs)) {
    if (!isScalar(input)) continue;
    const value: unknown = input.value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      values.set(key, value);
    }
  }
  return {
    anchor: { jobId, stepIndex },
    ...optional("name", stringValue(field(node, "name"))),
    ...optional("uses", stringValue(field(node, "uses"))),
    ...optional("run", stringValue(field(node, "run"))),
    ...optional("workingDirectory", stringValue(field(node, "working-directory"))),
    ...optional("with", isMap(inputs) ? Object.fromEntries(values) : undefined),
  };
}

function parseJob(id: string, node: unknown): ParsedJob {
  const runner = field(node, "runs-on");
  const timeout = field(node, "timeout-minutes");
  const defaults = field(field(node, "defaults"), "run");
  const steps = field(node, "steps");
  return {
    id,
    ...optional("name", stringValue(field(node, "name"))),
    ...optional("uses", stringValue(field(node, "uses"))),
    ...optional("runsOn", isSeq(runner)
      ? runner.items.map(stringValue).filter(x => x !== undefined) : stringValue(runner)),
    ...optional("timeoutMinutes", isScalar(timeout) && typeof timeout.value === "number"
      ? timeout.value : stringValue(timeout)),
    ...optional("workingDirectory", stringValue(field(defaults, "working-directory"))),
    hasConcurrency: isMap(node) && node.has("concurrency"),
    steps: isSeq(steps) ? steps.items.map((step, i) => parseStep(step, id, i)) : [],
  };
}

function parseTriggers(on: unknown): WorkflowTrigger[] {
  if (isMap(on)) return entries(on).map(([name, config]) => ({
    name,
    hasPaths: isMap(config) && config.has("paths"),
    hasPathsIgnore: isMap(config) && config.has("paths-ignore"),
  }));
  return (isSeq(on) ? on.items : [on]).flatMap(item => {
    const name = stringValue(item);
    return name ? [{ name, hasPaths: false, hasPathsIgnore: false }] : [];
  });
}

export function parseWorkflow(path: WorkflowPath, raw: string): ParsedWorkflow {
  const root = readDocument(raw).contents;
  return {
    path, raw,
    ...optional("name", stringValue(field(root, "name"))),
    hasTopLevelConcurrency: isMap(root) && root.has("concurrency"),
    triggers: parseTriggers(field(root, "on")),
    jobs: entries(field(root, "jobs")).map(([id, job]) => parseJob(id, job)),
  };
}

function unsafe(node: unknown): boolean {
  // Editing an anchor definition would also change its aliases, or leave them dangling.
  return isAlias(node) || (isNode(node) && !!node.anchor) || (isMap(node) && node.has("<<"));
}

function indexJobs(root: unknown) {
  const jobs = field(root, "jobs");
  const index = new Map(entries(jobs).map(([id, job]) => {
    const steps = field(job, "steps");
    const original = isSeq(steps) ? [...steps.items] : [];
    return [id, { job, steps, original }];
  }));
  return { jobs, index };
}

type RunOp = Extract<YamlPatchOp, { kind: "replace-step-run" }>;
type TriggerOp = Extract<YamlPatchOp, { kind: "set-on-trigger-field" }>;
type Skip = SkippedPatchReason | undefined;

function repo(action: string) {
  return action.split("@", 1)[0]?.toLowerCase();
}

function conflicts(a: YamlPatchOp, b: YamlPatchOp, source: string): boolean {
  if (a.kind === "set-top-level-entry") {
    if (b.kind === a.kind) return a.key === b.key && !isDeepStrictEqual(a.value, b.value);
    return a.key === (b.kind === "set-on-trigger-field" ? "on" : "jobs");
  }
  if (b.kind === "set-top-level-entry") return conflicts(b, a, source);
  if (a.kind === "set-on-trigger-field" || b.kind === "set-on-trigger-field") {
    return a.kind === "set-on-trigger-field" && b.kind === a.kind
      && a.triggers.some(t => b.triggers.includes(t)) && !isDeepStrictEqual(a.value, b.value);
  }
  if (a.kind === "set-job-field" || b.kind === "set-job-field") {
    return a.kind === "set-job-field" && b.kind === a.kind && a.jobId === b.jobId && a.value !== b.value;
  }
  if (a.anchor.jobId !== b.anchor.jobId) return false;
  if (a.kind === "insert-step-before" || b.kind === "insert-step-before") {
    return a.kind === "insert-step-before" && b.kind === a.kind && repo(a.step.uses) === repo(b.step.uses);
  }
  if (a.anchor.stepIndex !== b.anchor.stepIndex) return false;
  if (a.kind === "replace-step-run" || b.kind === "replace-step-run") {
    if (a.kind !== "replace-step-run" || b.kind !== a.kind) return false;
    const left = source.indexOf(a.find);
    const right = source.indexOf(b.find);
    return left >= 0 && right >= 0 && left < right + b.find.length && right < left + a.find.length;
  }
  return a.key === b.key;
}

function setFilters(root: YAMLMap, op: TriggerOp): Skip {
  const on = field(root, "on");
  if (unsafe(on) || (isSeq(on) && on.items.some(unsafe))) return "alias-or-merge-key";
  const names = parseTriggers(on).map(t => t.name);
  const targets = op.triggers.filter(name => names.includes(name));
  if (!targets.length) return "anchor-not-found";
  const eligible: string[] = [];
  for (const name of targets) {
    const config = field(on, name);
    if ([config, field(config, "paths"), field(config, op.key)].some(unsafe)) return "alias-or-merge-key";
    if (isMap(config) ? !config.has("paths") && !config.has(op.key)
      : config === undefined || config === null || (isScalar(config) && config.value === null)) {
      eligible.push(name);
    }
  }
  if (!eligible.length) return "already-present";
  const map = isMap(on) ? on : new YAMLMap();
  if (!isMap(on)) {
    for (const item of isSeq(on) ? on.items : [on]) {
      if (!stringValue(item) || map.has(stringValue(item))) return "anchor-not-found";
      map.set(item, null);
    }
    if (isSeq(on)) {
      map.commentBefore = on.commentBefore ?? null;
      const key = root.items.find(pair => pair.value === on)?.key;
      if (on.comment && isScalar(key) && !key.comment) key.comment = on.comment;
      else map.comment = on.comment ?? null;
      map.spaceBefore = on.spaceBefore ?? false;
    }
    root.set("on", map);
  }
  for (const name of eligible) {
    const config = field(map, name);
    if (isMap(config)) config.set(op.key, op.value);
    else {
      const next = new YAMLMap();
      if (isNode(config)) {
        const key = map.items.find(pair => pair.value === config)?.key;
        if (config.comment && isScalar(key) && !key.comment) key.comment = config.comment;
        else next.comment = config.comment ?? null;
        next.commentBefore = config.commentBefore ?? null;
      }
      next.set(op.key, op.value);
      map.set(name, next);
    }
  }
}

function editStep(step: YAMLMap, op: Extract<YamlPatchOp, {
  kind: "set-step-with-entry" | "delete-step-with-entry";
}>): Skip {
  const inputs = field(step, "with");
  const current = field(inputs, op.key);
  if (unsafe(inputs) || unsafe(current)) return "alias-or-merge-key";
  if (op.kind === "delete-step-with-entry") {
    if (!isMap(inputs) || !inputs.delete(op.key)) return "already-present";
    if (!inputs.items.length) step.delete("with");
  } else {
    if (isScalar(current) && current.value === op.value) return "already-present";
    if (inputs !== undefined && !isMap(inputs) && !(isScalar(inputs) && inputs.value === null)) {
      return "already-present";
    }
    const map = isMap(inputs) ? inputs : new YAMLMap();
    map.set(op.key, op.value);
    if (map !== inputs) step.set("with", map);
  }
}

type InsertOp = Extract<YamlPatchOp, { kind: "insert-step-before" }>;

// Replaying a batch can put a newly inserted action at an old anchor. Only
// recognize an already satisfied edit here, never redirect a write by index.
function alreadyAppliedAfterInsertion(
  op: Extract<YamlPatchOp, { anchor: unknown }>,
  original: readonly unknown[],
  insertions: readonly InsertOp[],
): boolean {
  if (op.kind === "insert-step-before") return false;
  let offset = 0;
  for (const insertion of insertions) {
    const { jobId, stepIndex } = insertion.anchor;
    if (jobId !== op.anchor.jobId || stepIndex > op.anchor.stepIndex) continue;
    const item = original[stepIndex + offset];
    if (!isMap(item) || unsafe(item)) return false;
    const { anchor, ...step } = parseStep(item, jobId, stepIndex);
    if (!isDeepStrictEqual(step, insertion.step) || item.items.length !== Object.keys(step).length) {
      return false;
    }
    offset++;
  }
  if (!offset) return false;
  const shifted = original[op.anchor.stepIndex + offset];
  if (!isMap(shifted) || unsafe(shifted)) return false;
  if (op.kind === "replace-step-run") {
    const run = stringValue(field(shifted, "run"));
    return run !== undefined && run.includes(op.replace) && !run.includes(op.find);
  }
  const inputs = field(shifted, "with");
  if (unsafe(inputs)) return false;
  if (op.kind === "delete-step-with-entry") {
    return inputs === undefined || (isMap(inputs) && !inputs.has(op.key));
  }
  const current = field(inputs, op.key);
  return isScalar(current) && current.value === op.value;
}

export function applyPatchOps(raw: string, ops: readonly YamlPatchOp[]): PatchApplyResult {
  const doc = readDocument(raw);
  const root: unknown = doc.contents;
  const { jobs, index } = indexJobs(root);
  const appliedOps: YamlPatchOp[] = [];
  const reasons = new Map<number, SkippedPatchReason>();
  const unique: YamlPatchOp[] = [];
  const blocked = new Set<YamlPatchOp>();
  const positions = new Map<RunOp, number>();
  for (const [i, op] of ops.entries()) {
    if (unique.some(other => isDeepStrictEqual(other, op))) {
      reasons.set(i, "duplicate-op");
      continue;
    }
    let source = "";
    if (op.kind === "replace-step-run") {
      const step = index.get(op.anchor.jobId)?.original[op.anchor.stepIndex];
      source = stringValue(field(step, "run")) ?? "";
      positions.set(op, source.indexOf(op.find));
    }
    for (const other of unique) {
      if (conflicts(op, other, source)) {
        blocked.add(op);
        blocked.add(other);
      }
    }
    unique.push(op);
  }

  const insertions = unique.filter((op): op is InsertOp => op.kind === "insert-step-before" && !blocked.has(op))
    .sort((a, b) => a.anchor.stepIndex - b.anchor.stepIndex);
  const replayed = new Set(unique.filter(op => "anchor" in op && alreadyAppliedAfterInsertion(
    op, index.get(op.anchor.jobId)?.original ?? [], insertions,
  )));

  function apply(op: YamlPatchOp): Skip {
    if (blocked.has(op)) return "conflicting-op";
    if (unsafe(root)) return "alias-or-merge-key";
    if (!isMap(root)) return "anchor-not-found";
    if (op.kind === "set-top-level-entry") {
      const current = field(root, op.key);
      if (unsafe(current)) return "alias-or-merge-key";
      if (root.has(op.key)) {
        // Only update a like-typed scalar. Never replace a configured concurrency policy.
        if (op.key === "concurrency" || !isScalar(current) || current.value === op.value
          || typeof op.value === "object" || typeof current.value !== typeof op.value) {
          return "already-present";
        }
        current.value = op.value;
        return;
      }
      const after = root.items.findIndex(pair => stringValue(pair.key) === op.afterKey);
      root.items.splice(after < 0 ? root.items.length : after + 1, 0, doc.createPair(op.key, op.value));
      return;
    }
    if (op.kind === "set-on-trigger-field") return setFilters(root, op);
    const target = index.get(op.kind === "set-job-field" ? op.jobId : op.anchor.jobId);
    if (unsafe(jobs) || unsafe(target?.job)) return "alias-or-merge-key";
    if (!target || !isMap(target.job)) return "anchor-not-found";
    const { job, steps, original } = target;
    if (op.kind === "set-job-field") {
      if (unsafe(field(job, op.key))) return "alias-or-merge-key";
      if (job.has(op.key)) return "already-present";
      job.set(op.key, op.value);
      return;
    }
    const step = original[op.anchor.stepIndex];
    if (unsafe(steps) || unsafe(step)) return "alias-or-merge-key";
    if (!isSeq(steps) || !isMap(step)) return "anchor-not-found";
    if (replayed.has(op)) return "already-present";
    switch (op.kind) {
      case "set-step-with-entry":
      case "delete-step-with-entry":
        return editStep(step, op);
      case "insert-step-before": {
        const location = steps.items.indexOf(step);
        if (location < 0) return "anchor-not-found";
        if (steps.items.some(item => repo(stringValue(field(item, "uses")) ?? "") === repo(op.step.uses))) {
          return "already-present";
        }
        steps.items.splice(location, 0, doc.createNode(op.step));
        return;
      }
      case "replace-step-run": {
        const run = field(step, "run");
        if (unsafe(run)) return "alias-or-merge-key";
        const start = positions.get(op) ?? -1;
        if (!isScalar(run) || typeof run.value !== "string" || !op.find || start < 0) {
          return "target-text-not-found";
        }
        if (op.find === op.replace) return "already-present";
        run.value = run.value.slice(0, start) + op.replace + run.value.slice(start + op.find.length);
        return;
      }
      default: {
        const exhaustive: never = op;
        return exhaustive;
      }
    }
  }

  // Edit disjoint command spans from right to left so offsets refer to the original scalar.
  function order(op: YamlPatchOp) {
    if (op.kind === "insert-step-before") return 2;
    return op.kind === "replace-step-run" ? -(positions.get(op) ?? -1) : 0;
  }
  for (const op of unique.sort((a, b) => order(a) - order(b))) {
    const reason = apply(op);
    if (reason) reasons.set(ops.indexOf(op), reason);
    else appliedOps.push(op);
  }
  const skippedOps: SkippedPatchOp[] = ops.flatMap((op, i) => {
    const reason = reasons.get(i);
    return reason ? [{ op, reason }] : [];
  });
  if (!appliedOps.length) return { raw, appliedOps, skippedOps };
  const indent = /^    [^ #\r\n]/m.test(raw) && !/^  [^ #\r\n]/m.test(raw) ? 4 : 2;
  const flowCollectionPadding = !/:[ \t]+[\[{][^ \t\]\}\r\n]/.test(raw);
  let output = doc.toString({ indent, lineWidth: 0, flowCollectionPadding });
  if (!raw.endsWith("\n")) output = output.replace(/\n$/, "");
  if (raw.includes("\r\n")) output = output.replaceAll("\n", "\r\n");
  return { raw: output, appliedOps, skippedOps };
}

type Line = { prefix: " " | "+" | "-"; text: string };

function compareLines(before: string[], after: string[]): Line[] {
  let first = 0;
  while (first < before.length && before[first] === after[first]) first++;
  let end = before.length;
  let nextEnd = after.length;
  while (end > first && nextEnd > first && before[end - 1] === after[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  const lines: Line[] = before.slice(0, first).map(text => ({ prefix: " ", text }));
  const width = nextEnd - first + 1;
  // Bound the LCS table for large rewrites. A full replacement still yields a valid patch.
  const size = width * (end - first + 1);
  const lengths = new Uint32Array(size <= 4_000_000 ? size : 0);
  function offset(i: number, j: number) {
    return (i - first) * width + j - first;
  }
  if (lengths.length) {
    for (let i = end - 1; i >= first; i--) {
      for (let j = nextEnd - 1; j >= first; j--) {
        const k = offset(i, j);
        lengths[k] = before[i] === after[j] ? 1 + (lengths[k + width + 1] ?? 0)
          : Math.max(lengths[k + width] ?? 0, lengths[k + 1] ?? 0);
      }
    }
  }
  let i = first;
  let j = first;
  while (i < end || j < nextEnd) {
    const k = offset(i, j);
    if (i < end && j < nextEnd && before[i] === after[j]) {
      lines.push({ prefix: " ", text: before[i++] ?? "" });
      j++;
    } else if (j === nextEnd || (i < end && (lengths[k + width] ?? 0) >= (lengths[k + 1] ?? 0))) {
      lines.push({ prefix: "-", text: before[i++] ?? "" });
    } else {
      lines.push({ prefix: "+", text: after[j++] ?? "" });
    }
  }
  for (const text of before.slice(end)) lines.push({ prefix: " ", text });
  return lines;
}

export function createUnifiedDiff(path: string, before: string, after: string): string {
  if (before === after) return "";
  const split = (raw: string) => raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lines = compareLines(split(before), split(after));
  const hunks: { start: number; end: number }[] = [];
  for (const [i, line] of lines.entries()) {
    if (line.prefix === " ") continue;
    const start = Math.max(0, i - 3);
    const end = Math.min(lines.length, i + 4);
    const last = hunks.at(-1);
    if (last && last.end >= start) last.end = end;
    else hunks.push({ start, end });
  }
  let output = `--- a/${path}\n+++ b/${path}\n`;
  let old = 0;
  let next = 0;
  let cursor = 0;
  for (const { start, end } of hunks) {
    old += start - cursor;
    next += start - cursor;
    const hunk = lines.slice(start, end);
    const removed = hunk.filter(line => line.prefix !== "+").length;
    const added = hunk.filter(line => line.prefix !== "-").length;
    output += `@@ -${old + Number(removed > 0)},${removed} +${next + Number(added > 0)},${added} @@\n`;
    for (const { prefix, text } of hunk) {
      output += prefix + text;
      if (!text.endsWith("\n")) output += "\n\\ No newline at end of file\n";
    }
    old += removed;
    next += added;
    cursor = end;
  }
  return output;
}
