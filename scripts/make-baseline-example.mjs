// Derive examples/baseline/previous-report.json from examples/demo-report.json: a synthetic
// "earlier" report of the demo project, used to demonstrate --baseline. Compared with the current
// demo it is missing the Gemini settings file (so its findings are new and later source ids
// shift), lacks the Bash(docker *) rule, has a Bash(wget *) rule that has since been removed,
// rated the plaintext MCP server lower, and lists findings in a different order.
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const current = JSON.parse(await fs.readFile(path.join(repo, "examples", "demo-report.json"), "utf8"));

const dropped = current.sources.find((s) => s.path === "./.gemini/settings.json");
const keep = current.sources.filter((s) => s !== dropped);
const renumber = new Map(keep.map((s, i) => [s.id, `S${String(i + 1).padStart(2, "0")}`]));
const mapSource = (id) => renumber.get(id);

const findings = current.findings
  .filter((f) => f.source !== dropped.id)
  .filter((f) => !(f.ruleId === "shell.allow-code-runner" && f.subject === "Bash(docker *)"))
  .map((f) => ({ ...f, source: mapSource(f.source) }))
  .map((f) => (f.ruleId === "mcp.plaintext-remote" ? { ...f, severity: "medium" } : f));
const claudeProject = mapSource(current.sources.find((s) => s.path === "./.claude/settings.json").id);
findings.push({
  ruleId: "shell.allow-network-tool",
  severity: "medium",
  agent: "claude-code",
  source: claudeProject,
  subject: "Bash(wget *)",
  title: "Network download tool allowed without asking",
  explanation: "wget can download from and upload to any host.",
  recommendation: "Allow specific URLs, or ask each time.",
});
findings.reverse();

const previous = {
  ...current,
  generator: { ...current.generator, version: "0.1.0" },
  sources: keep.map((s) => ({ ...s, id: mapSource(s.id) })),
  findings,
};
// Keep the summary consistent with the edited lists.
previous.summary = { ...current.summary, sources: previous.sources.length, findings: { critical: 0, high: 0, medium: 0, low: 0, info: 0 } };
for (const f of findings) previous.summary.findings[f.severity]++;
previous.summary.agents = [...new Set(previous.sources.map((s) => s.agent))].sort();
for (const key of ["permissions", "posture", "mcpServers", "hooks"]) {
  previous[key] = current[key].filter((x) => x.source !== dropped.id).map((x) => ({ ...x, source: mapSource(x.source) }));
}

await fs.mkdir(path.join(repo, "examples", "baseline"), { recursive: true });
await fs.writeFile(path.join(repo, "examples", "baseline", "previous-report.json"), JSON.stringify(previous, null, 2) + "\n");
console.log("wrote examples/baseline/previous-report.json");
