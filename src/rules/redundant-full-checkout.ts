import {
  actionRepo, estimateStepCacheSavings, invokes, parseRuleId, runnerOs, stepNamePattern,
  type ParsedJob, type Rule, type RuleContext,
} from "./types.js";

const id = parseRuleId("redundant-full-checkout");
// File names and job ids join words with `_`, which `\b` treats as part of the word.
const RELEASE_WORDS = /(?<![a-z0-9])(?:release|publish|deploy|changelog|semantic-release|changesets|tag|version)(?![a-z0-9])/i;
const HISTORY_ACTIONS = new Set([
  "changesets/action", "softprops/action-gh-release", "cycjimmy/semantic-release-action",
  "google-github-actions/release-please-action", "sonarsource/sonarqube-scan-action", "codecov/codecov-action",
]);
const HISTORY_COMMANDS =
  /\bgit\b[^;&|\n]*\s(?:describe|log|diff|rev-list|merge-base|tag)\b|\bsemantic-release\b|\bchangesets?\b|\brelease-it\b/;

function needsHistory({ workflow }: RuleContext, job: ParsedJob) {
  return [workflow.path, workflow.name, job.id, job.name].some(text => text !== undefined && RELEASE_WORDS.test(text))
    || workflow.triggers.some(trigger => trigger.name === "release")
    || job.steps.some(step => HISTORY_ACTIONS.has(actionRepo(step.uses) ?? "") || invokes(step, HISTORY_COMMANDS));
}

export const redundantFullCheckout: Rule = {
  id,
  tier: "advisory",
  description: "Shallow-clone actions/checkout when no step needs the full git history",
  evaluate(ctx) {
    const { workflow, telemetry } = ctx;
    return workflow.jobs.flatMap(job => needsHistory(ctx, job) ? [] : job.steps.flatMap(step => {
      const depth = step.with?.["fetch-depth"];
      if (actionRepo(step.uses) !== "actions/checkout" || (depth !== 0 && depth !== "0")) return [];
      return [{
        ruleId: id, tier: "advisory", path: workflow.path,
        message: `Shallow-clone actions/checkout in job "${job.id}" unless a step needs older commits or tags`,
        ops: [{ kind: "delete-step-with-entry", anchor: step.anchor, key: "fetch-depth" }],
        savings: estimateStepCacheSavings(telemetry, job.name ?? job.id, stepNamePattern([step]), 0.5,
          "assumes a shallow clone shortens a full-history checkout by 50%", runnerOs(job)),
      }];
    }));
  },
};
