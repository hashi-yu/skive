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

// Keep quoted and escaped words opaque, while still descending into double-quoted command
// substitutions (`"$(...)"` / `` "`...`" ``). Unknown heredoc delimiters make the rest unsafe.
export function shellCommands(run: string): string[] {
  const commands: string[] = [];
  const documents: { end: string; tabs: boolean }[] = [];
  const substitutions: { close: string; outer: string; quote: string }[] = [];
  let quote = "";
  let arithDepth = 0;
  let command = "";
  function flush() {
    const executable = command.trim()
      .replace(/^(?:(?:if|elif|while|until|then|do|else|!)\s+)+/, "")
      .replace(/^(?:(?:[a-zA-Z_]\w*=\S*|sudo|env|time|exec)\s+)+/, "");
    if (executable) commands.push(executable);
    command = "";
  }
  for (const line of run.split(/\r?\n/)) {
    const doc = documents[0];
    if (doc) {
      if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) documents.shift();
      continue;
    }
    let continued = false;
    for (let i = 0; i < line.length; i++) {
      const char = line.charAt(i);
      if (arithDepth > 0) {
        if (line.startsWith("((", i)) {
          arithDepth++;
          i++;
        } else if (line.startsWith("))", i)) {
          arithDepth--;
          i++;
          if (arithDepth === 0 && !quote) command += "_";
        }
        continue;
      }
      if (char === "\\" && quote !== "'") {
        // Never synthesize a literal command match across a line continuation.
        if (++i === line.length) continued = true;
        if (!quote) command += "_";
        continue;
      }
      if (quote) {
        if (quote === '"' && line.startsWith("$((", i)) {
          arithDepth = 1;
          i += 2;
          continue;
        }
        if (quote === '"' && (char === "`" || line.startsWith("$(", i))) {
          substitutions.push({ close: char === "$" ? ")" : char, outer: command, quote });
          quote = "";
          command = "";
          if (char === "$") i++;
          continue;
        }
        if (char === quote) quote = "";
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        command += "_";
      } else if (char === "#" && (!command || /\s$/.test(command))) {
        break;
      } else if (line.startsWith("$((", i)) {
        arithDepth = 1;
        i += 2;
      } else if (line.startsWith("<<", i)) {
        const match = /^<<(-?)\s*(['"]?)([\w.-]+)\2(?=\s|[;&|<>]|$)/.exec(line.slice(i));
        if (!match) return commands;
        documents.push({ end: match[3]!, tabs: !!match[1] });
        command += "<_";
        i += match[0].length - 1;
      } else if (char === substitutions.at(-1)?.close) {
        flush();
        const frame = substitutions.pop()!;
        quote = frame.quote;
        command = quote ? frame.outer : frame.outer + "_";
      } else if (char === "`" || line.startsWith("$(", i)) {
        substitutions.push({ close: char === "$" ? ")" : char, outer: command, quote: "" });
        command = "";
        if (char === "$") i++;
      } else if (";&|(){}".includes(char)) {
        flush();
      } else {
        command += char;
      }
    }
    if (!quote && arithDepth === 0 && !continued) flush();
  }
  return commands;
}

export function invokes(step: ParsedStep, pattern: RegExp): boolean {
  if (!step.run) return false;
  return shellCommands(step.run).some(command => {
    const match = pattern.exec(command);
    if (!match) return false;
    if (match.index === 0) return true;
    // Some rule patterns describe subcommands (python -m pip, pipx install poetry,
    // npx semantic-release, pnpm exec changeset, yarn run release-it) or the Poetry installer URL.
    const prefix = command.slice(0, match.index);
    return (/^python[0-9.]* -m $/.test(prefix) && match[0].startsWith("pip"))
      || (/^(?:pipx?|pip3) $/.test(prefix) && match[0].startsWith("install"))
      || /^(?:npx|pnpm(?:\s+(?:exec|dlx|run))?|yarn(?:\s+(?:exec|dlx|run))?|npm\s+exec)(?:\s+--?[a-zA-Z0-9-]+(?:=\S+)?)*\s+(?:--\s+)?$/.test(prefix)
      || (/^(?:curl|wget)\s/.test(prefix) && match[0] === "install.python-poetry.org");
  });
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
  const executedRuns = profile?.executedRunCount ?? profile?.runCount ?? 0;
  if (!profile || executedRuns < 2) return { kind: "offline-unmeasured" };
  // A matrix leg is reported as "<job name> (<matrix values>)".
  const steps = profile.steps.filter(step =>
    (jobName === undefined || step.jobName === jobName || step.jobName.startsWith(`${jobName} (`))
    && stepPattern.test(step.stepName));
  if (!steps.length) return { kind: "offline-unmeasured" };
  const p50Ms = steps.reduce((total, step) => total + step.p50Ms, 0);
  const monthlyRuns = executedRuns * (30 / Math.max(7, profile.observedSpanDays));
  const minutesPerMs = reductionFactor * monthlyRuns / 60_000;
  const minutes = p50Ms * minutesPerMs;
  const usd = steps.reduce((total, step) =>
    total + step.p50Ms * minutesPerMs * telemetry.repoProfile.pricing[step.runnerOs ?? os].usdPerMinute, 0);
  return {
    kind: "estimated",
    monthly: { minutes, usd },
    basis: `${basisLabel}; measured p50 ${(p50Ms / 1000).toFixed(1)}s across ${steps.length} step(s) over ${executedRuns} runs`,
  };
}
