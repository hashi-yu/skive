import type { RunnerOs, RunnerPricing, TelemetryContext } from "../types.js";
import { parseRuleId, runnerOs, type ParsedJob, type Rule, type SavingsEstimate } from "./types.js";

const id = parseRuleId("missing-paths-ignore");
const FILTERABLE = ["push", "pull_request"] as const;
const IGNORED = ["**/*.md", "docs/**"];
const DOCS_ONLY_SHARE = 0.1;
// File names join words with `_`, which `\b` treats as part of the word.
const EXEMPT_WORDS = /(?<![a-z0-9])(?:docs|release|publish|pages|label|triage|stale|deploy)(?![a-z0-9])/i;

// Ties go to the cheaper runner so the estimate never overstates savings.
function dominantOs(jobs: readonly ParsedJob[], pricing: RunnerPricing): RunnerOs {
  const oses = jobs.map(runnerOs);
  const count = (os: RunnerOs) => oses.filter(other => other === os).length;
  return oses.reduce<RunnerOs>((best, os) => {
    const lead = count(os) - count(best);
    return lead > 0 || (lead === 0 && pricing[os].usdPerMinute < pricing[best].usdPerMinute) ? os : best;
  }, "linux");
}

function savings(telemetry: TelemetryContext, jobs: readonly ParsedJob[]): SavingsEstimate {
  if (telemetry.kind === "offline") return { kind: "offline-unmeasured" };
  const profile = telemetry.workflowProfile;
  const executedRuns = profile?.executedRunCount ?? profile?.runCount ?? 0;
  if (!profile || executedRuns < 2 || profile.executionMs <= 0) return { kind: "offline-unmeasured" };
  const { pricing } = telemetry.repoProfile;
  const os = dominantOs(jobs, pricing);
  const monthlyRuns = executedRuns * (30 / Math.max(7, profile.observedSpanDays));
  const minutes = DOCS_ONLY_SHARE * (profile.executionMs / 60_000) * monthlyRuns;
  return {
    kind: "estimated",
    monthly: { minutes, usd: minutes * pricing[os].usdPerMinute },
    basis: `assumes 10% of runs only change Markdown or docs/ files; measured execution p50 `
      + `${(profile.executionMs / 1000).toFixed(1)}s over ${executedRuns} runs at ${os} runner rates`,
  };
}

export const missingPathsIgnore: Rule = {
  id,
  tier: "advisory",
  description: "Skip push and pull_request runs that only change Markdown or docs/ files",
  evaluate({ workflow, telemetry }) {
    const triggers = FILTERABLE.filter(name => workflow.triggers.some(trigger =>
      trigger.name === name && !trigger.hasPaths && !trigger.hasPathsIgnore));
    const jobs = workflow.jobs.filter(job => job.uses === undefined);
    if (!triggers.length || [workflow.path, workflow.name].some(text => text !== undefined && EXEMPT_WORDS.test(text))
      || !jobs.some(job => job.steps.some(step => step.run !== undefined))) return [];
    return [{
      ruleId: id, tier: "advisory", path: workflow.path,
      message: `Skip ${triggers.join(" and ")} runs that only change Markdown or docs/ files, `
        + "unless a required status check depends on this workflow",
      ops: [{ kind: "set-on-trigger-field", triggers, key: "paths-ignore", value: IGNORED }],
      savings: savings(telemetry, jobs),
    }];
  },
};
