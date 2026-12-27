import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { coveragePercent, evaluateModule, summarize } from "@qa/core/coverage.ts";
import { assertFaultScenarioAllowed, assertLoadApproval, PolicyBlocked, redactSensitive, validateDataCheck, validateSecurityScope } from "@qa/core/safety-policy.ts";
import { buildResults } from "../packages/data/src/results.ts";

/** P0 foundation: coverage and verdicts, the safe-execution policy, and execution accounting from a run's files. */

test("coverage: an empty denominator is NOT APPLICABLE, never 100 %", () => {
  assert.equal(coveragePercent(0, 0), undefined);
  assert.equal(coveragePercent(80, 75), 93.8);
  assert.equal(coveragePercent(10, 12), 100);
});

test("module verdicts: order and the cases the blueprint names", () => {
  const base = { selected: true, accessAvailable: true, supported: true, planned: 10, complete: 10, mandatoryFailures: 0, unresolvedFindings: 0, inconclusive: 0 };
  assert.equal(evaluateModule({ ...base, selected: false }), "NOT_SELECTED");
  assert.equal(evaluateModule({ ...base, accessAvailable: false }), "REQUIRES_ACCESS");
  assert.equal(evaluateModule({ ...base, planned: 0, complete: 0 }), "NOT_TESTED");
  assert.equal(evaluateModule({ ...base, complete: 0 }), "NOT_TESTED", "planned but nothing reached a result: did not run");
  assert.equal(evaluateModule({ ...base, complete: 7 }), "PARTIAL");
  assert.equal(evaluateModule({ ...base, complete: 7, mandatoryFailures: 1 }), "FAILED", "a known failure is never shown as PARTIAL");
  assert.equal(evaluateModule({ ...base, unresolvedFindings: 2 }), "FAILED");
  assert.equal(evaluateModule({ ...base, inconclusive: 1 }), "WARNING");
  assert.equal(evaluateModule(base), "PASSED");
});

test("safe-execution policy: load, security scope, fault injection, data checks", () => {
  const now = Date.parse("2026-12-12T10:00:00Z"), target = new URL("https://staging.shop.test/");
  const approval = { approvedBy: "owner@shop.test", targetOrigin: "https://staging.shop.test", environment: "staging" as const, maxVus: 50, maxRps: 100, durationSeconds: 300, stopErrorRatePct: 2, approvedAt: "2026-12-12T09:00:00Z", expiresAt: "2026-12-13T09:00:00Z" };
  assert.doesNotThrow(() => assertLoadApproval(approval, target, { vus: 20, durationSeconds: 120 }, now));
  assert.throws(() => assertLoadApproval(undefined, target, { vus: 1, durationSeconds: 1 }, now), PolicyBlocked);
  assert.throws(() => assertLoadApproval(approval, new URL("https://shop.test/"), { vus: 1, durationSeconds: 1 }, now), /not the approved target/);
  assert.throws(() => assertLoadApproval(approval, target, { vus: 51, durationSeconds: 60 }, now), /exceed the approved 50/);
  assert.throws(() => assertLoadApproval({ ...approval, expiresAt: "2026-12-12T09:59:00Z" }, target, { vus: 1, durationSeconds: 1 }, now), /expired/);
  assert.doesNotThrow(() => validateSecurityScope({ origin: "https://shop.test", allowedHosts: [], mode: "passive" }, new URL("https://www.shop.test/x"), now));
  assert.throws(() => validateSecurityScope({ origin: "https://shop.test", allowedHosts: [], mode: "passive" }, new URL("https://evil.test/"), now), /outside the approved scope/);
  assert.throws(() => validateSecurityScope({ origin: "https://shop.test", allowedHosts: [], mode: "active" }, new URL("https://shop.test/"), now), /written authorization/);
  assert.throws(() => assertFaultScenarioAllowed({ id: "f", targetService: "api", action: "delay", durationMs: 5000, environment: "production", approvalId: "a", rollback: "r" }), /outside an isolated/);
  assert.throws(() => assertFaultScenarioAllowed({ id: "f", targetService: "api", action: "delay", durationMs: 90_000, environment: "staging", approvalId: "a", rollback: "r" }), /safety cap/);
  assert.throws(() => assertFaultScenarioAllowed({ id: "f", targetService: "api", action: "delay", durationMs: 5000, environment: "staging", approvalId: "a" }), /rollback/);
  assert.throws(() => validateDataCheck({ id: "d", kind: "crud", environment: "production-readonly", destructive: true, approvalId: "a" }), /forbidden in production/);
  assert.doesNotThrow(() => validateDataCheck({ id: "d", kind: "crud", environment: "isolated-test", destructive: true, approvalId: "a" }));
});

