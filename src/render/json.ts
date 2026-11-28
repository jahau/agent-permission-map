import type { BaselineComparison } from "../baseline.js";
import type { Report } from "../types.js";

/**
 * Stable JSON: fixed key order comes from object construction; arrays are pre-sorted by the scanner.
 * With a baseline comparison a `baseline` member is appended; without one the output is unchanged.
 */
export function renderJson(report: Report, baseline: BaselineComparison | null = null): string {
  return JSON.stringify(baseline ? { ...report, baseline } : report, null, 2) + "\n";
}
