import { isEscalated, type BaselineComparison, type ComparedFinding } from "../baseline.js";
import { SEVERITIES, type Report, type Severity } from "../types.js";

const LABEL: Record<Severity, string> = { critical: "CRITICAL", high: "HIGH", medium: "MEDIUM", low: "LOW", info: "INFO" };

/** Terminal summary. No colors, so output is identical in every terminal and when piped. */
export function renderText(report: Report, opts: { maxFindings?: number; baseline?: BaselineComparison | null } = {}): string {
  const lines: string[] = [];
  const s = report.summary;
  const max = opts.maxFindings ?? 50;
  lines.push(`agent-permission-map ${report.generator.version}`);
  lines.push("");
  if (s.sources === 0) {
    lines.push(`No agent configuration files found (${report.scan.locationsChecked} locations checked).`);
    if (opts.baseline) appendBaseline(lines, opts.baseline, max);
    return lines.join("\n") + "\n";
  }
  lines.push(`Scanned ${s.sources} file${s.sources === 1 ? "" : "s"} for ${s.agents.join(", ")} (${report.scan.locationsChecked} locations checked).`);
  lines.push(`${s.permissionRules} permission rules, ${s.mcpServers} MCP servers, ${s.hooks} hooks.`);
  lines.push("Findings: " + SEVERITIES.map((sev) => `${s.findings[sev]} ${sev}`).join(", "));
  lines.push("");
  lines.push("Sources");
  for (const src of report.sources) {
    const status = src.status === "error" ? `  ERROR: ${src.error}` : src.warnings.length ? `  (${src.warnings.length} warning${src.warnings.length === 1 ? "" : "s"})` : "";
    lines.push(`  ${src.id}  ${src.agent.padEnd(14)} ${src.scope.padEnd(8)} ${src.path}${status}`);
  }
  if (report.findings.length > 0) {
    lines.push("");
    lines.push("Findings");
    const shown = report.findings.slice(0, max);
    for (const f of shown) {
      const src = report.sources.find((x) => x.id === f.source);
      lines.push(`  [${LABEL[f.severity]}] ${f.title}`);
      lines.push(`      ${f.subject}  —  ${src?.path ?? f.source}`);
      lines.push(`      Why: ${f.explanation}`);
      lines.push(`      Fix: ${f.recommendation}`);
    }
    if (report.findings.length > shown.length) {
      lines.push(`  … ${report.findings.length - shown.length} more. Use --format json or --format html for the full report.`);
    }
  }
  if (opts.baseline) appendBaseline(lines, opts.baseline, max);
  return lines.join("\n") + "\n";
}

/** "Changes since baseline": new, escalated and resolved findings. Unchanged ones are only counted. */
function appendBaseline(lines: string[], c: BaselineComparison, max: number): void {
  const sum = c.summary;
  lines.push("");
  lines.push(
    `Compared with baseline (${safe(c.baselineGenerator.name)} ${safe(c.baselineGenerator.version)}): ${sum.new} new, ${sum.resolved} resolved, ${sum.unchanged} unchanged` +
      (sum.escalated > 0 ? ` (${sum.escalated} with higher severity)` : ""),
  );
  const section = (title: string, list: ComparedFinding[], label: (f: ComparedFinding) => string) => {
    if (list.length === 0) return;
    lines.push("");
    lines.push(title);
    for (const f of list.slice(0, max)) {
      lines.push(`  [${label(f)}] ${safe(f.title)}  (${f.fingerprint})`);
      lines.push(`      ${safe(f.subject)}  —  ${safe(f.sourcePath)}`);
    }
    if (list.length > max) lines.push(`  … ${list.length - max} more. Use --format json or --format html for the full comparison.`);
  };
  section("New since baseline", c.new, (f) => LABEL[f.severity]);
  section("Higher severity than in baseline", c.unchanged.filter(isEscalated), (f) => `${LABEL[f.severity]}, was ${LABEL[f.baselineSeverity ?? f.severity]}`);
  section("Resolved since baseline", c.resolved, (f) => LABEL[f.severity]);
}

/** Baseline text comes from a file the user supplied: keep control characters out of the terminal. */
function safe(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}
