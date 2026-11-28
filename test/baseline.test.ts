import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { compareWithBaseline, fingerprint, newAtOrAbove, parseBaseline, BaselineError, type BaselineReport } from "../src/baseline.js";
import type { Finding, Report, Severity } from "../src/types.js";
import { REPO, runCli, tempDir } from "./helpers.js";

const EXAMPLES = path.join(REPO, "examples");
const PREVIOUS = path.join("examples", "baseline", "previous-report.json");
// Built at run time so this file itself contains no token-shaped string.
const FAKE_TOKEN = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

/** A minimal report with the given findings, all from one source per distinct path. */
function report(findings: { ruleId: string; severity: Severity; path: string; subject: string; title?: string }[]): Report {
  const paths = [...new Set(findings.map((f) => f.path))].sort();
  const id = (p: string) => `S${String(paths.indexOf(p) + 1).padStart(2, "0")}`;
  return {
    schemaVersion: 1,
    generator: { name: "agent-permission-map", version: "0.1.0" },
    scan: { projectName: null, includeUser: true, includeSystem: false, locationsChecked: 1 },
    summary: { sources: paths.length, sourcesWithErrors: 0, permissionRules: 0, mcpServers: 0, hooks: 0, findings: { critical: 0, high: 0, medium: 0, low: 0, info: 0 }, highestSeverity: null, agents: ["claude-code"] },
    sources: paths.map((p) => ({ id: id(p), agent: "claude-code", scope: "project", format: "claude-settings", path: p, status: "parsed", warnings: [] })),
    permissions: [],
    posture: [],
    mcpServers: [],
    hooks: [],
    findings: findings.map(
      (f): Finding => ({ ruleId: f.ruleId, severity: f.severity, agent: "claude-code", source: id(f.path), subject: f.subject, title: f.title ?? `Title of ${f.ruleId}`, explanation: "e", recommendation: "r" }),
    ),
  };
}

const asBaseline = (r: Report): BaselineReport => parseBaseline(JSON.stringify(r));

const A = { ruleId: "shell.allow-all", severity: "high" as Severity, path: "./.claude/settings.json", subject: "Bash" };
const B = { ruleId: "claude.allow-all-fetch", severity: "medium" as Severity, path: "./.claude/settings.json", subject: "WebFetch" };
const C = { ruleId: "mcp.unpinned-package", severity: "medium" as Severity, path: "./.mcp.json", subject: "postgres" };

test("added, removed and unchanged findings", () => {
  const c = compareWithBaseline(report([A, C]), asBaseline(report([A, B])));
  assert.deepEqual(c.summary, { new: 1, resolved: 1, unchanged: 1, escalated: 0 });
  assert.equal(c.new[0]?.subject, "postgres");
  assert.equal(c.resolved[0]?.subject, "WebFetch");
  assert.equal(c.unchanged[0]?.subject, "Bash");
});

test("reordered findings and renumbered sources match", () => {
  // The baseline has an extra file first, so every source id differs, and findings are reversed.
  const base = report([{ ...A, path: "./.aaa/first.json", subject: "x" }, C, B, A]);
  base.findings.reverse();
  const c = compareWithBaseline(report([A, B, C]), asBaseline(base));
  assert.deepEqual(c.summary, { new: 0, resolved: 1, unchanged: 3, escalated: 0 });
  assert.equal(c.resolved[0]?.sourcePath, "./.aaa/first.json");
});

test("a changed subject or file is a resolved finding plus a new one", () => {
  for (const changed of [{ ...A, subject: "Bash(*)" }, { ...A, path: "./.claude/settings.local.json" }, { ...A, ruleId: "shell.allow-code-runner" }]) {
    const c = compareWithBaseline(report([changed]), asBaseline(report([A])));
    assert.deepEqual(c.summary, { new: 1, resolved: 1, unchanged: 0, escalated: 0 });
  }
});

test("a changed severity keeps the finding unchanged but records it; only increases escalate", () => {
  const up = compareWithBaseline(report([{ ...B, severity: "critical" }]), asBaseline(report([B])));
  assert.deepEqual(up.summary, { new: 0, resolved: 0, unchanged: 1, escalated: 1 });
  assert.equal(up.unchanged[0]?.baselineSeverity, "medium");
  assert.deepEqual(newAtOrAbove(up, "high").map((f) => f.subject), ["WebFetch"]);

  const down = compareWithBaseline(report([{ ...B, severity: "low" }]), asBaseline(report([B])));
  assert.deepEqual(down.summary, { new: 0, resolved: 0, unchanged: 1, escalated: 0 });
  assert.deepEqual(newAtOrAbove(down, "info"), []);

  const title = compareWithBaseline(report([{ ...B, title: "Reworded title" }]), asBaseline(report([B])));
  assert.deepEqual(title.summary, { new: 0, resolved: 0, unchanged: 1, escalated: 0 }, "titles are not part of the identity");
});

