import { isDeepStrictEqual } from "node:util";
import { CST, isAlias, isMap, isNode, isPair, isScalar, isSeq, parseDocument, stringify, visit, type YAMLMap, type YAMLSeq } from "yaml";
import type {
  ParsedJob, ParsedStep, ParsedWorkflow, PatchApplyResult, SkippedPatchOp,
  SkippedPatchReason, WorkflowPath, WorkflowTrigger, YamlPatchOp,
} from "../types.js";

function readDocument(raw: string, resolveAliases = false) {
  const doc = parseDocument(raw, { keepSourceTokens: true });
  if (doc.errors.length) throw new Error("Invalid workflow YAML: " + doc.errors.join("\n"));
  // Resolve against the original tree. Link references only after traversal so
  // recursive aliases cannot send the visitor back into their ancestors.
  const links: (() => void)[] = [];
  visit(doc, {
    Alias(key, alias, path) {
      const target = alias.resolve(doc);
      if (!target) throw new Error("Invalid workflow YAML: Unresolved alias " + alias.source);
      if (!resolveAliases) return;
      const parent = path.at(-1);
      if (isPair(parent) && (key === "key" || key === "value")) {
        links.push(() => { parent[key] = target; });
      } else if (isSeq(parent) && typeof key === "number") {
        links.push(() => { parent.items[key] = target; });
      }
    },
  });
  for (const link of links) link();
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

function parseJob(id: string, node: unknown, directory: string | undefined): ParsedJob {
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
    ...optional("workingDirectory", stringValue(field(defaults, "working-directory")) ?? directory),
    hasConcurrency: isMap(node) && node.has("concurrency"),
    steps: isSeq(steps) ? steps.items.map((step, i) => parseStep(step, id, i)) : [],
  };
}

function triggerTypes(config: unknown): readonly string[] | undefined {
  const types = field(config, "types");
  if (isSeq(types)) return types.items.map(stringValue).filter(item => item !== undefined);
  const single = stringValue(types);
  return single === undefined ? undefined : [single];
}

function parseTriggers(on: unknown): WorkflowTrigger[] {
  if (isMap(on)) return entries(on).map(([name, config]) => ({
    name,
    hasPaths: isMap(config) && config.has("paths"),
    hasPathsIgnore: isMap(config) && config.has("paths-ignore"),
    ...optional("types", triggerTypes(config)),
  }));
  return (isSeq(on) ? on.items : [on]).flatMap(item => {
    const name = stringValue(item);
    return name ? [{ name, hasPaths: false, hasPathsIgnore: false }] : [];
  });
}

export function parseWorkflow(path: WorkflowPath, raw: string): ParsedWorkflow {
  const root = readDocument(raw, true).contents;
  const directory = stringValue(field(field(field(root, "defaults"), "run"), "working-directory"));
  return {
    path, raw,
    ...optional("name", stringValue(field(root, "name"))),
    hasTopLevelConcurrency: isMap(root) && root.has("concurrency"),
    triggers: parseTriggers(field(root, "on")),
    jobs: entries(field(root, "jobs")).map(([id, job]) => parseJob(id, job, directory)),
  };
}

function unsafe(node: unknown): boolean {
  // Editing an anchor definition would also change its aliases, or leave them dangling.
  return isAlias(node) || (isNode(node) && !!node.anchor) || (isMap(node) && node.has("<<"));
}

function unsafeField(map: unknown, name: string) {
  return isMap(map) && map.items.some(({ key, value }) =>
    stringValue(key) === name && (unsafe(key) || unsafe(value)));
}

function hasUnsafeNode(node: unknown): boolean {
  if (unsafe(node)) return true;
  if (isSeq(node)) return node.items.some(hasUnsafeNode);
  return isMap(node) && node.items.some(({ key, value }) => hasUnsafeNode(key) || hasUnsafeNode(value));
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

function conflicts(a: YamlPatchOp, b: YamlPatchOp, spans: Map<RunOp, TextEdit[]>): boolean {
  if (a.kind === "set-top-level-entry") {
    if (b.kind === a.kind) return a.key === b.key && !isDeepStrictEqual(a.value, b.value);
    return a.key === (b.kind === "set-on-trigger-field" ? "on" : "jobs");
  }
  if (b.kind === "set-top-level-entry") return conflicts(b, a, spans);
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
    return !!spans.get(a)?.some(left =>
      spans.get(b)?.some(right => left.start < right.end && right.start < left.end));
  }
  return a.key === b.key;
}

