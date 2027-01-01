import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";
import { resetAppSchema } from "./db-reset.ts";
import type { Defect } from "@qa/core/events.ts";
import { groupRun, isIntermittent, nextStatus, normalizeText, routeTemplate, triage, type HistoryEntry } from "@qa/core/triage.ts";

/**
 * Defect registry: stable identity across runs and pages (fingerprints), deterministic severity, and a lifecycle that
 * moves only on evidence (resolved only when the run re-checked the same place).
 */
const HOST = "shop.test";
const ctx = { host: HOST };
const d = (x: Partial<Defect> & { title: string; kind: Defect["kind"] }): Defect => ({ id: "D1", detail: "", url: `https://${HOST}/`, at: "2026-12-09T10:00:00Z", ...x });

// ---------------- pure triage ----------------
test("fingerprints ignore wording noise, ids, ports and the page; the route template is stable", () => {
  assert.equal(routeTemplate("https://shop.test/product/48213/?ref=x"), "/product/:id");
  assert.equal(routeTemplate("https://shop.test/order/3f2a9b1c-7d4e-4a2b-9c1d-0e5f6a7b8c9d"), "/order/:id");
  assert.equal(normalizeText('Error at line 1234: "Foo" on :8080'), "error at line #: foo on :<port>");
  const a = triage(d({ kind: "check_failed", title: 'Explore: a11y/color-contrast failed on ".x:nth-child(3)"', url: "https://shop.test/about", verification: "confirmed", detail: "TC-015 Elements must meet minimum color contrast\nExpected: x\nGot: 10 element(s) break color-contrast (serious)" }), ctx);
  const b = triage(d({ id: "D9", kind: "check_failed", title: 'Explore: a11y/color-contrast failed on ".y > span"', url: "https://shop.test/contact", verification: "confirmed", detail: "TC-088 …" }), ctx);
  assert.equal(a.fingerprint, b.fingerprint, "one accessibility rule = one defect for the whole site");
  const g = groupRun([a, b]);
  assert.equal(g.length, 1); assert.deepEqual(g[0].pages.sort(), ["/about", "/contact"]); assert.deepEqual(g[0].defectIds, ["D1", "D9"]);
});

test("cross-browser findings: browsers are environments of one defect, sr-only clipping is a false positive", () => {
  const x = (id: string, env: string, title: string, detail = "") => triage(d({ id, kind: "ui_error", step: "Cross-browser grid", title: `[${env}] ${title}`, detail }), ctx);
  const g = groupRun([x("grid-1", "chromium · phone 390px", "1 console error(s) on / (only in chromium)"), x("grid-2", "webkit · phone 390px", "1 console error(s) on / (only in webkit)")]);
  assert.equal(g.length, 1, "the browser note is not part of the identity"); assert.equal(g[0].environments.length, 2);
  const fp = x("grid-3", "chromium · phone 390px", "text is cut off in 2 place(s)", 'span.sr-only "Copy"');
  assert.match(fp.falsePositive ?? "", /sr-only/);
});

test("severity is deterministic, by category, with a reason; third-party failures are informational", () => {
  const net = new Map([[1, { url: "https://shop.test/api/cart/add", method: "POST" }], [2, { url: "https://api.razorpay.com/v2/otp/verify", method: "POST" }], [3, { url: "https://shop.test/docs/x", method: "GET" }]]);
  const t = (x: Defect) => triage(x, { host: HOST, request: (id) => net.get(id) });
  const cart = t(d({ kind: "http_5xx", title: "HTTP 500 from POST /api/cart/add", requestId: 1 }));
  assert.equal(cart.severity, "CRITICAL"); assert.match(cart.severityReason, /core journey/);
  const rzp = t(d({ kind: "http_4xx", title: "HTTP 400 from POST /v2/otp/verify", requestId: 2 }));
  assert.equal(rzp.severity, "INFO"); assert.equal(rzp.firstParty, false);
  const page404 = t(d({ kind: "http_4xx", title: "HTTP 404 from GET /docs/x", url: "https://shop.test/docs/x", requestId: 3 }));
  assert.equal(page404.severity, "MEDIUM");
  assert.equal(t(d({ kind: "check_failed", title: "Opens without signing in: /orders", url: "https://shop.test/orders" })).severity, "CRITICAL");
  assert.equal(t(d({ kind: "check_failed", title: "Test case TC-011 facebook link reaches the business's profile: links to facebook.com's home page" })).severity, "LOW");
  assert.equal(t(d({ kind: "expectation_failed", title: "AI check not met: header shows a badge" })).severity, "INFO");
  // The same input always gives the same output.
  assert.deepEqual(t(d({ kind: "http_5xx", title: "HTTP 500 from POST /api/cart/add", requestId: 1 })), cart);
});

