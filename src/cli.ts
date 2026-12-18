#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  analyzeWorkflows, type AnalysisResult, type EngineTelemetry, type WorkflowAnalysis, type WorkflowInput,
} from "./engine/analyze.js";
import { isRepoSlug, isWorkflowPath, type Finding, type RepoProfile, type RepoSlug, type WorkflowPath } from "./types.js";
import { detectLocalGitHubRepo, parseGitHubRemoteUrl, readLocalWorkspace, writeFileAtomic } from "./workspace/local.js";

export const VERSION = "0.1.0";

const DEFAULT_RUNS = 20;
const FETCH_CONCURRENCY = 5;
const FORMATS = ["text", "md", "json"] as const;

const USAGE = `Usage: skive [owner/repo] [options]
       skive benchmark <owner/repo>... [options]

Profile recent GitHub Actions runs and generate format-preserving YAML speedups.
Without owner/repo, skive profiles this repository's origin remote and analyzes
its local .github/workflows files.

Options:
  --runs <N>         Completed runs to profile (default: ${DEFAULT_RUNS})
  --diff             Print unified YAML diffs
  --apply            Write safe edits to local workflow files
  --apply-unsafe     Write safe and advisory edits to local workflow files
  --offline          Analyze local workflows only, with no network access
  --format <format>  Output format: text (default), md, or json
  -h, --help         Show this help
  -v, --version      Show the version

Examples:
  skive --offline --diff
  skive vitest-dev/vitest --runs 30 --format md
  skive --apply
  skive benchmark vitest-dev/vitest vuejs/core --runs 20 --format md

Run \`skive benchmark --help\` for benchmark options.
`;

const BENCHMARK_USAGE = `Usage: skive benchmark <owner/repo>... [options]

Profile recent GitHub Actions runs in several repositories and compare their
findings and estimated monthly savings in one table.

Options:
  --repos <list>     Comma-separated owner/repo list; repeatable
  --runs <N>         Completed runs to profile per repository (default: ${DEFAULT_RUNS})
  --format <format>  Output format: text (default), md, or json
  -h, --help         Show this help

Examples:
  skive benchmark vitest-dev/vitest vuejs/core --runs 20 --format md
  skive benchmark --repos vitest-dev/vitest,vuejs/core --format json
`;

type OutputFormat = (typeof FORMATS)[number];
type ApplyMode = "none" | "safe" | "unsafe";

interface OutputOptions {
  readonly diff: boolean;
  readonly format: OutputFormat;
}

type RunCommand =
  | (OutputOptions & { readonly kind: "offline"; readonly apply: ApplyMode })
  | (OutputOptions & { readonly kind: "local"; readonly apply: ApplyMode; readonly runs: number })
  | (OutputOptions & { readonly kind: "remote"; readonly repo: RepoSlug; readonly runs: number });

interface BenchmarkCommand {
  readonly kind: "benchmark";
  readonly repos: readonly RepoSlug[];
  readonly runs: number;
  readonly format: OutputFormat;
}

type CliCommand =
  | { readonly kind: "help"; readonly usage: string }
  | { readonly kind: "version" }
  | RunCommand
  | BenchmarkCommand;

type Source =
  | { readonly kind: "offline" }
  | { readonly kind: "live"; readonly repo: RepoSlug; readonly profile: RepoProfile };

interface Workspace {
  readonly root?: string;
  readonly workflows: readonly WorkflowInput[];
  readonly repoFiles: ReadonlySet<string>;
}

interface Report {
  readonly command: RunCommand;
  readonly source: Source;
  readonly analysis: AnalysisResult;
  readonly skippedWorkflowCount: number;
  readonly written: ReadonlySet<WorkflowPath>;
}

interface PathItem {
  readonly path: WorkflowPath;
  readonly detail: string;
}

