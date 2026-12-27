import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { nextStatus } from "@qa/core/triage.ts";
import { rawFindings } from "@qa/data/registry.ts";
import { reproSteps } from "@qa/data/defect-evidence.ts";
import { optionalHtml, placeOf } from "@qa/reports/bug-doc.ts";
import { sawBlankPage } from "@qa/runner/blank-view.ts";
import { environmentFailures } from "@qa/runner/grid-run.ts";
import { checkBackForward, checkLocale } from "@qa/runner/environment-checks.ts";
import { checkRepo, lockPackages, repoSecurityFindings } from "@qa/runner/repo-check.ts";
import { layoutChecks } from "@qa/runner/runners/visual.ts";

/** Vague findings (from the layerscache.com report): each cause, and beside it the real problem of the same kind that must still be reported. */
let b: Browser; before(async () => { b = await chromium.launch(); }); after(async () => { await b?.close(); });
const overlaps = async (body: string) => { const p = await b.newPage({ viewport: { width: 1000, height: 700 } }); try { await p.setContent(`<!doctype html><html lang="en"><body style="margin:0">${body}</body></html>`); return (await layoutChecks(p)).overlaps; } finally { await p.close(); } };
const at = (x: number, y: number, extra = "") => `position:absolute;left:${x}px;top:${y}px;width:120px;height:40px;${extra}`;

test("overlap: two visible buttons on top of each other are found", async () => {
  assert.equal((await overlaps(`<button style="${at(10, 10)}">Buy</button><button style="${at(40, 20)}">Cancel</button>`)).length, 1);
});
test("overlap: hidden buttons, buttons scrolled out of a panel, and links that wrap are not", async () => {
  assert.deepEqual(await overlaps(`<a href="#" style="${at(10, 10)}">Logo</a><div style="opacity:0"><button style="${at(20, 15)}">Search</button></div>`), []);
  assert.deepEqual(await overlaps(`<a href="#" style="${at(10, 10)}">Logo</a><div style="position:absolute;left:0;top:60px;width:300px;height:100px;overflow:auto"><div style="height:900px;position:relative"><a href="#" style="${at(10, -45)}">Learn</a></div></div>`), []);
  assert.deepEqual(await overlaps(`<button style="${at(10, 10)}">Save</button><button style="position:fixed;left:20px;top:15px;width:120px;height:40px">Ask AI</button>`), [], "a floating button over the page");
  assert.deepEqual(await overlaps(`<p style="width:200px;font:16px/20px monospace">aaaa bbbb <a href="#1">first link that wraps</a> and <a href="#2">second link that wraps too</a> end</p>`), []);
});

