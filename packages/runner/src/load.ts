import { assertLoadApproval, PolicyBlocked, type LoadApproval } from "@qa/core/safety-policy.ts";
import { percentile } from "@qa/core/latency-rules.ts";

/**
 * Load and stress testing (spec P2), behind the owner's approval (core/safety-policy.ts):
 * - It never starts without a current approval record that names the approver, the exact target origin, the maximum
 *   virtual users, requests per second and duration, an error-rate stop threshold, and an expiry. Anything outside the
 *   approval is BLOCKED with the reason, before a single request is sent.
 * - GET requests only, to the pages listed in the profile (the site's own pages): it measures, it never writes.
 * - Shapes: load (constant users), stress (ramps up to the maximum), spike (10 % of the users, then all at a third of
 *   the time), soak (constant, long).
 * - Hard stops, checked every second: the error rate (5xx, timeouts, refused) over the last 20+ requests reaches the
 *   approved threshold, or the p95 response time over the last second passes the approved limit. A stop is a result
 *   ("the site degraded at N users"), not a failure of the test.
 */
export type LoadMode = "load" | "stress" | "spike" | "soak";
export interface LoadProfile { mode: LoadMode; vus: number; durationSeconds: number; rps?: number; paths: string[] }
export interface LoadSecond { t: number; users: number; requests: number; errors: number; p95Ms?: number }
export interface LoadResult {
  ran: boolean; note: string; mode?: LoadMode; target?: string; approval?: { approvedBy: string; expiresAt: string };
  requests: number; errors: number; errorRatePct: number; rps: number; p50Ms?: number; p95Ms?: number; p99Ms?: number;
  stoppedBy?: "error_rate" | "p95" | "duration"; stoppedAtUsers?: number; seconds: LoadSecond[]; byStatus: Record<string, number>;
}

const usersAt = (mode: LoadMode, vus: number, frac: number) => mode === "stress" ? Math.max(1, Math.ceil(vus * Math.min(1, frac + 0.05))) : mode === "spike" ? (frac < 1 / 3 ? Math.max(1, Math.ceil(vus * 0.1)) : vus) : vus;

export async function runLoad(target: string, profile: LoadProfile, approval: LoadApproval | undefined, o: { fetchImpl?: typeof fetch; now?: number; timeoutMs?: number } = {}): Promise<LoadResult> {
  const empty = { requests: 0, errors: 0, errorRatePct: 0, rps: 0, seconds: [], byStatus: {} };
  try { assertLoadApproval(approval, new URL(target), { vus: profile.vus, rps: profile.rps, durationSeconds: profile.durationSeconds }, o.now); }
  catch (e) { return { ran: false, note: (e as PolicyBlocked).message, ...empty }; }
  const a = approval!, f = o.fetchImpl ?? fetch, origin = new URL(target).origin;
  const urls = (profile.paths.length ? profile.paths : ["/"]).map((p) => new URL(p, origin)).filter((u) => u.origin === origin).map((u) => u.toString());
  const lat: number[] = [], byStatus: Record<string, number> = {}, seconds: LoadSecond[] = [];
  let requests = 0, errors = 0, stoppedBy: LoadResult["stoppedBy"], stoppedAtUsers: number | undefined, stop = false, next = 0;
  let window: { ms: number; err: boolean }[] = [];
  const t0 = Date.now(), end = t0 + profile.durationSeconds * 1000, minGap = profile.rps ? 1000 / profile.rps : 0;
  let lastSend = 0, sending = Promise.resolve();
  // A shared pace: with an rps limit each request waits its turn, so all users together stay under it.
  const pace = () => (sending = sending.then(async () => { const wait = lastSend + minGap - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); lastSend = Date.now(); }));
  const user = async (id: number) => {
    while (!stop && Date.now() < end) {
      const frac = (Date.now() - t0) / (end - t0);
      if (id >= usersAt(profile.mode, profile.vus, frac)) { await new Promise((r) => setTimeout(r, 200)); continue; }
      if (minGap) await pace();
      if (stop) break;
      const url = urls[next++ % urls.length], s = Date.now();
      const st = await f(url, { method: "GET", redirect: "manual", headers: { "user-agent": "AgenticQA-Load/1.0 (approved test)" }, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) })
        .then(async (r) => { await r.arrayBuffer().catch(() => undefined); return r.status; }, () => 0);
      const ms = Date.now() - s, err = st === 0 || st >= 500;
      requests++; if (err) errors++; lat.push(ms); window.push({ ms, err });
      byStatus[st ? String(st) : "failed"] = (byStatus[st ? String(st) : "failed"] ?? 0) + 1;
    }
  };
  const monitor = (async () => {
    while (!stop && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 1000));
      const w = window; window = [];
      const users = usersAt(profile.mode, profile.vus, (Date.now() - t0) / (end - t0)), p95 = percentile(w.map((x) => x.ms), 95);
      seconds.push({ t: seconds.length + 1, users, requests: w.length, errors: w.filter((x) => x.err).length, p95Ms: p95 });
      const recent = seconds.slice(-5), n = recent.reduce((s, x) => s + x.requests, 0), e = recent.reduce((s, x) => s + x.errors, 0);
      if (n >= 20 && (e / n) * 100 >= a.stopErrorRatePct) { stop = true; stoppedBy = "error_rate"; stoppedAtUsers = users; }
      else if (a.stopP95Ms && p95 !== undefined && p95 > a.stopP95Ms) { stop = true; stoppedBy = "p95"; stoppedAtUsers = users; }
    }
  })();
  await Promise.all([...Array(profile.vus)].map((_, i) => user(i)));
  stop = true; await monitor;
  const secs = Math.max(0.001, (Date.now() - t0) / 1000);
  return {
    ran: true, mode: profile.mode, target: origin, approval: { approvedBy: a.approvedBy, expiresAt: a.expiresAt },
    note: stoppedBy ? `stopped by the ${stoppedBy === "error_rate" ? "error-rate" : "p95"} threshold at ${stoppedAtUsers} user(s) after ${Math.round(secs)} s` : `ran the approved ${profile.mode} profile for ${Math.round(secs)} s`,
    requests, errors, errorRatePct: requests ? Math.round((errors / requests) * 1000) / 10 : 0, rps: Math.round((requests / secs) * 10) / 10,
    p50Ms: percentile(lat, 50), p95Ms: percentile(lat, 95), p99Ms: percentile(lat, 99), stoppedBy: stoppedBy ?? "duration", stoppedAtUsers, seconds, byStatus,
  };
}
