# skive

English | [日本語](README.ja.md)

skive profiles recent GitHub Actions runs and writes format-preserving YAML diffs that cut CI time and cost.

It reads completed runs to measure step P50 and P95 durations, queue versus execution time, and minutes wasted when a newer push supersedes an earlier pull request run. It then checks your workflow files against nine rules and prints ready-to-apply unified diffs that keep comments and formatting intact.

Requires Node.js 20 or later.

## Example output

Trimmed output from `npx skive caddyserver/caddy --runs 20 --diff`:

```text
skive · caddyserver/caddy · 5 workflows · 20 runs
Potential savings: 10.9 min/mo (~$0.09/mo) across 6 findings

Workflow                               Runs  Queue P50  Exec P50  Superseded PR waste
.github/workflows/ci.yml                  3       3.0s    7m 04s  0.0 min ($0.00) → 0.0 min/mo ($0.00/mo)
.github/workflows/cross-build.yml         4       6.0s    1m 05s  0.0 min ($0.00) → 0.0 min/mo ($0.00/mo)
.github/workflows/lint.yml                3       3.0s    3m 01s  0.0 min ($0.00) → 0.0 min/mo ($0.00/mo)

Slowest steps · .github/workflows/ci.yml  (█ P50  ░ P95)
 test (linux, 1.27) › Pre Harden the runner (Aud…  ░░░░░░░░░░░░░░░░░░░░░░░░    5.0s  5m 40s  ×3
 test (windows, 1.27) › Run tests                  █████████████████░░       3m 59s  4m 28s  ×3
 test (mac, 1.27) › Run tests                      ██████████████░░          3m 19s  3m 42s  ×3
 test (linux, 1.27) › Run tests                    ██████████████            3m 13s  3m 14s  ×3
```

```diff
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -11,6 +11,9 @@
     branches:
       - master
       - 2.*
+concurrency:
+  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}
+  cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}
 
 env:
   GOFLAGS: '-tags=nobadger,nomysql,nopgx'
```

## Quick start

```bash
# Profile this repository's origin remote and analyze local .github/workflows files
npx skive

# Profile any public repository
npx skive owner/repo --runs 30

# Print unified diffs for local workflows
npx skive --diff

# Write safe edits to local workflow files
npx skive --apply

# Write safe and advisory edits to local workflow files
npx skive --apply-unsafe

# Analyze local workflows with no network access
npx skive --offline --diff

# Output Markdown or JSON instead of the terminal report
npx skive --format md
npx skive --format json

# Compare several repositories in one table
npx skive benchmark owner/repo1 owner/repo2 --runs 20 --format md
npx skive benchmark --repos owner/repo1,owner/repo2 --runs 20 --format md
```

| Option | Description |
| :--- | :--- |
| `--runs <N>` | Completed runs to profile (default 20) |
| `--diff` | Print unified YAML diffs |
| `--apply` | Write safe edits to local workflow files |
| `--apply-unsafe` | Write safe and advisory edits to local workflow files |
| `--offline` | Analyze local workflows only, with no network access |
| `--format <format>` | Output format: `text` (default), `md`, or `json` |

`owner/repo` also accepts a GitHub URL. For a remote repository, skive reads the default branch, so `--apply` and `--offline` work only on a local checkout. `skive benchmark` accepts repositories as positional arguments, as comma-separated `--repos` lists, or both. It exits with status 1 only when no repository can be profiled.

skive reports savings in runner minutes and US dollars per month, priced at Linux $0.008 per minute (1x), Windows $0.016 per minute (2x), and macOS $0.08 per minute (10x). Each estimate states its basis. When run history is unavailable, such as in `--offline` mode, skive reports findings as unmeasured.

## Authentication and offline mode

skive uses the first credential it finds:

1. The `GITHUB_TOKEN` environment variable.
2. The `GH_TOKEN` environment variable.
3. `gh auth token`, when the GitHub CLI is installed and logged in.
4. Unauthenticated requests to the public GitHub API (60 requests per hour).

With `--offline`, skive reads only the local `.github/workflows` files and the local file list. It makes no GitHub API calls and starts no `gh` or `git` process.

## Safety tiers

Every rule belongs to one of two tiers:

- `safe` edits do not change what a workflow does. `--apply` writes them.
- `advisory` edits may change behavior, for example by dropping git history or skipping runs. skive lists them as findings, prints them under "Advisory preview diffs" with `--diff`, and writes them only with `--apply-unsafe`.

skive edits only the lines each rule targets. Comments, quoting, and indentation stay intact, and running `--apply` a second time produces no diff. When an edit would touch a YAML anchor, alias, or merge key (`<<`), skive skips that edit and lists it under "Edits left for manual review". skive replaces each modified file atomically.

## Rules

