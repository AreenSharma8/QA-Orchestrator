import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { runLoad } from "@qa/runner/load.ts";
import { runScenario } from "@qa/runner/resilience.ts";

/** Load (never without an approval; hard stops) and resilience (faults simulated in the browser only). */
let server: http.Server, origin = "", browser: Browser, hits = 0, apiHits = 0, failFrom = Infinity;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (p === "/api/data") { apiHits++; res.writeHead(200, { "content-type": "application/json" }); res.end('{"items":["Mug","Cup"]}'); return; }
    hits++;
    if (hits >= failFrom) { res.writeHead(500); res.end("down"); return; }
    const body = p === "/fragile"
      ? `<h1>Shop</h1><p>${"Browse our range of mugs, cups and plates for every kitchen. ".repeat(2)}</p><ul id="l"></ul><script>fetch('/api/data').then(r=>r.json()).then(d=>{document.getElementById('l').innerHTML=d.items.map(i=>'<li>'+i+'</li>').join('')})</script>`
      : p === "/sturdy"
      ? `<h1>Shop</h1><p>${"Browse our range of mugs, cups and plates for every kitchen. ".repeat(2)}</p><ul id="l"></ul><script>fetch('/api/data').then(r=>{if(!r.ok)throw 0;return r.json()}).then(d=>{document.getElementById('l').innerHTML=d.items.map(i=>'<li>'+i+'</li>').join('')}).catch(()=>{document.getElementById('l').textContent='Products could not load. Try again.'})</script>`
      : "<h1>ok</h1>";
    res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><html lang="en"><body>${body}</body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser?.close(); server?.close(); });

const approval = () => ({ approvedBy: "owner@shop.test", targetOrigin: origin, environment: "staging" as const, maxVus: 5, maxRps: 50, durationSeconds: 10, stopErrorRatePct: 5, approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString() });

test("load: nothing is sent without an approval, or beyond it", async () => {
  hits = 0;
  const none = await runLoad(origin, { mode: "load", vus: 2, durationSeconds: 2, paths: ["/"] }, undefined);
  assert.equal(none.ran, false); assert.match(none.note, /no approval record/);
  const over = await runLoad(origin, { mode: "load", vus: 9, durationSeconds: 2, paths: ["/"] }, approval());
  assert.equal(over.ran, false); assert.match(over.note, /exceed the approved 5/);
  assert.equal(hits, 0, "not a single request");
});

test("load: the approved profile runs, paced by the rps limit; a failing site stops it by the error-rate threshold", async () => {
  hits = 0; failFrom = Infinity;
  const ok = await runLoad(origin, { mode: "load", vus: 3, durationSeconds: 3, rps: 20, paths: ["/", "/sturdy"] }, approval());
  assert.equal(ok.ran, true); assert.equal(ok.stoppedBy, "duration"); assert.equal(ok.errors, 0);
  assert.ok(ok.requests > 20 && ok.requests <= 3 * 20 + 5, `paced: ${ok.requests} requests in 3 s at 20/s`);
  assert.ok(ok.p95Ms !== undefined);
  hits = 0; failFrom = 15;
  const down = await runLoad(origin, { mode: "stress", vus: 4, durationSeconds: 8, paths: ["/"] }, approval());
  assert.equal(down.stoppedBy, "error_rate"); assert.ok(down.byStatus["500"] > 0);
  assert.ok(down.seconds.length < 8, "stopped before the end");
  failFrom = Infinity;
});

test("resilience: a page that breaks when its API fails is caught; a sturdy one passes and explains; the server never sees the faults", async () => {
  const ctx = await browser.newContext();
  try {
    apiHits = 0;
    const fragile = await runScenario(ctx, `${origin}/fragile`, "api_errors", { settleMs: 1500 });
    assert.equal(fragile.intercepted, 1); assert.equal(apiHits, 0, "the 503 was answered by the browser");
    assert.equal(fragile.assertions.find((a) => a.id === "no_uncaught_errors")!.passed, false, JSON.stringify(fragile));
    const sturdy = await runScenario(ctx, `${origin}/sturdy`, "api_errors", { settleMs: 1500 });
    assert.ok(sturdy.assertions.filter((a) => !a.advisory).every((a) => a.passed), JSON.stringify(sturdy));
    assert.equal(sturdy.assertions.find((a) => a.id === "explains_failure")!.passed, true);
    const hang = await runScenario(ctx, `${origin}/sturdy`, "api_timeout", { settleMs: 1500 });
    assert.equal(hang.assertions.find((a) => a.id === "still_renders")!.passed, true);
    assert.equal(apiHits, 0);
  } finally { await ctx.close(); }
});
