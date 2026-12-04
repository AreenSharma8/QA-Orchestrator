import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { structureHash, pathPattern, classifyForm } from "@qa/core/catalog/inventory.ts";
import { generateCatalog, catalogHash } from "@qa/core/catalog/generate.ts";
import { approve, diffCatalogs, loadApproved, propose } from "@qa/pipeline/catalog/store.ts";
import { catalogToConfig, deterministicScore, evaluateCatalog } from "@qa/core/catalog/outcomes.ts";
import { isIrreversible } from "@qa/runner/discovery/discover.ts";
import type { FieldInfo, Inventory, PageInfo } from "@qa/core/catalog/types.ts";
import type { ExecutedCheck, Finding } from "@qa/core/types.ts";

const fld = (p: Partial<FieldInfo>): FieldInfo => ({ tag: "input", type: "text", name: "", id: "", placeholder: "", label: "", required: false, selector: `input[placeholder="${p.placeholder}"]`, ...p });
const page = (p: Partial<PageInfo>): PageInfo => ({ state: "logged-out", path: "/", pattern: "/", landedPath: p.path ?? "/", status: 200, title: "Shop", h1: "", purpose: "Home page", requiresAuth: false, forms: [], buttons: [], links: [], navLinks: [], selects: [], checkboxes: [], productLinks: [], dynamic: { detected: false, notes: [] }, apiCalls: [], linkedFrom: [], depth: 0, evidence: { screenshot: "a.png", dom: "a.json" }, ...p });
const loginForm = { kind: "login" as const, selector: "form", fields: [fld({ type: "email", placeholder: "Email" }), fld({ type: "password", placeholder: "Password" })], submit: { text: "Sign In", selector: 'button:text-is("Sign In")' } };
function inv(extra: Partial<Inventory> = {}): Inventory {
  const pages = [page({ path: "/login", pattern: "/login", forms: [loginForm], apiCalls: [{ method: "GET", url: "https://api.example.com/api/product/list", status: 200, ms: 12000, success: false, jsonKeys: ["success"] }] }), page({ path: "/cart", pattern: "/cart", landedPath: "/login", requiresAuth: true })];
  const base: Inventory = { site: "shop", baseUrl: "https://shop.example.com", discoveredAt: "2026-01-01T00:00:00.000Z", tool: "discovery-1", limits: { maxPages: 50, maxDepth: 4 }, allowHosts: ["api.example.com"], pages, auth: { loginPath: "/login", login: loginForm, loginApi: "/api/user/login" }, blockedHosts: [], states: [], ignored: [], questions: [], structureHash: "", evidenceDir: "x", ...extra };
  base.structureHash = structureHash(base);
  return base;
}
const gen = (i: Inventory, createdAt = "2026-01-01T00:00:00Z") => generateCatalog(i, { version: 1, createdAt, inventoryFile: "inventory-1.json" });

test("structure hash ignores timestamps, evidence files, timings and order; changes when a form changes", () => {
  const a = inv(), b = inv({ discoveredAt: "2027-05-05T00:00:00Z" });
  b.pages = [...b.pages].reverse(); b.pages[1] = { ...b.pages[1], evidence: { screenshot: "zzz.png", dom: "zzz.json" }, apiCalls: [{ method: "GET", url: "https://api.example.com/x", status: 200, ms: 1 }] };
  assert.equal(structureHash(a), structureHash(b));
  const c = inv(); c.pages[0] = { ...c.pages[0], forms: [{ ...loginForm, fields: [...loginForm.fields, fld({ placeholder: "Name" })] }] };
  assert.notEqual(structureHash(a), structureHash(c));
  assert.equal(pathPattern("/product/6658a1b2c3d4e5f6a7b8c9d0"), "/product/:id");
  assert.equal(classifyForm(loginForm.fields), "login");
});

test("catalog generation is deterministic: same inventory -> identical cases and hash", () => {
  const x = gen(inv(), "2026-01-01T00:00:00Z"), y = gen(inv(), "2030-12-31T00:00:00Z");
  assert.equal(x.catalogHash, y.catalogHash);
  assert.deepEqual(x.cases, y.cases);
  assert.equal(catalogHash(x), x.catalogHash);
});

