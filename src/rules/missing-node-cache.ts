import {
  actionRepo, cacheDependencyDir, estimateStepCacheSavings, hasFileInDir, hasMatchingFileInDir, invokes, parseRuleId,
  runnerOs, stepNamePattern, type Finding, type ParsedJob, type ParsedStep, type Rule, type RuleContext,
  type YamlPatchOp,
} from "./types.js";

const id = parseRuleId("missing-node-cache");

const MANAGERS = [
  { name: "pnpm", lockfiles: ["pnpm-lock.yaml"], command: /\bpnpm\b/ },
  { name: "yarn", lockfiles: ["yarn.lock"], command: /\byarn\b/ },
  { name: "npm", lockfiles: ["package-lock.json", "npm-shrinkwrap.json"], command: /(?<![\w-])npm\b/ },
] as const;
type Manager = (typeof MANAGERS)[number];

const INSTALL = /(?<![\w-])(?:(?:npm|pnpm) (?:ci|install|i)|yarn(?: install)?(?=\s*(?:$|-|&|;|\|)))(?![\w-])/;
const COREPACK = /\bcorepack enable\b/;
const GLOBAL_PNPM = /\bnpm (?:i|install) (?:-g|--global) pnpm\b/;

// setup-node runs the package manager to find its cache, so it must already work at that step.
function isAvailable(manager: Manager, earlier: readonly ParsedStep[], dir: string, repoFiles: ReadonlySet<string>) {
  const corepack = earlier.some(step => invokes(step, COREPACK));
  switch (manager.name) {
    case "pnpm":
      return corepack || earlier.some(step => actionRepo(step.uses) === "pnpm/action-setup" || invokes(step, GLOBAL_PNPM));
    case "yarn":
      // Hosted runners ship Yarn 1. A Yarn 2+ project needs corepack or a committed release.
      return corepack || !hasFileInDir(repoFiles, dir, ".yarnrc.yml")
        || hasMatchingFileInDir(repoFiles, `${dir}/.yarn/releases`, /^yarn-.*\.c?js$/);
    case "npm":
      return true;
    default: {
      const exhaustive: never = manager;
      return exhaustive;
    }
  }
}

function detectManager(job: ParsedJob, step: ParsedStep, dir: string, repoFiles: ReadonlySet<string>) {
  const present = MANAGERS.flatMap(manager => {
    const lockfile = manager.lockfiles.find(file => hasFileInDir(repoFiles, dir, file));
    return lockfile === undefined ? [] : [{ manager, lockfile }];
  });
  const used = present.length > 1
    ? present.filter(({ manager }) => job.steps.some(other => invokes(other, manager.command)))
    : present;
  const [only] = used;
  if (used.length !== 1 || only === undefined) return undefined;
  return isAvailable(only.manager, job.steps.slice(0, step.anchor.stepIndex), dir, repoFiles) ? only : undefined;
}

function patch(step: ParsedStep, dir: string, manager: Manager, lockfile: string): YamlPatchOp[] {
  const ops: YamlPatchOp[] = [{ kind: "set-step-with-entry", anchor: step.anchor, key: "cache", value: manager.name }];
  // setup-node only looks for a lockfile in the workspace root unless told otherwise.
  if (dir && step.with?.["cache-dependency-path"] === undefined) {
    ops.push({ kind: "set-step-with-entry", anchor: step.anchor, key: "cache-dependency-path", value: `${dir}/${lockfile}` });
  }
  return ops;
}

function evaluateStep({ workflow, repoFiles, telemetry }: RuleContext, job: ParsedJob, step: ParsedStep): Finding[] {
  if (actionRepo(step.uses) !== "actions/setup-node" || step.with?.["cache"] !== undefined
    || step.with?.["package-manager-cache"] !== undefined) return [];
  // setup-node's post step can fail when no later step ever populates the cache directory.
  const installs = job.steps.slice(step.anchor.stepIndex + 1).filter(later => invokes(later, INSTALL));
  const dir = cacheDependencyDir(job, step);
  const detected = dir === undefined || !installs.length ? undefined : detectManager(job, step, dir, repoFiles);
  if (dir === undefined || detected === undefined) return [];
  const { manager, lockfile } = detected;
  return [{
    ruleId: id, tier: "safe", path: workflow.path,
    message: `Enable setup-node's built-in ${manager.name} cache in job "${job.id}"`,
    ops: patch(step, dir, manager, lockfile),
    savings: estimateStepCacheSavings(telemetry, job.name ?? job.id, stepNamePattern(installs), 0.3,
      `assumes a warm ${manager.name} cache shortens dependency installs by 30%`, runnerOs(job)),
  }];
}

export const missingNodeCache: Rule = {
  id,
  tier: "safe",
  description: "Enable actions/setup-node dependency caching for the committed lockfile",
  evaluate(ctx) {
    return ctx.workflow.jobs.flatMap(job => job.steps.flatMap(step => evaluateStep(ctx, job, step)));
  },
};
