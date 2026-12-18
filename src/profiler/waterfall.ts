import type { Finding, RepoProfile, SavingsEstimate, StepMetrics, WorkflowProfile } from "../types.js";

type Savings = WorkflowProfile["supersededWaste"];

type Headline =
  | { readonly kind: "findings"; readonly monthly: Savings; readonly count: number }
  | { readonly kind: "superseded"; readonly monthly: Savings }
  | { readonly kind: "insufficient-history" };

const BAR_WIDTH = 24;
const TERMINAL_STEPS_PER_WORKFLOW = 8;
const MARKDOWN_STEPS = 10;
const ZERO: Savings = { minutes: 0, usd: 0 };

function addSavings(a: Savings, b: Savings): Savings {
  return { minutes: a.minutes + b.minutes, usd: a.usd + b.usd };
}

function monthlySavings(savings: SavingsEstimate): Savings | undefined {
  switch (savings.kind) {
    case "measured":
    case "estimated":
      return savings.monthly;
    case "risk-guard":
    case "offline-unmeasured":
      return undefined;
    default: {
      const _exhaustive: never = savings;
      return _exhaustive;
    }
  }
}

function totals(profile: RepoProfile) {
  const extrapolated = profile.workflows.flatMap(workflow => workflow.monthlySupersededWaste ?? []);
  return {
    supersededWaste: profile.workflows.map(workflow => workflow.supersededWaste).reduce(addSavings, ZERO),
    ...(extrapolated.length ? { monthlySupersededWaste: extrapolated.reduce(addSavings, ZERO) } : {}),
  };
}

/** One source per headline: findings already include superseded waste, so never add both. */
function headline(profile: RepoProfile, findings: readonly Finding[]): Headline {
  const measured = findings.flatMap(finding => monthlySavings(finding.savings) ?? []);
  if (measured.length) return { kind: "findings", monthly: measured.reduce(addSavings, ZERO), count: measured.length };
  const { monthlySupersededWaste } = totals(profile);
  return monthlySupersededWaste
    ? { kind: "superseded", monthly: monthlySupersededWaste }
    : { kind: "insufficient-history" };
}

