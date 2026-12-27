import type { CoverageSummary, TestCaseResult } from "./result-schema.ts";

/**
 * Coverage and module verdicts from the canonical test results (blueprint §2).
 * - Coverage is measured against the eligible planned inventory; an empty denominator is NOT APPLICABLE, never 100 %.
 * - A module verdict comes from its selection, access, support, execution completeness and unresolved defects,
 *   never from an empty list of findings.
 */
export function coveragePercent(eligible: number, executed: number): number | undefined {
  if (eligible <= 0) return undefined; // NOT APPLICABLE
  return Math.min(100, Math.round((executed / eligible) * 1000) / 10);
}

export function summarize(tests: TestCaseResult[]): CoverageSummary {
  const n = (s: TestCaseResult["status"]) => tests.filter((t) => t.status === s).length;
  const carriedOver = tests.filter((t) => t.status === "SKIPPED" && t.carriedOver).length;
  const executed = tests.filter((t) => t.status === "PASSED" || t.status === "FAILED" || t.status === "FLAKY" || t.status === "INCONCLUSIVE" || t.status === "TIMED_OUT").length;
  return {
    planned: tests.length, executed, passed: n("PASSED"), failed: n("FAILED"), skipped: n("SKIPPED"), blocked: n("BLOCKED"),
    timedOut: n("TIMED_OUT"), inconclusive: n("INCONCLUSIVE"), flaky: n("FLAKY"), carriedOver,
    percent: coveragePercent(tests.length, executed + carriedOver),
  };
}

export type ModuleVerdict = "PASSED" | "FAILED" | "WARNING" | "PARTIAL" | "NOT_SELECTED" | "NOT_TESTED" | "REQUIRES_ACCESS";
export interface ModuleEvaluation {
  selected: boolean; accessAvailable: boolean; supported: boolean;
  /** Planned tests; with `complete` (tests that reached a result: executed or carried over). */
  planned: number; complete: number;
  /** Non-advisory FAILED tests; and confirmed, unresolved defects of the module. */
  mandatoryFailures: number; unresolvedFindings: number;
  /** INCONCLUSIVE or FLAKY tests, findings still to verify, poor measurements. */
  inconclusive: number;
}
/**
 * Order: NOT_SELECTED → REQUIRES_ACCESS → NOT_TESTED → FAILED → PARTIAL → WARNING → PASSED.
 * PARTIAL: some planned tests did not reach a result (skipped not by design, blocked, timed out); NOT_TESTED when none did.
 */
export function evaluateModule(x: ModuleEvaluation): ModuleVerdict {
  if (!x.selected) return "NOT_SELECTED";
  if (!x.accessAvailable) return "REQUIRES_ACCESS";
  // Nothing reached a result (all skipped or blocked): the module did not run, whatever was planned.
  if (!x.supported || x.planned === 0 || x.complete === 0) return "NOT_TESTED";
  // Known failures win over incompleteness (a deviation from the blueprint's order, so a failure is never shown as PARTIAL).
  if (x.mandatoryFailures > 0 || x.unresolvedFindings > 0) return "FAILED";
  if (x.complete < x.planned) return "PARTIAL";
  if (x.inconclusive > 0) return "WARNING";
  return "PASSED";
}

/**
 * Failed test cases counted once per problem: a case that repeats another ("the same issue as TC-015", or "… also on
 * /page") belongs to that case. One header problem on 40 pages is 1 problem seen on 40 pages, not 40 failures.
 */
export function uniqueFailures(results: { name: string; result: string; details?: string[] }[]): { failed: number; problems: number; repeats: number } {
  const keys = new Set<string>(); let failed = 0;
  for (const r of results) {
    if (r.result !== "fail") continue;
    failed++;
    const same = (r.details ?? []).map((d) => /the same issue as (TC-\d+)/i.exec(d)?.[1]).find(Boolean);
    const own = /^(TC-\d+)/.exec(r.name)?.[1];
    keys.add(same ?? (/ also on /i.test(r.name) && own ? own : own ?? r.name));
  }
  return { failed, problems: keys.size, repeats: failed - keys.size };
}

/** Test cases run, counted per case (a case checked on several pages runs once), and the page checks behind them. */
export function casesRun(results: { name: string; result: string }[]): { cases: number; checks: number } {
  const ran = results.filter((r) => r.result !== "skipped");
  return { cases: new Set(ran.map((r) => /^(TC-\d+)/.exec(r.name)?.[1] ?? r.name)).size, checks: ran.length };
}
