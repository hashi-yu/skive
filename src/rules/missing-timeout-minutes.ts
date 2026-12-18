import { parseRuleId, type Rule, type TelemetryContext } from "./types.js";

const id = parseRuleId("missing-timeout-minutes");

function timeoutMinutes(telemetry: TelemetryContext) {
  const executionMs = telemetry.kind === "live" ? telemetry.workflowProfile?.executionMs : undefined;
  if (executionMs === undefined || executionMs <= 10 * 60_000) return 30;
  // Keep at least 50% headroom under the 180-minute cap.
  if (executionMs > 120 * 60_000) return undefined;
  return Math.min(180, Math.max(30, Math.ceil((executionMs / 60_000) * 3 / 5) * 5));
}

export const missingTimeoutMinutes: Rule = {
  id,
  tier: "safe",
  description: "Cap jobs without `timeout-minutes` below GitHub's 360-minute default",
  evaluate({ workflow, telemetry }) {
    const value = timeoutMinutes(telemetry);
    if (value === undefined) return [];
    // GitHub rejects `timeout-minutes` on jobs that call a reusable workflow.
    return workflow.jobs.filter(job => job.uses === undefined && job.timeoutMinutes === undefined).map(job => ({
      ruleId: id, tier: "safe", path: workflow.path,
      message: `Job "${job.id}" has no timeout-minutes, so a hung run bills up to 360 minutes`,
      ops: [{ kind: "set-job-field", jobId: job.id, key: "timeout-minutes", value }],
      savings: { kind: "risk-guard", reason: "Caps runaway jobs that otherwise default to 360 billable minutes" },
    }));
  },
};
