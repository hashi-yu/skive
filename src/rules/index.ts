import { missingConcurrencyCancel } from "./missing-concurrency-cancel.js";
import { missingGoCache } from "./missing-go-cache.js";
import { missingNodeCache } from "./missing-node-cache.js";
import { missingPythonCache } from "./missing-python-cache.js";
import { missingRustCache } from "./missing-rust-cache.js";
import { missingTimeoutMinutes } from "./missing-timeout-minutes.js";
import { npmInstallToCi } from "./npm-install-to-ci.js";
import type { Rule, RuleId } from "./types.js";

export const SAFE_RULES: readonly Rule[] = [
  missingConcurrencyCancel,
  missingNodeCache,
  missingPythonCache,
  missingRustCache,
  missingGoCache,
  npmInstallToCi,
  missingTimeoutMinutes,
];

export const ALL_RULES: readonly Rule[] = [...SAFE_RULES];

const RULES_BY_ID = new Map(ALL_RULES.map(rule => [rule.id, rule]));

export function getRuleById(id: RuleId): Rule | undefined {
  return RULES_BY_ID.get(id);
}
