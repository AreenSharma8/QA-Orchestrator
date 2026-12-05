import type { Plan } from "./session.ts";

/**
 * Monitoring rules (Phase 8), pure so they can be tested without a database.
 * - Scheduled runs are read-only: public page checks (and the passive security baseline) only.
 * - An alert needs confirmation: the same problem in at least CONFIRM_OF of the last WINDOW finished runs.
 *   A single failure is a possible flake and alerts nobody. An open alert resolves after RESOLVE_AFTER clean runs.
 */
export const WINDOW = 3, CONFIRM_OF = 2, RESOLVE_AFTER = 2;
const READ_ONLY_FLOWS = new Set(["public", "security"]);

/** The plan a scheduled run actually uses: no login, sign-up, cart, checkout or order, whatever the session planned. */
export function readOnlyPlan(p: Plan): Plan {
  const flows = p.flows.filter((f) => READ_ONLY_FLOWS.has(f));
  return { ...p, flows: flows.length ? flows : ["public"], credentials: undefined, allowPlaceOrder: false, allowSignup: false, signupFirst: false };
}
/** What a schedule would drop from the session's plan (shown when the schedule is created). */
export const droppedByReadOnly = (p: Plan) => [...p.flows.filter((f) => !READ_ONLY_FLOWS.has(f)).map((f) => `the "${f}" checks`), ...(p.credentials ? ["logging in"] : []), ...(p.allowPlaceOrder ? ["placing an order"] : []), ...(p.allowSignup || p.signupFirst ? ["signing up"] : [])];

/** Same problem, same key across runs: numbers, ids and quoted values are left out of the title. */
export function defectKey(kind: string, title: string): string {
  return `${kind}:${title.toLowerCase().replace(/https?:\/\/[^\s)]+/g, (u) => { try { return new URL(u).pathname; } catch { return u; } })
    .replace(/\b[0-9a-f]{8,}\b/g, "#").replace(/\d+(\.\d+)?/g, "#").replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/g, "\"…\"").replace(/\s+/g, " ").trim().slice(0, 200)}`;
}

export interface RunProblems { runId: string; keys: Map<string, string> } // key -> a readable title
export interface AlertDecision { open: { key: string; title: string; seen: number; runs: string[] }[]; resolve: string[]; flakes: string[] }

/** runs: the schedule's finished runs, newest first. openKeys: alerts already open for the schedule. */
export function decideAlerts(runs: RunProblems[], openKeys: Set<string>): AlertDecision {
  const last = runs.slice(0, WINDOW), out: AlertDecision = { open: [], resolve: [], flakes: [] };
  const keys = new Map<string, string>();
  for (const r of last) for (const [k, t] of r.keys) if (!keys.has(k)) keys.set(k, t);
  for (const [key, title] of keys) {
    const inRuns = last.filter((r) => r.keys.has(key));
    if (inRuns.length >= CONFIRM_OF) { if (!openKeys.has(key)) out.open.push({ key, title, seen: inRuns.length, runs: inRuns.map((r) => r.runId) }); }
    else if (!openKeys.has(key) && last[0]?.keys.has(key)) out.flakes.push(key); // seen once, in the latest run: wait for confirmation
  }
  const recent = runs.slice(0, RESOLVE_AFTER);
  if (recent.length >= RESOLVE_AFTER) for (const key of openKeys) if (recent.every((r) => !r.keys.has(key))) out.resolve.push(key);
  return out;
}