test("lifecycle: resolved only when covered, reopened when back, intermittent by the 3-changes rule, people's decisions kept", () => {
  const h = (...seen: boolean[]): HistoryEntry[] => seen.map((s, i) => ({ run: `r${i}`, at: "", seen: s, covered: true }));
  assert.equal(nextStatus(undefined, { seen: true, confidence: "confirmed", covered: true }, h(true)).status, "OPEN");
  assert.equal(nextStatus("OPEN", { seen: false, covered: false }, h(true, false)).status, "OPEN", "not checked: unchanged");
  assert.equal(nextStatus("OPEN", { seen: false, covered: true }, h(true, false)).status, "RESOLVED");
  assert.equal(nextStatus("RESOLVED", { seen: true, confidence: "confirmed", covered: true }, h(true, false, true)).status, "REOPENED");
  assert.equal(isIntermittent(h(true, false, true, false)), true); assert.equal(isIntermittent(h(true, true, false)), false); assert.equal(isIntermittent(h(true, false, true, false, true, true, true)), false, "seen three runs in a row: no longer coming and going");
  assert.equal(nextStatus("REOPENED", { seen: true, confidence: "confirmed", covered: true }, h(true, false, true, false, true)).status, "INTERMITTENT");
  assert.equal(nextStatus(undefined, { seen: true, confidence: "observed", covered: true }, h(true)).status, "NEEDS_VERIFICATION", "a single unverified sighting");
  assert.equal(nextStatus("NEEDS_VERIFICATION", { seen: true, confidence: "observed", covered: true }, h(true, true)).status, "OPEN", "seen in two runs in a row");
  assert.equal(nextStatus("FALSE_POSITIVE", { seen: true, confidence: "confirmed", covered: true }, h(true)).status, "FALSE_POSITIVE");
  assert.equal(nextStatus(undefined, { seen: true, confidence: "suspected", covered: true }, h(true)).status, "SUSPECTED");
});

// ---------------- the registry in the database (TEST_DATABASE_URL only) ----------------
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let reg: typeof import("@qa/data/registry.ts"), dbm: typeof import("@qa/data/db.ts"), tmp = "";
before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_registry`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`; process.env.DATABASE_URL = u.toString();
  dbm = await import("@qa/data/db.ts"); reg = await import("@qa/data/registry.ts");
  await resetAppSchema(dbm.db()); await dbm.migrate();
  await dbm.db().query("INSERT INTO app_workspaces(id, name) VALUES ('ws_t','T')");
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-registry-"));
});
after(async () => { await dbm?.closeDb(); if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

/** A fake finished run: its raw defects and what it covered. */
async function run(sid: string, defects: Defect[], cover: { pages?: string[]; a11y?: string[]; ok?: string[] } = {}, modules?: string[]) {
  const dir = path.join(tmp, sid); fs.mkdirSync(path.join(dir, "explore"), { recursive: true });
  await dbm.db().query("INSERT INTO app_test_sessions(id, workspace_id, target_url, state) VALUES ($1,'ws_t',$2,'defect_detected')", [sid, `https://${HOST}/`]);
  fs.writeFileSync(path.join(dir, "defects.json"), JSON.stringify(defects));
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ pages: (cover.pages ?? ["/"]).map((p) => `https://${HOST}${p}`) }));
  fs.writeFileSync(path.join(dir, "network.json"), JSON.stringify([
    ...(cover.ok ?? []).map((u, i) => ({ id: 100 + i, method: "POST", url: `https://${HOST}${u}`, status: 200 })),
    { id: 1, method: "POST", url: `https://${HOST}/api/cart/add`, status: defects.some((x) => x.requestId === 1) ? 500 : 200 },
  ]));
  fs.writeFileSync(path.join(dir, "explore", "site-map.json"), JSON.stringify({ pages: (cover.a11y ?? []).map((p) => ({ path: p, a11y: { violations: 0, rules: [], ms: 1 } })) }));
  return reg.reconcileRun({ workspaceId: "ws_t", project: HOST, sessionId: sid, outDir: dir, modules, at: new Date(Date.UTC(2026, 11, 9, 10, Number(sid.replace(/\D/g, "")))).toISOString() });
}
const contrast = (id: string, url: string): Defect => ({ id, kind: "check_failed", title: `Explore: a11y/color-contrast failed on ".c${id}"`, detail: "x\nGot: 4 element(s) break color-contrast (serious)", url: `https://${HOST}${url}`, at: "", verification: "confirmed", origin: { playbook: "a11y", check: "color-contrast", impact: "serious" } });
const cart500: Defect = { id: "D2", kind: "http_5xx", title: "HTTP 500 from POST /api/cart/add", detail: "", url: `https://${HOST}/cart`, at: "", requestId: 1 };

