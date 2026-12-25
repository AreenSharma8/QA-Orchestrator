/**
 * Scan profiles: a fixed amount of work per run, so two runs of the same profile are comparable (same pages, steps,
 * lanes, measurements) and runs of different profiles are never compared as if they had the same coverage.
 */
export type ScanProfileName = "quick" | "standard" | "full";
export interface ScanProfile {
  name: ScanProfileName; label: string; summary: string;
  /** Walk-through: pages inspected and parallel lanes. */
  maxPages: number; workers: number;
  /** Explore engine: controls acted on and click depth (0 steps = walk-through and verification only). */
  maxSteps: number; maxDepth: number;
  /** Lighthouse and the cross-browser grid: pages checked per run (changed first, then the longest unchecked:
   * core/page-rotation.ts), so every page is covered over a few runs. */
  lighthousePages: number; grid: boolean; gridPages: number;
}
export const SCAN_PROFILES: Record<ScanProfileName, ScanProfile> = {
  quick: { name: "quick", label: "Quick scan", summary: "Every page in the site map inspected once with accessibility and page checks, findings re-checked; no control-by-control exploration, no Lighthouse, no grid. For fast regression checks of large sites.", maxPages: 1000, workers: 8, maxSteps: 0, maxDepth: 2, lighthousePages: 0, grid: false, gridPages: 0 },
  standard: { name: "standard", label: "Standard scan", summary: "Every page in the site map (unchanged pages reuse their last result), up to 200 controls explored, Lighthouse on 10 and the cross-browser grid on 5 pages a run: changed pages first, then the longest unchecked.", maxPages: 1000, workers: 4, maxSteps: 200, maxDepth: 6, lighthousePages: 10, grid: true, gridPages: 5 },
  full: { name: "full", label: "Full scan", summary: "Every page in the site map, up to 600 controls explored at depth 8, Lighthouse on 25 and the cross-browser grid on 30 pages a run (changed first). Needs a long run limit.", maxPages: 1000, workers: 6, maxSteps: 600, maxDepth: 8, lighthousePages: 25, grid: true, gridPages: 30 },
};
/** The profile of a run: the plan's choice, else QA_SCAN_PROFILE, else standard. */
export function scanProfile(name?: string | null): ScanProfile {
  const n = (name ?? process.env.QA_SCAN_PROFILE ?? "standard").toLowerCase();
  return SCAN_PROFILES[(n in SCAN_PROFILES ? n : "standard") as ScanProfileName];
}

/**
 * The AI phase's own time budget (planned checks and quests), so it never takes whatever the run has left: Quick 3 min,
 * Standard 5 min, Full 10 min; QA_AI_PHASE_S overrides. One check gets at most 90 s (QA_AI_CHECK_S). What does not fit
 * is reported as not run for lack of time, never as passed.
 */
export function aiPhaseBudget(profile: ScanProfileName, env: Record<string, string | undefined> = process.env): { phaseMs: number; checkMs: number } {
  const phase = Number(env.QA_AI_PHASE_S), check = Number(env.QA_AI_CHECK_S);
  return { phaseMs: (Number.isFinite(phase) && phase > 0 ? phase : { quick: 180, standard: 300, full: 600 }[profile]) * 1000, checkMs: (Number.isFinite(check) && check > 0 ? check : 90) * 1000 };
}

/**
 * The explorer's own time budget (walk-through, control-by-control exploration, verification and Lighthouse), so it
 * never takes the whole run: Quick 12 min, Standard 18 min, Full 35 min; QA_EXPLORE_MAX_MIN overrides. Together with
 * the AI phase's budget this keeps a Standard run within about 35 minutes. Work it does not reach is reported as
 * skipped for lack of time, never as passed.
 */
export function exploreBudgetMin(profile: ScanProfileName, env: Record<string, string | undefined> = process.env, knownPages = 0): number {
  const v = Number(env.QA_EXPLORE_MAX_MIN);
  if (Number.isFinite(v) && v > 0) return v;
  // Every page is walked through: a site larger than 40 known pages gets about 2 s more per page (most are unchanged and
  // reused, which is quick; new ones are inspected on the parallel lanes), at most 20 minutes more.
  const extra = Math.min(20, Math.ceil(Math.max(0, knownPages - 40) * 0.03));
  return { quick: 12, standard: 18, full: 35 }[profile] + extra;
}
/** Lighthouse runs per page (the median is reported): one in a Quick or Standard scan, three in a Full scan
 * (QA_LIGHTHOUSE_RUNS overrides). On layerscache.com three runs were within 6 points of each other. */
export const lighthouseRuns = (profile: string) => (profile === "full" ? 3 : 1);
/** One explorer step (reaching a page state, or acting on a control) may take at most this long (QA_EXPLORE_STEP_S, default 90 s). */
export const exploreStepMs = (env: Record<string, string | undefined> = process.env) => { const v = Number(env.QA_EXPLORE_STEP_S); return (Number.isFinite(v) && v > 0 ? v : 90) * 1000; };
