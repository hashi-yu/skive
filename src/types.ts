export type RepoSlug = string & { readonly __brand: "RepoSlug" };
export type WorkflowPath = string & { readonly __brand: "WorkflowPath" };
export type RuleId = string & { readonly __brand: "RuleId" };

export function isRepoSlug(input: unknown): input is RepoSlug {
  return typeof input === "string"
    && !input.includes("..")
    && /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*\/(?!\.$)[a-zA-Z0-9_.-]{1,100}$/.test(input)
    && input.indexOf("/") <= 39;
}

export function parseRepoSlug(input: unknown): RepoSlug {
  if (!isRepoSlug(input)) throw new TypeError("Expected a GitHub owner/repo slug");
  return input;
}

export function isWorkflowPath(input: unknown): input is WorkflowPath {
  return typeof input === "string"
    && !input.includes("..")
    && /^\.github\/workflows\/[^/\\\x00-\x1f\x7f]+\.ya?ml$/.test(input);
}

export function parseWorkflowPath(input: unknown): WorkflowPath {
  if (!isWorkflowPath(input)) throw new TypeError("Expected a relative workflow YAML path");
  return input;
}

export function isRuleId(input: unknown): input is RuleId {
  return typeof input === "string" && /^[a-z][a-z0-9-]*$/.test(input);
}

export function parseRuleId(input: unknown): RuleId {
  if (!isRuleId(input)) throw new TypeError("Expected a lowercase rule ID");
  return input;
}

export type RuleTier = "safe" | "advisory";

export interface StepAnchor {
  readonly jobId: string;
  readonly stepIndex: number;
}

export interface WorkflowTrigger {
  readonly name: string;
  readonly hasPaths: boolean;
  readonly hasPathsIgnore: boolean;
  readonly types?: readonly string[];
}

type StepInput = string | boolean | number;

export interface ParsedStep {
  readonly anchor: StepAnchor;
  readonly name?: string;
  readonly uses?: string;
  readonly with?: Readonly<Record<string, StepInput>>;
  readonly run?: string;
  readonly workingDirectory?: string;
}

export interface ParsedJob {
  readonly id: string;
  readonly name?: string;
  readonly runsOn?: string | readonly string[];
  readonly uses?: string;
  readonly timeoutMinutes?: number | string;
  readonly hasConcurrency: boolean;
  readonly workingDirectory?: string;
  readonly steps: readonly ParsedStep[];
}

export interface ParsedWorkflow {
  readonly path: WorkflowPath;
  readonly raw: string;
  readonly name?: string;
  readonly triggers: readonly WorkflowTrigger[];
  readonly hasTopLevelConcurrency: boolean;
  readonly jobs: readonly ParsedJob[];
}

export type YamlPatchOp =
  | {
      readonly kind: "set-top-level-entry";
      readonly key: string;
      readonly value: StepInput | Readonly<Record<string, StepInput>>;
      readonly afterKey?: string;
    }
  | {
      readonly kind: "set-on-trigger-field";
      readonly triggers: readonly ("pull_request" | "push")[];
      readonly key: "paths-ignore";
      readonly value: readonly string[];
    }
  | {
      readonly kind: "set-job-field";
      readonly jobId: string;
      readonly key: "timeout-minutes";
      readonly value: number;
    }
  | {
      readonly kind: "set-step-with-entry";
      readonly anchor: StepAnchor;
      readonly key: string;
      readonly value: StepInput;
    }
  | {
      readonly kind: "delete-step-with-entry";
      readonly anchor: StepAnchor;
      readonly key: string;
    }
  | {
      readonly kind: "insert-step-before";
      readonly anchor: StepAnchor;
      readonly step: {
        readonly name?: string;
        readonly uses: string;
        readonly with?: Readonly<Record<string, StepInput>>;
      };
    }
  | {
      readonly kind: "replace-step-run";
      readonly anchor: StepAnchor;
      readonly find: string;
      readonly replace: string;
    };

export type SkippedPatchReason =
  | "alias-or-merge-key"
  | "conflicting-op"
  | "duplicate-op"
  | "anchor-not-found"
  | "target-text-not-found"
  | "already-present";

export interface SkippedPatchOp {
  readonly op: YamlPatchOp;
  readonly reason: SkippedPatchReason;
}

export interface PatchApplyResult {
  readonly raw: string;
  readonly appliedOps: readonly YamlPatchOp[];
  readonly skippedOps: readonly SkippedPatchOp[];
}

export type RunnerOs = "linux" | "windows" | "macos";
export type RunnerPricing = Readonly<Record<RunnerOs, {
  readonly multiplier: number;
  readonly usdPerMinute: number;
}>>;

export const DEFAULT_RUNNER_PRICING: RunnerPricing = {
  linux: { multiplier: 1, usdPerMinute: 0.008 },
  windows: { multiplier: 2, usdPerMinute: 0.016 },
  macos: { multiplier: 10, usdPerMinute: 0.08 },
};

export interface StepRun {
  readonly name: string;
  readonly number: number;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
}

export interface JobRun {
  readonly id: number;
  readonly name: string;
  readonly runnerOs: RunnerOs;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly steps: readonly StepRun[];
}

export interface WorkflowRun {
  readonly id: number;
  readonly workflowId: number;
  readonly path: WorkflowPath;
  readonly event: string;
  readonly headBranch: string;
  readonly prNumber?: number;
  readonly conclusion?: string;
  readonly createdAtMs: number;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly jobs: readonly JobRun[];
}

export interface StepMetrics {
  readonly jobName: string;
  readonly stepName: string;
  readonly runnerOs?: RunnerOs;
  readonly sampleCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

interface Savings {
  readonly minutes: number;
  readonly usd: number;
}

export interface WorkflowProfile {
  readonly workflowId: number;
  readonly path: WorkflowPath;
  readonly runCount: number;
  readonly executedRunCount?: number;
  readonly prRunCount?: number;
  readonly observedSpanDays: number;
  readonly queueMs: number;
  readonly executionMs: number;
  readonly steps: readonly StepMetrics[];
  readonly supersededWaste: Savings;
  readonly monthlySupersededWaste?: Savings;
}

export interface RepoProfile {
  readonly repo: RepoSlug;
  readonly pricing: RunnerPricing;
  readonly workflows: readonly WorkflowProfile[];
}

export type TelemetryContext =
  | {
      readonly kind: "live";
      readonly repoProfile: RepoProfile;
      readonly workflowProfile?: WorkflowProfile;
    }
  | { readonly kind: "offline" };

export type SavingsEstimate =
  | { readonly kind: "measured"; readonly observed: Savings; readonly monthly?: Savings }
  | { readonly kind: "estimated"; readonly monthly: Savings; readonly basis: string }
  | { readonly kind: "risk-guard"; readonly reason: string }
  | { readonly kind: "offline-unmeasured" };

export interface RuleContext {
  readonly workflow: ParsedWorkflow;
  readonly repoFiles: ReadonlySet<string>;
  readonly telemetry: TelemetryContext;
}

export interface Finding {
  readonly ruleId: RuleId;
  readonly tier: RuleTier;
  readonly path: WorkflowPath;
  readonly message: string;
  readonly ops: readonly YamlPatchOp[];
  readonly savings: SavingsEstimate;
}

export interface Rule {
  readonly id: RuleId;
  readonly tier: RuleTier;
  readonly description: string;
  readonly evaluate: (ctx: RuleContext) => readonly Finding[];
}
