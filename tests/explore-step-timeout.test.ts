import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";

/**
 * A control that never lets the step finish (it freezes the page) is recorded as timed out, the page is reset, and the
 * explorer goes on to the other controls: one bad control cannot hold the whole run.
 */
test("a step that hangs times out; the explorer carries on", async () => {
  const html = `<!doctype html><title>Shop</title><main><h1>Shop</h1>
    <button id="freeze" onclick="const t=Date.now();while(Date.now()-t<8000){};this.textContent='done'">Freeze</button>
    <button id="a" onclick="document.getElementById('out').textContent='A clicked'">Show A</button>
    <button id="b" onclick="document.getElementById('out').textContent='B clicked'">Show B</button>
    <p id="out"></p></main>`;
  const srv = http.createServer((_q, r) => { r.setHeader("content-type", "text/html"); r.end(html); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    const t0 = Date.now();
    const g = await exploreGraph(page, url, { classifier: false, data: false, logoutAtEnd: false, stepMs: 2000, maxMinutes: 2 });
    const els = g.states.flatMap((s) => s.elements);
    const freeze = els.find((e) => e.name === "Freeze"), others = els.filter((e) => /Show [AB]/.test(e.name));
    assert.ok(g.log.some((l) => /step timed out after 2 s on "Freeze"/.test(l)), "the timeout is logged");
    assert.match(freeze?.reason ?? "", /timed out/);
    assert.ok(others.length >= 2 && others.every((e) => e.status === "acted" || e.status === "covered"), `the other controls were still tried: ${others.map((e) => `${e.name}=${e.status}`).join(", ")}`);
    assert.ok(Date.now() - t0 < 60_000, "the run did not wait on the frozen control");
  } finally { await browser.close(); srv.close(); }
});
