import { isCounted, isToCheck, type Severity } from "./triage.ts";

/**
 * The launch decision of a run. Almost every site has something to improve, so a list of defects alone does not say
 * whether it can go live. Each confirmed defect gets one of three places, by fixed rules, and the decision follows:
 * - before: critical or high. Users are blocked, or data is exposed: fix it before the launch.
 * - soon: medium. Some users notice it: the site can launch, with this next on the list.
 * - later: low, and protection the browser adds on top of a site that already works (security headers). Never holds up a launch.
 * A serious finding seen only once is a question, not a defect: the decision says to check it first.
 * The decision covers what the run tested; when less than half of the planned functional tests ran there is none, and when the test could not sign in to a
 * site that has a sign-in, everything behind it is unknown: that is said first, never cleared.
 */
export type ReleaseTier = "before" | "soon" | "later";
export type ReleaseVerdict = "not_ready" | "check_first" | "ready_fix_soon" | "ready" | "not_enough_tested";
export interface Release { verdict: ReleaseVerdict; before: number; soon: number; later: number; toCheck: number; headline: string; detail: string }
interface Row { status: string; first_party: boolean; severity: Severity | string; category: string; check_id: string; seenThisRun?: boolean }

/** Missing or loose extra protection: it does not show that the site can be attacked. */
const HARDENING = /^(header|zap):(content_security_policy|missing_anti_clickjacking|x_content_type|strict_transport|server_leaks|permissions_policy|sub_resource_integrity|cross_domain)/;
export const tierOf = (r: Pick<Row, "severity" | "check_id">): ReleaseTier =>
  /^(CRITICAL|HIGH)$/.test(r.severity) ? "before" : r.severity === "MEDIUM" && !HARDENING.test(r.check_id) ? "soon" : "later";
/** Serious, seen once and not reproduced yet: to check by hand before a launch. */
export const holdsForCheck = (r: Row) => isToCheck(r) && /^(CRITICAL|HIGH)$/.test(r.severity) && r.status !== "NOT_REPRODUCED";

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
export function releaseOf(rows: Row[], modules?: { id: string; ran: boolean; tests?: { executed: number; planned: number; percent?: number | null } }[], o: { signInFailed?: boolean } = {}): Release {
  const c = { before: 0, soon: 0, later: 0 };
  for (const r of rows) if (isCounted(r)) c[tierOf(r)]++;
  const toCheck = rows.filter(holdsForCheck).length, functional = modules?.find((m) => m.id === "functional"), t = functional?.tests;
  const thin = !!functional && (!functional.ran || (t?.percent != null && t.percent < 50)), old = rows.filter((r) => isCounted(r) && tierOf(r) === "before" && r.seenThisRun === false).length;
  const verdict: ReleaseVerdict = c.before ? "not_ready" : thin ? "not_enough_tested" : toCheck || o.signInFailed ? "check_first" : c.soon ? "ready_fix_soon" : "ready";
  const headline = {
    not_ready: `Not ready to launch: fix ${n(c.before, "serious problem")} first`,
    check_first: toCheck ? `Almost ready: check ${n(toCheck, "thing")} before you launch` : "Not cleared yet: the pages behind the sign-in were not tested",
    not_enough_tested: "Not enough was tested to decide about the launch",
    ready_fix_soon: `OK to launch: fix ${n(c.soon, "problem")} soon after`,
    ready: "Ready to launch",
  }[verdict];
  const rest = [old ? `${n(old, "serious problem")} ${old === 1 ? "comes" : "come"} from an earlier run and ${old === 1 ? "was" : "were"} not seen in this one: check ${old === 1 ? "it" : "them"} again` : "",
    thin && t ? `Only ${t.executed} of ${t.planned} functional tests ran` : "", o.signInFailed ? "The test could not sign in, so only the pages open to visitors were tested" : "", verdict === "not_ready" && toCheck ? `${n(toCheck, "more thing")} to check` : "", !["ready_fix_soon"].includes(verdict) && c.soon ? `${n(c.soon, "problem")} to fix soon` : "",
    c.later ? `${n(c.later, "small improvement")} for later, which ${c.later === 1 ? "does" : "do"} not hold up the launch` : ""].filter(Boolean);
  return { verdict, ...c, toCheck, headline, detail: `${rest.length ? `${rest.join(" · ")}. ` : verdict === "ready" ? "No problems were found. " : ""}Based on what this run tested${t && !thin ? ` (${n(t.executed, "functional test")})` : ""}.` };
}
