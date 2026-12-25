/**
 * Infrastructure testing (spec P2): reads the owner's own telemetry from Prometheus (QA_PROMETHEUS_URL, optionally
 * QA_PROMETHEUS_TOKEN for a bearer token) for the minutes the run was testing the site. A public URL cannot show CPU,
 * memory or a database; without telemetry the module REQUIRES ACCESS.
 *
 * The questions (PromQL, all overridable with QA_PROMETHEUS_QUERIES as JSON {id: query}):
 * - targets_up: `min(up)` - a scrape target went down during the run;
 * - cpu: `max(rate(process_cpu_seconds_total[1m]))` - CPU seconds per second of the busiest process (above 0.9 = saturated);
 * - memory: `max(process_resident_memory_bytes)` - reported, no verdict (only the owner knows the limit);
 * - error_ratio: 5xx share of requests, from `http_requests_total` with a `status` (or `code`) label: above 5 % = failing.
 * Read-only HTTP GETs to the Prometheus API. Correlation with the run is shown on its timeline, never claimed as a cause.
 */
export interface Series { id: string; query: string; ok: boolean; note?: string; min?: number; max?: number; avg?: number; points: number }
export interface TelemetryResult { ran: boolean; note: string; source?: string; from?: string; to?: string; series: Series[]; findings: { id: string; severity: "HIGH" | "MEDIUM" | "LOW"; detail: string }[] }

export const DEFAULT_QUERIES: Record<string, string> = {
  targets_up: "min(up)",
  cpu: "max(rate(process_cpu_seconds_total[1m]))",
  memory: "max(process_resident_memory_bytes)",
  error_ratio: 'sum(rate(http_requests_total{status=~"5.."}[1m])) / sum(rate(http_requests_total[1m]))',
};

export async function readTelemetry(url: string | undefined, from: Date, to: Date, o: { fetchImpl?: typeof fetch; token?: string; queries?: Record<string, string>; stepSeconds?: number } = {}): Promise<TelemetryResult> {
  if (!url) return { ran: false, note: "requires access: no telemetry is connected (set QA_PROMETHEUS_URL to the owner's Prometheus)", series: [], findings: [] };
  const f = o.fetchImpl ?? fetch, queries = o.queries ?? DEFAULT_QUERIES, step = o.stepSeconds ?? 15, series: Series[] = [];
  const headers: Record<string, string> = { accept: "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) };
  for (const [id, query] of Object.entries(queries)) {
    const u = new URL("/api/v1/query_range", url);
    u.searchParams.set("query", query); u.searchParams.set("start", String(Math.floor(from.getTime() / 1000))); u.searchParams.set("end", String(Math.ceil(to.getTime() / 1000))); u.searchParams.set("step", String(step));
    const r = await f(u.toString(), { headers, signal: AbortSignal.timeout(20_000) }).then(async (x) => ({ status: x.status, body: await x.json().catch(() => undefined) as { status?: string; data?: { result?: { values: [number, string][] }[] }; error?: string } | undefined }), (e: Error) => ({ status: 0, body: undefined, err: e.message }));
    if (r.status !== 200 || r.body?.status !== "success") { series.push({ id, query, ok: false, note: r.body?.error ?? (r.status ? `HTTP ${r.status}` : "no answer"), points: 0 }); continue; }
    const vals = (r.body.data?.result ?? []).flatMap((s) => s.values.map(([, v]) => Number(v))).filter((v) => Number.isFinite(v));
    series.push(vals.length ? { id, query, ok: true, min: Math.min(...vals), max: Math.max(...vals), avg: vals.reduce((a, b) => a + b, 0) / vals.length, points: vals.length } : { id, query, ok: true, note: "no data for this period", points: 0 });
  }
  const s = (id: string) => series.find((x) => x.id === id && x.points), findings: TelemetryResult["findings"] = [];
  if (s("targets_up") && s("targets_up")!.min! < 1) findings.push({ id: "target_down", severity: "HIGH", detail: "a monitored target was down (up = 0) while the site was being tested" });
  if (s("cpu") && s("cpu")!.max! > 0.9) findings.push({ id: "cpu_saturated", severity: "MEDIUM", detail: `CPU reached ${s("cpu")!.max!.toFixed(2)} CPU-seconds per second on the busiest process` });
  if (s("error_ratio") && s("error_ratio")!.max! > 0.05) findings.push({ id: "server_errors", severity: "HIGH", detail: `up to ${(s("error_ratio")!.max! * 100).toFixed(1)} % of requests answered 5xx` });
  const okN = series.filter((x) => x.ok).length;
  return { ran: okN > 0, note: okN ? `${okN} of ${series.length} metric(s) read for ${Math.round((to.getTime() - from.getTime()) / 60000)} minute(s); ${findings.length} finding(s)` : `could not read the telemetry: ${series[0]?.note ?? "no query answered"}`,
    source: new URL(url).origin, from: from.toISOString(), to: to.toISOString(), series, findings };
}