type Section =
  | { readonly kind: "diff"; readonly title: string; readonly diff: string }
  | { readonly kind: "list"; readonly title: string; readonly items: readonly PathItem[] }
  | { readonly kind: "note"; readonly text: string };

export interface CliIo {
  readonly cwd?: string;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
}

interface Context {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch: typeof globalThis.fetch | undefined;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

class CliError extends Error {
  /** The help command to suggest, for errors in the arguments. */
  readonly help?: string;

  constructor(message: string, options: { readonly help?: string } = {}) {
    super(message);
    this.name = "CliError";
    if (options.help !== undefined) this.help = options.help;
  }
}

function usageError(message: string, help = "skive --help") {
  return new CliError(message, { help });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function parseArgsMessage(error: unknown) {
  const message = errorMessage(error);
  if (error instanceof Error && "code" in error && error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const option = /'([^']+)'/.exec(message)?.[1];
    if (option !== undefined) return `unknown option '${option}'`;
  }
  return message;
}

function parseRuns(value: string | undefined, help?: string) {
  if (value === undefined) return DEFAULT_RUNS;
  const runs = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(runs) || runs < 1) throw usageError(`--runs must be a positive integer, got '${value}'`, help);
  return runs;
}

function isOutputFormat(value: string): value is OutputFormat {
  return FORMATS.some(format => format === value);
}

function parseFormat(value: string | undefined, help?: string): OutputFormat {
  if (value === undefined) return "text";
  if (!isOutputFormat(value)) throw usageError(`--format must be text, md, or json, got '${value}'`, help);
  return value;
}

/** `--runs -3` is a negative count, not a `-3` flag; keeping it a value lets parseRuns explain the error. */
function attachNegativeRuns(argv: readonly string[]) {
  const args: string[] = [];
  for (const arg of argv) {
    if (args.at(-1) === "--runs" && /^-\d/.test(arg)) args[args.length - 1] = `--runs=${arg}`;
    else args.push(arg);
  }
  return args;
}

/**
 * Accepts a slug (`owner/repo`, with or without a `.git` suffix) or a GitHub remote URL and
 * returns the bare owner/repo slug.
 */
function normalizeRepoArg(target: string): RepoSlug | undefined {
  const slug = target.replace(/\.git$/i, "");
  if (isRepoSlug(slug)) return slug;
  return parseGitHubRemoteUrl(target);
}

function parseRepo(target: string, help?: string) {
  const repo = normalizeRepoArg(target);
  if (repo === undefined) throw usageError(`'${target}' is not a GitHub owner/repo`, help);
  return repo;
}

function parseCliArgs(argv: readonly string[]): CliCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: attachNegativeRuns(argv),
      allowPositionals: true,
      strict: true,
      options: {
        runs: { type: "string" },
        diff: { type: "boolean" },
        apply: { type: "boolean" },
        "apply-unsafe": { type: "boolean" },
        offline: { type: "boolean" },
        format: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw usageError(parseArgsMessage(error));
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help", usage: USAGE };
  if (values.version) return { kind: "version" };
  if (positionals.length > 1) throw usageError(`unexpected argument '${positionals[1]}'; pass at most one owner/repo`);
  const runs = parseRuns(values.runs);
  const output = { diff: values.diff ?? false, format: parseFormat(values.format) };
  const apply: ApplyMode = values["apply-unsafe"] ? "unsafe" : values.apply ? "safe" : "none";
  const [target] = positionals;
  if (target === undefined) {
    return values.offline ? { kind: "offline", apply, ...output } : { kind: "local", apply, runs, ...output };
  }
  const repo = parseRepo(target);
  if (values.offline) {
    throw usageError(`--offline analyzes local workflows only, so it cannot profile ${repo}; drop one of them`);
  }
  if (apply !== "none") {
    const flag = apply === "unsafe" ? "--apply-unsafe" : "--apply";
    throw usageError(`${flag} edits local workflow files, so it cannot target ${repo}; run it inside a clone of ${repo}`);
  }
  return { kind: "remote", repo, runs, ...output };
}

