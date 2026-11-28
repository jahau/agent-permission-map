import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { redactText, redactTokensDeep } from "./redact.js";
import { SEVERITIES, type Agent, type Finding, type Report, type Severity } from "./types.js";

/** Largest baseline report accepted, in bytes. */
export const MAX_BASELINE_BYTES = 16 * 1024 * 1024;
const MAX_BASELINE_FINDINGS = 100_000;
const MAX_BASELINE_SOURCES = 10_000;
const MAX_FIELD_LENGTH = 10_000;

const AGENTS: readonly Agent[] = ["claude-code", "claude-desktop", "codex", "copilot", "cursor", "gemini-cli", "vscode", "windsurf"];
const RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

export class BaselineError extends Error {}

/** A finding as compared across reports. `sourcePath` replaces the report-local source id. */
export interface ComparedFinding {
  fingerprint: string;
  ruleId: string;
  severity: Severity;
  /** Set on unchanged findings whose severity differs from the baseline. */
  baselineSeverity?: Severity;
  agent: Agent;
  sourcePath: string;
  subject: string;
  title: string;
}

export interface BaselineComparison {
  /** The baseline's generator, as recorded in it. */
  baselineGenerator: { name: string; version: string };
  summary: { new: number; resolved: number; unchanged: number; escalated: number };
  new: ComparedFinding[];
  resolved: ComparedFinding[];
  unchanged: ComparedFinding[];
}

/** The subset of a previous report that a comparison needs, validated. */
export interface BaselineReport {
  generator: { name: string; version: string };
  sources: { id: string; path: string }[];
  findings: Pick<Finding, "ruleId" | "severity" | "agent" | "source" | "subject" | "title">[];
}

/**
 * Stable identifier of a finding: the rule, the agent, the source file's display path and the
 * subject. Source ids ("S03") are not used because they are renumbered when files are added or
 * removed; severity is not used so that a severity change is visible as such.
 */
export function fingerprint(f: { ruleId: string; agent: string; subject: string }, sourcePath: string): string {
  return createHash("sha256").update(["apm-finding-v1", f.ruleId, f.agent, sourcePath, f.subject].join("\u0000")).digest("hex").slice(0, 16);
}

/** Reads and validates a previous JSON report. Never echoes file contents in errors. */
export async function readBaseline(file: string): Promise<BaselineReport> {
  const name = path.basename(file);
  let st;
  try {
    st = await fs.stat(file);
  } catch {
    throw new BaselineError(`--baseline: file not found: ${name}`);
  }
  if (!st.isFile()) throw new BaselineError(`--baseline: not a file: ${name}`);
  if (st.size > MAX_BASELINE_BYTES) throw new BaselineError(`--baseline: ${name} is larger than ${MAX_BASELINE_BYTES / 1024 / 1024} MiB`);
  const text = await fs.readFile(file, "utf8");
  return parseBaseline(text, name);
}

