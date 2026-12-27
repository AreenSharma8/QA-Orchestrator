import type { FastifyInstance } from "fastify";
import { db } from "@qa/data/db.ts";
import { quickRedis } from "@qa/data/redis.ts";
import { runQueue } from "@qa/data/runs.ts";
import { logEvent, jsonLogs } from "@qa/core/log.ts";
import { sweepIdempotency } from "@qa/data/idempotency.ts";

/**
 * How the app itself is doing: response times (p50 / p95 / p99) and errors per route over the last 15 minutes, whether
 * the database and Redis answer, and alerts when that turns bad. Each API server measures its own requests; /metrics is
 * in Prometheus format, so several servers can be added up by whoever collects it.
 */
const WINDOW_MS = 15 * 60_000, MAX_SAMPLES = 20_000;
/** Routes that wait for a tested site, a model, Jira or a PDF: measured, but they do not count for the app's own p95. */
const WAITS = /\/(ai|push|test|check|warm|report\.pdf|assessment\.pdf|pdf|sso\/callback|sso\/start)$|^POST \/api\/sessions$|\/messages$/;
interface Sample { at: number; route: string; ms: number; status: number }
let samples: Sample[] = [];
const BUCKETS = [25, 50, 100, 250, 500, 1000, 2000, 5000, 10_000];
const totals = new Map<string, { count: number; sum: number; buckets: number[]; byClass: Record<string, number> }>();

export function record(route: string, ms: number, status: number, at = Date.now()) {
  samples.push({ at, route, ms, status });
  if (samples.length > MAX_SAMPLES) samples = samples.slice(-MAX_SAMPLES / 2);
  const t = totals.get(route) ?? { count: 0, sum: 0, buckets: BUCKETS.map(() => 0), byClass: {} };
  t.count++; t.sum += ms; BUCKETS.forEach((b, i) => { if (ms <= b) t.buckets[i]++; });
  const c = `${Math.floor(status / 100)}xx`; t.byClass[c] = (t.byClass[c] ?? 0) + 1;
  totals.set(route, t);
}
export const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : 0;
const stats = (xs: Sample[]) => {
  const ms = xs.map((x) => x.ms).sort((a, b) => a - b), errors = xs.filter((x) => x.status >= 500).length, r = (n: number) => Math.round(n);
  return { requests: xs.length, p50: r(percentile(ms, 0.5)), p95: r(percentile(ms, 0.95)), p99: r(percentile(ms, 0.99)), errors, errorRate: xs.length ? errors / xs.length : 0 };
};
export function httpStats(windowMs = WINDOW_MS, now = Date.now()) {
  samples = samples.filter((x) => x.at > now - WINDOW_MS);
  const xs = samples.filter((x) => x.at > now - windowMs), routes = [...new Set(xs.map((x) => x.route))];
  const errs = stats(xs);
  return { ...stats(xs.filter((x) => !WAITS.test(x.route))), errors: errs.errors, errorRate: errs.errorRate, all: xs.length,
    routes: routes.map((route) => ({ route, ...stats(xs.filter((x) => x.route === route)) })).sort((a, b) => b.p95 - a.p95) };
}
export function resetStats() { samples = []; totals.clear(); }

// ---------------- readiness ----------------
const within = <T>(p: Promise<T>, ms: number) => { let t: NodeJS.Timeout; return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(t)); };
export interface Ready { ok: boolean; checks: Record<string, "ok" | "down" | "off"> }
/** Whether this server can do its work: the database and Redis answer. */
export async function readiness(ms = 2000): Promise<Ready> {
  const check = async (on: boolean, f: () => Promise<unknown>) => { if (!on) return "off" as const; try { await within(f(), ms); return "ok" as const; } catch { return "down" as const; } };
  const [database, redis] = await Promise.all([check(!!process.env.DATABASE_URL, () => db().query("SELECT 1")), check(!!process.env.REDIS_URL, () => quickRedis()!.ping())]);
  return { ok: database !== "down" && redis !== "down", checks: { database, redis } };
}
async function queueCounts(): Promise<Record<string, number> | undefined> {
  if (!process.env.REDIS_URL) return undefined;
  try { return await within(runQueue().getJobCounts("waiting", "prioritized", "active", "delayed", "failed"), 2000); } catch { return undefined; }
}

// ---------------- alerts ----------------
export interface Problem { key: string; text: string }
const num = (name: string, d: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : d; };
export function problems(h: ReturnType<typeof httpStats>, ready: Ready): Problem[] {
  const out: Problem[] = [], p95Max = num("QA_ALERT_P95_MS", 2000), errMax = num("QA_ALERT_ERROR_PCT", 5);
  for (const [name, s] of Object.entries(ready.checks)) if (s === "down") out.push({ key: name, text: `${name} does not answer` });
  if (h.requests >= 20 && h.p95 > p95Max) out.push({ key: "p95", text: `p95 response time is ${h.p95} ms over the last 5 minutes (limit ${p95Max} ms); slowest: ${h.routes.filter((r) => !WAITS.test(r.route))[0]?.route}` });
  if (h.all >= 20 && h.errorRate * 100 > errMax) out.push({ key: "errors", text: `${(h.errorRate * 100).toFixed(1)}% of requests failed over the last 5 minutes (limit ${errMax}%)` });
  return out;
}
const open = new Map<string, string>();
/** Reports a problem once when it starts and once when it is over: in the log, and to QA_OPS_WEBHOOK (Slack-compatible) when set. */
export async function raise(now: Problem[]) {
  const tell = async (text: string, level: "error" | "info", key: string) => {
    logEvent(level, `alert: ${text}`, { alert: key });
    const url = process.env.QA_OPS_WEBHOOK; if (!url) return;
    await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `QA Orchestrator: ${text}`, alert: key, state: level === "error" ? "firing" : "resolved" }), signal: AbortSignal.timeout(10_000) })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }).catch((e: Error) => logEvent("warn", "the alert webhook did not accept the alert", { reason: e.message }));
  };
  for (const p of now) if (!open.has(p.key)) { open.set(p.key, p.text); await tell(p.text, "error", p.key); }
  for (const key of [...open.keys()]) if (!now.some((p) => p.key === key)) { open.delete(key); await tell(`${key} is back to normal`, "info", key); }
}

