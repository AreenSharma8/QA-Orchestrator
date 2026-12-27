import { assertLoadApproval, PolicyBlocked, type LoadApproval } from "@qa/core/safety-policy.ts";
import os from "node:os";
import { percentile } from "@qa/core/latency-rules.ts";

/**
 * Load and stress testing (spec P2), behind the owner's approval (core/safety-policy.ts):
 * - It never starts without a current approval record that names the approver, the exact target origin, the maximum
 *   virtual users, requests per second and duration, an error-rate stop threshold, and an expiry. Anything outside the
 *   approval is BLOCKED with the reason, before a single request is sent.
 * - GET requests only, to the pages listed in the profile (the site's own pages): it measures, it never writes.
 * - Shapes: load and soak (users join over the first fifth of the time, at most 30 s, then stay constant), stress
 *   (ramps up to the maximum), spike (10 % of the users, then all at a third of the time).
 * - Hard stops, checked every second: the error rate (5xx, timeouts, refused) over the last 20+ requests reaches the
 *   approved threshold, or the p95 response time over the last 5 s (20+ requests) stays above the approved limit for
 *   3 s. Requests still waiting count with the time they have waited, so a site that stops answering stops the test. A
 *   stop is a result ("the site degraded at N users"), not a failure of the test.
 * - When this computer itself was busy, its own delays are in the numbers: the result then says it is not reliable.
 */
export type LoadMode = "load" | "stress" | "spike" | "soak";
export interface LoadProfile { mode: LoadMode; vus: number; durationSeconds: number; rps?: number; paths: string[] }
export interface LoadSecond { t: number; users: number; requests: number; errors: number; p95Ms?: number }
export interface LoadResult {
  ran: boolean; note: string; mode?: LoadMode; target?: string; approval?: { approvedBy: string; expiresAt: string };
  requests: number; errors: number; errorRatePct: number; rps: number; p50Ms?: number; p95Ms?: number; p99Ms?: number;
  /** Why slow answers may be this computer's and not the site's. */ unreliable?: string; cpuPct?: number;
  stoppedBy?: "error_rate" | "p95" | "duration"; stoppedAtUsers?: number; seconds: LoadSecond[]; byStatus: Record<string, number>;
}

/** The share of the time in which users join (load and soak): a fifth, at most 30 s. */
const rampShare = (seconds: number) => Math.min(0.2, 30 / seconds);
export const usersAt = (mode: LoadMode, vus: number, frac: number, seconds = 300) => mode === "stress" ? Math.max(1, Math.ceil(vus * Math.min(1, frac + 0.05)))
  : mode === "spike" ? (frac < 1 / 3 ? Math.max(1, Math.ceil(vus * 0.1)) : vus) : Math.max(1, Math.min(vus, Math.ceil(vus * frac / rampShare(seconds))));

/** Slow only when it lasts: `limit` passed by the p95 of the last 5 s (20+ answers) for 3 checks in a row. */
export function slowStreak(streak: number, recent: number[], limit: number | undefined): number {
  const p = recent.length >= 20 ? percentile(recent, 95) : undefined;
  return limit && p !== undefined && p > limit ? streak + 1 : 0;
}
const BUSY_CPU_PCT = 85;
const cpuTimes = () => os.cpus().reduce((t, c) => { const all = Object.values(c.times).reduce((a, b) => a + b, 0); return { idle: t.idle + c.times.idle, all: t.all + all }; }, { idle: 0, all: 0 });