test("same site, same build, repeated runs: same defects, same permanent ids, same counts", { skip }, async () => {
  const a = await run("s1", [contrast("D1", "/about"), contrast("D5", "/contact"), cart500], { a11y: ["/about", "/contact"] });
  const b = await run("s2", [contrast("D3", "/contact"), contrast("D7", "/about"), { ...cart500, id: "D9" }], { a11y: ["/about", "/contact"] });
  const ids = (r: typeof a) => r.rows.filter((x) => x.seenThisRun).map((x) => `${x.bug} ${x.title.slice(0, 30)}`).sort();
  assert.deepEqual(ids(b), ids(a), "same permanent ids across runs, whatever the raw ids and order");
  assert.equal(a.counts.thisRun.new, 2); assert.equal(b.counts.thisRun.new, 0); assert.equal(b.counts.thisRun.persistent, 2);
  const cart = b.rows.find((x) => x.category === "http")!;
  assert.equal(cart.status, "OPEN", "an unverified 5xx seen in two runs in a row is confirmed by repetition");
  assert.equal(cart.severity, "CRITICAL");
  assert.equal(b.counts.active, 2);
  // Reconciling the same run again changes nothing.
  const again = await reg.reconcileRun({ workspaceId: "ws_t", project: HOST, sessionId: "s2", outDir: path.join(tmp, "s2") });
  assert.deepEqual(again.counts.active, b.counts.active);
});

test("a fixed defect is resolved only when the run re-checked it; it reopens with the same id", { skip }, async () => {
  const before = (await reg.projectRegistry("ws_t", HOST)).find((x) => x.category === "accessibility")!;
  const notCovered = await run("s3", [{ ...cart500, id: "D1" }], { a11y: [] });
  assert.equal(notCovered.rows.find((x) => x.bug === before.bug)!.status, "OPEN", "accessibility not checked this run: unchanged");
  const fixed = await run("s4", [{ ...cart500, id: "D1" }], { a11y: ["/about", "/contact"] });
  const r = fixed.rows.find((x) => x.bug === before.bug)!;
  assert.equal(r.status, "RESOLVED"); assert.equal(fixed.counts.thisRun.resolved, 1);
  const back = await run("s5", [contrast("D4", "/about"), { ...cart500, id: "D2" }], { a11y: ["/about", "/contact"] });
  const again = back.rows.find((x) => x.bug === before.bug)!;
  assert.equal(again.status, "REOPENED", "same id, status reopened"); assert.equal(back.counts.thisRun.reopened, 1);
});

test("people's triage is kept by later runs; the run snapshot matches the registry", { skip }, async () => {
  const cart = (await reg.projectRegistry("ws_t", HOST)).find((x) => x.category === "http")!;
  await reg.setManualStatus("ws_t", HOST, cart.bug_no, "WONT_FIX", "known limitation");
  const r = await run("s6", [{ ...cart500, id: "D1" }], { a11y: [] });
  assert.equal(r.rows.find((x) => x.bug_no === cart.bug_no)!.status, "WONT_FIX");
  const snap = JSON.parse(fs.readFileSync(path.join(tmp, "s6", "registry.json"), "utf8"));
  assert.deepEqual(snap.counts, r.counts, "the snapshot every report reads has the same counts");
  const s = await reg.sessionRegistry("ws_t", "s6", path.join(tmp, "s6"));
  assert.equal(s!.counts.active, r.counts.active);
});