test("Back button: one bad moment is not a defect; a page that always breaks Back is", async () => {
  let slow = 1; const server = http.createServer((q, r) => { const p = q.url ?? "/"; r.writeHead(200, { "content-type": "text/html" });
    r.end(`<!doctype html><html lang="en"><title>${p}</title><body><p>Some content that is long enough.</p>${p === "/spa" || (p === "/flaky" && slow-- > 0) ? '<script>history.replaceState({}, "", "/other")</script>' : ""}</body></html>`); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); const o = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ctx = await b.newContext();
  try { assert.deepEqual(await checkBackForward(ctx, o, ["/flaky", "/b"], { max: 1 }), []); assert.equal((await checkBackForward(ctx, o, ["/spa", "/b"], { max: 1 })).length, 1); assert.equal(ctx.pages().length, 0); }
  finally { await ctx.close(); server.close(); }
});

test("AI verdicts: an empty view is recognised; a real complaint is not", () => {
  assert.ok(sawBlankPage("The page view is blank and the element list contains no footer links, so the footer is not visible."));
  assert.ok(sawBlankPage("I was shown an empty page.")); assert.ok(!sawBlankPage("The cart is empty after adding a product.")); assert.ok(!sawBlankPage("The footer has no contact link.")); assert.ok(!sawBlankPage(undefined));
});

const lock = (root: object, pk: Record<string, object>) => JSON.stringify({ lockfileVersion: 3, packages: { "": root, ...Object.fromEntries(Object.entries(pk).map(([k, v]) => [`node_modules/${k}`, v])) } });
test("packages: what runs is a defect, development packages and examples are one note", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-vague-"));
  try {
    const r = await checkRepo("https://github.com/acme/shop", { outDir: out, osv: async (q) => q.map((x) => [{ id: "GHSA-1", summary: "bad", severity: "High" as const, ...(x.name === "api" ? { critical: true } : {}), fixed: "9.0.0" }]), files: {
      "package-lock.json": lock({ dependencies: { api: "1" }, devDependencies: { build: "1", both: "1" } }, { api: { version: "1.0.0" }, inner: { version: "1.0.0" }, build: { version: "1.0.0", dev: true }, both: { version: "1.0.0", dev: true } }),
      "examples/demo/package-lock.json": lock({ dependencies: { sample: "1" } }, { sample: { version: "1.0.0" } }),
      "web/package-lock.json": lock({ dependencies: { both: "1" } }, { both: { version: "1.0.0" } }) } });
    const f = repoSecurityFindings(r);
    assert.deepEqual(f.map((x) => `${x.risk} ${x.title}`).sort(), ["High Vulnerable dependency: api@1.0.0", "Info Development packages with known vulnerabilities", "Medium Vulnerable dependency: both@1.0.0", "Medium Vulnerable dependency: inner@1.0.0"], "only a critical one, used directly, can block a launch");
    assert.match(f.at(-1)!.description, /2 package\(s\).*(build@1\.0\.0, sample@1\.0\.0|sample@1\.0\.0, build@1\.0\.0)/); assert.deepEqual(f.find((x) => /both/.test(x.title))!.where, ["web/package-lock.json"]);
    fs.writeFileSync(path.join(out, "security.json"), JSON.stringify({ findings: f }));
    const raw = rawFindings(out, "shop.test"), api = raw.find((x) => /api@/.test(x.title))!; assert.equal(api.origin!.check, "code:vulnerable_dependency_api", "not called a ZAP alert");
    assert.match(reproSteps(api, out).steps.join(" "), /Open package-lock\.json .*npm ls api/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
  assert.deepEqual(lockPackages('{"dependencies":{"old":{"version":"1.2.3","dev":true}}}'), [{ name: "old", version: "1.2.3", dev: true }], "lockfile v1");
});

test("report: only confirmed defects get a page; useful notes are one short list; guesses are not in it; a false alarm keeps its reason", () => {
  const r = (status: string, severity: string, category: string) => placeOf({ status, severity, category, first_party: true, check_id: "x", seenThisRun: true });
  assert.deepEqual([r("NEEDS_VERIFICATION", "MEDIUM", "functional"), r("NOT_REPRODUCED", "HIGH", "http"), r("NEEDS_VERIFICATION", "LOW", "http")], ["to_check", "to_check", "hidden"], "a server error seen once is never left out");
  assert.equal(placeOf({ status: "NEEDS_VERIFICATION", severity: "MEDIUM", category: "http", first_party: true, check_id: "shape_latency_outlier", seenThisRun: true }), "hidden", "one slow answer");
  assert.equal(placeOf({ status: "NEEDS_VERIFICATION", severity: "HIGH", category: "http", first_party: true, check_id: "x", seenThisRun: false }), "hidden", "an old single sighting");
  assert.deepEqual([r("OPEN", "LOW", "accessibility"), r("OPEN", "INFO", "seo"), r("NEEDS_VERIFICATION", "INFO", "ai"), r("SUSPECTED", "LOW", "performance"), r("SUSPECTED", "INFO", "content"), r("FALSE_POSITIVE", "LOW", "visual")], ["defect", "optional", "hidden", "hidden", "hidden", "left_out"]);
  assert.match(optionalHtml([{ bugId: "BUG-0046", summary: "Security: No security.txt", expected: "The check passes; the scanner's remedy: Publish one <file>", actual: "x" }]), />No security\.txt<.*>Publish one &lt;file&gt;</s);
  assert.equal(nextStatus(undefined, { seen: true, confidence: "observed", covered: true, falsePositive: "the clock was wrong", auto: true }, []).reason, "the clock was wrong");
});

test("grid: what fails only because of the test's environment is left out; a browser's own problem and server errors stay", () => {
  const main = [{ url: "https://api.x.test/stats/2026-04-01:2026-12-27/a", status: 200 }, { url: "https://shop.test/api/cart", status: 200 }, { url: "https://shop.test/api/flaky", status: 200 }, { url: "https://shop.test/api/flaky", status: 404 }];
  const all = (x: string) => ["chromium", "firefox", "webkit"].map((browser) => ({ browser, requests: [x] })), n = (f: { browser: string; requests: string[] }[]) => environmentFailures(f, main).size;
  assert.equal(n(all("GET https://api.x.test/stats/2026-04-01:2026-01-01/a -> HTTP 400")), 1, "the layerscache.com case: only the date differs");
  assert.equal(n([{ browser: "firefox", requests: ["GET https://shop.test/api/cart -> HTTP 400"] }, { browser: "chromium", requests: [] }]), 0, "only Firefox: a real browser problem");
  assert.equal(n(all("GET https://shop.test/api/cart -> HTTP 503")), 0, "a server error"); assert.equal(n(all("GET https://shop.test/api/flaky -> HTTP 404")), 0, "it failed in the main run too"); assert.equal(n(all("GET https://shop.test/new.js -> HTTP 404")), 0, "never seen working");
});

test("language check: an error that happens once is not reported; one that comes back is", async () => {
  let once = 1; const server = http.createServer((q, r) => { const fr = /^fr/.test(String(q.headers["accept-language"])), bad = fr && (q.url === "/always" || (q.url === "/once" && once-- > 0)); r.writeHead(200, { "content-type": "text/html" });
    r.end(`<!doctype html><html lang="en"><title>t</title><body><p>Content that is long enough.</p>${bad ? "<script>console.error('missing translation')</script>" : ""}</body></html>`); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); const o = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { assert.deepEqual((await checkLocale(b, o, ["/once", "/always"])).map((x) => `${x.kind} ${x.page}`), ["locale_error /always"]); } finally { server.close(); }
});
