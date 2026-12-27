import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { APIRequestContext } from "playwright";
import { coveredBy, type RegistryRef } from "@qa/core/triage.ts";
import { coverageOf } from "@qa/data/registry.ts";
import { buildResults } from "../packages/data/src/results.ts";
import { runLoad, slowStreak, usersAt } from "@qa/runner/load.ts";
import { seoAudit, seoFindings } from "@qa/runner/seo.ts";
import { slotsFor } from "@qa/runner/grid-run.ts";
import { exposureChecks, headerChecks, zapRules } from "@qa/runner/websec.ts";

/** "The site did not answer" is not a pass, not a failure and never closes a defect; and a load test is not ended by one slow second. */
const ref = (category: string, check: string, pages = ["/"]): RegistryRef => ({ category, check, route: "*", element: "", pages }) as unknown as RegistryRef;
const withFiles = <T>(files: Record<string, unknown>, f: (dir: string) => T): T => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "qa-na-")); try { for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(d, k), JSON.stringify(v)); return f(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } };
const covered = (files: Record<string, unknown>, r: RegistryRef) => withFiles(files, (d) => coveredBy(r, coverageOf(d)));

test("a header defect is closed only when the site answered the header check", () => {
  const csp = ref("security", "header:content_security_policy_csp_header_not_set"), http = ref("security", "header:site_opens_over_plain_http_without_switching_to_https");
  assert.equal(covered({ "security.json": { findings: [], headersChecked: false, plainHttpChecked: true } }, csp), false);
  assert.equal(covered({ "security.json": { findings: [], headersChecked: true, plainHttpChecked: false } }, csp), true);
  assert.equal(covered({ "security.json": { findings: [], headersChecked: true, plainHttpChecked: false } }, http), false);
});

test("a language or back/forward finding is closed only when that pass opened its page (a Quick scan leaves it out)", () => {
  const back = ref("functional", "environment/back_forward", ["/docs"]);
  assert.equal(covered({ "environments.json": { ran: false, pages: [] } }, back), false);
  assert.equal(covered({}, back), false);
  assert.equal(covered({ "environments.json": { ran: true, pages: ["/"] } }, back), false, "another page was looked at");
  assert.equal(covered({ "environments.json": { ran: true, pages: ["/", "/docs"] } }, back), true);
});

test("a vulnerable dependency is closed only when the code was read", () => {
  const dep = ref("security", "zap:vulnerable_dependency_undici"), sec = { findings: [], zap: { ran: true } };
  assert.equal(covered({ "security.json": sec }, dep), false, "the ZAP scan ran, but it does not look at dependencies");
  assert.equal(covered({ "security.json": sec, "repo.json": { ran: false } }, dep), false);
  assert.equal(covered({ "security.json": sec, "repo.json": { ran: true } }, dep), true);
});

test("the grid covers the pages every browser finished, not the pages it planned", () => {
  const v = (p: string) => ref("visual", "cross_browser", [p]);
  const g = { pages: ["/a", "/b"], pagesChecked: ["/a"], cells: [{ status: "done" }, { status: "done" }] };
  assert.equal(covered({ "grid.json": g }, v("/a")), true); assert.equal(covered({ "grid.json": g }, v("/b")), false);
  assert.equal(covered({ "grid.json": { pages: ["/a"], cells: [{ status: "done" }, { status: "error" }] } }, v("/a")), false);
});

test("headers and files: asked again, then unknown; a second try that answers counts", async () => {
  const dead = (async () => { throw new Error("timeout"); }) as unknown as typeof fetch;
  let n = 0; const late = (async () => { if (n++ < 1) throw new Error("timeout"); return new Response("ok", { headers: { "x-frame-options": "DENY" } }); }) as unknown as typeof fetch;
  assert.ok((await headerChecks("https://a.example/", late))!.some((f) => /Content Security Policy/.test(f.title)));
  assert.equal(await exposureChecks("https://a.example/", dead), undefined, "a missing security.txt is not claimed");
});

const site = (answer: (path: string, nth: number) => number) => { const seen: Record<string, number> = {}; const get = async (u: string) => {
  const p = new URL(u).pathname, st = answer(p, (seen[p] = (seen[p] ?? 0) + 1)); if (!st) throw new Error("Timeout");
  const body = p === "/sitemap.xml" ? `<urlset>${["/a", "/b", "/c"].map((x) => `<url><loc>https://a.example${x}</loc></url>`).join("")}</urlset>` : p === "/robots.txt" ? "User-agent: *\nAllow: /" : "<html><head><title>A fine page title</title></head></html>";
  return { status: () => st, headers: () => ({ "content-type": p.endsWith(".xml") ? "application/xml" : p.endsWith(".txt") ? "text/plain" : "text/html" }), text: async () => body, dispose: async () => {} }; };
  return { get, fetch: get } as unknown as APIRequestContext; };

