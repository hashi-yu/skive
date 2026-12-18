import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

// Plain `node` resolves only the real `.ts` file, while `tsc` types the module through its `.js` specifier.
const { parseRuleId }: typeof import("../src/types.js") = await import(new URL("../src/types.ts", import.meta.url).href);

const USAGE = "Usage: node scripts/new-rule.ts <rule-id> [--tier safe|advisory]";

function ruleSource(id: string, name: string, tier: string) {
  return `import { actionRepo, parseRuleId, type Rule } from "./types.js";

const id = parseRuleId("${id}");

// TODO: replace this example, which sets \`example-input\` on \`example/action\` steps that omit it.
export const ${name}: Rule = {
  id,
  tier: "${tier}",
  description: "TODO: describe what ${id} detects and patches",
  evaluate({ workflow }) {
    return workflow.jobs.flatMap(job => job.steps.flatMap(step => {
      if (actionRepo(step.uses) !== "example/action" || step.with?.["example-input"] !== undefined) return [];
      return [{
        ruleId: id, tier: "${tier}", path: workflow.path,
        message: \`Set example-input on example/action in job "\${job.id}"\`,
        ops: [{ kind: "set-step-with-entry", anchor: step.anchor, key: "example-input", value: true }],
        savings: { kind: "offline-unmeasured" },
      }];
    }));
  },
};
`;
}

function testSource(id: string, name: string) {
  return `import { describe, expect, it } from "vitest";
import { ${name} as rule } from "../../src/rules/${id}.js";
import { parseWorkflowPath, type TelemetryContext } from "../../src/types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../../src/yaml/document.js";

const path = parseWorkflowPath(".github/workflows/ci.yml");
const offline: TelemetryContext = { kind: "offline" };

function run(raw: string, repoFiles: ReadonlySet<string> = new Set()) {
  const findings = rule.evaluate({ workflow: parseWorkflow(path, raw), repoFiles, telemetry: offline });
  const result = applyPatchOps(raw, findings.flatMap(finding => finding.ops));
  return { findings, result, diff: createUnifiedDiff(path, raw, result.raw) };
}

const raw = \`on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: example/action@v1
\`;

const compliant = \`on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: example/action@v1
        with:
          example-input: false
\`;

describe("${id}", () => {
  it("detects and patches the workflow", () => {
    const { findings, result, diff } = run(raw);
    expect(findings.map(finding => finding.ruleId)).toEqual(["${id}"]);
    expect(result.skippedOps).toEqual([]);
    expect(diff).toBe(\`--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -4,3 +4,5 @@
     runs-on: ubuntu-latest
     steps:
       - uses: example/action@v1
+        with:
+          example-input: true
\`);
  });

  it("ignores workflows that already comply", () => {
    expect(run(compliant).findings).toEqual([]);
  });

  it("finds nothing to change after its own patch", () => {
    const second = run(run(raw).result.raw);
    expect(second.findings).toEqual([]);
    expect(second.diff).toBe("");
  });
});
`;
}

function main(args: string[]): number {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { tier: { type: "string", default: "safe" } },
  });
  const [input, ...extra] = positionals;
  const { tier } = values;
  if (input === undefined || extra.length || (tier !== "safe" && tier !== "advisory")) {
    console.error(USAGE);
    return 1;
  }
  let id: string;
  try {
    id = parseRuleId(input);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}: ${input}\n${USAGE}`);
    return 1;
  }
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
    console.error(`Rule IDs are kebab-case words separated by single hyphens: ${id}`);
    return 1;
  }
  const name = id.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase());
  const files = [
    { path: `src/rules/${id}.ts`, source: ruleSource(id, name, tier) },
    { path: `tests/rules/${id}.test.ts`, source: testSource(id, name) },
  ];
  const root = new URL("../", import.meta.url);
  const existing = files.filter(file => existsSync(new URL(file.path, root)));
  if (existing.length) {
    console.error(`Refusing to overwrite ${existing.map(file => file.path).join(" and ")}`);
    return 1;
  }
  for (const file of files) writeFileSync(new URL(file.path, root), file.source, { flag: "wx" });
  const list = tier === "safe" ? "SAFE_RULES" : "ADVISORY_RULES";
  console.log(`Created ${files.map(file => file.path).join(" and ")}.

Register the rule in src/rules/index.ts:
  import { ${name} } from "./${id}.js";
  then add ${name} to ${list}.

Verify with: pnpm typecheck && pnpm test tests/rules/${id}.test.ts`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
