import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Defect } from "@qa/core/events.ts";
import { nextStatus, triage, type HistoryEntry } from "@qa/core/triage.ts";
import { trusted } from "@qa/runner/explore/classify.ts";
import { dismissFalseAlarms, plainHttpCheck, trafficChecks, zapFindings, type SecFinding } from "@qa/runner/websec.ts";
import { dismissedHtml, isDismissed } from "@qa/reports/bug-doc.ts";
import { rawFindings } from "@qa/data/registry.ts";

/** Known false alarms (from the layerscache.com run): page checks on text files, and code examples taken for leaked code. */
const env = (page: string, check = "missing_lang"): Defect => ({ id: "D1", kind: "check_failed", title: `Page has no language set: ${page}`, detail: "", url: `https://layerscache.com${page}`, at: "", verification: "confirmed", origin: { playbook: "environment", check, element: page } });
const alert = (title: string, where: string[]): SecFinding => ({ id: "S1", risk: "Medium", title, where, description: "d", solution: "s", source: "OWASP ZAP baseline" });

test("missing language: a file is a false positive; a real page is a low defect with a plain reason and the same identity as before", () => {
  const file = triage(env("/llms.txt"), { host: "layerscache.com" });
  assert.match(file.falsePositive ?? "", /is a file, not a web page/);
  assert.equal(file.fingerprint, "v2-1980f6340ac24356169b8cabde935322", "still BUG-0144, so its history is kept");
  const page = triage(env("/about"), { host: "layerscache.com" });
  assert.equal(page.falsePositive, undefined); assert.equal(page.severity, "LOW"); assert.doesNotMatch(page.severityReason, /acting on a control/);
  assert.equal(triage(env("/about", "back_forward"), { host: "layerscache.com" }).severity, "MEDIUM");
});

test("code alerts: examples on documentation pages are left out with a reason; one other page keeps the finding", () => {
  const docs = ["/docs/architecture/execution-paths", "/docs/learn/cache-without-redis", "/llms-full.txt"];
  const a = dismissFalseAlarms([alert("Source Code Disclosure - SQL", docs), alert("Sub Resource Integrity Attribute Missing", docs)]);
  assert.deepEqual(a.findings.map((f) => f.title), ["Sub Resource Integrity Attribute Missing"]); assert.match(a.dismissed[0].falsePositive!, /code example/);
  for (const real of [["/docs/x", "/checkout"], ["/"], ["/backup.txt"], ["/api/users"], []]) assert.equal(dismissFalseAlarms([alert("Source Code Disclosure - SQL", real)]).findings.length, 1, `kept: ${real}`);
});