test("catalog is specific to what was discovered", () => {
  const c = gen(inv());
  const ids = c.cases.map((x) => x.id);
  for (const id of ["P-login-LOAD", "AUTH-cart-REDIRECT", "F-LOGIN-EMPTY", "F-LOGIN-BADEMAIL", "F-LOGIN-L01", "F-LOGIN-L02", "F-LOGIN-L03", "F-LOGIN-L04", "API-api-product-list-STATUS", "SEC-HDR-CONTENT-SECURITY-POLICY"]) assert.ok(ids.includes(id), id);
  assert.ok(!ids.some((x) => x.startsWith("F-SIGNUP")), "no sign-up form was discovered, so no sign-up cases");
  assert.ok(!ids.some((x) => x.startsWith("SHOP-")), "no shop was discovered, so no shop cases");
  const noLogin = gen(inv({ auth: {} }));
  assert.ok(!noLogin.cases.some((x) => x.id.startsWith("F-LOGIN")));
});

test("public mode leaves credentialed flows out of the run config", () => {
  const c = gen(inv());
  const pub = catalogToConfig(c, { name: "s" }, "public"), all = catalogToConfig(c, { name: "s" }, "all");
  assert.ok(pub.workflows.every((w) => !w.name.startsWith("F-LOGIN-L")));
  assert.ok(all.workflows.some((w) => w.name === "F-LOGIN-L01"));
  assert.equal(all.retries, 1);
});

const chk = (test_name: string, status: ExecutedCheck["status"], detail?: string): ExecutedCheck => ({ test_name, category: "functionality", tool: "t", status, detail });
test("case outcomes: failed, flaky, inconclusive, passed, blocked and skipped are told apart", () => {
  const c = gen(inv());
  const ex: ExecutedCheck[] = [
    chk("route-load:/login", "passed"), chk("console-clean:/login", "failed"), chk("network-clean:/login", "flaky", "attempt 1: failed; attempt 2: passed"), chk("perf-load:/login", "error"),
    chk("workflow:F-LOGIN-EMPTY", "failed"),                     // flow ran but stopped before reaching its case check -> blocked
    chk("security-header:content-security-policy", "passed"),     // security ran, but no cookie checks -> SEC-COOKIES skipped
  ];
  const o = new Map(evaluateCatalog(c, ex, [] as Finding[]).map((x) => [x.id, x.status]));
  assert.equal(o.get("P-login-LOAD"), "passed");
  assert.equal(o.get("P-login-CONSOLE"), "failed");
  assert.equal(o.get("P-login-NETWORK"), "flaky");
  assert.equal(o.get("P-login-SPEED"), "inconclusive");
  assert.equal(o.get("F-LOGIN-EMPTY"), "blocked");
  assert.equal(o.get("F-LOGIN-L01"), "skipped");
  assert.equal(o.get("SEC-COOKIES"), "skipped");
});

test("deterministic score: depends only on case outcomes, not their order; excluded statuses never move it", () => {
  const c = gen(inv());
  const outs = c.cases.map((x, i) => ({ id: x.id, status: (i % 3 === 0 ? "failed" : "passed") as "failed" | "passed", actual: "", evidence: [] }));
  const a = deterministicScore(c, outs), b = deterministicScore(c, [...outs].reverse());
  assert.equal(a.overall, b.overall); assert.equal(a.inputsHash, b.inputsHash); assert.deepEqual(a.categories, b.categories);
  for (let i = 0; i < 5; i++) assert.equal(deterministicScore(c, outs).overall, a.overall);
  // turning a passed case into blocked/skipped/flaky changes coverage, but the evaluated cases decide the score
  const allPass = c.cases.map((x) => ({ id: x.id, status: "passed" as const, actual: "", evidence: [] }));
  const withBlocked = allPass.map((x, i) => (i === 0 ? { ...x, status: "blocked" as const } : x));
  assert.equal(deterministicScore(c, allPass).overall, 100);
  assert.equal(deterministicScore(c, withBlocked).overall, 100);
  assert.ok(deterministicScore(c, withBlocked).coverage.pct < 100);
  // a real result change does move the score
  const oneFail = allPass.map((x) => (x.id === "F-LOGIN-L01" ? { ...x, status: "failed" as const } : x));
  assert.ok(deterministicScore(c, oneFail).overall! < 100);
});