function formatDuration(ms: number) {
  if (ms < 59_950) return (ms / 1000).toFixed(1) + "s";
  const seconds = Math.round(ms / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

function formatUsd(usd: number) {
  if (usd === 0) return "$0.00";
  return usd < 0.005 ? "<$0.01" : "~$" + usd.toFixed(2);
}

function formatSavings(savings: Savings, unit = "") {
  return `${savings.minutes.toFixed(1)} min${unit} (${formatUsd(savings.usd)}${unit})`;
}

function headlineText(line: Headline) {
  switch (line.kind) {
    case "findings":
      return `Potential savings: ${formatSavings(line.monthly, "/mo")} across ${line.count} finding${line.count === 1 ? "" : "s"}`;
    case "superseded":
      return `Superseded PR runs: ${formatSavings(line.monthly, "/mo")} spent after a newer commit landed`;
    case "insufficient-history":
      return "Monthly savings: not enough run history (need 2+ runs of a workflow)";
    default: {
      const _exhaustive: never = line;
      return _exhaustive;
    }
  }
}

function savingsText(savings: SavingsEstimate) {
  switch (savings.kind) {
    case "measured":
      return savings.monthly ? formatSavings(savings.monthly, "/mo") : formatSavings(savings.observed) + " observed";
    case "estimated":
      return "est. " + formatSavings(savings.monthly, "/mo");
    case "risk-guard":
      return "risk guard: " + savings.reason;
    case "offline-unmeasured":
      return "unmeasured (offline)";
    default: {
      const _exhaustive: never = savings;
      return _exhaustive;
    }
  }
}

function wasteText(workflow: WorkflowProfile) {
  const observed = formatSavings(workflow.supersededWaste);
  return workflow.monthlySupersededWaste
    ? `${observed} → ${formatSavings(workflow.monthlySupersededWaste, "/mo")}`
    : observed;
}

function truncate(text: string, width: number) {
  return text.length <= width ? text : text.slice(0, width - 1) + "…";
}

function bar(step: StepMetrics, maxMs: number) {
  const cells = (ms: number) => maxMs > 0 ? Math.round((ms / maxMs) * BAR_WIDTH) : 0;
  const p50 = cells(step.p50Ms);
  const p95 = Math.max(p50, cells(step.p95Ms));
  return ("█".repeat(p50) + "░".repeat(p95 - p50)).padEnd(BAR_WIDTH);
}

function table(rows: readonly (readonly string[])[], rightAligned: ReadonlySet<number>) {
  const widths = rows.reduce<number[]>(
    (max, row) => row.map((cell, column) => Math.max(max[column] ?? 0, cell.length)), []);
  return rows.map(row => row
    .map((cell, column) => rightAligned.has(column)
      ? cell.padStart(widths[column] ?? 0)
      : cell.padEnd(widths[column] ?? 0))
    .join("  ")
    .trimEnd());
}

export function renderTerminalWaterfall(profile: RepoProfile, findings: readonly Finding[] = []): string {
  const runCount = profile.workflows.reduce((sum, workflow) => sum + workflow.runCount, 0);
  const lines = [
    `skive · ${profile.repo} · ${profile.workflows.length} workflows · ${runCount} runs`,
    headlineText(headline(profile, findings)),
  ];
  if (profile.workflows.length) {
    lines.push("", ...table([
      ["Workflow", "Runs", "Queue P50", "Exec P50", "Superseded PR waste"],
      ...profile.workflows.map(workflow => [
        workflow.path,
        String(workflow.runCount),
        formatDuration(workflow.queueMs),
        formatDuration(workflow.executionMs),
        wasteText(workflow),
      ]),
    ], new Set([1, 2, 3])));
  }
  for (const workflow of profile.workflows) {
    const steps = workflow.steps.slice(0, TERMINAL_STEPS_PER_WORKFLOW);
    const maxMs = Math.max(0, ...steps.map(step => step.p95Ms));
    if (!steps.length) continue;
    lines.push("", `Slowest steps · ${workflow.path}  (█ P50  ░ P95)`, ...table(steps.map(step => [
      " " + truncate(`${step.jobName} › ${step.stepName}`, 48),
      bar(step, maxMs),
      formatDuration(step.p50Ms),
      formatDuration(step.p95Ms),
      `×${step.sampleCount}`,
    ]), new Set([2, 3, 4])));
  }
  if (findings.length) {
    lines.push("", "Findings");
    for (const finding of findings) {
      lines.push(
        ` [${finding.tier}] ${finding.ruleId} · ${finding.path} · ${savingsText(finding.savings)}`,
        `   ${finding.message}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

function cell(text: string) {
  return text.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function code(text: string) {
  return "`" + text.replaceAll("`", "'") + "`";
}

function markdownTable(header: readonly string[], align: string, rows: readonly (readonly string[])[]) {
  return [
    `| ${header.join(" | ")} |`,
    `| ${align.split("").map(side => side === "r" ? "---:" : ":---").join(" | ")} |`,
    ...rows.map(row => `| ${row.map(cell).join(" | ")} |`),
  ];
}

export function renderMarkdownReport(profile: RepoProfile, findings: readonly Finding[] = []): string {
  const lines = [`## skive profile: ${code(profile.repo)}`, "", `**${headlineText(headline(profile, findings))}**`, ""];

  lines.push("### Workflows", "");
  if (profile.workflows.length) {
    lines.push(...markdownTable(["Workflow", "Runs", "Span (days)", "Queue P50", "Exec P50"], "lrrrr",
      profile.workflows.map(workflow => [
        code(workflow.path),
        String(workflow.runCount),
        workflow.observedSpanDays.toFixed(1),
        formatDuration(workflow.queueMs),
        formatDuration(workflow.executionMs),
      ])));
  } else {
    lines.push("No completed workflow runs found.");
  }

  const steps = profile.workflows
    .flatMap(workflow => workflow.steps.map(step => ({ path: workflow.path, step })))
    .sort((a, b) => b.step.p95Ms - a.step.p95Ms)
    .slice(0, MARKDOWN_STEPS);
  if (steps.length) {
    lines.push("", "### Slowest steps", "", ...markdownTable(["Workflow", "Job", "Step", "Samples", "P50", "P95"], "lllrrr",
      steps.map(({ path, step }) => [
        code(path),
        step.jobName,
        step.stepName,
        String(step.sampleCount),
        formatDuration(step.p50Ms),
        formatDuration(step.p95Ms),
      ])));
  }

  const wasteful = profile.workflows.filter(workflow => workflow.supersededWaste.minutes > 0);
  lines.push("", "### Superseded PR runs", "");
  if (wasteful.length) {
    lines.push(...markdownTable(["Workflow", "Observed", "Per month"], "lrr", wasteful.map(workflow => [
      code(workflow.path),
      formatSavings(workflow.supersededWaste),
      workflow.monthlySupersededWaste ? formatSavings(workflow.monthlySupersededWaste) : "n/a",
    ])));
  } else {
    lines.push("No superseded PR runs observed.");
  }

  if (findings.length) {
    lines.push("", "### Findings", "", ...markdownTable(["Rule", "Tier", "Workflow", "Savings", "Details"], "lllrl",
      findings.map(finding => [
        code(finding.ruleId),
        finding.tier,
        code(finding.path),
        savingsText(finding.savings),
        finding.savings.kind === "estimated"
          ? `${finding.message} (basis: ${finding.savings.basis})`
          : finding.message,
      ])));
  }
  return lines.join("\n") + "\n";
}

export function renderJsonReport(profile: RepoProfile, findings: readonly Finding[] = []): string {
  return JSON.stringify({
    repo: profile.repo,
    totals: totals(profile),
    pricing: profile.pricing,
    workflows: profile.workflows,
    findings,
  }, null, 2) + "\n";
}