// ---------------- wiring ----------------
const esc = (s: string) => s.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`));
export async function prometheus(): Promise<string> {
  const out: string[] = ["# TYPE qa_http_request_duration_ms histogram"];
  for (const [route, t] of totals) {
    const l = `route="${esc(route)}"`;
    BUCKETS.forEach((b, i) => out.push(`qa_http_request_duration_ms_bucket{${l},le="${b}"} ${t.buckets[i]}`));
    out.push(`qa_http_request_duration_ms_bucket{${l},le="+Inf"} ${t.count}`, `qa_http_request_duration_ms_sum{${l}} ${t.sum.toFixed(1)}`, `qa_http_request_duration_ms_count{${l}} ${t.count}`);
  }
  out.push("# TYPE qa_http_responses_total counter");
  for (const [route, t] of totals) for (const [c, n] of Object.entries(t.byClass)) out.push(`qa_http_responses_total{route="${esc(route)}",class="${c}"} ${n}`);
  const h = httpStats(), ready = await readiness(), q = await queueCounts();
  out.push("# TYPE qa_http_p95_ms gauge", `qa_http_p95_ms ${h.p95}`, "# TYPE qa_up gauge", ...Object.entries(ready.checks).filter(([, s]) => s !== "off").map(([k, s]) => `qa_up{service="${k}"} ${s === "ok" ? 1 : 0}`));
  if (q) out.push("# TYPE qa_runs gauge", ...Object.entries(q).map(([k, n]) => `qa_runs{state="${k}"} ${n}`));
  return out.join("\n") + "\n";
}

/**
 * Adds to a server: a request id on every response, one log line per request (all of them as JSON; only slow or failed
 * ones as plain text), the measurements, and
 *   GET /healthz     the process is up (for restarts)
 *   GET /readyz      200 when the database and Redis answer, else 503 (for load balancers and deployments)
 *   GET /metrics     Prometheus; GET /ops/status: the same as JSON. Both need "Authorization: Bearer $QA_METRICS_TOKEN".
 */
export function observe(app: FastifyInstance, tokenOk: (given: string, want: string) => boolean) {
  app.addHook("onRequest", async (req, reply) => { reply.header("x-request-id", req.id); });
  app.addHook("onResponse", async (req, reply) => {
    const url = req.routeOptions?.url ?? "(unknown)", route = `${req.method} ${url}`;
    if (url.endsWith("/stream") || /^\/(healthz|readyz|metrics)$/.test(url)) return; // open for as long as someone watches; probes
    const ms = reply.elapsedTime, status = reply.statusCode; record(route, ms, status);
    if (jsonLogs() || status >= 500 || (ms > 1000 && !WAITS.test(route))) logEvent(status >= 500 ? "error" : "info", "request", { id: req.id, route, status, ms: Math.round(ms), user: req.user?.id, workspace: req.user?.workspaceId });
  });
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => { const r = await readiness(); return reply.code(r.ok ? 200 : 503).send(r); });
  const allowed = (h: string | undefined) => { const want = process.env.QA_METRICS_TOKEN ?? ""; return want.length >= 16 && (h ?? "").startsWith("Bearer ") && tokenOk(h!.slice(7), want); };
  app.get("/metrics", async (req, reply) => allowed(req.headers.authorization) ? reply.type("text/plain; version=0.0.4").send(await prometheus()) : reply.code(404).send({ error: "not found" }));
  app.get("/ops/status", async (req, reply) => allowed(req.headers.authorization) ? { ready: await readiness(), http: httpStats(), runs: await queueCounts(), alerts: [...open.values()] } : reply.code(404).send({ error: "not found" }));
  let n = 0;
  const timer = setInterval(() => void (async () => {
    await raise(problems(httpStats(5 * 60_000), await readiness()));
    if (++n % 15) return; // every 15 minutes: the numbers in the log, and old idempotency keys out
    const h = httpStats(); if (h.all) logEvent("info", "response times, last 15 minutes", { requests: h.all, p50: h.p50, p95: h.p95, p99: h.p99, errors: h.errors, slowest: h.routes[0]?.route });
    if (process.env.DATABASE_URL) await sweepIdempotency();
  })().catch((e: Error) => logEvent("warn", "self-check failed", { reason: e.message })), 60_000);
  timer.unref(); app.addHook("onClose", async () => clearInterval(timer));
}