test("repeated identical findings are matched by count", () => {
  const c = compareWithBaseline(report([A, A, A]), asBaseline(report([A])));
  assert.deepEqual(c.summary, { new: 2, resolved: 0, unchanged: 1, escalated: 0 });
});

test("fingerprints are stable and do not depend on source ids or severity", () => {
  const fp = fingerprint({ ruleId: "shell.allow-all", agent: "claude-code", subject: "Bash" }, "./.claude/settings.json");
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(fp, fingerprint({ ruleId: "shell.allow-all", agent: "claude-code", subject: "Bash" }, "./.claude/settings.json"));
  assert.notEqual(fp, fingerprint({ ruleId: "shell.allow-all", agent: "cursor", subject: "Bash" }, "./.claude/settings.json"));
  // The separator keeps field boundaries: "a|b" + "c" differs from "a" + "b|c".
  assert.notEqual(fingerprint({ ruleId: "a", agent: "b", subject: "cd" }, "p"), fingerprint({ ruleId: "a", agent: "bc", subject: "d" }, "p"));
});

test("new-findings threshold: only new or escalated findings at or above it count", () => {
  const c = compareWithBaseline(report([A, { ...C, severity: "low" }]), asBaseline(report([A])));
  assert.deepEqual(newAtOrAbove(c, "high"), [], "A is high but not new; C is new but low");
  assert.equal(newAtOrAbove(c, "low").length, 1);
});

test("demo comparison matches the committed examples", async () => {
  for (const [format, file] of [["json", "comparison.json"], ["text", "comparison.txt"]] as const) {
    const r = await runCli(["demo", "--baseline", PREVIOUS, "--format", format]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, await fs.readFile(path.join(EXAMPLES, "baseline", file), "utf8"), `examples/baseline/${file} is stale; run npm run demo:write`);
  }
  const json = JSON.parse((await runCli(["demo", "--baseline", PREVIOUS, "--format", "json"])).stdout);
  assert.deepEqual(json.baseline.summary, { new: 5, resolved: 1, unchanged: 39, escalated: 1 });
});

test("comparison output is deterministic", async () => {
  for (const format of ["json", "text", "html"]) {
    const a = await runCli(["demo", "--baseline", PREVIOUS, "--format", format]);
    const b = await runCli(["demo", "--baseline", PREVIOUS, "--format", format]);
    assert.equal(a.stdout, b.stdout);
  }
});

test("without --baseline, output and exit codes are unchanged", async () => {
  for (const format of ["json", "text", "html"]) {
    const plain = await runCli(["demo", "--format", format]);
    const expected = await fs.readFile(path.join(EXAMPLES, `demo-report.${format === "text" ? "txt" : format}`), "utf8");
    assert.equal(plain.stdout, expected);
    assert.doesNotMatch(plain.stdout, /Changes since baseline|Compared with baseline|"baseline":/);
  }
  assert.equal((await runCli(["demo", "--fail-on", "critical"])).code, 1);
  assert.equal((await runCli(["demo"])).code, 0);
});

test("--fail-on-new exit codes", async () => {
  assert.equal((await runCli(["demo", "--baseline", PREVIOUS, "--fail-on-new", "high"])).code, 1, "two new high findings and one escalation");
  assert.equal((await runCli(["demo", "--baseline", PREVIOUS, "--fail-on-new", "critical"])).code, 0, "existing critical findings do not count");
  const same = await runCli(["demo", "--baseline", path.join("examples", "demo-report.json"), "--fail-on-new", "info"]);
  assert.equal(same.code, 0, "comparing the demo with itself finds nothing new");
  assert.match(same.stdout, /0 new, 0 resolved, 44 unchanged/);
  assert.equal((await runCli(["demo", "--baseline", PREVIOUS, "--fail-on", "critical"])).code, 1, "--fail-on still applies to all findings");
});