export function parseBaseline(text: string, name = "baseline"): BaselineReport {
  const fail = (why: string): never => {
    throw new BaselineError(`--baseline: ${name} is not a usable agent-permission-map JSON report: ${why}`);
  };
  let data: unknown;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return fail("not valid JSON");
  }
  if (!isObject(data)) return fail("the top level is not an object");
  if (data.schemaVersion !== 1) {
    return fail(`unsupported schemaVersion ${typeof data.schemaVersion === "number" ? data.schemaVersion : "(missing)"}; this version reads schemaVersion 1`);
  }
  const gen = data.generator;
  if (!isObject(gen) || gen.name !== "agent-permission-map" || typeof gen.version !== "string" || gen.version.length > 64) {
    return fail("generator is not agent-permission-map");
  }
  if (!Array.isArray(data.sources) || data.sources.length > MAX_BASELINE_SOURCES) return fail("sources is not a list");
  if (!Array.isArray(data.findings) || data.findings.length > MAX_BASELINE_FINDINGS) return fail("findings is not a list");

  const sources: BaselineReport["sources"] = [];
  const ids = new Set<string>();
  data.sources.forEach((s: unknown, i: number) => {
    if (!isObject(s) || !isShortString(s.id) || !isShortString(s.path)) fail(`sources[${i}] needs string id and path`);
    const src = s as { id: string; path: string };
    if (ids.has(src.id)) fail(`sources[${i}] repeats an id`);
    ids.add(src.id);
    sources.push({ id: src.id, path: src.path });
  });

  const findings: BaselineReport["findings"] = [];
  data.findings.forEach((f: unknown, i: number) => {
    if (!isObject(f)) return fail(`findings[${i}] is not an object`);
    for (const key of ["ruleId", "agent", "source", "subject", "title"] as const) {
      if (!isShortString(f[key])) fail(`findings[${i}].${key} must be a string`);
    }
    if (!SEVERITIES.includes(f.severity as Severity)) fail(`findings[${i}].severity is not one of ${SEVERITIES.join(", ")}`);
    if (!AGENTS.includes(f.agent as Agent)) fail(`findings[${i}].agent is not a known agent`);
    if (!ids.has(f.source as string)) fail(`findings[${i}].source does not refer to a listed source`);
    findings.push({
      ruleId: f.ruleId as string,
      severity: f.severity as Severity,
      agent: f.agent as Agent,
      source: f.source as string,
      subject: f.subject as string,
      title: f.title as string,
    });
  });

  // A baseline may come from anywhere: apply the same redaction as a fresh report before any of
  // its text can reach output.
  return redactTokensDeep({
    generator: { name: "agent-permission-map", version: gen.version },
    sources: sources.map((s) => ({ id: s.id, path: redactText(s.path) })),
    findings: findings.map((f) => ({ ...f, subject: redactText(f.subject), title: redactText(f.title) })),
  });
}

/**
 * Classifies the current report's findings against a baseline. Matching uses fingerprints with
 * multiplicity, so order and source renumbering do not matter.
 */
export function compareWithBaseline(report: Report, baseline: BaselineReport): BaselineComparison {
  const current = toCompared(report.findings, new Map(report.sources.map((s) => [s.id, s.path])));
  const previous = toCompared(baseline.findings, new Map(baseline.sources.map((s) => [s.id, s.path])));

  const pool = new Map<string, ComparedFinding[]>();
  for (const p of previous) {
    const list = pool.get(p.fingerprint) ?? [];
    list.push(p);
    pool.set(p.fingerprint, list);
  }
  const added: ComparedFinding[] = [];
  const unchanged: ComparedFinding[] = [];
  for (const c of current) {
    const match = pool.get(c.fingerprint)?.shift();
    if (!match) {
      added.push(c);
    } else {
      unchanged.push(match.severity === c.severity ? c : { ...c, baselineSeverity: match.severity });
    }
  }
  const resolved = [...pool.values()].flat();

  return {
    baselineGenerator: baseline.generator,
    summary: { new: added.length, resolved: resolved.length, unchanged: unchanged.length, escalated: unchanged.filter(isEscalated).length },
    new: sortCompared(added),
    resolved: sortCompared(resolved),
    unchanged: sortCompared(unchanged),
  };
}

/** An unchanged finding whose severity is now higher than in the baseline. */
export function isEscalated(f: ComparedFinding): boolean {
  return f.baselineSeverity !== undefined && RANK[f.severity] < RANK[f.baselineSeverity];
}

/** Findings that count for --fail-on-new: new ones and escalated ones, at or above the threshold. */
export function newAtOrAbove(c: BaselineComparison, threshold: Severity): ComparedFinding[] {
  return [...c.new, ...c.unchanged.filter(isEscalated)].filter((f) => RANK[f.severity] <= RANK[threshold]);
}

function toCompared(findings: readonly Pick<Finding, "ruleId" | "severity" | "agent" | "source" | "subject" | "title">[], paths: Map<string, string>): ComparedFinding[] {
  return findings.map((f) => {
    const sourcePath = paths.get(f.source) ?? f.source;
    return { fingerprint: fingerprint(f, sourcePath), ruleId: f.ruleId, severity: f.severity, agent: f.agent, sourcePath, subject: f.subject, title: f.title };
  });
}

function sortCompared(list: ComparedFinding[]): ComparedFinding[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return list.sort(
    (a, b) => RANK[a.severity] - RANK[b.severity] || cmp(a.ruleId, b.ruleId) || cmp(a.sourcePath, b.sourcePath) || cmp(a.subject, b.subject) || cmp(a.fingerprint, b.fingerprint),
  );
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isShortString(v: unknown): v is string {
  return typeof v === "string" && v.length <= MAX_FIELD_LENGTH;
}
