import type { LoadApproval } from "./safety-policy.ts";

/**
 * The load-test approval as the setup collects it, turned into the run's approval record and load profile.
 * - The person approving is named, the environment is stated, and the owner's written approval is confirmed.
 * - Hard caps whatever is entered: 200 virtual users, 100 requests per second, 30 minutes, error-rate stop 1–50 %.
 * - The approval covers exactly the session's site (origin) and expires 24 hours after it is given.
 * - Pages are paths on that site only (a full URL to another site is refused); "/" when none are given.
 * Every refusal says why; nothing here sends a request (runner/load.ts checks the record again before it starts).
 */
export type LoadMode = "load" | "stress" | "spike" | "soak";
export interface LoadAnswer {
  mode: LoadMode; users: number; rps: number; durationSeconds: number; stopErrorRatePct: number; stopP95Ms?: number;
  approver: string; environment: "staging" | "production"; paths?: string; confirmed: boolean;
}
export interface LoadProfilePlan { mode: LoadMode; vus: number; durationSeconds: number; rps?: number; paths: string[] }
export const LOAD_CAPS = { users: 200, rps: 100, durationSeconds: 1800, paths: 10 } as const;
export const LOAD_APPROVAL_HOURS = 24;
export class LoadPlanError extends Error { constructor(m: string) { super(m); this.name = "LoadPlanError"; } }

const int = (v: unknown, name: string, min: number, max: number) => {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n) throw new LoadPlanError(`${name}: a whole number is needed`);
  if (n < min || n > max) throw new LoadPlanError(`${name}: between ${min} and ${max}`);
  return n;
};

export function loadPlanFrom(raw: unknown, target: string, givenBy: string, now = Date.now()): { approval: LoadApproval; profile: LoadProfilePlan } {
  let a: Partial<LoadAnswer>;
  try { a = typeof raw === "string" ? JSON.parse(raw) : (raw as Partial<LoadAnswer>) ?? {}; } catch { throw new LoadPlanError("the load-test approval could not be read"); }
  if (a.confirmed !== true) throw new LoadPlanError("confirm that the site's owner approved this load test in writing");
  const approver = String(a.approver ?? "").trim();
  if (approver.length < 2) throw new LoadPlanError("name the person who approved the load test");
  if (!["load", "stress", "spike", "soak"].includes(String(a.mode))) throw new LoadPlanError("mode: load, stress, spike or soak");
  if (a.environment !== "staging" && a.environment !== "production") throw new LoadPlanError("environment: staging or production");
  const users = int(a.users, "virtual users", 1, LOAD_CAPS.users), rps = int(a.rps, "requests per second", 1, LOAD_CAPS.rps);
  const durationSeconds = int(a.durationSeconds, "duration (seconds)", 10, LOAD_CAPS.durationSeconds);
  const stopErrorRatePct = int(a.stopErrorRatePct, "error-rate stop (%)", 1, 50);
  const stopP95Ms = a.stopP95Ms === undefined || a.stopP95Ms === null || String(a.stopP95Ms) === "" ? undefined : int(a.stopP95Ms, "p95 stop (ms)", 100, 60_000);
  const origin = new URL(target).origin;
  const paths = String(a.paths ?? "").split(/[\s,]+/).map((p) => p.trim()).filter(Boolean).map((p) => {
    let u: URL; try { u = new URL(p, origin); } catch { throw new LoadPlanError(`page "${p}" is not a valid path`); }
    if (u.origin !== origin) throw new LoadPlanError(`page "${p}" is not on ${origin}; only the approved site's own pages are loaded`);
    return u.pathname + u.search;
  });
  if (paths.length > LOAD_CAPS.paths) throw new LoadPlanError(`at most ${LOAD_CAPS.paths} pages`);
  const approvedAt = new Date(now).toISOString(), expiresAt = new Date(now + LOAD_APPROVAL_HOURS * 3600_000).toISOString();
  return {
    approval: { approvedBy: `${approver} (entered by ${givenBy})`, targetOrigin: origin, environment: a.environment, maxVus: users, maxRps: rps, durationSeconds,
      stopErrorRatePct, stopP95Ms, approvedAt, expiresAt },
    profile: { mode: a.mode as LoadMode, vus: users, durationSeconds, rps, paths: paths.length ? [...new Set(paths)] : ["/"] },
  };
}
