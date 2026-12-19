import type { WorkflowTrigger } from "../types.js";
import { parseRuleId, type Rule, type SavingsEstimate, type TelemetryContext } from "./types.js";

const id = parseRuleId("missing-concurrency-cancel");
const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);
// Review events carry `pull_request.number` too, but cancelling or queueing them would change behavior.
// A called workflow shares the caller's `github.workflow`, so its group could deadlock the caller.
const UNSAFE_EVENTS = new Set(["pull_request_review", "pull_request_review_comment", "workflow_call"]);

function runsOnPush(trigger: WorkflowTrigger) {
  return trigger.types === undefined || trigger.types.includes("synchronize");
}

// `github.ref` is unique per pull request only for `pull_request` events.
const PULL_REQUEST_ONLY = {
  group: "${{ github.workflow }}-${{ github.ref }}",
  "cancel-in-progress": true,
};
// Grouping by event keeps `pull_request` and `pull_request_target` runs apart. Any other event
// gets its own group from `github.run_id`, so no push, tag or release run is ever cancelled
// or left pending behind another run.
const PULL_REQUEST_SCOPED = {
  group: "${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}",
  "cancel-in-progress": "${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}",
};

function savings(telemetry: TelemetryContext): SavingsEstimate {
  if (telemetry.kind === "offline" || !telemetry.workflowProfile || telemetry.workflowProfile.prRunCount === 0) return { kind: "offline-unmeasured" };
  const { supersededWaste, monthlySupersededWaste } = telemetry.workflowProfile;
  return {
    kind: "measured",
    observed: supersededWaste,
    ...(monthlySupersededWaste ? { monthly: monthlySupersededWaste } : {}),
  };
}

export const missingConcurrencyCancel: Rule = {
  id,
  tier: "safe",
  description: "Cancel superseded pull request runs with a top-level concurrency group",
  evaluate({ workflow, telemetry }) {
    const prTriggers = workflow.triggers.filter(trigger => PR_EVENTS.has(trigger.name));
    if (!prTriggers.length || workflow.triggers.some(trigger => UNSAFE_EVENTS.has(trigger.name))) return [];
    if (prTriggers.some(trigger => !runsOnPush(trigger))) return [];
    if (workflow.hasTopLevelConcurrency || workflow.jobs.every(job => job.hasConcurrency)) return [];
    const value = workflow.triggers.every(trigger => trigger.name === "pull_request") ? PULL_REQUEST_ONLY : PULL_REQUEST_SCOPED;
    return [{
      ruleId: id, tier: "safe", path: workflow.path, savings: savings(telemetry),
      message: "Cancel in-progress runs superseded by a newer push to the same pull request",
      ops: [{ kind: "set-top-level-entry", key: "concurrency", afterKey: "on", value }],
    }];
  },
};
