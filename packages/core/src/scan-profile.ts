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
  /** Lighthouse pages (each measured once per run) and the cross-browser grid. */
  lighthousePages: number; grid: boolean;
}
export const SCAN_PROFILES: Record<ScanProfileName, ScanProfile> = {
  quick: { name: "quick", label: "Quick scan", summary: "Site map, every page inspected once with accessibility and page checks, findings re-checked; no control-by-control exploration, no Lighthouse, no grid. For fast regression checks of large sites.", maxPages: 160, workers: 8, maxSteps: 0, maxDepth: 2, lighthousePages: 0, grid: false },
  standard: { name: "standard", label: "Standard scan", summary: "Walk-through of up to 40 pages, up to 200 controls explored, Lighthouse on 3 key pages, cross-browser grid.", maxPages: 40, workers: 4, maxSteps: 200, maxDepth: 6, lighthousePages: 3, grid: true },
  full: { name: "full", label: "Full scan", summary: "Walk-through of up to 200 pages, up to 600 controls explored at depth 8, Lighthouse on 5 pages, cross-browser grid. Needs a long run limit.", maxPages: 200, workers: 6, maxSteps: 600, maxDepth: 8, lighthousePages: 5, grid: true },
};
/** The profile of a run: the plan's choice, else QA_SCAN_PROFILE, else standard. */
export function scanProfile(name?: string | null): ScanProfile {
  const n = (name ?? process.env.QA_SCAN_PROFILE ?? "standard").toLowerCase();
  return SCAN_PROFILES[(n in SCAN_PROFILES ? n : "standard") as ScanProfileName];
}
