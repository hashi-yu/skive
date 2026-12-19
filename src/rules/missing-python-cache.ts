import {
  actionRepo, cacheDependencyDir, estimateStepCacheSavings, hasFileInDir, hasMatchingFileInDir, invokes,
  normalizeRepoDir, parseRuleId, runnerOs, stepNamePattern, type Finding, type ParsedJob, type ParsedStep,
  type Rule, type RuleContext,
} from "./types.js";

const id = parseRuleId("missing-python-cache");
const REQUIREMENTS = /^requirements.*\.txt$/;
const PIP_INSTALL = /\bpip3? install\b/;
const PIPENV_INSTALL = /\bpipenv (?:install|sync)\b/;
const POETRY_INSTALL = /\bpoetry (?:install|sync)\b/;
const INSTALL = /\b(?:pip3? install|-m pip install|poetry (?:install|sync)|pipenv (?:install|sync)|uv (?:sync|pip install))\b/;
// setup-python runs `poetry config`, so poetry must already be installed.
const POETRY_SETUP = /\binstall\b.*\bpoetry\b|install\.python-poetry\.org/;
const POETRY_ACTIONS = new Set(["snok/install-poetry", "abatilo/actions-poetry"]);
const UV = /\buv (?:sync|run|pip|tool|lock|add|build|venv|export)\b|\buvx\b/;

/** Major version of a tag ref such as `@v6` or `@v6.1.0`; undefined for a SHA or branch ref. */
function majorVersion(uses: string | undefined) {
  const major = uses?.match(/@v(\d+)(?:\.\d+)*$/i)?.[1];
  return major === undefined ? undefined : Number(major);
}

// Without `cache-dependency-path`, a pip cache hashes `**/requirements.txt` or `**/pyproject.toml`
// and fails the step when neither exists.
function pipCacheResolves(step: ParsedStep, repoFiles: ReadonlySet<string>) {
  if (step.with?.["cache-dependency-path"] !== undefined) return true;
  return [...repoFiles].some(file => /(?:^|\/)(?:requirements\.txt|pyproject\.toml)$/.test(file));
}

function setupPythonCache(job: ParsedJob, step: ParsedStep, repoFiles: ReadonlySet<string>) {
  const dir = cacheDependencyDir(job, step);
  if (dir === undefined) return undefined;
  const later = job.steps.slice(step.anchor.stepIndex + 1);
  if (hasFileInDir(repoFiles, dir, "poetry.lock")) {
    const installed = job.steps.slice(0, step.anchor.stepIndex).some(earlier =>
      POETRY_ACTIONS.has(actionRepo(earlier.uses) ?? "") || invokes(earlier, POETRY_SETUP));
    return installed && later.some(next => invokes(next, POETRY_INSTALL)) ? "poetry" : undefined;
  }
  if (hasFileInDir(repoFiles, dir, "Pipfile.lock")) {
    return later.some(next => invokes(next, PIPENV_INSTALL)) ? "pipenv" : undefined;
  }
  const project = hasFileInDir(repoFiles, dir, "pyproject.toml") || hasMatchingFileInDir(repoFiles, dir, REQUIREMENTS);
  return project && pipCacheResolves(step, repoFiles) && later.some(next => invokes(next, PIP_INSTALL))
    ? "pip" : undefined;
}

// setup-uv fails its post step when no later step ever created the uv cache directory.
function setupUvCache(job: ParsedJob, step: ParsedStep, repoFiles: ReadonlySet<string>) {
  if (!job.steps.slice(step.anchor.stepIndex + 1).some(later => invokes(later, UV))) return false;
  const input = step.with?.["working-directory"];
  const dir = normalizeRepoDir(typeof input === "string" ? input : step.workingDirectory ?? job.workingDirectory);
  return hasFileInDir(repoFiles, dir, "pyproject.toml") || hasFileInDir(repoFiles, dir, "uv.lock")
    || hasMatchingFileInDir(repoFiles, dir, REQUIREMENTS);
}

function cacheInput(job: ParsedJob, step: ParsedStep, repoFiles: ReadonlySet<string>) {
  switch (actionRepo(step.uses)) {
    case "actions/setup-python": {
      const manager = step.with?.["cache"] === undefined ? setupPythonCache(job, step, repoFiles) : undefined;
      return manager === undefined ? undefined : { key: "cache", value: manager };
    }
    case "astral-sh/setup-uv": {
      // setup-uv@v6 and later cache by default; SHA or branch refs fail closed.
      const major = majorVersion(step.uses);
      return step.with?.["enable-cache"] === undefined && major !== undefined && major < 6
        && setupUvCache(job, step, repoFiles)
        ? { key: "enable-cache", value: true } : undefined;
    }
    default:
      return undefined;
  }
}

function evaluateStep({ workflow, repoFiles, telemetry }: RuleContext, job: ParsedJob, step: ParsedStep): Finding[] {
  const input = cacheInput(job, step, repoFiles);
  if (input === undefined) return [];
  return [{
    ruleId: id, tier: "safe", path: workflow.path,
    message: `Enable ${actionRepo(step.uses)}'s built-in dependency cache in job "${job.id}"`,
    ops: [{ kind: "set-step-with-entry", anchor: step.anchor, ...input }],
    savings: estimateStepCacheSavings(telemetry, job.name ?? job.id,
      stepNamePattern(job.steps.filter(other => invokes(other, INSTALL) || invokes(other, UV))), 0.3,
      "assumes a warm package cache shortens dependency installs by 30%", runnerOs(job)),
  }];
}

export const missingPythonCache: Rule = {
  id,
  tier: "safe",
  description: "Enable actions/setup-python or astral-sh/setup-uv dependency caching",
  evaluate(ctx) {
    return ctx.workflow.jobs.flatMap(job => job.steps.flatMap(step => evaluateStep(ctx, job, step)));
  },
};