test("report consistency: every finding in exactly one defect, counts agree; tampering is caught", { skip }, async () => {
  const { checkConsistency } = await import("@qa/data/consistency.ts");
  const dir = path.join(tmp, "s6");
  const ok = checkConsistency(dir);
  assert.ok(ok.ok, ok.failures.join("; ")); assert.ok(ok.checks > 5);
  const f = path.join(dir, "registry.json"), good = fs.readFileSync(f, "utf8"), snap = JSON.parse(good);
  snap.counts.active += 1; snap.defects[0].defectIds = [];
  fs.writeFileSync(f, JSON.stringify(snap));
  const bad = checkConsistency(dir);
  assert.equal(bad.ok, false);
  assert.ok(bad.failures.some((x) => /stored active/.test(x)), "a changed count is caught");
  fs.writeFileSync(f, good);
});

test("customer report: 15 sections from the registry; what was not measured says NOT TESTED", { skip }, async () => {
  const { customerReportData } = await import("../packages/reports/src/customer-data.ts");
  const { customerReportHtml } = await import("../packages/reports/src/customer-report.ts");
  const data = await customerReportData("ws_t", "s5", path.join(tmp, "s5"), `https://${HOST}/`);
  const snap = JSON.parse(fs.readFileSync(path.join(tmp, "s5", "registry.json"), "utf8"));
  assert.equal(data.counts.active, snap.counts.active, "the report's headline is the registry's count");
  assert.ok(data.history.length >= 5, "every run of the site is in the history");
  assert.equal(data.history.at(-1)!.runId, "s6"); assert.ok(data.history.find((h) => h.runId === "s5")!.current);
  const html = customerReportHtml(data);
  for (let n = 1; n <= 15; n++) assert.match(html, new RegExp(`<h2><span>${n}\.</span>`), `section ${n}`);
  assert.match(html, /Load, stress and scalability[\s\S]*NOT (TESTED|SELECTED)/, "never a result for load testing");
  assert.match(html, /requires access/i);
  assert.match(html, new RegExp(snap.defects.find((x: { status: string }) => x.status === "REOPENED").bug));
});

test("one root cause, one defect: checks failed by an HTTP error join that error; the console echo is informational", () => {
  const net = new Map([[7, { url: "https://shop.test/status", method: "GET" }]]);
  const pages = new Map([["/status", 500], ["/old-terms", 404]]);
  const c2 = { host: HOST, request: (id: number) => net.get(id), pageStatus: (r: string) => pages.get(r) };
  const g = groupRun([
    triage(d({ id: "D1", kind: "http_5xx", title: "HTTP 500 from GET /status", url: "https://shop.test/status", requestId: 7 }), c2),
    triage(d({ id: "D2", kind: "check_failed", title: "Test case TC-024 /status opens for a signed-in user: HTTP 500", url: "https://shop.test/status", verification: "confirmed", origin: { playbook: "test_case", check: "page_opens" } }), c2),
    triage(d({ id: "D3", kind: "check_failed", title: 'Test case TC-008 "Service status" (footer) opens /status: HTTP 500', url: "https://shop.test/status", verification: "confirmed", origin: { playbook: "test_case", check: "link_works" } }), c2),
    triage(d({ id: "D4", kind: "check_failed", title: 'Explore: core/no_http_error failed on "Service status"', detail: "x\nGot: HTTP 500 https://shop.test/status", url: "https://shop.test/status", verification: "confirmed", origin: { playbook: "core", check: "no_http_error" } }), c2),
    triage(d({ id: "D5", kind: "console_error", title: "Console error: Failed to load resource: the server responded with a status of 500 (Internal Server Error)", url: "https://shop.test/status" }), c2),
    triage(d({ id: "D6", kind: "check_failed", title: 'Test case TC-009 "Terms" (footer) opens /old-terms: "Page not found"', url: "https://shop.test/old-terms", verification: "confirmed", origin: { playbook: "test_case", check: "link_works" } }), c2),
    triage(d({ id: "D7", kind: "check_failed", title: 'Test case TC-010 "Help" (footer) opens /help: "Page not found"', url: "https://shop.test/help", verification: "confirmed", origin: { playbook: "test_case", check: "link_works" } }), c2),
    triage(d({ id: "D8", kind: "check_failed", title: 'Explore: core/no_http_error failed on "Add"', detail: "x\nGot: HTTP 500 https://shop.test/api/cart", url: "https://shop.test/product/1", verification: "confirmed", origin: { playbook: "core", check: "no_http_error" } }), c2),
  ]);
  const status = g.find((x) => x.title === "HTTP 500 from GET /status")!;
  assert.deepEqual(status.defectIds.sort(), ["D1", "D2", "D3", "D4"]); assert.equal(status.confidence, "confirmed"); assert.equal(status.severity, "CRITICAL");
  assert.equal(g.find((x) => x.defectIds.includes("D5"))!.severity, "INFO", "the console echo of the 500");
  assert.equal(g.find((x) => x.defectIds.includes("D6"))!.title, "HTTP 404 from GET /old-terms", "the run's log shows the page answered 404");
  assert.equal(g.find((x) => x.defectIds.includes("D7"))!.category, "functional", "a soft 404 (no error status) is not an HTTP error");
  assert.equal(g.find((x) => x.defectIds.includes("D8"))!.category, "functional", "an API error after a click: method unknown, not merged");
  const flaky = groupRun([
    triage(d({ id: "D1", kind: "http_5xx", title: "HTTP 500 from GET /flaky", url: "https://shop.test/flaky" }), c2),
    triage(d({ id: "D2", kind: "check_failed", title: "Test case TC-025 /flaky opens for a signed-in user: HTTP 500", url: "https://shop.test/flaky", verification: "not_reproduced", origin: { playbook: "test_case", check: "page_opens" } }), c2),
  ]);
  assert.equal(flaky.length, 1); assert.equal(flaky[0].confidence, "not_reproduced", "the re-check outweighs one unverified sighting");
});

