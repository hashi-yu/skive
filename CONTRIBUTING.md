# Contributing to skive

English | [日本語](CONTRIBUTING.ja.md)

## Prerequisites

- Node.js 20 or later to run skive and the test suite.
- Node.js 22.18 or later to run `pnpm new-rule`, which executes TypeScript directly with Node's type stripping.
- pnpm 11, pinned in `packageManager`. pnpm 11 requires Node.js 22.13 or later. On Node 20, use the standalone `@pnpm/exe` binary.

## Local commands

```bash
pnpm install     # install dependencies
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm build       # bundle dist/cli.js and dist/action.js with tsup
```

Run `node dist/cli.js --offline --diff` to check your build against this repository's own workflows. CI fails if that check reports any `safe` finding.

## Architecture

| Path | Role |
| :--- | :--- |
| `src/types.ts` | Shared types, including branded `RepoSlug`, `WorkflowPath`, and `RuleId`, `Rule`, `Finding`, `SavingsEstimate`, and the `YamlPatchOp` union. |
| `src/yaml/document.ts` | `parseWorkflow` converts raw YAML into `ParsedWorkflow`. `applyPatchOps` edits only the source ranges each op targets so untouched bytes stay identical. `createUnifiedDiff` formats the unified diff. |
| `src/rules/` | One file per rule. `Rule.evaluate(ctx)` is a pure function from the parsed workflow, repository file list, and optional telemetry to findings. `src/rules/types.ts` holds shared helpers (`actionRepo`, `invokes`, `hasFileInDir`, `estimateStepCacheSavings`). |
| `src/rules/index.ts` | Rule registry exporting `SAFE_RULES` and `ADVISORY_RULES`. |
| `src/engine/analyze.ts` | Runs every rule and enforces the tier boundary. It applies safe ops and uses advisory ops only for preview diffs unless advisory edits are requested. |
| `src/profiler/` | `metrics.ts` computes step P50 and P95 durations, queue time, superseded PR waste, and runner cost. `waterfall.ts` formats terminal and Markdown reports. |
| `src/github/` | `auth.ts` resolves credentials. `client.ts` wraps the GitHub REST API. |
| `src/workspace/local.ts` | Reads local workflows and repository file lists, detects the origin remote, and writes files atomically. |
| `src/cli.ts`, `src/benchmark/runner.ts`, `src/action/entrypoint.ts` | Entrypoints for the `skive` CLI, `skive benchmark`, and the GitHub Action. |

Rules never edit YAML directly. They return `YamlPatchOp` values, and `src/yaml/document.ts` applies them. Seven op kinds exist:

| Op | Edit |
| :--- | :--- |
| `set-top-level-entry` | Add a top-level key, such as `concurrency` |
| `set-on-trigger-field` | Set a field on `push` or `pull_request` triggers |
| `set-job-field` | Set `timeout-minutes` on a job |
| `set-step-with-entry` | Set a key under a step's `with` map |
| `delete-step-with-entry` | Delete a key under a step's `with` map |
| `insert-step-before` | Insert a `uses` step before another step |
| `replace-step-run` | Replace text inside a step's `run` script |

The editor fails closed. It skips any op whose target touches a YAML anchor, alias, or merge key, as well as any op that conflicts with or duplicates another op, and returns a `SkippedPatchOp`. If a rule needs an edit these seven ops cannot express, add the new op kind in `src/types.ts` and `src/yaml/document.ts` with tests in `tests/yaml-diff.test.ts` before writing the rule.

## Adding a rule

Most rules take about 30 minutes to write.

1. Generate the starter files.

   ```bash
   pnpm new-rule <rule-id> [--tier safe|advisory]
   ```

   Pass a kebab-case rule ID. The tier defaults to `safe`. The script creates `src/rules/<rule-id>.ts` and `tests/rules/<rule-id>.test.ts` from a working example and refuses to overwrite existing files.

2. Register the rule. Import it in `src/rules/index.ts` and add it to `SAFE_RULES` or `ADVISORY_RULES` to match its `tier`.

3. Pick the right tier.
   - `safe` requires zero behavior change. The workflow must do the same work with the same result, only faster or with a lower billing ceiling. Because `--apply` writes these edits, emit no finding when a rule cannot prove safety. The editor already fails closed on YAML anchors, aliases, and merge keys. Do not work around that check.
   - `advisory` covers edits that may change behavior, such as dropping git history or skipping runs. skive prints them as suggestions and preview diffs and writes them only with `--apply-unsafe`.

4. Write the detection logic. Replace the sample code in `evaluate`. Read the workflow from `ctx.workflow`, check committed files with `hasFileInDir(ctx.repoFiles, ...)`, and return one `Finding` per issue with its `ops` and `savings`. Use `{ kind: "offline-unmeasured" }` for savings until you add telemetry math.

5. Write the tests. Every rule needs four test cases:
   - A positive case asserting the finding and exact unified diff.
   - A negative case covering a compliant workflow and every exclusion the rule makes.
   - A double-apply case confirming that running the rule on its own output produces no findings and an empty diff.
   - A preservation case confirming that comments, quoting, and indentation next to the edited lines stay unchanged.

   The generator creates the first three cases. Add the preservation case by placing comments and unusual quoting next to the edited lines and asserting the full patched file. See `tests/rules/npm-install-to-ci.test.ts` and `tests/yaml-diff.test.ts` for examples.

6. Verify the rule.

   ```bash
   pnpm typecheck && pnpm test
   ```

   Then add the rule to the tables in [README.md](README.md) and [README.ja.md](README.ja.md).
