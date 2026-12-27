import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { measureAgain, measurePage, roundTrips, trackRequests } from "@qa/runner/latency.ts";
import { formatMetric, judgeSlowPage, percentile, rate, type PageTiming } from "@qa/core/latency-rules.ts";
import { buildResults } from "../packages/data/src/results.ts";

/**
 * The latency engine: readiness waits for the site's own data requests (not for other sites, not for long-lived
 * connections), the browser's timings are read, and the rules (web.dev thresholds) judge them.
 */
let browser: Browser, server: http.Server, base = "", slowLoads = 0;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/api/slow") { setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }, 900); return; }
    if (u.pathname === "/api/hang") return; // never answers: a request still running
    const page = (script: string) => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><html lang="en"><body><h1>Shop</h1><p>${"text ".repeat(50)}</p><script>${script}</script></body></html>`); };
    if (u.pathname === "/once" && slowLoads-- > 0) { setTimeout(() => page(""), 1500); return; }
    if (u.pathname === "/data") return page("setTimeout(() => fetch('/api/slow'), 200);");
    if (u.pathname === "/hang") return page("fetch('/api/hang');");
    // Another site's request (analytics on another host) that never finishes must not hold the page.
    if (u.pathname === "/third") return page(`fetch('${base.replace("127.0.0.1", "localhost")}/api/hang').catch(() => {});`);
    page("");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser?.close(); server?.closeAllConnections?.(); server?.close(); });

const measure = async (p: string, maxWaitMs = 5000) => {
  const page = await browser.newPage();
  // A tab that has shown a page produces frames at once (a blank tab does not): as in the walk-through, after its first page.
  await page.goto("data:text/html,<p>warm</p>");
  try {
    const t = trackRequests(page, "127.0.0.1", { frames: true }); await t.ready;
    await page.goto(base + p, { waitUntil: "domcontentloaded" });
    return await measurePage(page, t, { where: "main", maxWaitMs });
  } finally { await page.close(); }
};

test("a blank tab's first page: paint times are unknown, never a wrong number", async () => {
  const page = await browser.newPage();
  try {
    const t = trackRequests(page, "127.0.0.1", { frames: true }); await t.ready;
    await page.goto(base + "/", { waitUntil: "domcontentloaded" });
    const m = await measurePage(page, t, { where: "walk-through", maxWaitMs: 4000 });
    if (m.fcpMs === undefined) { assert.equal(m.lcpMs, undefined); assert.ok(m.paintNote); } else assert.ok(m.fcpMs < 1500);
  } finally { await page.close(); }
});

test("readiness waits for the site's own data requests, and reads the browser's timings", async () => {
  const plain = await measure("/");
  assert.equal(plain.readyTimeout, undefined); assert.ok(plain.readyMs !== undefined && plain.readyMs < 3000, JSON.stringify(plain));
  assert.ok(plain.ttfbMs !== undefined && plain.ttfbMs >= 0); assert.ok(plain.fcpMs !== undefined, "first contentful paint reported");
  assert.ok(plain.loadMs !== undefined && plain.readyMs! >= plain.loadMs, "ready is never before the load event");
  const data = await measure("/data");
  assert.ok(data.readyMs! >= 1000, `ready only after the 0.9 s data request (got ${data.readyMs} ms)`);
  assert.equal(data.requests, 1);
  assert.ok(data.fcpMs! < 1500 && data.lcpMs !== undefined, `real paint timing with frames (FCP ${data.fcpMs} ms, LCP ${data.lcpMs} ms)`);
});

test("a request of the site that never finishes: not ready, and it is named; another site's never-ending request does not count", async () => {
  const hang = await measure("/hang", 2500);
  assert.equal(hang.readyTimeout, true); assert.deepEqual(hang.pending, ["GET /api/hang"]);
  const third = await measure("/third", 4000);
  assert.equal(third.readyTimeout, undefined, JSON.stringify(third)); assert.equal(third.requests, 0);
});

test("rules: web.dev thresholds, configurable, and nearest-rank percentiles", () => {
  assert.equal(rate("lcpMs", 2500), "good"); assert.equal(rate("lcpMs", 3000), "needs_improvement"); assert.equal(rate("lcpMs", 4001), "poor");
  assert.equal(rate("ttfbMs", 900), "needs_improvement"); assert.equal(rate("cls", 0.3), "poor");
  process.env.QA_SLOW_PAGE_MS = "20000"; try { assert.equal(rate("readyMs", 15_000), "needs_improvement"); } finally { delete process.env.QA_SLOW_PAGE_MS; }
  assert.equal(rate("readyMs", 15_000), "poor");
  assert.equal(percentile([5, 1, 4, 2, 3], 50), 3); assert.equal(percentile([1, 2, 3, 4, 100], 95), 100); assert.equal(percentile([], 95), undefined);
  assert.equal(formatMetric("lcpMs", 2500), "2.50 s"); assert.equal(formatMetric("cls", 0.1234), "0.123");
});

test("accounting: one test per page and metric; poor is advisory; unknown is INCONCLUSIVE; API p95 per endpoint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-lat-")); fs.mkdirSync(path.join(dir, "explore"));
  const at = "2026-12-12T10:00:00Z";
  fs.writeFileSync(path.join(dir, "latency.json"), JSON.stringify([{ path: "/", url: "https://shop.test/", at, ttfbMs: 300, fcpMs: 900, lcpMs: 5200, cls: 0.02, readyMs: 2000, where: "main", maxWaitMs: 15000 }]));
  fs.writeFileSync(path.join(dir, "explore", "site-map.json"), JSON.stringify({ pages: [
    { path: "/", timing: { path: "/", url: "", at, ttfbMs: 999, where: "walk-through", maxWaitMs: 6000 } },
    { path: "/slow", timing: { path: "/slow", url: "", at, ttfbMs: 2000, fcpMs: 1000, readyTimeout: true, pending: ["GET /api/x"], where: "walk-through", maxWaitMs: 6000 } },
    { path: "/llms.txt", timing: { path: "/llms.txt", url: "", at, where: "walk-through", maxWaitMs: 6000 } }] }));
  fs.writeFileSync(path.join(dir, "network.json"), JSON.stringify([...Array(20)].map((_, i) => ({ method: "GET", url: "https://shop.test/api/items", status: 200, type: "fetch", ms: i === 19 ? 9000 : 100 }))));
  const r = buildResults(dir, "s", "shop.test", ["performance", "api"]);
  const perf = r.tests.filter((t) => t.moduleId === "performance");
  const get = (route: string, rule: string) => perf.find((t) => t.routeTemplate === route && t.ruleId === rule)!;
  assert.equal(get("/", "latency:ttfb").assertions[0].actual, "300 ms", "the main window's measurement wins over the walk-through's");
  assert.equal(get("/", "latency:lcp").status, "FAILED"); assert.equal(get("/", "latency:lcp").advisory, true);
  assert.equal(get("/", "latency:ready").status, "PASSED");
  assert.equal(get("/slow", "latency:ttfb").status, "FAILED");
  assert.equal(get("/slow", "latency:ready").status, "INCONCLUSIVE", "the walk-through waits less than the limit: unknown, not failed");
  assert.match(get("/slow", "latency:lcp").reason!, /did not report/);
  assert.ok(!perf.some((t) => t.routeTemplate === "/llms.txt"), "a file is not a page");
  assert.ok(!perf.some((t) => t.ruleId === "lighthouse"), "Lighthouse not run and pages measured: no placeholder test");
  const api = r.tests.find((t) => t.ruleId === "http:latency")!;
  assert.equal(api.status, "PASSED"); assert.deepEqual(api.assertions[0].actual, { p50: 100, p95: 100, p99: 9000, calls: 20 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a slow page is a defect only when it is slow every time, on a connection that is not the reason", () => {
  const t = (readyMs: number, x: Partial<PageTiming> = {}): PageTiming => ({ path: "/p", url: "https://a.example/p", at: "", where: "main", maxWaitMs: 15_000, connectMs: 150, readyMs, ...x });
  assert.equal(judgeSlowPage(t(13_800), [t(1200)], [40, 40, 40]).verdict, "once");
  assert.equal(judgeSlowPage(t(13_800), [t(12_000), t(11_500)], [1200, 1400, 1300]).verdict, "connection");
  assert.equal(judgeSlowPage(t(13_800), [t(12_000)], [undefined, undefined, undefined]).verdict, "connection");
  assert.equal(judgeSlowPage(t(13_800, { connectMs: 2687 }), [], [90, 90, 90]).verdict, "connection", "the layerscache.com case, with no time to open it again");
  const slow = judgeSlowPage(t(13_800), [t(12_000), t(0, { readyMs: undefined, readyTimeout: true })], [40, 50, 900]);
  assert.equal(slow.verdict, "slow"); assert.match(slow.reason, /all 3 loads/);
  assert.equal(judgeSlowPage(t(13_800, { connectMs: 2000 }), [t(12_000)], [40, 40, 40]).verdict, "slow", "one slow connection does not excuse a load that had a good one");
});

test("measuring again: stops at the first fast load, and gives up when no time is left; bare connections are timed", async () => {
  const ctx = await browser.newContext(), isSlow = (t: PageTiming) => !!t.readyTimeout || (t.readyMs ?? 0) > 1000, o = { isSlow, maxWaitMs: 4000, deadline: Date.now() + 60_000 };
  try {
    slowLoads = 1; const again = await measureAgain(ctx, `${base}/once`, "127.0.0.1", o);
    assert.deepEqual(again.map(isSlow), [true, false], JSON.stringify(again)); assert.equal(ctx.pages().length, 0, "its tabs are closed");
    assert.equal((await measureAgain(ctx, `${base}/`, "127.0.0.1", { ...o, deadline: Date.now() + 100 })).length, 0);
    const trips = await roundTrips(base); assert.equal(trips.length, 3); assert.ok(trips.every((x) => x !== undefined && x < 500));
    assert.deepEqual(await roundTrips("http://127.0.0.1:1/"), [undefined, undefined, undefined]);
  } finally { await ctx.close(); }
});

test("accounting: a page measured over a slow connection is inconclusive, not failed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-lat-"));
  try {
    fs.writeFileSync(path.join(dir, "latency.json"), JSON.stringify([{ path: "/p", url: "https://a.example/p", at: "", where: "main", maxWaitMs: 15000, readyMs: 13813, ttfbMs: 7029, cls: 0.01, unreliable: "the connection was slow" }]));
    const rows = buildResults(dir, "s", "a.example", ["performance"]).tests.filter((x) => x.ruleId.startsWith("latency:"));
    assert.ok(rows.length >= 4); assert.ok(rows.filter((x) => x.ruleId !== "latency:cls" && x.ruleId !== "latency:inp").every((x) => x.status === "INCONCLUSIVE"), JSON.stringify(rows));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