export async function runLoad(target: string, profile: LoadProfile, approval: LoadApproval | undefined, o: { fetchImpl?: typeof fetch; now?: number; timeoutMs?: number; cpuPct?: () => number } = {}): Promise<LoadResult> {
  const empty = { requests: 0, errors: 0, errorRatePct: 0, rps: 0, seconds: [], byStatus: {} };
  try { assertLoadApproval(approval, new URL(target), { vus: profile.vus, rps: profile.rps, durationSeconds: profile.durationSeconds }, o.now); }
  catch (e) { return { ran: false, note: (e as PolicyBlocked).message, ...empty }; }
  const a = approval!, f = o.fetchImpl ?? fetch, origin = new URL(target).origin;
  const urls = (profile.paths.length ? profile.paths : ["/"]).map((p) => new URL(p, origin)).filter((u) => u.origin === origin).map((u) => u.toString());
  const lat: number[] = [], byStatus: Record<string, number> = {}, seconds: LoadSecond[] = [];
  let requests = 0, errors = 0, stoppedBy: LoadResult["stoppedBy"], stoppedAtUsers: number | undefined, stop = false, next = 0;
  let window: { ms: number; err: boolean }[] = [], streak = 0;
  const recentAnswers: { at: number; ms: number }[] = [], waiting = new Map<number, number>(), halt = new AbortController(), cpu0 = cpuTimes();
  const t0 = Date.now(), end = t0 + profile.durationSeconds * 1000, minGap = profile.rps ? 1000 / profile.rps : 0;
  let lastSend = 0, sending = Promise.resolve();
  // A shared pace: with an rps limit each request waits its turn, so all users together stay under it.
  const pace = () => (sending = sending.then(async () => { const wait = lastSend + minGap - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); lastSend = Date.now(); }));
  const user = async (id: number) => {
    while (!stop && Date.now() < end) {
      const frac = (Date.now() - t0) / (end - t0);
      if (id >= usersAt(profile.mode, profile.vus, frac, profile.durationSeconds)) { await new Promise((r) => setTimeout(r, 200)); continue; }
      if (minGap) await pace();
      if (stop) break;
      const url = urls[next++ % urls.length], s = Date.now();
      waiting.set(id, s);
      const st = await f(url, { method: "GET", redirect: "manual", headers: { "user-agent": "AgenticQA-Load/1.0 (approved test)" }, signal: AbortSignal.any([halt.signal, AbortSignal.timeout(o.timeoutMs ?? 30_000)]) })
        .then(async (r) => { await r.arrayBuffer().catch(() => undefined); return r.status; }, () => 0);
      const ms = Date.now() - s, err = st === 0 || st >= 500;
      waiting.delete(id); if (halt.signal.aborted && !st) break; // dropped by the stop, not by the site
      recentAnswers.push({ at: Date.now(), ms });
      requests++; if (err) errors++; lat.push(ms); window.push({ ms, err });
      byStatus[st ? String(st) : "failed"] = (byStatus[st ? String(st) : "failed"] ?? 0) + 1;
    }
  };
  const monitor = (async () => {
    while (!stop && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 1000));
      const w = window; window = [];
      const users = usersAt(profile.mode, profile.vus, (Date.now() - t0) / (end - t0), profile.durationSeconds), p95 = percentile(w.map((x) => x.ms), 95);
      seconds.push({ t: seconds.length + 1, users, requests: w.length, errors: w.filter((x) => x.err).length, p95Ms: p95 });
      const recent = seconds.slice(-5), n = recent.reduce((s, x) => s + x.requests, 0), e = recent.reduce((s, x) => s + x.errors, 0);
      if (n >= 20 && (e / n) * 100 >= a.stopErrorRatePct) { stop = true; stoppedBy = "error_rate"; stoppedAtUsers = users; }
      const t = Date.now(); while (recentAnswers.length && recentAnswers[0].at < t - 5000) recentAnswers.shift();
      const late = [...waiting.values()].map((x) => t - x).filter((x) => x > (a.stopP95Ms ?? Infinity)); // no answer yet, and already too slow
      // Nothing came back in the last second: only the waiting ones speak, not the fast answers from before.
      streak = slowStreak(streak, w.length ? [...recentAnswers.map((x) => x.ms), ...late] : late, a.stopP95Ms);
      if (!stop && streak >= 3) { stop = true; stoppedBy = "p95"; stoppedAtUsers = users; }
      if (stop) halt.abort(); // the site gets no further load, not even the requests already waiting
    }
  })();
  await Promise.all([...Array(profile.vus)].map((_, i) => user(i)));
  stop = true; await monitor;
  const secs = Math.max(0.001, (Date.now() - t0) / 1000), cpu1 = cpuTimes();
  const cpuPct = o.cpuPct?.() ?? Math.round(100 * (1 - (cpu1.idle - cpu0.idle) / Math.max(1, cpu1.all - cpu0.all)));
  const unreliable = cpuPct >= BUSY_CPU_PCT ? `this computer was busy (${cpuPct}% of its processor in use), so slow answers may be its own and not the site's` : undefined;
  return {
    ran: true, mode: profile.mode, target: origin, approval: { approvedBy: a.approvedBy, expiresAt: a.expiresAt },
    note: stoppedBy ? `stopped by the ${stoppedBy === "error_rate" ? "error-rate" : "p95"} threshold at ${stoppedAtUsers} user(s) after ${Math.round(secs)} s${stoppedBy === "p95" ? ` (p95 stayed above ${a.stopP95Ms} ms)` : ""}${unreliable ? `; ${unreliable}` : ""}` : `ran the approved ${profile.mode} profile for ${Math.round(secs)} s`,
    requests, errors, errorRatePct: requests ? Math.round((errors / requests) * 1000) / 10 : 0, rps: Math.round((requests / secs) * 10) / 10,
    cpuPct, ...(unreliable ? { unreliable } : {}),
    p50Ms: percentile(lat, 50), p95Ms: percentile(lat, 95), p99Ms: percentile(lat, 99), stoppedBy: stoppedBy ?? "duration", stoppedAtUsers, seconds, byStatus,
  };
}