test("redaction: tokens, credentials, cookies and card numbers never reach evidence", () => {
  const out = redactSensitive(`Authorization: Bearer eyJabc.def.ghi\nGET /api?token=abc123&page=2\n{"password":"hunter22","name":"Ann"}\nCookie: sid=s3cr3t; theme=dark\ncard 4111 1111 1111 1111 order 1234567890123`);
  assert.doesNotMatch(out, /eyJabc|abc123|hunter22|s3cr3t|4111 1111/);
  assert.match(out, /page=2/); assert.match(out, /"name":"Ann"/); assert.match(out, /order 1234567890123/, "a long number that is not a card number stays");
});

test("execution accounting: every planned test once, nothing silent, carried-over tests counted, grid limit disclosed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-acc-")), ex = path.join(dir, "explore"); fs.mkdirSync(ex);
  const w = (f: string, v: unknown) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
  w("explore/graph.json", { survey: {
    cases: [{ id: "TC-001", type: "page_opens", title: "/ opens", page: "/" }, { id: "TC-002", type: "link_works", title: "Terms opens /terms", page: "/" }, { id: "TC-003", type: "page_opens", title: "/about opens", page: "/about" }, { id: "TC-004", type: "page_opens", title: "/x opens", page: "/x" }, { id: "TC-005", type: "a11y", title: "rule", page: "/" }],
    results: [{ step: "page_opens", name: "TC-001 / opens", result: "pass" }, { step: "link_works", name: "TC-002 Terms opens /terms", result: "fail", details: ["HTTP 404"] }, { step: "page_opens", name: "TC-003 /about opens", result: "skipped", details: ["SKIP: the page is unchanged since 2026-12-01 and this case passed then"] }],
    blocked: [{ title: "Check the loyalty page", reason: "no matching page" }] } });
  w("explore/site-map.json", { pages: [{ path: "/", a11y: { violations: 1, rules: ["color-contrast"] } }, { path: "/about", a11y: { violations: 0, rules: [] } }, { path: "/llms.txt" }, { path: "/p/2", light: true }] });
  w("grid.json", { pages: ["/"], pagesSkipped: ["/about"], cells: [{ id: "chromium-desktop", status: "done", issues: 0 }, { id: "webkit-phone", status: "error", error: "image missing" }] });
  w("network.json", [{ method: "GET", url: "https://shop.test/api/items", status: 200, type: "fetch" }, { method: "POST", url: "https://shop.test/api/cart", status: 500, type: "fetch" }, { method: "GET", url: "https://cdn.other.test/x", status: 500, type: "fetch" }]);
  w("defects.json", []);
  const r = buildResults(dir, "s1", "shop.test", ["functional", "accessibility", "crossBrowser", "api", "seo"]);
  const by = (m: string) => r.tests.filter((t) => t.moduleId === m);
  const f = Object.fromEntries(by("functional").map((t) => [t.title, t]));
  assert.equal(f["TC-001 / opens"].status, "PASSED"); assert.equal(f["TC-002 Terms opens /terms"].status, "FAILED");
  assert.equal(f["TC-003 /about opens"].status, "SKIPPED"); assert.ok(f["TC-003 /about opens"].carriedOver);
  assert.equal(f["TC-004 /x opens"].status, "SKIPPED"); assert.match(f["TC-004 /x opens"].reason!, /not executed/);
  assert.equal(f["Check the loyalty page"].status, "BLOCKED");
  assert.ok(!by("functional").some((t) => /rule/.test(t.title)), "axe cases are accounted under accessibility, once");
  assert.deepEqual(by("accessibility").map((t) => t.status).sort(), ["FAILED", "PASSED", "SKIPPED"], "files are not pages; a light page is skipped by design");
  assert.deepEqual(by("crossBrowser").map((t) => `${t.target}:${t.status}`).sort(), ["/about:SKIPPED", "chromium-desktop:PASSED", "webkit-phone:BLOCKED"]);
  assert.match(by("crossBrowser").find((t) => t.status === "BLOCKED")!.reason!, /runner failure, not a website defect/);
  assert.deepEqual(by("api").map((t) => `${t.target}:${t.status}`).sort(), ["GET /api/items:PASSED", "POST /api/cart:FAILED"], "third-party endpoints are not the site's API tests");
  assert.equal(by("seo").length, 1); assert.equal(by("seo")[0].status, "SKIPPED", "selected but did not run: accounted, with the reason");
  assert.ok(r.tests.every((t) => t.status === "PASSED" || t.status === "FAILED" || t.reason), "no silent status");
  assert.equal(new Set(r.tests.map((t) => t.testId)).size, r.tests.length);
  const c = r.coverage.functional;
  assert.deepEqual([c.planned, c.passed, c.failed, c.skipped, c.blocked, c.carriedOver, c.percent], [5, 1, 1, 2, 1, 1, 60]);
  assert.deepEqual(summarize(by("functional")), c);
  // Deterministic: the same files give the same results (apart from the time stamp).
  const again = buildResults(dir, "s1", "shop.test", ["functional", "accessibility", "crossBrowser", "api", "seo"]);
  assert.deepEqual(again.tests, r.tests);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("gated modules: load blocked without an approval; data and infrastructure REQUIRE ACCESS without a connection; with one, each check is a test", async () => {
  const { moduleResults } = await import("@qa/data/registry.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-gate-")); fs.mkdirSync(path.join(dir, "explore"));
  const w = (f: string, v: unknown) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
  w("load.json", { ran: false, note: "Load test blocked: no approval record" });
  w("data.json", { ran: false, note: "requires access: no test database is connected", checks: [], findings: [] });
  w("telemetry.json", { ran: true, note: "", series: [{ id: "targets_up", ok: true, points: 4, max: 1 }, { id: "cpu", ok: false, note: "HTTP 500", points: 0 }], findings: [] });
  w("reliability.json", [{ scenario: "api_errors", path: "/", intercepted: 2, assertions: [{ id: "still_renders", expected: "", actual: "", passed: true }, { id: "no_uncaught_errors", expected: "", actual: "boom", passed: false }, { id: "explains_failure", expected: "", actual: "", passed: false, advisory: true }] }]);
  const mods = ["load", "data", "infrastructure", "reliability"];
  const { buildResults: br, writeResults } = await import("@qa/data/results.ts");
  const r = br(dir, "s", "shop.test", mods); writeResults(dir, r);
  assert.equal(r.tests.find((t) => t.moduleId === "load")!.status, "BLOCKED");
  assert.deepEqual(r.tests.filter((t) => t.moduleId === "infrastructure").map((t) => `${t.ruleId}:${t.status}`), ["infra:cpu:INCONCLUSIVE", "infra:targets_up:PASSED"]);
  assert.equal(r.tests.find((t) => t.moduleId === "reliability")!.status, "FAILED");
  const v = Object.fromEntries(moduleResults(dir, [], mods).filter((m) => m.selected).map((m) => [m.id, m.status]));
  assert.deepEqual(v, { load: "NOT_TESTED", data: "REQUIRES_ACCESS", infrastructure: "WARNING", reliability: "WARNING" });
  fs.rmSync(dir, { recursive: true, force: true });
});