test("catalog store: approve, reuse an unchanged catalog, propose a diff when the site changes, detect tampering", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-cat-"));
  const c1 = gen(inv());
  assert.equal(propose(dir, c1).status, "proposed");
  const v1 = approve(dir, "tester"); assert.equal(v1.version, 1); assert.equal(v1.status, "approved");
  assert.equal(propose(dir, gen(inv(), "2031-01-01T00:00:00Z")).status, "unchanged");     // same site -> baseline reused
  const changed = inv(); changed.pages.push(page({ path: "/orders", pattern: "/orders", landedPath: "/login", requiresAuth: true })); changed.structureHash = structureHash(changed);
  const r = propose(dir, gen(changed));
  assert.equal(r.status, "proposed"); assert.deepEqual(r.diff!.added.map((x) => x.id), ["AUTH-orders-REDIRECT"]);
  assert.equal(loadApproved(dir)!.version, 1);                                              // baseline untouched until approved
  const f = path.join(dir, "catalog", "catalog.v1.json"); const t = JSON.parse(fs.readFileSync(f, "utf8")); t.cases[0].expected = "edited"; fs.writeFileSync(f, JSON.stringify(t));
  assert.throws(() => loadApproved(dir), /modified after approval/);
  assert.deepEqual(diffCatalogs(c1, c1), { added: [], removed: [], changed: [], configChanged: [] });
});

test("safety: irreversible buttons are recognised", () => {
  for (const t of ["PLACE ORDER", "Pay now", "Buy Now", "Confirm order", "Delete account"]) assert.ok(isIrreversible(t), t);
  for (const t of ["ADD TO CART", "PROCEED TO CHECKOUT", "Sign In", "Razorpay", "Payment method", "Remove"]) assert.ok(!isIrreversible(t), t);
});

test("redirecting pages are not treated as the login page", () => {
  const i = inv(); i.pages.unshift(page({ path: "/", pattern: "/", landedPath: "/login", requiresAuth: true, forms: [loginForm] })); i.structureHash = structureHash(i);
  const c = gen(i);
  const empty = c.config.workflows.find((w) => w.name === "F-LOGIN-EMPTY")!;
  assert.deepEqual(empty.steps[0], { action: "goto", url: "/login" });
  assert.ok(c.cases.some((x) => x.id === "AUTH-home-REDIRECT"));
});

test("navigation cases come from the discovered nav links only", () => {
  const i = inv();
  i.pages.push(page({ path: "/", pattern: "/", navLinks: [{ text: "Shop", selector: 'a:text-is("Shop")', href: "/shop" }, { text: "Cart", selector: 'a:text-is("Cart")', href: "/cart" }] }), page({ path: "/shop", pattern: "/shop", depth: 1 }));
  i.structureHash = structureHash(i);
  const c = gen(i);
  assert.ok(c.cases.some((x) => x.id === "NAV-OUT-shop"), "link to a public page -> nav case");
  assert.ok(!c.cases.some((x) => x.id === "NAV-OUT-cart"), "link to a login-protected page is covered by the redirect case instead");
  const w = c.config.workflows.find((x) => x.name === "NAV-OUT-shop")!;
  assert.deepEqual(w.steps.map((s) => s.action), ["goto", "click", "wait", "expectUrlContains"]);
});

test("case versions: unchanged cases keep their version, changed ones are bumped, new ones start at 1", () => {
  const v1 = { ...gen(inv()), version: 1, status: "approved" as const };
  const same = generateCatalog(inv(), { version: 2, createdAt: "x", inventoryFile: "i", prev: v1 });
  assert.equal(same.catalogHash, v1.catalogHash, "identical inventory -> identical catalog");
  const bumped = { ...v1, cases: v1.cases.map((c) => (c.id === "F-LOGIN-EMPTY" ? { ...c, version: 3 } : c)) };
  const ch = inv(); ch.auth = { ...ch.auth, emptyLogin: { posts: [], validation: { invalid: ["Please fill out this field."], alerts: [] }, landedPath: "/login" } };
  const next = generateCatalog(ch, { version: 2, createdAt: "x", inventoryFile: "i", prev: bumped });
  assert.equal(next.cases.find((c) => c.id === "F-LOGIN-EMPTY")!.version, 4, "expected text changed -> version 3 + 1");
  assert.equal(next.cases.find((c) => c.id === "P-login-LOAD")!.version, 1, "untouched case keeps its version");
});