test("a left-out alert is in the registry as a false positive, not as a defect", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-fa-"));
  try {
    const s = dismissFalseAlarms([alert("Source Code Disclosure - SQL", ["/docs/a"]), alert("CSP missing", ["/"])]);
    fs.writeFileSync(path.join(dir, "security.json"), JSON.stringify(s));
    const t = rawFindings(dir, "layerscache.com").map((d) => triage(d, { host: "layerscache.com" }));
    assert.deepEqual(t.map((x) => [x.title, !!x.falsePositive]), [["Security: CSP missing", false], ["Security: Source Code Disclosure - SQL", true]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a false positive set by a rule is judged again; one set by a person stays", () => {
  const h: HistoryEntry[] = [{ run: "a", at: "", seen: true, confidence: "observed", covered: true }, { run: "b", at: "", seen: true, confidence: "observed", covered: true }];
  const seen = { seen: true, confidence: "observed" as const, covered: true };
  assert.equal(nextStatus("FALSE_POSITIVE", { ...seen, auto: true }, h).status, "OPEN", "a real leak after a false alarm is not hidden");
  assert.equal(nextStatus("FALSE_POSITIVE", { ...seen, falsePositive: true, auto: true }, h).status, "FALSE_POSITIVE");
  assert.equal(nextStatus("FALSE_POSITIVE", { seen: false, covered: true, auto: true }, h).status, "FALSE_POSITIVE");
  assert.equal(nextStatus("FALSE_POSITIVE", seen, h).status, "FALSE_POSITIVE"); assert.equal(nextStatus("WONT_FIX", { ...seen, auto: true }, h).status, "WONT_FIX");
});

test("integrity alert: Google Fonts alone is information; any other external script keeps it a medium finding", () => {
  const z = (ev: string[], x: object = {}) => zapFindings({ site: [{ alerts: [{ name: "Sub Resource Integrity Attribute Missing", riskcode: "2", desc: "d", solution: "s", instances: ev.map((evidence, i) => ({ uri: `https://a.example/p${i}`, evidence })), ...x }] }] })[0];
  const font = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo" />';
  assert.equal(z([font, font]).risk, "Info"); assert.match(z([font]).description, /do not add one/);
  assert.equal(z([font, '<script src="https://cdn.example/x.js">']).risk, "Medium"); assert.equal(z([]).risk, "Medium");
  assert.equal(z(['<script src="https://evil.example/?https://fonts.googleapis.com/">']).risk, "Medium");
});

test("code alerts: when the scanner lists only some of the pages, the alert is not dismissed", () => {
  const one = (systemic: boolean) => zapFindings({ site: [{ alerts: [{ name: "Source Code Disclosure - SQL", riskcode: "2", desc: "", solution: "", systemic, instances: ["/docs/a", "/docs/b"].map((p) => ({ uri: `https://a.example${p}`, evidence: "select" })) }] }] });
  assert.equal(dismissFalseAlarms(one(false)).findings.length, 0); assert.equal(dismissFalseAlarms(one(true)).findings.length, 1);
});

test("the PDF lists left-out findings in one table with their reason, safely escaped", () => {
  const rows = [{ bug: "BUG-0144", title: "No language: <b>/llms.txt</b>", status: "FALSE_POSITIVE", status_reason: "a file, not a web page" }, { bug: "BUG-0001", title: "x", status: "OPEN", status_reason: "" }];
  const h = dismissedHtml(rows.filter(isDismissed));
  assert.match(h, /BUG-0144.*Not a defect: a file, not a web page/s); assert.ok(!h.includes("BUG-0001") && !h.includes("<b>/llms")); assert.equal(dismissedHtml([]), "");
});

test("cache notes on public pages are left out; the optional isolation headers are information with honest advice", () => {
  const one = (name: string) => zapFindings({ site: [{ alerts: [{ name, riskcode: "1", desc: "d", solution: "s", instances: [{ uri: "https://a.example/" }] }] }] });
  for (const n of ["Re-examine Cache-control Directives", "Storable and Cacheable Content", "Storable but Non-Cacheable Content", "Non-Storable Content"]) assert.equal(dismissFalseAlarms(one(n)).findings.length, 0, n);
  for (const n of ["Embedder", "Opener", "Resource"]) { const f = one(`Cross-Origin-${n}-Policy Header Missing or Invalid`)[0]; assert.equal(f.risk, "Info"); assert.notEqual(f.solution, "s"); }
  assert.equal(one("Strict-Transport-Security Header Not Set")[0].risk, "Low"); assert.equal(dismissFalseAlarms(one("Cookie No HttpOnly Flag")).findings.length, 1);
});

test("plain http: a page served there is a finding; a redirect to https, a closed port or a test address is not", async () => {
  const web = (m: Record<string, [number, string?]>) => (async (u: string) => { const x = m[u]; if (!x) throw new Error("no answer"); return new Response(null, { status: x[0], headers: x[1] ? { location: x[1] } : {} }); }) as unknown as typeof fetch;
  const T = "https://a.example/";
  assert.equal((await plainHttpCheck(T, web({ "http://a.example/": [200] })))?.[0]?.risk, "Medium");
  assert.equal((await plainHttpCheck(T, web({ "http://a.example/": [301, "http://www.a.example/"], "http://www.a.example/": [200] })))?.length, 1);
  for (const m of [{ "http://a.example/": [301, "https://a.example/"] }, { "http://a.example/": [403] }] as Record<string, [number, string?]>[]) assert.deepEqual(await plainHttpCheck(T, web(m)), []);
  assert.equal(await plainHttpCheck(T, web({}), 1), undefined, "no answer is not a pass");
  assert.deepEqual(await plainHttpCheck(T, (async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as unknown as typeof fetch, 1), [], "http is closed: good");
  assert.deepEqual(await plainHttpCheck("https://a.example:8443/", web({})), []); assert.deepEqual(await plainHttpCheck("http://localhost:3000/", web({})), []);
});

test("Shopify's own sign-in step and cookies are left out with a reason; the shop's own secrets and cookies stay", () => {
  const net = (...urls: string[]) => urls.map((url) => ({ method: "GET", url, status: 200, type: "document" }) as never);
  const secrets = (...urls: string[]) => dismissFalseAlarms(trafficChecks("https://shop.example/", net(...urls), { tokenKeys: [] } as never));
  const shop = "https://shop.example/services/login_with_shop/buyer/callback?token=x";
  const only = secrets(shop);
  assert.equal(only.findings.length, 0); assert.match(only.dismissed[0].falsePositive!, /Sign in with Shop/);
  const both = secrets(shop, "https://shop.example/reset?token=y");
  assert.deepEqual(both.findings.map((f) => f.where), [["GET /reset?token=y"]], "the real one stays, alone");
  const cookie = (n: string) => ({ ...alert(`Cookie "${n}" without HttpOnly`, ["/"]), source: "Header check" });
  const c = dismissFalseAlarms(["_shopify_cmp", "localization", "_shopify_essential", "session"].map(cookie));
  assert.deepEqual(c.findings.map((f) => f.title), ['Cookie "_shopify_essential" without HttpOnly', 'Cookie "session" without HttpOnly']);
  assert.equal(dismissFalseAlarms([cookie("localization")]).findings.length, 1, "no sign of Shopify: kept");
});

test("a business tool's \"+ Add Bill\" is not an add-to-cart button; a shop's button is", () => {
  const l = (confidence: number, source: "model" | "human" | "verified" = "model") => ({ intent: "add_to_cart" as const, confidence, reason: "r", source });
  for (const name of ["+ Add Bill", "+ Add Item", "Add item", "New order"]) assert.equal(trusted(l(0.9), name).intent, "other", name);
  for (const name of ["Add", "ADD +", "Add Rice 1kg to cart", "Quick add", "Buy now"]) assert.equal(trusted(l(0.9), name).intent, "add_to_cart", name);
  assert.equal(trusted(l(0.1), "Quick add").intent, "other", "the model itself is not sure");
  assert.equal(trusted(l(0.9, "verified"), "+ Add Bill").intent, "other"); assert.equal(trusted(l(1, "human"), "+ Add Bill").intent, "add_to_cart", "a person's label wins");
});
