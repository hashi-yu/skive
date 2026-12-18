import type { ParsedJob, ParsedStep, RunnerOs, SavingsEstimate, TelemetryContext } from "../types.js";

export type {
  Finding, ParsedJob, ParsedStep, Rule, RuleContext, RuleId, RuleTier, SavingsEstimate,
  TelemetryContext, YamlPatchOp,
} from "../types.js";
export { parseRuleId } from "../types.js";

export function normalizeRepoDir(dir: string | undefined): string {
  return (dir ?? "").split("/").filter(part => part !== "" && part !== ".").join("/");
}

function repoPath(dir: string | undefined, filename: string) {
  const base = normalizeRepoDir(dir);
  return base ? `${base}/${filename}` : filename;
}

export function hasFileInDir(repoFiles: ReadonlySet<string>, dir: string | undefined, filename: string): boolean {
  return repoFiles.has(repoPath(dir, filename));
}

export function hasMatchingFileInDir(repoFiles: ReadonlySet<string>, dir: string | undefined, pattern: RegExp): boolean {
  const prefix = repoPath(dir, "");
  for (const file of repoFiles) {
    const name = file.slice(prefix.length);
    if (file.startsWith(prefix) && !name.includes("/") && pattern.test(name)) return true;
  }
  return false;
}

// Setup actions hash dependency files from `cache-dependency-path`, else from the workspace root.
// Returns undefined when that path is a glob or list whose directory cannot be known statically.
export function cacheDependencyDir(job: ParsedJob, step: ParsedStep): string | undefined {
  const path = step.with?.["cache-dependency-path"];
  if (path === undefined) return normalizeRepoDir(step.workingDirectory ?? job.workingDirectory);
  if (typeof path !== "string" || /[*?[\]{}!\n]/.test(path)) return undefined;
  const file = normalizeRepoDir(path);
  return file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
}

export function actionRepo(uses: string | undefined): string | undefined {
  return uses?.match(/^([\w-]+\/[\w.-]+)(?:\/[^@]*)?@/)?.[1]?.toLowerCase();
}

export function runnerOs(job: ParsedJob): RunnerOs {
  const labels = typeof job.runsOn === "string" ? job.runsOn : job.runsOn?.join(" ") ?? "";
  if (/windows/i.test(labels)) return "windows";
  return /macos|osx/i.test(labels) ? "macos" : "linux";
}

export function invokes(step: ParsedStep, pattern: RegExp): boolean {
  return step.run !== undefined && step.run.split(/\r?\n/).some(line => !/^\s*#/.test(line) && pattern.test(line));
}

// GitHub reports an unnamed step as "Run <first line of run>" or "Run <uses>".
export function telemetryStepName(step: ParsedStep): string | undefined {
  if (step.name !== undefined) return step.name;
  const line = step.run?.split(/\r?\n/).map(text => text.trim()).find(Boolean) ?? step.uses;
  return line === undefined ? undefined : `Run ${line}`;
}

export function stepNamePattern(steps: readonly ParsedStep[]): RegExp {
  const names = steps.flatMap(step => telemetryStepName(step) ?? []);
  return new RegExp(`^(?:${names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);
}

export function estimateStepCacheSavings(
  telemetry: TelemetryContext,
  jobName: string | undefined,
  stepPattern: RegExp,
  reductionFactor: number,
  basisLabel: string,
  os: RunnerOs = "linux",
): SavingsEstimate {
  if (telemetry.kind === "offline") return { kind: "offline-unmeasured" };
  const profile = telemetry.workflowProfile;
  if (!profile || profile.runCount < 2) return { kind: "offline-unmeasured" };
  // A matrix leg is reported as "<job name> (<matrix values>)".
  const steps = profile.steps.filter(step =>
    (jobName === undefined || step.jobName === jobName || step.jobName.startsWith(`${jobName} (`))
    && stepPattern.test(step.stepName));
  if (!steps.length) return { kind: "offline-unmeasured" };
  const p50Ms = steps.reduce((total, step) => total + step.p50Ms, 0);
  const monthlyRuns = profile.runCount * (30 / Math.max(7, profile.observedSpanDays));
  const minutes = (p50Ms / 60_000) * reductionFactor * monthlyRuns;
  return {
    kind: "estimated",
    monthly: { minutes, usd: minutes * telemetry.repoProfile.pricing[os].usdPerMinute },
    basis: `${basisLabel}; measured p50 ${(p50Ms / 1000).toFixed(1)}s across ${steps.length} step(s) over ${profile.runCount} runs`,
  };
}