test("usage errors for the new options", async () => {
  for (const [args, message] of [
    [["demo", "--fail-on-new", "high"], /--fail-on-new needs --baseline/],
    [["demo", "--baseline", PREVIOUS, "--fail-on-new", "severe"], /--fail-on-new must be one of/],
    [["demo", "--baseline", ""], /--baseline needs a file/],
    [["demo", "--baseline", "missing.json"], /--baseline: file not found: missing.json/],
    [["demo", "--baseline", "examples"], /--baseline: not a file/],
  ] as const) {
    const r = await runCli([...args]);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, message);
    assert.equal(r.stdout, "");
  }
});

test("malformed baselines are rejected without echoing their contents", async () => {
  const valid = JSON.parse(await fs.readFile(path.join(REPO, PREVIOUS), "utf8"));
  const cases: [string, RegExp][] = [
    [`{"schemaVersion": 1, ${FAKE_TOKEN}`, /not valid JSON/],
    ["[]", /top level is not an object/],
    [JSON.stringify({ ...valid, schemaVersion: 2 }), /unsupported schemaVersion 2/],
    [JSON.stringify({ ...valid, schemaVersion: undefined }), /unsupported schemaVersion \(missing\)/],
    [JSON.stringify({ ...valid, generator: { name: "other-tool", version: "1" } }), /generator is not agent-permission-map/],
    [JSON.stringify({ ...valid, findings: {} }), /findings is not a list/],
    [JSON.stringify({ ...valid, sources: [{ id: 1, path: "x" }] }), /sources\[0\] needs string id and path/],
    [JSON.stringify({ ...valid, sources: [valid.sources[0], valid.sources[0]] }), /repeats an id/],
    [JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], severity: FAKE_TOKEN }] }), /severity is not one of/],
    [JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], agent: "nano" }] }), /agent is not a known agent/],
    [JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], source: "S99" }] }), /does not refer to a listed source/],
    [JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], title: 5 }] }), /title must be a string/],
    [JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], subject: "x".repeat(20_000) }] }), /subject must be a string/],
  ];
  const dir = await tempDir();
  for (const [content, message] of cases) {
    const file = path.join(dir, "baseline.json");
    await fs.writeFile(file, content);
    const r = await runCli(["demo", "--baseline", file]);
    assert.equal(r.code, 2, content.slice(0, 80));
    assert.match(r.stderr, message);
    assert.equal(r.stderr.includes(FAKE_TOKEN), false, "error messages never echo baseline values");
    assert.equal(r.stdout, "", "no report is written when the baseline is unusable");
    assert.throws(() => parseBaseline(content), BaselineError);
  }
});

test("oversized baselines are rejected before reading", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "big.json");
  const fh = await fs.open(file, "w");
  await fh.truncate(16 * 1024 * 1024 + 1);
  await fh.close();
  const r = await runCli(["demo", "--baseline", file]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /larger than 16 MiB/);
});

test("secrets and markup in a baseline never reach the output", async () => {
  const valid = JSON.parse(await fs.readFile(path.join(REPO, PREVIOUS), "utf8"));
  valid.findings.push({
    ...valid.findings[0],
    ruleId: "claude.env-inline-secret",
    subject: `env.TOKEN=${FAKE_TOKEN} <script>alert(1)</script>\u001b[2J`,
    title: `Leaked --api-key supersecretvalue123 <img src=x onerror=alert(1)>`,
  });
  const dir = await tempDir();
  const file = path.join(dir, "baseline.json");
  await fs.writeFile(file, JSON.stringify(valid));
  for (const format of ["text", "json", "html"]) {
    const r = await runCli(["demo", "--baseline", file, "--format", format]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.includes(FAKE_TOKEN), false, `${format}: token leaked`);
    assert.equal(r.stdout.includes("supersecretvalue123"), false, `${format}: flag value leaked`);
    if (format === "html") {
      assert.equal(r.stdout.includes("<script>alert"), false);
      assert.equal(r.stdout.includes("<img src=x"), false);
      assert.match(r.stdout, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    }
    if (format === "text") assert.equal(r.stdout.includes("\u001b"), false, "control characters are neutralised");
  }
});

test("HTML comparison section stays script-free", async () => {
  const html = (await runCli(["demo", "--baseline", PREVIOUS, "--format", "html"])).stdout;
  assert.match(html, /<h2>Changes since baseline<\/h2>/);
  assert.doesNotMatch(html, /<script|\son[a-z]+=/i);
});
