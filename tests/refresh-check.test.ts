import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { coveredBy } from "@qa/core/triage.ts";
import { candidatesOf, coverageOf, rejudge } from "@qa/data/registry.ts";
import { brokenOnOpen, checkRefresh, type InAppRoute, watchRoutes } from "@qa/runner/refresh-check.ts";

/** Pages that work inside the app but answer 404 on a refresh, and old findings judged by today's rules. */
let browser: Browser, server: http.Server, origin = "";
const APP = `<!doctype html><title>App</title><div id="r"></div><script>
const show=()=>{const p=location.pathname;document.getElementById("r").innerHTML=p==="/"?'<button id="go">Dashboard</button><button id="ok">Help</button><button id="no">Old</button>'
:p==="/dashboard"?'<h1>Dashboard of the whole team</h1><a href="/jobs">Jobs</a>':p==="/gone"?'<h1>404 page not found</h1>':'<h1>A page that works everywhere</h1>';
for(const [id,to] of [["go","/dashboard"],["ok","/help"],["no","/gone"]]){const b=document.getElementById(id);if(b)b.onclick=()=>{history.pushState({},"",to);show()}}};show()</script>`;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname, app = p === "/" || p === "/help" || p === "/spa404";
    res.writeHead(p === "/spa404" ? 404 : app ? 200 : 404, { "content-type": "text/html" }); res.end(app ? APP : "The page could not be found NOT_FOUND");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

test("a page the app opens by itself and the server does not know is broken on a refresh; the others are not", async () => {
  const page = await browser.newPage(), routes = new Map<string, InAppRoute>();
  watchRoutes(page, (u) => u.startsWith(origin), routes);
  for (const id of ["go", "ok", "no"]) { await page.goto(origin); await page.click(`#${id}`); await page.waitForTimeout(1_500); }
  await page.goto(`${origin}/jobs`); // a direct open is not the app's own navigation
  assert.deepEqual([...routes.keys()], ["/dashboard", "/help", "/gone"]);
  const r = await checkRefresh(browser, routes, { deadline: Date.now() + 30_000 });
  assert.deepEqual(r.broken, ["/dashboard"]); assert.deepEqual(r.linked, ["/jobs"]);
  assert.deepEqual(r.checked, ["/dashboard", "/help"], "a page the app itself calls not found is a different problem");
  const spa = await checkRefresh(browser, new Map([["/spa404", { url: `${origin}/spa404`, links: [], notFound: false }]]), { deadline: Date.now() + 30_000 });
  assert.deepEqual(spa.broken, [], "the host answers 404 but the app starts: it works for a visitor");
  assert.equal((await checkRefresh(browser, new Map(), { deadline: Date.now() + 1_000 })).ran, false);
  assert.equal(brokenOnOpen(500, "not found"), false);
});

const dir = (files: Record<string, unknown>) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "rj-")); for (const [f, x] of Object.entries(files)) fs.writeFileSync(path.join(d, f), JSON.stringify(x)); return d; };
const H = "app.test", at = "2026-12-30T10:00:00Z";

test("broken on a refresh: one serious defect for the site, its separate 404 answers are not counted again", () => {
  const d = dir({ "defects.json": [
    { id: "D1", kind: "http_4xx", title: "HTTP 404 from GET /dashboard", url: `https://${H}/dashboard`, at },
    { id: "D2", kind: "http_4xx", title: "HTTP 404 from GET /elsewhere", url: `https://${H}/elsewhere`, at },
    { id: "D3", kind: "check_failed", title: "Pages break when refreshed or opened from a link: /dashboard", url: `https://${H}/dashboard`, at, verification: "confirmed", origin: { playbook: "routing", check: "refresh_404", element: "site" } },
  ], "refresh.json": { ran: true, checked: ["/dashboard"], broken: ["/dashboard"], linked: [] } });
  const by = new Map(candidatesOf(d, H).map((c) => [c.defectIds[0], c]));
  assert.equal(by.get("D3")!.severity, "HIGH"); assert.equal(by.get("D3")!.falsePositive, undefined);
  assert.match(by.get("D1")!.falsePositive ?? "", /counted there/); assert.equal(by.get("D2")!.falsePositive, undefined);
  const ref = { ...by.get("D3")!, request: undefined };
  assert.equal(coveredBy(ref, coverageOf(d)), true); assert.equal(coveredBy(ref, coverageOf(dir({}))), false, "not opened again: stays open");
});

test("an old finding is judged by today's rules: a false alarm goes, a real one stays", () => {
  const opens = (got: string) => ({ id: "D6", kind: "check_failed", title: "Test case TC-001 / opens: console errors", url: `https://${H}/`, at, verification: "confirmed", detail: `TC-001 / opens\nGot: console errors: ${got}`, origin: { playbook: "test_case", check: "page_opens", element: "/ opens" } });
  const row = { fingerprint: "v2-old", fingerprint_v2: "v2-old", severity: "HIGH" as const };
  const none = () => false;
  const beacon = dir({ "defects.json": [opens(`Access to XMLHttpRequest at 'https://${H}/cdn-cgi/rum?' from origin 'null' has been blocked by CORS policy | Failed to load resource: net::ERR_FAILED`)] });
  assert.match(rejudge(beacon, H, row, ["D6"], none)?.falsePositive ?? "", /today's rules/);
  const crash = dir({ "defects.json": [opens("Uncaught TypeError: x is not a function")] });
  const r = rejudge(crash, H, row, ["D6"], none);
  assert.equal(r?.falsePositive, undefined, "a real error is not listed anywhere else: it stays"); assert.ok(r?.severity && r.severity !== "INFO");
  const http = dir({ "defects.json": [{ id: "D1", kind: "http_5xx", title: "HTTP 500 from GET /api/x", url: `https://${H}/`, at }] });
  const c = candidatesOf(http, H)[0];
  assert.equal(rejudge(http, H, { fingerprint: c.fingerprint, fingerprint_v2: c.fingerprint, severity: c.severity }, ["D1"], none), undefined, "the same defect today: unchanged");
  assert.equal(rejudge(http, H, row, [], none), undefined); assert.equal(rejudge("no-such-run", H, row, ["D1"], none), undefined);
});
