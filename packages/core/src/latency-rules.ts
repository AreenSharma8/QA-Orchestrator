/**
 * Latency rules (spec 3.6): one table for the runner, the result accounting, triage and the reports.
 *
 * - Page metrics use web.dev's Core Web Vitals and loading thresholds ("good" at or below the first number, "poor"
 *   above the second): TTFB 0.8 / 1.8 s, FCP 1.8 / 3 s, LCP 2.5 / 4 s, CLS 0.1 / 0.25.
 * - Readiness (the page is usable): the load event fired and the site's own data requests (fetch/XHR) have been quiet
 *   for 500 ms. Long-lived connections (websockets, event streams, beacons) and other sites' requests (analytics, ads)
 *   never count, so an open analytics connection does not make a page "slow". Poor above 10 s (QA_SLOW_PAGE_MS), as
 *   the old "network settled" rule was, but measured on the site's own requests only.
 * - API calls: p50 / p95 / p99 per endpoint (method and path template). The p95 budget is a setting
 *   (QA_API_P95_MS, default 2000 ms; poor above twice the budget): there is no universal standard for API latency.
 *
 * Lab measurements vary between loads, so a poor value is a measurement to look at, never a confirmed defect.
 * Every threshold can be changed with an environment variable of the same name (e.g. QA_LATENCY_LCP_POOR_MS=5000).
 */
export type LatencyMetric = "ttfbMs" | "fcpMs" | "lcpMs" | "cls" | "readyMs" | "apiP95Ms" | "inpMs";
export type Rating = "good" | "needs_improvement" | "poor";
export interface LatencyRule { label: string; good: number; poor: number; unit: "ms" | ""; source: string }

const env = (name: string, dflt: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : dflt; };
const apiBudget = () => env("QA_API_P95_MS", 2000);
export function latencyRules(): Record<LatencyMetric, LatencyRule> {
  return {
    ttfbMs: { label: "Time to first byte (TTFB)", good: env("QA_LATENCY_TTFB_GOOD_MS", 800), poor: env("QA_LATENCY_TTFB_POOR_MS", 1800), unit: "ms", source: "web.dev TTFB" },
    fcpMs: { label: "First Contentful Paint (FCP)", good: env("QA_LATENCY_FCP_GOOD_MS", 1800), poor: env("QA_LATENCY_FCP_POOR_MS", 3000), unit: "ms", source: "web.dev FCP" },
    lcpMs: { label: "Largest Contentful Paint (LCP)", good: env("QA_LATENCY_LCP_GOOD_MS", 2500), poor: env("QA_LATENCY_LCP_POOR_MS", 4000), unit: "ms", source: "web.dev Core Web Vitals" },
    cls: { label: "Cumulative Layout Shift (CLS)", good: 0.1, poor: 0.25, unit: "", source: "web.dev Core Web Vitals" },
    readyMs: { label: "Page ready (load event and the site's own requests quiet)", good: env("QA_LATENCY_READY_GOOD_MS", 4000), poor: env("QA_SLOW_PAGE_MS", 10_000), unit: "ms", source: "QA Orchestrator readiness rule" },
    inpMs: { label: "Interaction to Next Paint (INP)", good: env("QA_LATENCY_INP_GOOD_MS", 200), poor: env("QA_LATENCY_INP_POOR_MS", 500), unit: "ms", source: "web.dev Core Web Vitals" },
    apiP95Ms: { label: "API response time (95th percentile)", good: apiBudget(), poor: apiBudget() * 2, unit: "ms", source: "budget in settings (QA_API_P95_MS)" },
  };
}
export const PAGE_METRICS: LatencyMetric[] = ["ttfbMs", "fcpMs", "lcpMs", "cls", "readyMs"];

