import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// API checks without a description: answers learnt per endpoint; clashing types, drift since the last run, JSON under
// the wrong media type and slow outliers are flagged; findings reach the registry as API & backend defects.
test("API shapes: consistency, drift from the previous run, media type, latency outliers", async () => {
  const { analyseShapes, checkApiShapes, shapeOf } = await import("@qa/runner/api-shapes.ts");
  const j = (v: unknown) => JSON.stringify(v);
  const call = (url: string, body: unknown, ms = 100, ct = "application/json") => ({ method: "GET", url: `https://shop.test${url}`, status: 200, ms, contentType: ct, body: typeof body === "string" ? body : j(body) });
  const calls = [
    call("/api/products/101", { id: 101, price: 9.5, tags: ["a"] }), call("/api/products/102", { id: 102, price: "9.50", tags: [] }), // price: number and string
    call("/api/cart", { items: [], total: 0 }, 100, "text/html"),                                                                     // JSON sent as HTML
    ...[90, 100, 110, 95, 4200, 5100].map((ms, i) => call("/api/stock", { n: i }, ms)),                                               // two calls 40x slower
    ...[300, 280, 6000, 310, 290].map((ms) => call("/docs", "<html>page</html>", ms, "text/html")),                                    // a page prefetch: not an API
    call("/api/user", { name: "a", email: "x@y.z" }),
  ];
  const r = analyseShapes(calls, { "GET /api/user": shapeOf({ name: "a", email: "x", phone: "1" }) });
  const failed = (op: string) => r.results.find((x) => x.operation === op)!.assertions.filter((a) => a.status === "FAILED").map((a) => `${a.id}: ${a.actual}`);
  assert.deepEqual(failed("GET /api/products/:id"), ["consistent_shape: fields with two types: price: number and string"]);
  assert.match(failed("GET /api/cart")[0], /^json_media_type: JSON sent as "text\/html"/);
  assert.match(failed("GET /api/stock")[0], /^latency_outlier: 2 of 6 calls over 2000 ms \(median 110 ms, slowest 5100 ms\)/);
  assert.equal(r.results.find((x) => x.operation === "GET /docs"), undefined, "page prefetches are not judged as API endpoints");
  assert.deepEqual(failed("GET /api/user"), ["stable_shape: phone is gone"]);
  assert.match(r.note, /endpoint\(s\) learnt from 15 call/);
  // saved for the next run, written in the contract format the registry reads
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-shapes-")), run = path.join(out, "runs-web", "ts_1");
  fs.mkdirSync(run, { recursive: true });
  try {
    checkApiShapes(run, "shop.test", calls);
    const again = checkApiShapes(run, "shop.test", [call("/api/products/103", { id: 103 })]);
    assert.deepEqual(again.results[0].assertions.map((a) => `${a.id} ${a.status}`), ["consistent_shape PASSED", "stable_shape FAILED"], "price and tags gone since the last run");
    const { rawFindings } = await import("@qa/data/registry.ts");
    const found = rawFindings(run, "shop.test").filter((d) => d.origin?.playbook === "api_shape");
    assert.equal(found.length, 1);
    assert.match(found[0].title, /^API response: GET \/api\/products\/:id · stable shape/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
