/**
 * Defect lifecycle (blueprint §3, spec 3.4): the status of a known defect after each run, its history, and the events
 * that record every change. Pure functions; the registry (packages/data/src/registry.ts) applies them and stores the
 * events in app_defect_events.
 *
 * - NEEDS_VERIFICATION: seen once, not re-checked. OPEN: reproduced in a fresh browser, or seen in two runs in a row.
 * - REOPENED: seen again after RESOLVED. INTERMITTENT: comes and goes (at least 3 changes in the last 10 runs that
 *   checked it, or a re-check that does not reproduce what was confirmed before, or was seen in at least 3 runs).
 * - NOT_REPRODUCED: seen, but the re-check in a fresh browser worked. Not counted as a defect, also when a second run
 *   sees it once more: the re-check says both times that the site works.
 * - RESOLVED: only when a run re-checked the same place with the same kind of check and did not see it. A run that did
 *   not check it changes nothing.
 * - FALSE_POSITIVE, WONT_FIX: set by a person; runs never change them. A FALSE_POSITIVE that a rule set (`auto`) is judged
 *   again whenever it is seen, so a real problem of the same kind is not hidden by an earlier false alarm.
 */
export type Lifecycle = "OPEN" | "REOPENED" | "RESOLVED" | "INTERMITTENT" | "SUSPECTED" | "NOT_REPRODUCED" | "NEEDS_VERIFICATION" | "FALSE_POSITIVE" | "WONT_FIX";
/** How sure this run is: reproduced in a fresh browser, seen once without a re-check, a judgment, or not seen again. */
export type Confidence = "confirmed" | "observed" | "suspected" | "not_reproduced";
export const ACTIVE: Lifecycle[] = ["OPEN", "REOPENED", "INTERMITTENT"];
export const MANUAL: Lifecycle[] = ["FALSE_POSITIVE", "WONT_FIX"];

/** One entry per run that could have seen the defect: seen or not, and how sure. */
export interface HistoryEntry { run: string; at: string; seen: boolean; confidence?: Confidence; covered: boolean }
/** Allure TestOps rule: at least 3 status changes in the last 10 covered runs. */
export function isIntermittent(h: HistoryEntry[]): boolean {
  const s = h.filter((x) => x.covered).slice(-10).map((x) => x.seen);
  if (s.length >= 3 && s.slice(-3).every(Boolean)) return false; // seen three times running: it is simply there
  let changes = 0; for (let i = 1; i < s.length; i++) if (s[i] !== s[i - 1]) changes++;
  return changes >= 3;
}
/** Real although a re-check did not reproduce it: confirmed at some time, or seen in at least 3 of the last 10 runs that checked it. */
const comesAndGoes = (h: HistoryEntry[]) => h.some((x) => x.confidence === "confirmed") || h.filter((x) => x.covered).slice(-10).filter((x) => x.seen).length >= 3;
/**
 * The next lifecycle status. `seen`: this run observed it (with `confidence`). `covered`: this run re-checked the place
 * where it was (same page and same kind of check), so not seeing it there means it is gone. Not covered: unchanged.
 */
export function nextStatus(prev: Lifecycle | undefined, o: { seen: boolean; confidence?: Confidence; covered: boolean; /** why it is a false alarm */ falsePositive?: string | boolean; auto?: boolean }, history: HistoryEntry[]): { status: Lifecycle; reason: string } {
  if (prev === "FALSE_POSITIVE" && o.auto) {
    if (!o.seen || o.falsePositive) return { status: prev, reason: typeof o.falsePositive === "string" ? o.falsePositive : "matches a known false-positive pattern" };
    prev = undefined;
  }
  if (prev && MANUAL.includes(prev)) return { status: prev, reason: "set by a person; runs do not change it" };
  if (o.seen && o.falsePositive) return { status: "FALSE_POSITIVE", reason: typeof o.falsePositive === "string" ? o.falsePositive : "matches a known false-positive pattern" };
  if (o.seen) {
    const h = [...history];
    if (o.confidence === "confirmed") {
      if (isIntermittent(h)) return { status: "INTERMITTENT", reason: "status changed at least 3 times in the last 10 runs that checked it" };
      if (prev === "RESOLVED") return { status: "REOPENED", reason: "seen again after it was resolved" };
      if (prev === "REOPENED") return { status: "REOPENED", reason: "still seen after reopening" };
      return { status: "OPEN", reason: prev ? "still reproduced" : "reproduced in a fresh browser" };
    }
    if (o.confidence === "observed") {
      // Not re-checked in this run: confirmed by repetition when the previous covered run saw it too.
      const last = h.filter((x) => x.covered).slice(0, -1).at(-1); // the previous covered run (the history ends with this one)
      if (prev && ACTIVE.includes(prev)) return { status: prev, reason: "seen again" };
      // Back again after a re-check could not reproduce it: a defect only when it was confirmed once or keeps coming back.
      if (h.some((x) => x.confidence === "not_reproduced") || prev === "NOT_REPRODUCED") return comesAndGoes(h)
        ? { status: "INTERMITTENT", reason: "seen again in a later run; a re-check in a fresh browser did not reproduce it: it comes and goes" }
        : { status: "NEEDS_VERIFICATION", reason: "seen again, but an earlier re-check in a fresh browser did not reproduce it: not confirmed" };
      if (prev === "RESOLVED") return { status: "REOPENED", reason: "seen again after it was resolved" };
      if (last?.seen) return { status: "OPEN", reason: "seen in two runs in a row" };
      return { status: "NEEDS_VERIFICATION", reason: "seen once, not re-checked yet (a temporary error is possible)" };
    }
    if (o.confidence === "not_reproduced") return prev === "OPEN" || prev === "REOPENED" || comesAndGoes(h)
      ? { status: "INTERMITTENT", reason: "seen in more than one run, but a re-check in a fresh browser does not reproduce it: it comes and goes" }
      : { status: "NOT_REPRODUCED", reason: "seen, but did not happen again in a fresh browser" };
    return { status: prev && ACTIVE.includes(prev) ? prev : "SUSPECTED", reason: "a judgment (layout, AI, missing content): needs a person to look" };
  }
  if (!prev) return { status: "NEEDS_VERIFICATION", reason: "not seen" };
  if (!o.covered) return { status: prev, reason: "not checked in this run (outside its coverage)" };
  if (prev === "RESOLVED") return { status: "RESOLVED", reason: "still not seen" };
  return { status: "RESOLVED", reason: "the run checked the same place and did not see it" };
}

// ---------------- events: every status change, with its reason and evidence ----------------
export type DefectEventKind = "created" | "status" | "identity_upgraded" | "manual";
export interface DefectEvent { kind: DefectEventKind; from: Lifecycle | null; to: Lifecycle; reason: string; run: string | null; evidence: string[]; at: string }
/**
 * The events a run causes for one defect: `created` for a new defect, `status` when the status changed, nothing when it
 * stayed the same (the per-run observation already records that). Deterministic, so reconciling a run twice adds nothing.
 */
export function eventsFor(prev: Lifecycle | undefined, next: { status: Lifecycle; reason: string }, run: string, at: string, evidence: string[] = []): DefectEvent[] {
  if (!prev) return [{ kind: "created", from: null, to: next.status, reason: next.reason, run, evidence, at }];
  if (prev === next.status) return [];
  return [{ kind: "status", from: prev, to: next.status, reason: next.reason, run, evidence, at }];
}
