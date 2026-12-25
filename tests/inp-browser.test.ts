import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import { INP_SHIM } from "@qa/runner/live-run.ts";
import { interactionSummary, type InteractionEvent } from "@qa/core/latency-rules.ts";

/** A real browser reports a slow click through the run's INP observer (Event Timing → binding → summary). */
test("INP: a click whose handler blocks 300 ms is measured as about 300 ms", async () => {
  const srv = http.createServer((_q, r) => { r.setHeader("content-type", "text/html"); r.end(`<!doctype html><button id="b" aria-label="Slow button" onclick="const t=performance.now();while(performance.now()-t<300){};this.textContent='done'">Go</button><button id="f">Fast</button>`); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext(), got: InteractionEvent[] = [];
    await ctx.exposeBinding("__qaInteraction", (_s, x: { p: string; id: number; d: number; t: string }) => { got.push({ path: x.p, id: x.id, durationMs: x.d, target: x.t }); });
    await ctx.addInitScript(INP_SHIM);
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/shop`);
    await page.click("#f"); await page.click("#b");
    await page.waitForFunction(() => document.getElementById("b")?.textContent === "done");
    await page.waitForTimeout(800);
    const [s] = interactionSummary(got);
    assert.ok(s, "interactions were reported");
    assert.equal(s.path, "/shop");
    assert.ok(s.inpMs >= 280 && s.inpMs < 1500, `INP ${s.inpMs} ms`);
    assert.equal(s.slowest.target, "Slow button");
    assert.equal(s.rating, "needs_improvement");
  } finally { await browser.close(); srv.close(); }
});