test("testing modules: the run's snapshot gives each module a status; unselected or unrun modules are never PASSED", { skip }, async () => {
  const { checkConsistency } = await import("@qa/data/consistency.ts");
  const r = await run("s9", [contrast("D1", "/about")], { a11y: ["/about", "/contact"] }, ["accessibility", "seo", "load"]);
  const st = Object.fromEntries(r.modules.map((m) => [m.id, m.status]));
  assert.equal(st.accessibility, "WARNING", "a confirmed defect, but a small one: only problems users meet make a module FAILED");
  assert.equal(r.modules.find((m) => m.id === "accessibility")!.active, 1, "it is still counted"); assert.equal(r.counts.release!.verdict, "not_enough_tested", "without functional tests there is no launch decision");
  assert.equal(st.seo, "NOT_TESTED", "selected, but the SEO checks did not run");
  assert.equal(st.load, "NOT_TESTED", "not available in this version");
  assert.equal(st.functional, "NOT_SELECTED"); assert.equal(st.infrastructure, "NOT_SELECTED");
  assert.ok(r.modules.every((m) => m.status !== "PASSED" || (m.selected && m.ran)));
  const snap = JSON.parse(fs.readFileSync(path.join(tmp, "s9", "registry.json"), "utf8"));
  assert.deepEqual(snap.modulesSelected, ["accessibility", "seo", "load"]);
  const cc = checkConsistency(path.join(tmp, "s9"));
  assert.ok(cc.ok, cc.failures.join("; "));
  // The http defect from earlier runs is still active (functional): the module totals still add up to the registry's count.
  assert.equal(r.modules.reduce((n, m) => n + m.active, 0), r.counts.active);
});

test("never reproduced on re-check: not a defect after a second sighting; intermittent once confirmed before or seen in three runs", () => {
  const h = (...seen: boolean[]) => seen.map((s, i) => ({ run: `r${i}`, at: "", seen: s, covered: true }) as HistoryEntry);
  assert.equal(nextStatus(undefined, { seen: true, confidence: "not_reproduced", covered: true }, h(true)).status, "NOT_REPRODUCED", "first time: not reproduced, not counted");
  assert.equal(nextStatus("NOT_REPRODUCED", { seen: true, confidence: "not_reproduced", covered: true }, h(true, true)).status, "NOT_REPRODUCED", "seen again, and the re-check worked again (amon-sharma's blog card)");
  assert.equal(nextStatus("NOT_REPRODUCED", { seen: true, confidence: "not_reproduced", covered: true }, h(true, true, true)).status, "INTERMITTENT", "a third run sees it: it keeps coming back");
  assert.equal(nextStatus("INTERMITTENT", { seen: true, confidence: "not_reproduced", covered: true }, h(true, true)).status, "NOT_REPRODUCED", "counted by the old rule: corrected");
  assert.equal(nextStatus("RESOLVED", { seen: true, confidence: "not_reproduced", covered: true }, [{ run: "r0", at: "", seen: true, covered: true, confidence: "confirmed" }, ...h(false, true)]).status, "INTERMITTENT", "confirmed once before");
  assert.equal(nextStatus("OPEN", { seen: true, confidence: "not_reproduced", covered: true }, h(true, true)).status, "INTERMITTENT");
  assert.equal(nextStatus("NOT_REPRODUCED", { seen: true, confidence: "observed", covered: true }, h(true, true)).status, "NEEDS_VERIFICATION", "seen again without a re-check: not counted, not OPEN");
  assert.equal(nextStatus("INTERMITTENT", { seen: true, confidence: "observed", covered: true }, h(true, true, true)).status, "INTERMITTENT");
  assert.equal(nextStatus("NOT_REPRODUCED", { seen: false, covered: true }, h(true, false)).status, "RESOLVED", "checked and gone");
});

