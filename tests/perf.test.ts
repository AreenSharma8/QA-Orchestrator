import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { lighthouseAudit, perfFindings, type PerfPage } from "@qa/runner/explore/perf.ts";

/** Lighthouse on a local page: scores and Core Web Vitals are read, the page is screenshotted, and only "poor" pages become findings. */
let server: http.Server, base = "";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-perf-"));
before(async () => {
  server = http.createServer((req, res) => {
    // /slow blocks the main thread for ~1.5 s (a poor Total Blocking Time); / is a plain fast page.
    // (after the first paint: Total Blocking Time only counts long tasks between first paint and interactive)
    const busy = req.url === "/slow" ? `<script>setTimeout(() => { const t = Date.now(); while (Date.now() - t < 1500) {} }, 200)</script>` : "";
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html lang="en"><head><title>Perf ${req.url}</title><meta name="viewport" content="width=device-width"><meta name="description" content="A test page"></head><body><main><h1>Hello</h1><p>Plain text.</p></main>${busy}</body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("Lighthouse audits each page (scores, Core Web Vitals, a screenshot with the scores)", { timeout: 180_000 }, async () => {
  const r = await lighthouseAudit([`${base}/`, `${base}/slow`], { outDir: tmp });
  assert.equal(r.length, 2);
  for (const p of r) {
    assert.ok(!p.error, p.error);
    assert.ok(p.scores && p.scores.performance >= 0 && p.scores.performance <= 1, JSON.stringify(p.scores));
    assert.ok(p.metrics && p.metrics.lcpMs > 0, JSON.stringify(p.metrics));
    assert.ok(p.screenshot && fs.statSync(p.screenshot).size > 1000, "screenshot");
  }
  assert.ok(r[1].metrics!.tbtMs > r[0].metrics!.tbtMs, `the blocking page has the longer Total Blocking Time (${r[0].metrics!.tbtMs} vs ${r[1].metrics!.tbtMs})`);
});

test("only pages under the poor thresholds become findings, with each reason", () => {
  const page = (performance: number, lcpMs: number, cls: number, tbtMs: number): PerfPage => ({ url: "https://x.test/", path: "/", ms: 1, scores: { performance, accessibility: 1, bestPractices: 1, seo: 1 }, metrics: { fcpMs: 500, lcpMs, tbtMs, cls, speedIndexMs: 1000 } });
  assert.equal(perfFindings([page(0.95, 1200, 0.01, 50)]).length, 0, "a fast page is not a finding");
  const f = perfFindings([page(0.3, 6500, 0.4, 900)]);
  assert.equal(f.length, 1);
  assert.equal(f[0].problems.length, 4, f[0].problems.join(" | "));
  assert.equal(perfFindings([{ url: "https://x.test/", path: "/", ms: 1, error: "timeout" }]).length, 0, "a page that could not be audited is not a finding");
});