/** Collects positional and `--repos` targets in command-line order, keeping the first spelling of each repository. */
function parseBenchmarkArgs(argv: readonly string[]): CliCommand {
  const help = "skive benchmark --help";
  let parsed;
  try {
    parsed = parseArgs({
      args: attachNegativeRuns(argv),
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        repos: { type: "string", multiple: true },
        runs: { type: "string" },
        format: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw usageError(parseArgsMessage(error), help);
  }
  const { values, tokens } = parsed;
  if (values.help) return { kind: "help", usage: BENCHMARK_USAGE };
  const targets = tokens.flatMap(token => {
    if (token.kind === "positional") return [token.value];
    if (token.kind !== "option" || token.name !== "repos" || token.value === undefined) return [];
    const list = token.value.split(",").map(target => target.trim());
    if (list.includes("")) throw usageError(`--repos has an empty entry in '${token.value}'`, help);
    return list;
  });
  const repos = new Map<string, RepoSlug>();
  for (const target of targets) {
    const repo = parseRepo(target, help);
    // GitHub owner and repository names are case-insensitive.
    if (!repos.has(repo.toLowerCase())) repos.set(repo.toLowerCase(), repo);
  }
  if (!repos.size) throw usageError("benchmark needs at least one owner/repo", help);
  return { kind: "benchmark", repos: [...repos.values()], runs: parseRuns(values.runs, help), format: parseFormat(values.format, help) };
}

/** Maps with at most `limit` calls in flight, preserving order. After a failure it starts no new calls. */
async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>) {
  const results: R[] = [];
  const queue = items.entries();
  let failure: { readonly error: unknown } | undefined;
  const worker = async () => {
    for (const [index, item] of queue) {
      if (failure) return;
      try {
        results[index] = await map(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

async function loadLive(
  command: Extract<RunCommand, { readonly kind: "local" | "remote" }>,
  { cwd, env, fetch }: Pick<Context, "cwd" | "env" | "fetch">,
): Promise<Workspace & { readonly source: Source }> {
  const repo = command.kind === "remote" ? command.repo : detectLocalGitHubRepo(cwd);
  if (repo === undefined) {
    throw new CliError(`no GitHub origin remote found in ${cwd}. `
      + "Run `skive owner/repo` to profile a repository, or `skive --offline` to analyze local workflows.");
  }
  const [{ resolveGitHubAuth }, { createGitHubClient, GitHubClientError }, { profileWorkflowRuns }] = await Promise.all([
    import("./github/auth.js"), import("./github/client.js"), import("./profiler/metrics.js"),
  ]);
  const client = createGitHubClient({ auth: resolveGitHubAuth({ env }), ...(fetch ? { fetch } : {}) });
  try {
    if (command.kind === "local") {
      const workspace = readLocalWorkspace(cwd);
      const runs = await client.fetchWorkflowRuns(repo, { runs: command.runs });
      return { ...workspace, source: { kind: "live", repo, profile: profileWorkflowRuns(repo, runs) } };
    }
    const [repoFiles, runs] = await Promise.all([
      client.listRepoFiles(repo),
      client.fetchWorkflowRuns(repo, { runs: command.runs }),
    ]);
    // The tree is authoritative: the workflows API also lists deleted workflows, whose files 404.
    const paths = [...repoFiles].filter(isWorkflowPath).sort();
    const workflows = await mapBounded(paths, FETCH_CONCURRENCY, async workflowPath =>
      ({ path: workflowPath, raw: await client.fetchWorkflowContent(repo, workflowPath) }));
    return { workflows, repoFiles, source: { kind: "live", repo, profile: profileWorkflowRuns(repo, runs) } };
  } catch (error) {
    if (!(error instanceof GitHubClientError)) throw error;
    const hint = command.kind === "local" ? "\nTo analyze the local workflows without GitHub, run `skive --offline`." : "";
    throw new CliError(error.message + hint);
  }
}

/** Analyzes each file on its own so one unparseable workflow is reported instead of failing the run. */
function analyze(
  { workflows, repoFiles }: Workspace,
  telemetry: EngineTelemetry,
  includeAdvisory: boolean,
  warn: (text: string) => void,
): { readonly analysis: AnalysisResult; readonly skippedWorkflowCount: number } {
  let skippedWorkflowCount = 0;
  const analyses = workflows.flatMap(workflow => {
    try {
      return analyzeWorkflows([workflow], repoFiles, telemetry, { includeAdvisory }).workflows;
    } catch (error) {
      skippedWorkflowCount++;
      warn(`skive: skipped ${workflow.path}: ${errorMessage(error)}\n`);
      return [];
    }
  });
  return {
    skippedWorkflowCount,
    analysis: {
      workflows: analyses,
      findings: analyses.flatMap(analysis => analysis.findings),
      appliedFindings: analyses.flatMap(analysis => analysis.appliedFindings),
      suggestedFindings: analyses.flatMap(analysis => analysis.suggestedFindings),
    },
  };
}

function writeChanges(cwd: string, workflows: readonly WorkflowAnalysis[]) {
  const written = new Set<WorkflowPath>();
  for (const workflow of workflows) {
    if (workflow.patchedRaw === workflow.raw) continue;
    writeFileAtomic(path.join(cwd, workflow.path), workflow.patchedRaw);
    written.add(workflow.path);
  }
  return written;
}

function applyMode(command: RunCommand): ApplyMode {
  return command.kind === "remote" ? "none" : command.apply;
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function summaryLine({ workflows, findings }: AnalysisResult) {
  const safe = findings.filter(finding => finding.tier === "safe").length;
  return `${plural(workflows.length, "workflow")} · ${safe} safe, ${findings.length - safe} advisory`;
}

function nextStepHint(command: RunCommand, workflows: readonly WorkflowAnalysis[]) {
  const hasSafe = workflows.some(workflow => workflow.diff);
  const hasAdvisory = workflows.some(workflow => workflow.advisoryPreviewDiff);
  if (!hasSafe && !hasAdvisory) return undefined;
  const preview = command.diff ? "" : "Preview the edits with --diff. ";
  if (!hasSafe) {
    return command.kind === "remote"
      ? `${preview}Run \`skive --apply-unsafe\` in a clone of ${command.repo} to write them.`
      : `${preview}Advisory edits are written only with --apply-unsafe.`;
  }
  if (command.kind === "remote") {
    return `${preview}Run \`skive --apply\` in a clone of ${command.repo} to write them`
      + `${hasAdvisory ? ", or `skive --apply-unsafe` to include advisory edits." : "."}`;
  }
  return `${preview}Write the safe edits with --apply${hasAdvisory ? ", or include advisory ones with --apply-unsafe" : ""}.`;
}

function buildSections(report: Report): Section[] {
  const { command, analysis, skippedWorkflowCount, written } = report;
  const apply = applyMode(command);
  const sections: Section[] = [];
  if (!analysis.workflows.length) {
    sections.push({
      kind: "note",
      text: skippedWorkflowCount > 0
        ? `${plural(skippedWorkflowCount, "workflow file")} failed to parse; see warnings on stderr.`
        : "No workflow files found in .github/workflows.",
    });
  }
  if (command.diff) {
    const applicable = analysis.workflows.map(workflow => workflow.diff).join("");
    const preview = analysis.workflows.map(workflow => workflow.advisoryPreviewDiff).join("");
    if (applicable) {
      sections.push({ kind: "diff", title: apply === "unsafe" ? "Diffs (safe + advisory)" : "Safe diffs", diff: applicable });
    }
    if (preview) sections.push({ kind: "diff", title: "Advisory preview diffs (apply with --apply-unsafe)", diff: preview });
    if (!applicable && !preview && analysis.workflows.length) sections.push({ kind: "note", text: "No diffs." });
  }
  const skipped = analysis.workflows.flatMap(workflow =>
    workflow.skippedOps.map(({ op, reason }) => ({ path: workflow.path, detail: `${op.kind} skipped: ${reason}` })));
  if (skipped.length) sections.push({ kind: "list", title: "Edits left for manual review", items: skipped });
  if (apply === "none") {
    const hint = nextStepHint(command, analysis.workflows);
    if (hint) sections.push({ kind: "note", text: hint });
    return sections;
  }
  const changed = analysis.workflows.filter(workflow => written.has(workflow.path));
  const edits = changed.reduce((sum, workflow) => sum + workflow.appliedOps.length, 0);
  sections.push(changed.length
    ? {
        kind: "list",
        title: `Applied ${plural(edits, "edit")} to ${plural(changed.length, "file")}`,
        items: changed.map(workflow => ({ path: workflow.path, detail: plural(workflow.appliedOps.length, "edit") })),
      }
    : { kind: "note", text: "No changes to apply." });
  if (apply === "safe" && analysis.suggestedFindings.length) {
    sections.push({
      kind: "note",
      text: `${plural(analysis.suggestedFindings.length, "advisory finding")} not applied; `
        + "preview with --diff, apply with --apply-unsafe.",
    });
  }
  return sections;
}

function stripFinalNewline(text: string) {
  return text.replace(/\n$/, "");
}

function textFindings(findings: readonly Finding[]) {
  if (!findings.length) return "No findings.";
  return ["Findings", ...findings.flatMap(finding => [
    ` [${finding.tier}] ${finding.ruleId} · ${finding.path}`,
    `   ${finding.message}`,
  ])].join("\n");
}

function textSection(section: Section) {
  switch (section.kind) {
    case "diff":
      return `${section.title}\n${stripFinalNewline(section.diff)}`;
    case "list":
      return [section.title, ...section.items.map(item => ` ${item.path} · ${item.detail}`)].join("\n");
    case "note":
      return section.text;
    default: {
      const _exhaustive: never = section;
      return _exhaustive;
    }
  }
}

function code(text: string) {
  return "`" + text.replaceAll("`", "'") + "`";
}

function cell(text: string) {
  return text.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

/** The fence outgrows any backtick run inside the diff, so workflow scripts cannot close it early. */
function fenced(language: string, body: string) {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${stripFinalNewline(body)}\n${fence}`;
}

function markdownFindings(findings: readonly Finding[]) {
  if (!findings.length) return "### Findings\n\nNo findings.";
  return [
    "### Findings",
    "",
    "| Rule | Tier | Workflow | Details |",
    "| :--- | :--- | :--- | :--- |",
    ...findings.map(finding =>
      `| ${code(finding.ruleId)} | ${finding.tier} | ${cell(code(finding.path))} | ${cell(finding.message)} |`),
  ].join("\n");
}

function markdownSection(section: Section) {
  switch (section.kind) {
    case "diff":
      return `### ${section.title}\n\n${fenced("diff", section.diff)}`;
    case "list":
      return [`### ${section.title}`, "", ...section.items.map(item => `- ${code(item.path)} · ${item.detail}`)].join("\n");
    case "note":
      return section.text;
    default: {
      const _exhaustive: never = section;
      return _exhaustive;
    }
  }
}

async function renderHeader(report: Report, format: "text" | "md") {
  const { source, analysis } = report;
  if (source.kind === "live") {
    const { renderMarkdownReport, renderTerminalWaterfall } = await import("./profiler/waterfall.js");
    const render = format === "md" ? renderMarkdownReport : renderTerminalWaterfall;
    return stripFinalNewline(render(source.profile, analysis.findings));
  }
  return format === "md"
    ? `## skive (offline)\n\n**${summaryLine(analysis)}**\n\n${markdownFindings(analysis.findings)}`
    : `skive (offline) · ${summaryLine(analysis)}\n\n${textFindings(analysis.findings)}`;
}

function renderJson({ source, analysis, written }: Report) {
  return JSON.stringify({
    mode: source.kind,
    ...(source.kind === "live" ? { repo: source.repo, profile: source.profile } : {}),
    findings: analysis.findings,
    appliedFindings: analysis.appliedFindings,
    suggestedFindings: analysis.suggestedFindings,
    workflows: analysis.workflows.map(workflow => ({
      path: workflow.path,
      appliedCount: workflow.appliedOps.length,
      skippedOps: workflow.skippedOps,
      diff: workflow.diff,
      advisoryPreviewDiff: workflow.advisoryPreviewDiff,
      written: written.has(workflow.path),
    })),
  }, null, 2) + "\n";
}

async function render(report: Report) {
  const { format } = report.command;
  if (format === "json") return renderJson(report);
  const renderSection = format === "md" ? markdownSection : textSection;
  return [await renderHeader(report, format), ...buildSections(report).map(renderSection)].join("\n\n") + "\n";
}

async function execute(command: RunCommand, context: Context) {
  const { cwd, stderr } = context;
  // Offline mode must not load or call anything that can reach the network or spawn `gh`/`git`.
  const { source, ...workspace } = command.kind === "offline"
    ? { ...readLocalWorkspace(cwd), source: { kind: "offline" } satisfies Source }
    : await loadLive(command, context);
  const telemetry: EngineTelemetry = source.kind === "live" ? { kind: "live", repoProfile: source.profile } : source;
  const apply = applyMode(command);
  const { analysis, skippedWorkflowCount } = analyze(workspace, telemetry, apply === "unsafe", stderr);
  const written = apply === "none" ? new Set<WorkflowPath>() : writeChanges(workspace.root ?? cwd, analysis.workflows);
  return render({ command, source, analysis, skippedWorkflowCount, written });
}

/** Prints the report even when every repository failed, so JSON output stays parseable; exits 1 only then. */
async function benchmark(command: BenchmarkCommand, { env, fetch, stdout, stderr }: Context) {
  const [{ resolveGitHubAuth }, runner] = await Promise.all([import("./github/auth.js"), import("./benchmark/runner.js")]);
  const report = await runner.runBenchmark({
    repos: command.repos,
    runs: command.runs,
    auth: resolveGitHubAuth({ env }),
    ...(fetch ? { fetch } : {}),
  });
  const render = { text: runner.renderBenchmarkText, md: runner.renderBenchmarkMarkdown, json: runner.renderBenchmarkJson };
  stdout(render[command.format](report));
  if (report.results.some(result => result.kind === "ok")) return 0;
  stderr("skive: no repository could be profiled\n");
  return 1;
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const context: Context = {
    cwd: io.cwd ?? process.cwd(),
    env: io.env ?? process.env,
    fetch: io.fetch,
    stdout: io.stdout ?? (text => { process.stdout.write(text); }),
    stderr: io.stderr ?? (text => { process.stderr.write(text); }),
  };
  const { stdout, stderr } = context;
  try {
    const command = argv[0] === "benchmark" ? parseBenchmarkArgs(argv.slice(1)) : parseCliArgs(argv);
    switch (command.kind) {
      case "help":
        stdout(command.usage);
        return 0;
      case "version":
        stdout(VERSION + "\n");
        return 0;
      case "benchmark":
        return await benchmark(command, context);
      default:
        stdout(await execute(command, context));
        return 0;
    }
  } catch (error) {
    const usage = error instanceof CliError && error.help ? `Run \`${error.help}\` for usage.\n` : "";
    stderr(`skive: ${errorMessage(error)}\n${usage}`);
    return 1;
  }
}

/** npm runs bins through a symlink, so compare real paths. */
function isEntrypoint() {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) process.exitCode = await runCli(process.argv.slice(2));