type TextEdit = { start: number; end: number; text: string };

function edited(source: string, edits: TextEdit[]) {
  for (const { start, end, text } of edits.toReversed().sort((a, b) => b.start - a.start || b.end - a.end)) {
    source = source.slice(0, start) + text + source.slice(end);
  }
  return source;
}

function range(node: unknown) {
  if (!isNode(node) || !node.range) throw new Error("Missing YAML source range");
  return node.range;
}

function pairFor(map: YAMLMap, name: string) {
  return map.items.find(pair => stringValue(pair.key) === name);
}

function sourceEditor(raw: string, root: unknown) {
  const edits: TextEdit[] = [];
  const additions: { at: number; indent: number; text: string }[] = [];
  // CST offsets include the BOM, but it occupies no indentation column.
  const firstColumn = raw.startsWith("\uFEFF") ? 1 : 0;
  const lineStart = (at: number) => Math.max(firstColumn, raw.lastIndexOf("\n", at - 1) + 1);
  const column = (at: number) => at - lineStart(at);
  const eol = (at: number) => {
    const end = raw.indexOf("\n", at);
    return raw[(end < 0 ? raw.lastIndexOf("\n") : end) - 1] === "\r" ? "\r\n" : "\n";
  };
  const afterLine = (at: number) => {
    const end = raw.indexOf("\n", at);
    return end < 0 ? raw.length : end + 1;
  };
  // Block collection ranges can include indentation belonging to the next item.
  function afterNode(node: unknown): number {
    if (isMap(node) && !node.flow) {
      const last = node.items.at(-1);
      if (last) return afterNode(last.value ?? last.key);
    }
    if (isSeq(node) && !node.flow && node.items.length) return afterNode(node.items.at(-1));
    const [start, end] = range(node);
    return end > start && raw[end - 1] === "\n" ? end : afterLine(end);
  }

  const widths = new Map<unknown, number>();
  if (isNode(root)) visit(root, {
    Pair(_, { key, value }, path) {
      if ((!isMap(value) && !isSeq(value)) || value.flow) return;
      const width = column(range(value)[0]) - column(range(key)[0]);
      if (width > 0) {
        widths.set(path.at(-1), width);
        widths.set(value, width);
      }
    },
  });
  const widthOf = (node: unknown) => widths.get(node) ?? widths.get(field(root, "jobs")) ?? widths.get(root) ?? 2;

  function fragment(value: unknown, width: number, flow = false) {
    return stringify(value, {
      aliasDuplicateObjects: false, indent: width, lineWidth: 0, collectionStyle: flow ? "flow" : "block",
      blockQuote: false, flowCollectionPadding: false,
    }).replace(/\n$/, "");
  }

  function addLines(at: number, indent: number, body: string) {
    const newline = eol(Math.max(0, at - 1));
    const text = body.split("\n").map(line => " ".repeat(indent) + line).join(newline);
    additions.push({ at, indent, text: text + newline });
  }

  function add(map: YAMLMap, name: string, value: unknown, afterKey?: string) {
    const previous = (afterKey === undefined ? undefined : pairFor(map, afterKey)) ?? map.items.at(-1);
    if (map.flow) {
      const at = previous ? range(previous.value ?? previous.key)[1] : range(map)[0] + 1;
      const body = fragment({ [name]: value }, widthOf(map), true).slice(1, -1);
      const separator = previous || edits.some(edit => edit.start === at && edit.end === at) ? ", " : "";
      edits.push({ start: at, end: at, text: separator + body });
    } else if (previous) {
      addLines(afterNode(previous.value ?? previous.key), column(range(map)[0]),
        fragment({ [name]: value }, widthOf(map)));
    }
  }

  function expand(map: YAMLMap, name: string, value: unknown) {
    const pair = pairFor(map, name);
    if (!pair) return add(map, name, value);
    const key = range(pair.key)[0];
    if (map.flow || !isNode(pair.value)) {
      const [start, end] = pair.value ? range(pair.value) : [range(pair.key)[1], range(pair.key)[1]];
      const separator = !pair.value ? ": " : raw[start - 1] === ":" ? " " : "";
      edits.push({ start, end, text: separator + fragment(value, widthOf(map), true) });
      return;
    }
    const [start, end] = range(pair.value);
    const colon = raw.indexOf(":", range(pair.key)[1]);
    const tail = afterNode(pair.value);
    const comment = raw.slice(end, tail).match(/#[^\r\n]*/)?.[0];
    const newline = eol(key);
    const indent = " ".repeat(column(key) + widthOf(map));
    const body = fragment(value, widthOf(map)).split("\n").map(line => indent + line).join(newline);
    const comments: string[] = [];
    if (isSeq(pair.value)) {
      if (pair.value.commentBefore) comments.push(indent + "#" + pair.value.commentBefore.replaceAll("\n", newline + indent + "#"));
      for (const item of pair.value.items) {
        if (!isNode(item)) continue;
        for (const note of [item.commentBefore, item.comment]) {
          if (note) comments.push(indent + "#" + note.replaceAll("\n", newline + indent + "#"));
        }
      }
    }
    edits.push({ start: colon + 1, end: tail,
      text: (comment ? " " + comment : "") + newline + [...comments, body].join(newline)
        + (raw[tail - 1] === "\n" ? newline : "") });
  }

  function scalar(map: YAMLMap, name: string, value: unknown, changes: TextEdit[] = []) {
    const node = field(map, name);
    const [start, end] = range(node);
    const token = isNode(node) ? node.srcToken : undefined;
    let text = fragment(value, widthOf(map), true);
    if (typeof value === "string" && token?.type === "block-scalar") {
      const newline = eol(start);
      const header = raw.slice(start, afterLine(start)).trimEnd();
      const original = stringValue(node) ?? "";
      let cursor = 0;
      const replacements: TextEdit[] = [];
      for (const change of changes.toSorted((a, b) => a.start - b.start)) {
        const find = original.slice(change.start, change.end);
        const at = token.source.indexOf(find, cursor);
        if (at < 0) break;
        cursor = at + find.length;
        replacements.push({ start: at, end: cursor, text: change.text });
      }
      const source = edited(token.source, replacements);
      // Keep folding, indentation and chomping if the source edits decode to the intended command.
      if (CST.resolveAsScalar({ ...token, source }, false, () => {}).value === value) {
        text = header + newline + source.replace(/\r?\n$/, "");
      } else {
        const note = header.match(/\s+#[^\r\n]*/)?.[0] ?? "";
        text = JSON.stringify(value) + note;
      }
    } else if (typeof value === "string" && token?.type === "single-quoted-scalar" && !/[\r\n]/.test(value)) {
      text = "'" + value.replaceAll("'", "''") + "'";
    } else if (typeof value === "string" && token?.type === "double-quoted-scalar") {
      text = JSON.stringify(value);
    }
    const block = token?.type === "block-scalar" || ((isMap(node) || isSeq(node)) && !node.flow);
    const stop = block ? afterNode(node) : end;
    if (block && raw[stop - 1] === "\n") text += eol(start);
    if (start === end && raw[start - 1] === ":") text = " " + text;
    if (start === end && raw[start] === "#") text += " ";
    edits.push({ start, end: stop, text });
  }

  function remove(map: YAMLMap, keys: Set<string>) {
    const items = map.items;
    const deleted = (i: number) => keys.has(stringValue(items[i]?.key) ?? "");
    for (let i = 0; i < items.length; i++) {
      const pair = items[i];
      if (!pair || !deleted(i)) continue;
      const start = range(pair.key)[0];
      if (map.flow) {
        const previous = items[i - 1];
        while (i + 1 < items.length && deleted(i + 1)) i++;
        const next = items[i + 1];
        const last = items[i];
        edits.push({
          start: next || !previous ? start : range(previous.value ?? previous.key)[1],
          end: next ? range(next.key)[0] : range(last?.value ?? last?.key)[1], text: "",
        });
        continue;
      }
      const end = afterNode(pair.value ?? pair.key);
      const line = raw.slice(start, afterLine(start));
      const comment = line.match(/:\s*(?:\{.*\}\s+)?(#[^\r\n]*)/)?.[1];
      const prefix = raw.slice(lineStart(start), start);
      if (prefix.includes("-")) {
        const next = items[i + 1];
        const newline = eol(start);
        const note = comment ? newline + " ".repeat(column(start)) + comment : "";
        const suffix = raw[end - 1] === "\n" ? newline : "";
        edits.push({ start: start - 1, end, text: (next ? "" : " {}") + note + suffix });
      } else {
        edits.push({ start: lineStart(start), end,
          text: comment ? prefix + comment + (raw[end - 1] === "\n" ? eol(start) : "") : "" });
      }
    }
  }

  function insert(steps: YAMLSeq, index: number, step: InsertOp["step"]) {
    const token = steps.srcToken;
    if (token?.type === "block-seq") {
      const item = token.items[index];
      const dash = item?.start.find(t => t.type === "seq-item-ind");
      if (!dash) throw new Error("Missing YAML sequence indicator");
      const at = item?.start[0]?.offset ?? dash.offset;
      addLines(lineStart(at), dash.indent, "- " + fragment(step, widthOf(steps))
        .replaceAll("\n", "\n  "));
    } else {
      const at = range(steps.items[index])[0];
      edits.push({ start: at, end: at, text: fragment(step, widthOf(steps), true) + ", " });
    }
  }

  function finish() {
    // Inner maps and their parents may end on the same line.
    let needsSeparator = !raw.endsWith("\n") &&
      !edits.some(edit => edit.end === raw.length && !edit.text);
    for (const { at, text } of additions.sort((a, b) => b.indent - a.indent)) {
      const separator = at === raw.length && needsSeparator ? eol(at) : "";
      if (at === raw.length) needsSeparator = false;
      edits.push({ start: at, end: at, text: separator + text });
    }
    const result = edited(raw, edits);
    const output = raw.endsWith("\n") ? result : result.replace(/\r?\n$/, "");
    readDocument(output);
    return output;
  }
  return { add, expand, scalar, remove, insert, finish };
}

type InsertOp = Extract<YamlPatchOp, { kind: "insert-step-before" }>;
type InputOp = Extract<YamlPatchOp, { kind: "set-step-with-entry" | "delete-step-with-entry" }>;
type Editor = ReturnType<typeof sourceEditor>;

function updateFilters(root: YAMLMap, ops: TriggerOp[], editor: Editor) {
  if (!ops.length) return;
  const on = field(root, "on");
  if (unsafeField(root, "on") || hasUnsafeNode(on)) return (): Skip => "alias-or-merge-key";
  const names = parseTriggers(on).map(t => t.name);
  const updates = new Map<string, { "paths-ignore": readonly string[] }>();
  const reasons = new Map<TriggerOp, SkippedPatchReason>();
  for (const op of ops) {
    const targets = op.triggers.filter(name => names.includes(name));
    const eligible = targets.filter(name => {
      const config = field(on, name);
      return !updates.has(name) && (isMap(config) ? !config.has("paths") && !config.has(op.key)
        : config == null || (isScalar(config) && config.value === null));
    });
    if (!targets.length || new Set(names).size !== names.length) reasons.set(op, "anchor-not-found");
    else if (!eligible.length) reasons.set(op, "already-present");
    else for (const name of eligible) updates.set(name, { [op.key]: op.value });
  }
  if (isMap(on)) {
    for (const [name, fields] of updates) {
      const config = field(on, name);
      if (isMap(config)) editor.add(config, "paths-ignore", fields["paths-ignore"]);
      else editor.expand(on, name, fields);
    }
  } else if (updates.size) {
    editor.expand(root, "on", Object.fromEntries(names.map(name => [name, updates.get(name) ?? null])));
  }
  return (op: TriggerOp) => reasons.get(op);
}

function updateInputs(step: YAMLMap, ops: InputOp[], editor: Editor) {
  const inputs = field(step, "with");
  const deleted = new Set<string>();
  const added = new Map<string, unknown>();
  for (const op of ops) {
    if (op.kind === "delete-step-with-entry") deleted.add(op.key);
    else if (isMap(inputs) && inputs.has(op.key)) editor.scalar(inputs, op.key, op.value);
    else added.set(op.key, op.value);
  }
  if (!isMap(inputs)) return editor.expand(step, "with", Object.fromEntries(added));
  if (deleted.size === inputs.items.length) {
    if (!added.size) return editor.remove(step, new Set(["with"]));
    if (inputs.flow) return editor.scalar(step, "with", Object.fromEntries(added));
  }
  editor.remove(inputs, deleted);
  for (const [key, value] of added) editor.add(inputs, key, value);
}

function runEdits(source: string, { find, replace }: RunOp): TextEdit[] {
  const edits: TextEdit[] = [];
  if (!find) return edits;
  const protect = replace.includes(find);
  for (let at = 0; at < source.length;) {
    if (protect && source.startsWith(replace, at)) at += replace.length;
    else if (source.startsWith(find, at)) {
      edits.push({ start: at, end: at + find.length, text: replace });
      at += find.length;
    } else at++;
  }
  return edits;
}

function replayOffsets(original: readonly unknown[], insertions: InsertOp[]) {
  const replayed: InsertOp[] = [];
  for (const op of insertions) {
    const item = original[op.anchor.stepIndex + replayed.length];
    if (!isMap(item) || hasUnsafeNode(item) || !isDeepStrictEqual(item.toJSON(), op.step)) continue;
    const matches = original.filter(step => repo(stringValue(field(step, "uses")) ?? "") === repo(op.step.uses));
    if (matches.length === 1) replayed.push(op);
  }
  return (op: Extract<YamlPatchOp, { anchor: unknown }>) => {
    const k = op.anchor.stepIndex;
    return k + replayed.filter(insert => insert.anchor.stepIndex < k ||
      (op.kind !== "insert-step-before" && insert.anchor.stepIndex === k)).length;
  };
}

export function applyPatchOps(raw: string, ops: readonly YamlPatchOp[]): PatchApplyResult {
  const root: unknown = readDocument(raw).contents;
  const { jobs, index } = indexJobs(root);
  const editor = sourceEditor(raw, root);
  const appliedOps: YamlPatchOp[] = [];
  const reasons = new Map<number, SkippedPatchReason>();
  const unique: YamlPatchOp[] = [];
  const blocked = new Set<YamlPatchOp>();
  const spans = new Map<RunOp, TextEdit[]>();
  function checkConflicts(op: YamlPatchOp) {
    for (const other of unique) {
      if (op !== other && conflicts(op, other, spans)) {
        blocked.add(op);
        blocked.add(other);
      }
    }
  }
  for (const [i, op] of ops.entries()) {
    if (unique.some(other => isDeepStrictEqual(other, op))) {
      reasons.set(i, "duplicate-op");
      continue;
    }
    checkConflicts(op);
    unique.push(op);
  }

  const insertions = unique.filter((op): op is InsertOp => op.kind === "insert-step-before" && !blocked.has(op))
    .sort((a, b) => a.anchor.stepIndex - b.anchor.stepIndex);
  const offsets = new Map([...index].map(([id, { original }]) =>
    [id, replayOffsets(original, insertions.filter(op => op.anchor.jobId === id))]));
  function position(op: Extract<YamlPatchOp, { anchor: unknown }>) {
    return offsets.get(op.anchor.jobId)?.(op) ?? op.anchor.stepIndex;
  }
  for (const op of unique) {
    if (op.kind !== "replace-step-run") continue;
    const step = index.get(op.anchor.jobId)?.original[position(op)];
    spans.set(op, runEdits(stringValue(field(step, "run")) ?? "", op));
    checkConflicts(op);
  }

  const inputs = new Map<YAMLMap, InputOp[]>();
  const runs = new Map<YAMLMap, TextEdit[]>();
  const filters = isMap(root) && !unsafe(root) ? updateFilters(root,
    unique.filter((op): op is TriggerOp => op.kind === "set-on-trigger-field" && !blocked.has(op)), editor)
    : undefined;

  function apply(op: YamlPatchOp): Skip {
    if (blocked.has(op)) return "conflicting-op";
    if (unsafe(root)) return "alias-or-merge-key";
    if (!isMap(root)) return "anchor-not-found";
    if (op.kind === "set-top-level-entry") {
      const current = field(root, op.key);
      if (unsafeField(root, op.key) || hasUnsafeNode(current)) return "alias-or-merge-key";
      if (root.has(op.key)) {
        if (op.key === "concurrency" || !isScalar(current) || current.value === op.value
          || typeof op.value === "object" || typeof current.value !== typeof op.value) {
          return "already-present";
        }
        editor.scalar(root, op.key, op.value);
      } else editor.add(root, op.key, op.value, op.afterKey);
      return;
    }
    if (op.kind === "set-on-trigger-field") return filters?.(op);
    const id = op.kind === "set-job-field" ? op.jobId : op.anchor.jobId;
    const target = index.get(id);
    if (unsafeField(root, "jobs") || unsafeField(jobs, id)) return "alias-or-merge-key";
    if (!target || !isMap(target.job)) return "anchor-not-found";
    const { job, steps, original } = target;
    if (op.kind === "set-job-field") {
      if (unsafeField(job, op.key) || hasUnsafeNode(field(job, op.key))) return "alias-or-merge-key";
      if (job.has(op.key)) return "already-present";
      editor.add(job, op.key, op.value);
      return;
    }
    const at = position(op);
    const step = original[at];
    if (unsafeField(job, "steps") || unsafe(step)) return "alias-or-merge-key";
    if (!isSeq(steps) || !isMap(step)) return "anchor-not-found";
    switch (op.kind) {
      case "set-step-with-entry":
      case "delete-step-with-entry": {
        const map = field(step, "with");
        const current = field(map, op.key);
        if (unsafeField(step, "with") || unsafeField(map, op.key) || hasUnsafeNode(current)) {
          return "alias-or-merge-key";
        }
        if (op.kind === "delete-step-with-entry") {
          if (!isMap(map) || !map.has(op.key)) return "already-present";
        } else if ((isScalar(current) && current.value === op.value) ||
          (map != null && !isMap(map) && !(isScalar(map) && map.value === null))) return "already-present";
        inputs.set(step, [...inputs.get(step) ?? [], op]);
        return;
      }
      case "insert-step-before": {
        if (original.some(item => repo(stringValue(field(item, "uses")) ?? "") === repo(op.step.uses))) {
          return "already-present";
        }
        editor.insert(steps, at, op.step);
        return;
      }
      case "replace-step-run": {
        const run = field(step, "run");
        if (unsafeField(step, "run") || hasUnsafeNode(run)) return "alias-or-merge-key";
        const edits = spans.get(op) ?? [];
        if (!edits.length) return op.find && stringValue(run)?.includes(op.replace)
          ? "already-present" : "target-text-not-found";
        runs.set(step, [...runs.get(step) ?? [], ...edits]);
        return;
      }
      default: {
        const exhaustive: never = op;
        return exhaustive;
      }
    }
  }

  for (const op of unique.sort((a, b) => Number(a.kind === "insert-step-before") - Number(b.kind === "insert-step-before"))) {
    const reason = apply(op);
    if (reason) reasons.set(ops.indexOf(op), reason);
    else appliedOps.push(op);
  }
  for (const [step, changes] of inputs) updateInputs(step, changes, editor);
  for (const [step, changes] of runs) {
    const source = stringValue(field(step, "run")) ?? "";
    editor.scalar(step, "run", edited(source, changes), changes);
  }
  const skippedOps: SkippedPatchOp[] = ops.flatMap((op, i) => {
    const reason = reasons.get(i);
    return reason ? [{ op, reason }] : [];
  });
  return { raw: appliedOps.length ? editor.finish() : raw, appliedOps, skippedOps };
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