test("a module that was not selected cannot resolve a defect, even when the run's files look like its check ran", async () => {
  const { scopedCoverage } = await import("@qa/data/registry.ts");
  const { emptyCoverage, coveredBy } = await import("@qa/core/triage.ts");
  const cov = emptyCoverage(); cov.a11y.add("/about"); cov.perf.add("/"); cov.explore = true; cov.passedCases.add("x");
  const a11y = { category: "accessibility" as const, check: "color-contrast", element: "", route: "*", pages: ["/about"] };
  assert.equal(coveredBy(a11y, scopedCoverage(structuredClone(cov), ["accessibility"])), true);
  const s = scopedCoverage(structuredClone(cov), ["security", "seo"]);
  assert.equal(coveredBy(a11y, s), false, "a reused page's old axe result is not a fresh check");
  assert.equal(s.perf.size + s.passedCases.size, 0); assert.equal(s.explore, false);
});

// ---------------- identity v2 and the defect history ----------------
test("identity v2: SHA-256 over a structured identity, the same grouping as v1, wording is not identity", async () => {
  const { canonicalJson, fingerprintV2, identityOf, legacyFingerprint } = await import("@qa/core/defect-identity.ts");
  const crypto = await import("node:crypto");
  const a = triage(d({ kind: "console_error", title: "Console error: x", detail: "TypeError: cannot read properties of undefined (reading 'id') in chunk 1234" }), ctx);
  const b = triage(d({ id: "D2", kind: "console_error", title: "Console error: y", detail: "TypeError: cannot read properties of undefined (reading 'id') in chunk 98" }), ctx);
  assert.match(a.fingerprint, /^v2-[0-9a-f]{32}$/);
  assert.equal(a.fingerprint, b.fingerprint, "the same message with other numbers is the same defect");
  assert.deepEqual(a.identity, { v: 2, project: HOST, category: "console", rule: "console_error", discriminators: [a.identity.discriminators[0]] });
  // v1 compatibility: the legacy fingerprint is exactly the triage-6 formula, so rows created before v2 are found.
  const v1 = crypto.createHash("sha1").update([HOST, "console", "console_error", ...a.identity.discriminators].join("|")).digest("hex").slice(0, 16);
  assert.equal(a.legacyFingerprint, v1);
  // Different rules on the same page are different defects; key order never changes the hash.
  const c1 = triage(d({ kind: "check_failed", title: 'Explore: a11y/color-contrast failed on ".x"', verification: "confirmed" }), ctx);
  const c2 = triage(d({ kind: "check_failed", title: 'Explore: a11y/image-alt failed on ".x"', verification: "confirmed" }), ctx);
  assert.notEqual(c1.fingerprint, c2.fingerprint);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
  const id = identityOf("www.shop.test", "http", "http_500", ["POST", "shop.test", "/api/cart/add", "500"]);
  assert.equal(id.project, "shop.test"); assert.equal(fingerprintV2(id), fingerprintV2({ ...id })); assert.notEqual(legacyFingerprint(id), fingerprintV2(id));
  assert.equal(groupRun([a, b]).length, 1);
});