| Rule | Tier | Detects and patches |
| :--- | :--- | :--- |
| `missing-concurrency-cancel` | `safe` | Workflow triggered by `pull_request` or `pull_request_target` on `synchronize` (default or explicit `types`) with no top-level `concurrency` group. Adds a group that cancels runs superseded by a newer push to the same pull request. When the workflow also has other triggers, scopes the group to pull request events so push, tag, and release runs are not cancelled. Skips workflows that also run on `pull_request_review`, `pull_request_review_comment`, or `workflow_call`. |
| `missing-node-cache` | `safe` | `actions/setup-node` with no `cache` input when a later step installs dependencies and the job has one committed lockfile (`pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, or `npm-shrinkwrap.json`). Sets `cache` to `pnpm`, `yarn`, or `npm`. For pnpm, the job must set up pnpm before `setup-node`. |
| `missing-python-cache` | `safe` | `actions/setup-python` with no `cache` input when a later step installs packages with pip, Pipenv, or Poetry and the matching project file (`pyproject.toml`, `requirements*.txt`, `Pipfile.lock`, or `poetry.lock`) is committed (for Poetry, only when an earlier step installs Poetry). Also checks `astral-sh/setup-uv` tagged before v6 with no `enable-cache` input when a later step runs `uv`. Skips `setup-uv@v6` and later, and skips SHA-pinned refs. |
| `missing-rust-cache` | `safe` | Job that runs a compiling `cargo` command (`build`, `test`, `check`, `clippy`, `doc`, `bench`, `run`, `nextest`, and similar) with no `Swatinem/rust-cache`, `actions/cache`, or other cargo cache action. Inserts `Swatinem/rust-cache@v2` before the first matching `cargo` step. |
| `missing-go-cache` | `safe` | `actions/setup-go` tagged before v4 with no `cache` input when `go.mod` and `go.sum` are committed. Sets `cache: true`. Skips `setup-go@v4` and later, and skips SHA-pinned refs. |
| `npm-install-to-ci` | `safe` | Bare `npm install` in a `run` step when `package.json` and `package-lock.json` exist in that step's working directory. Replaces `npm install` with `npm ci`. Skips steps that install named packages or change directories, and skips jobs that cache `node_modules`. |
| `missing-timeout-minutes` | `safe` | Job with no `timeout-minutes` limit, which GitHub defaults to 360 minutes. Sets 30 minutes, or three times the measured P50 run time (up to 180 minutes) for workflows longer than 10 minutes. Skips jobs that call reusable workflows. |
| `redundant-full-checkout` | `advisory` | `actions/checkout` with `fetch-depth: 0`. Removes `fetch-depth: 0` so checkout performs a shallow clone. Skips workflows and jobs named after release, publish, deploy, changelog, tag, or version. Also skips workflows triggered by `release` and jobs that read git history (`git describe`, `git log`, semantic-release, changesets, or Codecov). |
| `missing-paths-ignore` | `advisory` | `push` and `pull_request` triggers with no `paths` or `paths-ignore` filter in workflows that run commands. Adds `paths-ignore: ["**/*.md", "docs/**"]`. Skips docs, release, publish, pages, deploy, label, triage, and stale workflows. Do not apply this edit to a workflow that backs a required status check. |

## GitHub Action

The action checks workflow files changed by a pull request. It flags each safe finding the pull request introduces and posts safe diffs in a single PR comment.

```yaml
name: skive

on:
  pull_request:
    paths: [".github/workflows/**"]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  actions: read
  pull-requests: write

jobs:
  skive:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: hashi-yu/skive@v0
        with:
          fail-on-regression: true
```

If you make this check required, remove the `paths` filter so the check reports on every pull request.

### Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `github-token` | `${{ github.token }}` | Token for reading PR files, base-branch run history, and workflow contents, and for creating or updating the PR comment. Grant `contents: read`, `actions: read`, and `pull-requests: write`. |
| `runs` | `"20"` | Completed base-branch runs to profile for savings estimates. |
| `fail-on-regression` | `"false"` | Fail the check when the PR adds a safe finding that the base branch does not have. |
| `comment` | `"true"` | Create or update one PR comment with the report. |

### Outputs

| Output | Description |
| :--- | :--- |
| `safe-findings` | Count of safe findings in the PR's changed workflows. |
| `advisory-findings` | Count of advisory findings in the PR's changed workflows. |
| `regressions` | Count of safe findings the PR introduces relative to the base branch. |
| `estimated-minutes-saved` | Estimated monthly runner minutes the safe edits save (0 when unmeasured). |

### How regressions are detected

- The action analyzes each changed workflow, including renamed files, at the PR head and at the base commit.
- A finding counts as a regression when the PR has more safe findings for a workflow and rule than the base commit had. Advisory findings appear in the report but never count as regressions.
- Regressions emit warning annotations, or error annotations when `fail-on-regression` is `true`. Other safe findings emit notices.
- The action writes the report to the Job Summary and to one PR comment. Later runs update that same comment in place.
- Fork pull requests receive a read-only token. When the action cannot post a comment, it emits a warning and writes the report to the Job Summary without failing the check.
- Savings come from recent completed runs on the base branch. When the action cannot read that history, it reports savings as unmeasured.

The action runs on `node24` with no Docker container. Release tags carry the bundled `dist/action.js`.

## Contributing

A rule consists of one source file and one test file. Run `pnpm new-rule <rule-id>` to generate both starter files. Read the [contributing guide](CONTRIBUTING.md) for the full steps.

## License

[MIT](LICENSE)