test("sitemap: pages that give no answer are not called broken; a real 404 is; one hiccup is asked again", async () => {
  const silent = await seoAudit(site((p) => (p === "/b" ? 0 : 200)), "https://a.example", ["/a"], { pauseMs: 1 });
  assert.deepEqual(silent.sitemap.broken, []); assert.deepEqual(silent.unanswered, ["/b"]); assert.ok(!silent.checks.includes("sitemap_broken"), "so an earlier defect is not closed either");
  const gone = await seoAudit(site((p, n) => (p === "/b" ? 404 : p === "/c" && n === 1 ? 0 : 200)), "https://a.example", ["/a"], { pauseMs: 1 });
  assert.deepEqual(gone.sitemap.broken, [{ url: "/b", status: 404 }]); assert.ok(gone.checks.includes("sitemap_broken")); assert.equal(seoFindings(gone).filter((f) => f.check === "sitemap_broken").length, 1);
  const dead = await seoAudit(site(() => 0), "https://a.example", ["/a"], { pauseMs: 1 });
  assert.equal(seoFindings(dead).filter((f) => /^(sitemap|robots)/.test(f.check)).length, 0, JSON.stringify(seoFindings(dead)));
});

test("load: users join gradually; one slow second does not stop it, slowness that lasts does", () => {
  assert.deepEqual([0, 0.05, 0.1, 0.5].map((f) => usersAt("load", 175, f, 300)), [1, 88, 175, 175], "30 of 300 seconds");
  const fine = Array(40).fill(300), slow = Array(40).fill(5000);
  assert.equal(slowStreak(0, [...fine, 5100], 3000), 0, "one slow answer among 41"); assert.equal(slowStreak(2, Array(5).fill(9000), 3000), 0, "five answers say nothing");
  assert.equal(slowStreak(slowStreak(slowStreak(0, slow, 3000), slow, 3000), slow, 3000), 3); assert.equal(slowStreak(2, fine, 3000), 0);
});

test("load: a site that stops answering stops the test within seconds; a busy computer makes the result unreliable", async () => {
  const approval = { approvedBy: "O", targetOrigin: "https://a.example", environment: "staging", maxVus: 40, maxRps: 200, durationSeconds: 30, stopErrorRatePct: 50, stopP95Ms: 500, expiresAt: new Date(Date.now() + 3600_000).toISOString(), approvedAt: new Date().toISOString() } as never;
  const t = Date.now(), r = await runLoad("https://a.example", { mode: "spike", vus: 40, durationSeconds: 24, paths: ["/"] }, approval, { cpuPct: () => 97, timeoutMs: 6000,
    fetchImpl: ((_u: string, i: RequestInit) => new Promise((res, rej) => { if (Date.now() - t < 9000) return void setTimeout(() => res(new Response("ok")), 20); i.signal!.addEventListener("abort", () => rej(new Error("timeout"))); })) as unknown as typeof fetch });
  assert.equal(r.stoppedBy, "p95", r.note); assert.equal(r.errors, 0, "requests dropped by the stop are not the site's errors"); assert.ok(Date.now() - t < 16_000, "silent from second 9, stopped within 7 s"); assert.match(r.unreliable ?? "", /busy \(97%/);
  const rows = withFiles({ "load.json": r }, (d) => buildResults(d, "s", "a.example", ["load"]).tests.filter((x) => x.moduleId === "load"));
  assert.deepEqual(rows.map((x) => x.status), ["INCONCLUSIVE"]);
});

test("browsers at once: as many as fit in the memory", () => { assert.deepEqual([slotsFor(2908, 3), slotsFor(1000, 3), slotsFor(8000, 3), slotsFor(8000, 2)], [1, 1, 3, 2]); });

test("a scanner alert is closed only when its rule ran", () => {
  const rules = zapRules("PASS: Vulnerable JS Library (Powered by Retire.js) [10003]\nWARN-NEW: Content Security Policy (CSP) Header Not Set [10038] x 5 \n\thttps://a.example/ (200 OK)\nFAIL-NEW: 0\tFAIL-INPROG: 0\tPASS: 56");
  assert.deepEqual(rules, ["Vulnerable JS Library (Powered by Retire.js)", "Content Security Policy (CSP) Header Not Set"]);
  const sec = { "security.json": { findings: [], zap: { ran: true, rules } } };
  assert.equal(covered(sec, ref("security", "zap:vulnerable_js_library_powered_by_retire_js")), true);
  assert.equal(covered(sec, ref("security", "zap:cross_origin_opener_policy_header_missing_or_invalid")), false);
});
