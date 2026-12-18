import {
  actionRepo, estimateStepCacheSavings, hasFileInDir, parseRuleId, runnerOs, stepNamePattern,
  type Finding, type ParsedJob, type ParsedStep, type Rule,
} from "./types.js";

const id = parseRuleId("npm-install-to-ci");
const FIND = "npm install";
const BARE = /(?<![\w./@-])npm install(?=[ \t]*(?:$|&&|\|\||;|\||#))/gm;
const CHANGES_DIR = /(?:^|[\s;&|(])(?:cd|pushd)\s/m;

// `replace-step-run` rewrites every occurrence, so each one must be a bare install
// in the directory whose lockfile was checked.
function onlyBareInstalls(run: string) {
  if (!run.includes(FIND) || CHANGES_DIR.test(run)) return false;
  return run.split(/\r?\n/).every(line => {
    const count = line.split(FIND).length - 1;
    return count === 0 || (!/^\s*#/.test(line) && line.match(BARE)?.length === count);
  });
}

function cachesNodeModules(job: ParsedJob) {
  return job.steps.some(step => actionRepo(step.uses) === "actions/cache"
    && String(step.with?.["path"] ?? "").includes("node_modules"));
}

function finding(job: ParsedJob, step: ParsedStep, path: Finding["path"], savings: Finding["savings"]): Finding {
  return {
    ruleId: id, tier: "safe", path, savings,
    message: `Use \`npm ci\` instead of \`npm install\` in job "${job.id}" step ${step.anchor.stepIndex + 1}`,
    ops: [{ kind: "replace-step-run", anchor: step.anchor, find: FIND, replace: "npm ci" }],
  };
}

export const npmInstallToCi: Rule = {
  id,
  tier: "safe",
  description: "Replace bare `npm install` with `npm ci` when package-lock.json is committed",
  evaluate({ workflow, repoFiles, telemetry }) {
    return workflow.jobs.flatMap(job => cachesNodeModules(job) ? [] : job.steps.flatMap(step => {
      const dir = step.workingDirectory ?? job.workingDirectory;
      if (step.run === undefined || !onlyBareInstalls(step.run)
        || !hasFileInDir(repoFiles, dir, "package.json")
        || !hasFileInDir(repoFiles, dir, "package-lock.json")) return [];
      const savings = estimateStepCacheSavings(telemetry, job.name ?? job.id, stepNamePattern([step]), 0.2,
        "assumes `npm ci` installs 20% faster than `npm install` from a lockfile", runnerOs(job));
      return [finding(job, step, workflow.path, savings)];
    }));
  },
};
