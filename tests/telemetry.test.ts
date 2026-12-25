import { test } from "node:test";
import assert from "node:assert/strict";
import { readTelemetry } from "@qa/runner/telemetry.ts";

/** Infrastructure telemetry: requires access without Prometheus; with it, the run's window is read and judged. */
test("no telemetry connected: requires access", async () => {
  const r = await readTelemetry(undefined, new Date(), new Date());
  assert.equal(r.ran, false); assert.match(r.note, /requires access/);
});

test("the run's window: a target down and a 5xx burst are found; memory is only reported", async () => {
  const asked: URL[] = [];
  const data: Record<string, number[]> = { "min(up)": [1, 1, 0, 1], "max(rate(process_cpu_seconds_total[1m]))": [0.2, 0.4], "max(process_resident_memory_bytes)": [5e8, 6e8] };
  const fake = (async (u: string, init: RequestInit) => {
    const url = new URL(u); asked.push(url);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer t0k");
    const q = url.searchParams.get("query")!, vals = data[q] ?? [0.01, 0.12];
    return new Response(JSON.stringify({ status: "success", data: { result: [{ values: vals.map((v, i) => [1000 + i * 15, String(v)]) }] } }));
  }) as unknown as typeof fetch;
  const from = new Date("2026-12-12T10:00:00Z"), to = new Date("2026-12-12T10:20:00Z");
  const r = await readTelemetry("https://prom.shop.test", from, to, { fetchImpl: fake, token: "t0k" });
  assert.equal(r.ran, true); assert.equal(asked.length, 4);
  assert.equal(asked[0].pathname, "/api/v1/query_range"); assert.equal(asked[0].searchParams.get("start"), String(from.getTime() / 1000));
  assert.deepEqual(r.findings.map((f) => f.id).sort(), ["server_errors", "target_down"]);
  assert.equal(r.series.find((s) => s.id === "memory")!.max, 6e8);
  assert.ok(!JSON.stringify(r).includes("t0k"), "the token is not stored");
});