export function rate(metric: LatencyMetric, value: number): Rating {
  const r = latencyRules()[metric];
  return value <= r.good ? "good" : value > r.poor ? "poor" : "needs_improvement";
}
export function formatMetric(metric: LatencyMetric, value: number): string {
  return latencyRules()[metric].unit === "ms" ? (value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`) : value.toFixed(3);
}
/** Nearest-rank percentile (p in 0..100); undefined for no values. */
export function percentile(xs: number[], p: number): number | undefined {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return undefined;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** One page's measurement, as the runner records it (site-map.json pages and latency.json). */
export interface PageTiming {
  path: string; url: string; at: string;
  /** Navigation Timing (ms from navigation start); undefined when the browser did not report it. */
  ttfbMs?: number; dnsMs?: number; connectMs?: number; tlsMs?: number; domContentLoadedMs?: number; loadMs?: number;
  /** Paint and layout: FCP, LCP (the last candidate before the measurement), CLS (shifts without recent input). */
  fcpMs?: number; lcpMs?: number; cls?: number;
  /** Readiness: when the page became usable, or `readyTimeout` with the site's requests still running. */
  readyMs?: number; readyTimeout?: boolean; pending?: string[];
  /** The page's own transfer (KB) and request count when it became ready. */
  transferKb?: number; requests?: number;
  /** Where it was measured: the main window (up to the full readiness limit) or a walk-through tab (a shorter wait). */
  where: "main" | "walk-through"; maxWaitMs: number;
  /** Why FCP and LCP are unknown (paint times could not be trusted), when they are. */
  paintNote?: string;
  /** Why this load says nothing about the page's speed (the connection to the site was slow), when it does not. */
  unreliable?: string;
}

/** Setting up a connection (TCP and TLS) takes 2 to 3 round trips: above 1 s, the line is slow, whatever the page does. */
export const SLOW_CONNECT_MS = 1000;
/** One bare round trip. The far side of the world is about 300 ms away. */
export const SLOW_ROUND_TRIP_MS = 500;
export const slowConnection = (t: { connectMs?: number }) => ((t.connectMs ?? 0) > SLOW_CONNECT_MS
  ? `connecting to the site alone took ${formatMetric("ttfbMs", t.connectMs!)}, so the time measured is not the page's own speed` : undefined);

/**
 * Is a page that was slow once really slow? `again`: the same page opened again. `roundTrips`: bare connections to the
 * site (undefined: no answer). Slow only when every load was, on a connection that is not itself the reason.
 */
export function judgeSlowPage(first: PageTiming, again: PageTiming[], roundTrips: (number | undefined)[]): { verdict: "slow" | "once" | "connection"; reason: string } {
  const poor = (t: PageTiming) => !!t.readyTimeout || rate("readyMs", t.readyMs ?? 0) === "poor";
  const say = (t: PageTiming) => (t.readyTimeout ? `not ready after ${(t.maxWaitMs / 1000).toFixed(0)} s` : `${((t.readyMs ?? 0) / 1000).toFixed(1)} s`);
  const fast = again.find((t) => !poor(t));
  if (fast) return { verdict: "once", reason: `it took ${say(first)} once, then ${say(fast)}` };
  const trips = roundTrips.map((x) => x ?? Infinity).sort((a, b) => a - b), mid = trips.length ? trips[trips.length >> 1] : 0;
  if (mid > SLOW_ROUND_TRIP_MS) return { verdict: "connection", reason: mid === Infinity ? "the site did not accept a bare connection within 5 s" : `one round trip to the site took ${Math.round(mid)} ms` };
  const loads = [first, ...again], bad = loads.filter((t) => slowConnection(t));
  if (bad.length === loads.length) return { verdict: "connection", reason: slowConnection(bad[0])! };
  return { verdict: "slow", reason: again.length ? `slow in all ${loads.length} loads (${loads.map(say).join(", ")})${trips.length ? `; one round trip to the site takes ${Math.round(mid)} ms` : ""}` : "measured once (no time left to open it again)" };
}

/**
 * Interaction to Next Paint, from the run's own clicks and key presses (the browser's Event Timing entries).
 * An interaction is every event with the same interactionId on a page (pointerdown, pointerup, click…); its latency is
 * the longest of them. A page's INP is its slowest interaction, or the 98th percentile from 50 interactions on (web.dev).
 * Lab values: they depend on the machine and what was clicked, so a poor INP is advisory, never a confirmed defect.
 */
export interface InteractionEvent { path: string; id: number; durationMs: number; target: string }
export interface PageInteraction { path: string; interactions: number; inpMs: number; rating: Rating; slowest: { target: string; ms: number } }
export function interactionSummary(events: InteractionEvent[]): PageInteraction[] {
  const byPage = new Map<string, Map<number, { ms: number; target: string }>>();
  for (const e of events) {
    if (!Number.isFinite(e.durationMs) || e.durationMs < 0 || !Number.isFinite(e.id) || e.id <= 0) continue;
    const page = byPage.get(e.path) ?? new Map(); byPage.set(e.path, page);
    const cur = page.get(e.id);
    if (!cur || e.durationMs > cur.ms) page.set(e.id, { ms: e.durationMs, target: cur && cur.target && !e.target ? cur.target : e.target || cur?.target || "" });
  }
  return [...byPage].map(([path, page]) => {
    const all = [...page.values()], ms = all.map((x) => x.ms);
    const inp = ms.length >= 50 ? percentile(ms, 98)! : Math.max(...ms);
    const slow = all.reduce((a, b) => (b.ms > a.ms ? b : a));
    return { path, interactions: all.length, inpMs: Math.round(inp), rating: rate("inpMs", inp), slowest: { target: slow.target, ms: Math.round(slow.ms) } };
  }).sort((a, b) => b.inpMs - a.inpMs);
}
