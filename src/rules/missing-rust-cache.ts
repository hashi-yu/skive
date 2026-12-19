import {
  actionRepo, estimateStepCacheSavings, parseRuleId, runnerOs, shellCommands, stepNamePattern,
  type ParsedStep, type Rule,
} from "./types.js";

const id = parseRuleId("missing-rust-cache");
const COMPILING_SUBCOMMANDS = new Set([
  "build", "test", "check", "clippy", "doc", "bench", "run", "nextest", "hack",
  "tarpaulin", "llvm-cov", "miri", "xtask", "fix", "b", "t", "c", "r",
]);
const CARGO_VALUE_FLAGS = new Set(["-C", "--color", "--config", "-Z"]);
// Each of these already caches cargo state, or lets the user turn caching off explicitly.
const CACHING_ACTIONS = new Set([
  "swatinem/rust-cache", "actions/cache", "taiki-e/cache-cargo-install-action", "mozilla-actions/sccache-action",
  "actions-rust-lang/setup-rust-toolchain", "moonrepo/setup-rust", "leafwing-studios/cargo-cache",
]);

function isCompilingCargo(command: string) {
  const tokens = command.split(/\s+/);
  if (tokens[0] !== "cargo") return false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--") return false;
    if (token.startsWith("+")) continue;
    if (CARGO_VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    return COMPILING_SUBCOMMANDS.has(token);
  }
  return false;
}

function invokesCompilingCargo(step: ParsedStep) {
  return step.run !== undefined && shellCommands(step.run).some(isCompilingCargo);
}

export const missingRustCache: Rule = {
  id,
  tier: "safe",
  description: "Cache cargo registry and target directories with Swatinem/rust-cache",
  evaluate({ workflow, telemetry }) {
    return workflow.jobs.flatMap(job => {
      const cargoSteps = job.steps.filter(invokesCompilingCargo);
      const [first] = cargoSteps;
      if (job.uses !== undefined || first === undefined
        || job.steps.some(step => CACHING_ACTIONS.has(actionRepo(step.uses) ?? ""))) return [];
      return [{
        ruleId: id, tier: "safe", path: workflow.path,
        message: `Cache cargo builds with Swatinem/rust-cache in job "${job.id}"`,
        ops: [{ kind: "insert-step-before", anchor: first.anchor, step: { uses: "Swatinem/rust-cache@v2" } }],
        savings: estimateStepCacheSavings(telemetry, job.name ?? job.id, stepNamePattern(cargoSteps), 0.4,
          "assumes a warm cargo cache shortens cargo steps by 40%", runnerOs(job)),
      }];
    });
  },
};
