import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { measurePage, trackRequests } from "@qa/runner/latency.ts";
import { formatMetric, percentile, rate } from "@qa/core/latency-rules.ts";
import { buildResults } from "../packages/data/src/results.ts";

/**
 * The latency engine: readiness waits for the site's own data requests (not for other sites, not for long-lived
 * connections), the browser's timings are read, and the rules (web.dev thresholds) judge them.
 */
let browser: Browser, server: http.Server, base = "";
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/api/slow") { setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }, 900); return; }
    if (u.pathname === "/api/hang") return; // never answers: a request still running
    const page = (script: string) => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><html lang="en"><body><h1>Shop</h1><p>${"text ".repeat(50)}</p><script>${script}</script></body></html>`); };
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