test("identity upgrade keeps the BUG number; every status change is recorded once in the defect history", { skip }, async () => {
  const P = "legacy.test", lctx = { host: P };
  // A console error: a later run that opens the same page and does not see it resolves it.
  const err: Defect = { id: "D1", kind: "console_error", title: "Console error", detail: "ReferenceError: foo is not defined", url: `https://${P}/`, at: "", verification: "confirmed" };
  const t = triage(err, lctx);
  // A row created by triage-6: keyed by the v1 fingerprint, no v2 identity, BUG-0007.
  await dbm.db().query(`INSERT INTO app_defect_registry(workspace_id, project, fingerprint, bug_no, category, check_id, title, severity, severity_reason, status, status_reason, confidence, route, history, times_seen, first_seen, first_session, triage_version)
    VALUES ('ws_t',$1,$2,7,'console','console_error','Console error','LOW','x','OPEN','reproduced','confirmed','/','[]',1,now(),'old','triage-6')`, [P, t.legacyFingerprint]);
  const mk = async (sid: string, defects: Defect[]) => {
    const dir = path.join(tmp, sid); fs.mkdirSync(path.join(dir, "explore"), { recursive: true });
    await dbm.db().query("INSERT INTO app_test_sessions(id, workspace_id, target_url, state) VALUES ($1,'ws_t',$2,'defect_detected') ON CONFLICT DO NOTHING", [sid, `https://${P}/`]);
    fs.writeFileSync(path.join(dir, "defects.json"), JSON.stringify(defects));
    fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ pages: [`https://${P}/`] }));
    return reg.reconcileRun({ workspaceId: "ws_t", project: P, sessionId: sid, outDir: dir, at: new Date(Date.UTC(2026, 11, 10, 10, Number(sid.replace(/\D/g, "")))).toISOString() });
  };
  const r1 = await mk("l1", [err]);
  assert.equal(r1.rows.length, 1, "matched through the v1 fingerprint: no second defect");
  assert.equal(r1.rows[0].bug, "BUG-0007"); assert.equal(r1.rows[0].change, "persistent");
  const row = (await dbm.db().query("SELECT fingerprint, fingerprint_v2, identity FROM app_defect_registry WHERE project=$1", [P])).rows[0];
  assert.equal(row.fingerprint, t.legacyFingerprint, "the key is kept (observations and events point to it)");
  assert.equal(row.fingerprint_v2, t.fingerprint); assert.equal(row.identity.rule, "console_error");
  // Next run: found by v2 directly; a run that re-checked the page and did not see it resolves it.
  const r2 = await mk("l2", []);
  assert.equal(r2.rows[0].status, "RESOLVED");
  await mk("l2", []); // reconciling again adds nothing
  await reg.setManualStatus("ws_t", P, 7, "WONT_FIX", "accepted");
  const ev = await reg.defectEvents("ws_t", P, 7);
  assert.deepEqual(ev.map((e: { kind: string; from_status: string | null; to_status: string }) => `${e.kind}:${e.from_status ?? "-"}>${e.to_status}`),
    ["identity_upgraded:OPEN>OPEN", "status:OPEN>RESOLVED", "manual:RESOLVED>WONT_FIX"]);
  // A new defect starts its history with "created" and gets a v2 key.
  const r3 = await mk("l3", [{ ...err, id: "D5", detail: "ReferenceError: bar is not defined" }]);
  const fresh = r3.rows.find((x) => x.bug !== "BUG-0007")!;
  assert.match(fresh.fingerprint, /^v2-/); assert.equal(fresh.bug, "BUG-0008");
  assert.deepEqual((await reg.defectEvents("ws_t", P, 8)).map((e: { kind: string }) => e.kind), ["created"]);
});

