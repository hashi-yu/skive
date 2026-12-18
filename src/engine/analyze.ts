import { ALL_RULES } from "../rules/index.js";
import type {
  Finding, RepoProfile, Rule, SkippedPatchOp, TelemetryContext, WorkflowPath, WorkflowProfile, YamlPatchOp,
} from "../types.js";
import { applyPatchOps, createUnifiedDiff, parseWorkflow } from "../yaml/document.js";

export interface WorkflowInput {
  readonly path: WorkflowPath;
  readonly raw: string;
}

export type EngineTelemetry =
  | { readonly kind: "live"; readonly repoProfile: RepoProfile }
  | { readonly kind: "offline" };

export interface AnalyzeOptions {
  readonly includeAdvisory?: boolean;
  readonly rules?: readonly Rule[];
}

export interface WorkflowAnalysis {
  readonly path: WorkflowPath;
  readonly raw: string;
  readonly patchedRaw: string;
  readonly diff: string;
  readonly advisoryPreviewDiff: string;
  readonly findings: readonly Finding[];
  readonly appliedFindings: readonly Finding[];
  readonly suggestedFindings: readonly Finding[];
  readonly appliedOps: readonly YamlPatchOp[];
  readonly skippedOps: readonly SkippedPatchOp[];
}

export interface AnalysisResult {
  readonly workflows: readonly WorkflowAnalysis[];
  readonly findings: readonly Finding[];
  readonly appliedFindings: readonly Finding[];
  readonly suggestedFindings: readonly Finding[];
}

function bindTelemetry(telemetry: EngineTelemetry, path: WorkflowPath): TelemetryContext {
  if (telemetry.kind === "offline") return telemetry;
  let workflowProfile: WorkflowProfile | undefined;
  for (const profile of telemetry.repoProfile.workflows) {
    if (profile.path === path && (!workflowProfile || profile.workflowId > workflowProfile.workflowId)) {
      workflowProfile = profile;
    }
  }
  return { kind: "live", repoProfile: telemetry.repoProfile, ...(workflowProfile ? { workflowProfile } : {}) };
}

function analyzeWorkflow(
  { path, raw }: WorkflowInput,
  repoFiles: ReadonlySet<string>,
  telemetry: EngineTelemetry,
  rules: readonly Rule[],
  includeAdvisory: boolean,
): WorkflowAnalysis {
  const context = { workflow: parseWorkflow(path, raw), repoFiles, telemetry: bindTelemetry(telemetry, path) };
  const findings = rules.flatMap(rule => rule.evaluate(context));
  const appliedFindings = includeAdvisory ? findings : findings.filter(finding => finding.tier === "safe");
  const suggestedFindings = includeAdvisory ? [] : findings.filter(finding => finding.tier !== "safe");
  const patch = applyPatchOps(raw, appliedFindings.flatMap(finding => finding.ops));
  // Step anchors index the original workflow, so the preview applies every op to `raw` and is
  // compared against the safe result rather than stacking advisory ops onto `patchedRaw`.
  const preview = suggestedFindings.length ? applyPatchOps(raw, findings.flatMap(finding => finding.ops)) : patch;
  const advisoryOps = new Set(suggestedFindings.flatMap(finding => finding.ops));
  const skippedOps = [...patch.skippedOps];
  const seen = new Set(skippedOps.map(({ op }) => op));
  for (const skipped of preview.skippedOps) {
    if (advisoryOps.has(skipped.op) && !seen.has(skipped.op)) {
      skippedOps.push(skipped);
      seen.add(skipped.op);
    }
  }
  return {
    path, raw, patchedRaw: patch.raw,
    diff: createUnifiedDiff(path, raw, patch.raw),
    advisoryPreviewDiff: createUnifiedDiff(path, patch.raw, preview.raw),
    findings, appliedFindings, suggestedFindings,
    appliedOps: patch.appliedOps,
    skippedOps,
  };
}

export function analyzeWorkflows(
  inputs: readonly WorkflowInput[],
  repoFiles: ReadonlySet<string>,
  telemetry: EngineTelemetry,
  options: AnalyzeOptions = {},
): AnalysisResult {
  const rules = options.rules ?? ALL_RULES;
  const workflows = inputs.map(input =>
    analyzeWorkflow(input, repoFiles, telemetry, rules, options.includeAdvisory ?? false));
  return {
    workflows,
    findings: workflows.flatMap(workflow => workflow.findings),
    appliedFindings: workflows.flatMap(workflow => workflow.appliedFindings),
    suggestedFindings: workflows.flatMap(workflow => workflow.suggestedFindings),
  };
}
