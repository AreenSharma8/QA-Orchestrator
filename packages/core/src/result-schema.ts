import type { ModuleId } from "./modules.ts";

/**
 * The canonical test result (blueprint §2 and §23): every planned test ends in exactly one terminal state, with the
 * assertions that decided it and references to its evidence. Dashboards, defects and reports read these records; nothing
 * recomputes a verdict on its own.
 */
export const RESULT_SCHEMA_VERSION = "1.0";
/** Bumped when the accounting rules (packages/data/src/results.ts) change, so historical runs stay explainable. */
export const ACCOUNTING_VERSION = "accounting-1";

export type TestStatus = "PASSED" | "FAILED" | "SKIPPED" | "BLOCKED" | "TIMED_OUT" | "INCONCLUSIVE" | "FLAKY";
export const TEST_STATUSES: TestStatus[] = ["PASSED", "FAILED", "SKIPPED", "BLOCKED", "TIMED_OUT", "INCONCLUSIVE", "FLAKY"];

export interface AssertionResult { id: string; expected?: unknown; actual?: unknown; passed: boolean; message?: string; /** Could not be judged (e.g. a schema check on an undocumented status): neither passed nor failed. */ notEvaluated?: boolean }

export interface TestCaseResult {
  runId: string;
  /** Stable across runs: module + rule + route template + target. */
  testId: string;
  moduleId: ModuleId;
  ruleId: string;
  routeTemplate?: string;
  target?: string;
  title: string;
  status: TestStatus;
  /** Why it is not PASSED (always set for SKIPPED, BLOCKED, TIMED_OUT, INCONCLUSIVE). */
  reason?: string;
  /** Advisory: a measurement or a recommendation; a FAILED advisory test is reported, never a confirmed defect. */
  advisory?: boolean;
  /** Skipped by design (the page was unchanged and the test passed in the previous run): counts as covered. */
  carriedOver?: boolean;
  assertions: AssertionResult[];
  evidenceIds: string[];
  source: "rule" | "plan" | "ai-plan" | "measurement";
}

export interface CoverageSummary {
  planned: number; executed: number;
  passed: number; failed: number; skipped: number; blocked: number; timedOut: number; inconclusive: number; flaky: number;
  carriedOver: number;
  /** executed (and carried-over) / eligible planned × 100; undefined when nothing was planned (NOT APPLICABLE). */
  percent?: number;
}

export interface ResultsSnapshot {
  schemaVersion: string; accountingVersion: string; runId: string; generatedAt: string;
  tests: TestCaseResult[];
  coverage: Record<string, CoverageSummary>;
}
