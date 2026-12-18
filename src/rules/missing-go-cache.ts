import {
  actionRepo, cacheDependencyDir, estimateStepCacheSavings, hasFileInDir, invokes, parseRuleId, runnerOs,
  stepNamePattern, type Finding, type ParsedJob, type ParsedStep, type Rule, type RuleContext, type YamlPatchOp,
} from "./types.js";

const id = parseRuleId("missing-go-cache");
const GO = /\bgo (?:build|test|vet|run|install|generate|mod|list)\b/;

function evaluateStep({ workflow, repoFiles, telemetry }: RuleContext, job: ParsedJob, step: ParsedStep): Finding[] {
  if (actionRepo(step.uses) !== "actions/setup-go" || step.with?.["cache"] !== undefined) return [];
  const dir = cacheDependencyDir(job, step);
  // setup-go@v3 fails the step when its cache key file is missing, so require both module files.
  if (dir === undefined || !hasFileInDir(repoFiles, dir, "go.mod") || !hasFileInDir(repoFiles, dir, "go.sum")) return [];
  const ops: YamlPatchOp[] = [{ kind: "set-step-with-entry", anchor: step.anchor, key: "cache", value: true }];
  if (dir && step.with?.["cache-dependency-path"] === undefined) {
    ops.push({ kind: "set-step-with-entry", anchor: step.anchor, key: "cache-dependency-path", value: `${dir}/go.sum` });
  }
  return [{
    ruleId: id, tier: "safe", path: workflow.path, ops,
    message: `Enable setup-go's built-in module and build cache in job "${job.id}"`,
    savings: estimateStepCacheSavings(telemetry, job.name ?? job.id,
      stepNamePattern(job.steps.filter(other => invokes(other, GO))), 0.3,
      "assumes a warm Go module and build cache shortens go steps by 30%", runnerOs(job)),
  }];
}

export const missingGoCache: Rule = {
  id,
  tier: "safe",
  description: "Enable actions/setup-go module and build caching when go.mod is committed",
  evaluate(ctx) {
    return ctx.workflow.jobs.flatMap(job => job.steps.flatMap(step => evaluateStep(ctx, job, step)));
  },
};