test("one number everywhere: the registry, the run summary and the PDF cover count the same confirmed defects, also after a person's triage", { skip }, async () => {
  const { isCounted } = await import("@qa/core/triage.ts"), { buildBugDocs, bugRows } = await import("@qa/reports/bug-doc.ts"), { reportPdfHtml } = await import("@qa/reports/report-html.ts");
  await run("s50", [contrast("D1", "/about"), { ...cart500, id: "D2" }], { a11y: ["/about"] });
  const r = await run("s51", [contrast("D1", "/about"), { id: "D3", kind: "expectation_failed", title: "AI check not met: a badge", detail: "", url: `https://${HOST}/`, at: "" }], { a11y: ["/about"] }); // cart/add not checked: carried over
  const dir = path.join(tmp, "s51"); await dbm.db().query("UPDATE app_test_sessions SET run='{\"defects\": 2}' WHERE id='s51'");
  await dbm.db().query("INSERT INTO app_messages(session_id, role, body) VALUES ('s51','system',$1)", [JSON.stringify({ text: reg.finishedText(1, 2, r.counts), run: true })]);
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ pages: ["x"], requests: 2 }));
  const cover = () => { const s = JSON.parse(fs.readFileSync(path.join(dir, "registry.json"), "utf8")), rows = bugRows(buildBugDocs({ dir, project: HOST, defects: s.defects.filter((x: { seenThisRun: boolean }) => x.seenThisRun || isCounted(x as never)), summary: {}, consoleMsgs: [], image: () => undefined } as never));
    const html = reportPdfHtml([], { title: "T", target: "t", runId: "s51" } as never, { bugs: { rows, html: "", css: "" } });
    return { active: s.counts.active as number, kpi: Number(/<b>(\d+)<\/b><span>confirmed defects/.exec(html)![1]), listed: Number(/Confirmed defects \((\d+)\)/.exec(html)?.[1] ?? 0) }; };
  const a = cover(); assert.ok(a.active >= 1); assert.deepEqual([a.kpi, a.listed], [a.active, a.active], "raw findings: 2, but only confirmed ones are counted");
  assert.equal(a.active, r.counts.active);
  const one = r.rows.find((x) => isCounted(x))!, row = (await reg.setManualStatus("ws_t", HOST, one.bug_no, "FALSE_POSITIVE", "checked by hand"))!;
  assert.equal(await reg.syncSnapshot("s51", dir, [row]), true);
  const b = cover(); assert.equal(b.active, a.active - 1); assert.deepEqual([b.kpi, b.listed], [b.active, b.active]);
  assert.equal((await dbm.db().query("SELECT run->'registry'->>'active' AS n FROM app_test_sessions WHERE id='s51'")).rows[0].n, String(b.active), "the badge on the run's page");
  assert.equal(reg.countsOf(await reg.projectRegistry("ws_t", HOST)).active, b.active, "the defects page");
  const said = (await dbm.db().query("SELECT body->>'text' AS t FROM app_messages WHERE session_id='s51'")).rows[0].t as string;
  assert.match(said, b.active ? new RegExp(`: ${b.active} confirmed defect`) : /no confirmed defects/, "the chat's closing message"); assert.doesNotMatch(said, /raw|finding/);
});

test("tickets: one draft per confirmed defect, also for one that is open since an earlier run; none for a finding that is not a defect", { skip }, async () => {
  const { isCounted } = await import("@qa/core/triage.ts"), { createDrafts, listDrafts } = await import("@qa/reports/jira.ts");
  const was = process.env.QA_WEB_RUNS_DIR; process.env.QA_WEB_RUNS_DIR = tmp;
  try {
    const defects: Defect[] = [contrast("D1", "/about"), { id: "D2", kind: "expectation_failed", title: "AI check not met: a badge", detail: "", url: `https://${HOST}/`, at: "" }];
    await run("s52", [contrast("D1", "/about"), { id: "D2", kind: "page_error", title: "TypeError: pay is not a function", detail: "TypeError: pay is not a function at pay.js", url: `https://${HOST}/pay`, at: "2026-12-09T10:00:00Z", verification: "confirmed" }], { a11y: ["/about"] });
    const r = await run("s53", defects, { a11y: ["/about"] }), sure = r.rows.filter(isCounted).map((x) => x.bug).sort();
    await dbm.db().query("INSERT INTO app_drafts(id, workspace_id, session_id, defect_id, summary, description, priority) VALUES ('dr_mine','ws_t','s53','D1','my own words','text','High')").catch((e) => { throw e; });
    await createDrafts("ws_t", "s53"); const list = await listDrafts("ws_t", "s53") as { bug: string; defect_id: string; summary: string; description: string; earlier: boolean; priority: string }[];
    assert.equal(list.length, r.counts.active, "as many tickets as confirmed defects"); assert.deepEqual(list.map((x) => x.bug).sort(), sure);
    if (sure.length) { const mine = list.find((x) => x.defect_id === "D1"); if (mine) assert.equal(mine.summary, "my own words", "an edited draft is kept"); }
    const old = list.find((x) => x.earlier); assert.ok(old, "the error of the earlier run"); assert.match(old!.description, /pay is not a function/); assert.match(old!.defect_id, /^BUG-\d+/);
    assert.ok(!list.some((x) => /badge/.test(x.summary)), "an AI judgment gets no ticket");
    assert.equal((await createDrafts("ws_t", "s53")).length, list.length, "asking again adds nothing");
  } finally { if (was === undefined) delete process.env.QA_WEB_RUNS_DIR; else process.env.QA_WEB_RUNS_DIR = was; }
});
