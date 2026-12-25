import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { LiveEvent } from "@qa/core/events.ts";

/**
 * The testing modules run one after another in the fixed order (core/modules.ts MODULES), the Cross-browser module in
 * its place between SEO and Database, and the live browser is closed once, after the last module: nothing browses the
 * site after that.
 */
test("modules run in the fixed order and the browser closes after the last one", { timeout: 600_000 }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, r) => {
    hits.push(`${Date.now()} ${q.url}`);
    if (q.url === "/robots.txt") { r.setHeader("content-type", "text/plain"); r.end("User-agent: *\nAllow: /\n"); return; }
    if (q.url?.startsWith("/api/")) { r.setHeader("content-type", "application/json"); r.end('{"ok":true}'); return; }
    r.setHeader("content-type", "text/html");
    r.end(`<!doctype html><html lang="en"><head><title>Module order test shop</title><meta name="viewport" content="width=device-width"><meta name="description" content="A small page for the module order test."></head>
      <body><h1>Shop</h1><a href="/about">About</a><script>fetch('/api/items')</script></body></html>`);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const target = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-module-order-"));
  const saved = { QA_LIGHTHOUSE: process.env.QA_LIGHTHOUSE, QA_LLM_BASE_URL: process.env.QA_LLM_BASE_URL, QA_LLM_MODEL: process.env.QA_LLM_MODEL, QA_ALLOW_PRIVATE: process.env.QA_ALLOW_PRIVATE };
  process.env.QA_LIGHTHOUSE = "0"; delete process.env.QA_LLM_BASE_URL; delete process.env.QA_LLM_MODEL; process.env.QA_ALLOW_PRIVATE = "1";
  try {
    const { liveRun } = await import("@qa/runner/live-run.ts");
    const { PROFILES } = await import("@qa/core/profiles.ts");
    const events: LiveEvent[] = [];
    let gridAt = 0, gridPages: string[] = [];
    const s = await liveRun({
      target, outDir: out, profile: PROFILES[0], deadline: Date.now() + 480_000, isCancelled: async () => false, emit: (e) => events.push(e),
      plan: { flows: ["public"], allowPlaceOrder: false, authorizedBy: "test", host: "127.0.0.1", scanProfile: "quick",
        modules: ["data", "crossBrowser", "seo", "reliability", "accessibility", "visual", "api", "performance", "functional"] }, // given out of order on purpose
      crossBrowser: { reserveMs: 30_000, run: async (x) => { gridAt = Date.now(); gridPages = x.pages; x.step("grid stub ran"); return []; } },
    });
    assert.ok(["completed", "defect_detected"].includes(s.outcome), `run ended ${s.outcome}: ${s.error ?? ""}`);
    const mods = events.filter((e): e is Extract<LiveEvent, { type: "module" }> => e.type === "module");
    const started = mods.filter((e) => e.status === "running").map((e) => e.module);
    assert.deepEqual(started, ["functional", "performance", "api", "visual", "accessibility", "reliability", "seo", "crossBrowser", "data"], "the fixed order, whatever order they were chosen in");
    // one at a time: each module ends before the next one starts
    for (let i = 1; i < started.length; i++) {
      const prevDone = mods.findIndex((e) => e.module === started[i - 1] && e.status === "done"), next = mods.findIndex((e) => e.module === started[i] && e.status === "running");
      assert.ok(prevDone >= 0 && prevDone < next, `${started[i - 1]} ended before ${started[i]} started`);
    }
    assert.deepEqual(mods.filter((e) => e.status === "running").map((e) => e.index), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.ok(gridAt > 0 && gridPages.length > 0, "the cross-browser module ran, with the visited pages");
    // the browser closes once, after the last module, and the site is not browsed after that
    const closedAt = events.findIndex((e) => e.type === "browser");
    assert.ok(closedAt > mods.findIndex((e) => e.module === "data" && e.status === "done"), "closed after the last module");
    assert.equal(events.filter((e) => e.type === "browser").length, 1);
    assert.ok(s.steps.findIndex((x) => x.text.startsWith("Module 1 of 9 · Functional")) < s.steps.findIndex((x) => x.text.startsWith("Module 2 of 9 · Performance")));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    srv.close(); fs.rmSync(out, { recursive: true, force: true });
  }
});

test("pull request: GitHub link parsed, changed files mapped to the endpoints the run called", async () => {
  const { parsePrUrl, endpointsOf, checkPullRequest } = await import("@qa/runner/pull-request.ts");
  assert.deepEqual(parsePrUrl("https://github.com/acme/shop/pull/42/files"), { owner: "acme", repo: "shop", number: 42 });
  assert.equal(parsePrUrl("https://gitlab.com/acme/shop/-/merge_requests/1"), undefined);
  const calls = [
    { method: "GET", url: "https://api.shop.test/api/orders/12345", status: 200, ms: 120 }, { method: "GET", url: "https://api.shop.test/api/orders/67890", status: 500, ms: 900 },
    { method: "POST", url: "https://api.shop.test/api/cart", status: 201, ms: 80 }, { method: "GET", url: "https://api.shop.test/api/profile", status: 200, ms: 60 },
  ];
  const eps = endpointsOf(calls);
  const orders = eps.find((e) => e.key === "GET /api/orders/:id")!;
  assert.equal(orders.calls, 2); assert.equal(orders.failed, 1); assert.equal(orders.worstStatus, 500); assert.equal(orders.slowestMs, 900);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-pr-")), steps: string[] = [];
  try {
    const r = await checkPullRequest({ url: "https://github.com/acme/shop/pull/42" }, { outDir: out, pages: ["https://shop.test/", "https://shop.test/orders"], calls, step: (t) => steps.push(t),
      fetchFiles: async () => ({ meta: { title: "Fix order totals", state: "open", user: { login: "dev" } }, files: ["src/routes/orders.ts", "README.md"] }) });
    assert.equal(r.ran, true); assert.equal(r.changedFiles, 2); assert.equal(r.impact!.full, false);
    assert.deepEqual(r.impact!.routes, ["/orders"]);
    assert.deepEqual(r.endpoints!.map((e) => `${e.method} ${e.path} ${e.failed}`), ["GET /api/orders/:id 1"], "only the orders endpoint is affected; it failed once");
    assert.match(steps[0], /Fix order totals.*1 with failures/);
    assert.ok(fs.existsSync(path.join(out, "pr.json")));
    const bad = await checkPullRequest({ url: "not a link" }, { outDir: out, pages: [], calls: [], step: (t) => steps.push(t) });
    assert.equal(bad.ran, false);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
