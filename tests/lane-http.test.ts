import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { recordLaneHttp, type LaneEntry } from "@qa/runner/lane-http.ts";

/**
 * Walk-through lanes report HTTP errors like the main window: a 5xx API answer, a 4xx page and a dropped request
 * become findings with the main window's titles; a successful API call is kept as coverage evidence; a 401 and a
 * missing image are not findings.
 */
let server: http.Server, base = "", browser: Browser;
before(async () => {
  server = http.createServer((req, res) => {
    const u = req.url ?? "/";
    if (u === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end(`<img src="/missing.png"><script>
      fetch("/api/cart/add", { method: "POST", body: "{}" }); fetch("/api/ok"); fetch("/api/me");
      fetch("/api/drop").catch(() => {});</script>`); return; }
    if (u === "/api/cart/add") { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":"db down"}'); return; }
    if (u === "/api/ok") { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); return; }
    if (u === "/api/me") { res.writeHead(401); res.end(); return; }
    if (u === "/api/drop") { req.socket.destroy(); return; }
    res.writeHead(404, { "content-type": "text/html" }); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

test("lane: 5xx API, 4xx page and a dropped request are findings; 200 API is coverage; 401 and a missing image are not", async () => {
  const ctx = await browser.newContext(), page = await ctx.newPage();
  const entries: LaneEntry[] = [], defects: { kind: string; title: string; url?: string; requestId?: number }[] = [];
  let id = 0;
  recordLaneHttp(page, { nextId: () => ++id, onEntry: (e) => entries.push(e), onDefect: (d) => { defects.push(d); }, onSite: (u) => u.startsWith(base) });
  await page.goto(base + "/");
  await page.waitForTimeout(800);
  await page.goto(base + "/old-page");
  await page.waitForTimeout(300);
  await ctx.close();

  const titles = defects.map((d) => `${d.kind} ${d.title}`).sort();
  assert.ok(titles.includes("http_5xx HTTP 500 from POST /api/cart/add"), titles.join(" | "));
  assert.ok(titles.includes("http_4xx HTTP 404 from GET /old-page"), titles.join(" | "));
  assert.ok(titles.some((t) => /^request_failed Request failed: GET \/api\/drop/.test(t)), titles.join(" | "));
  assert.ok(!titles.some((t) => /api\/me|missing\.png|api\/ok/.test(t)), "no findings for a 401, a missing image or a 200");
  assert.ok(entries.some((e) => e.url.endsWith("/api/ok") && e.status === 200 && !e.responseBody), "a successful API call is kept, without its body");
  const five = entries.find((e) => e.status === 500)!;
  assert.equal(five.responseBody, '{"error":"db down"}'); assert.equal(defects.find((d) => d.kind === "http_5xx")!.requestId, five.id);
  assert.ok(!entries.some((e) => e.url.endsWith("/") && e.status === 200), "successful pages and assets are not recorded");
});
