import { test } from "node:test";
import assert from "node:assert/strict";
import { checksFor, DEFAULT_MODULES, MODULES, moduleOf, moduleStatus, selectedModules } from "@qa/core/modules.ts";

/**
 * Testing modules: the selection decides what runs; a module that did not run is never PASSED; old plans keep their
 * behaviour; SEO checks are objective and give the same result every time.
 */
test("modules: catalog, defaults, old plans unchanged, what a selection switches on", () => {
  assert.equal(MODULES.length, 12);
  assert.deepEqual(DEFAULT_MODULES, ["functional", "performance", "api", "visual", "accessibility", "seo", "crossBrowser"]);
  const legacy = selectedModules({});
  assert.ok(!legacy.has("seo") && legacy.has("functional") && legacy.has("accessibility"), "a plan without modules runs what it ran before");
  const onlyA11y = checksFor(selectedModules({ modules: ["accessibility"] }));
  assert.deepEqual([onlyA11y.a11y, onlyA11y.functional, onlyA11y.lighthouse, onlyA11y.grid, onlyA11y.seo, onlyA11y.walkThrough], [true, false, false, false, false, true]);
  const onlySec = checksFor(selectedModules({ modules: ["security"] }));
  assert.equal(onlySec.walkThrough, false, "security alone needs no walk-through");
  assert.deepEqual([...selectedModules({ modules: ["seo", "nonsense"] })], ["seo"], "unknown ids are ignored");
});

test("module status: never PASSED unless selected and run; access-bound modules say so", () => {
  const m = (id: string) => MODULES.find((x) => x.id === id)!;
  assert.equal(moduleStatus(m("accessibility"), { selected: true, ran: true, active: 0, unconfirmed: 0 }), "PASSED");
  assert.equal(moduleStatus(m("accessibility"), { selected: true, ran: false, active: 0, unconfirmed: 0 }), "NOT_TESTED");
  assert.equal(moduleStatus(m("accessibility"), { selected: false, ran: false, active: 2, unconfirmed: 0 }), "NOT_SELECTED");
  assert.equal(moduleStatus(m("accessibility"), { selected: true, ran: true, active: 2, unconfirmed: 0 }), "FAILED");
  assert.equal(moduleStatus(m("accessibility"), { selected: true, ran: true, active: 0, unconfirmed: 1 }), "WARNING");
  // Load, reliability, data and infrastructure run only behind an approval or the owner's connection: each says what it needs.
  for (const id of ["load", "reliability", "data", "infrastructure"]) { assert.equal(m(id).support, "partial"); assert.ok(m(id).needs, id); }
  assert.equal(moduleStatus(m("load"), { selected: true, ran: false, active: 0, unconfirmed: 0 }), "NOT_TESTED", "blocked without an approval: not run, never passed");
  assert.equal(moduleOf({ category: "http", check: "http_500", route: "/cart", request: { path: "/api/cart" } }), "api");
  assert.equal(moduleOf({ category: "http", check: "http_500", route: "/status", request: { path: "/status" } }), "functional");
  assert.equal(moduleOf({ category: "visual", check: "cross_browser" }), "crossBrowser");
});

// SEO rules are tested in tests/seo.test.ts.

test("before the run: which selected modules will not run under a scan profile, and why", async () => {
  const { moduleReadiness } = await import("@qa/core/modules.ts");
  const env = { gridEnabled: true, loadApproved: false, dataConnected: false, telemetryConnected: false };
  assert.deepEqual(moduleReadiness("crossBrowser", "quick", env), { runs: "no", reason: "a Quick scan does not include the cross-browser grid", fix: { profile: "standard" } });
  assert.equal(moduleReadiness("crossBrowser", "standard", env).runs, "yes");
  assert.match(moduleReadiness("crossBrowser", "full", { ...env, gridEnabled: false }).reason ?? "", /turned off in Settings/);
  assert.equal(moduleReadiness("functional", "quick", env).runs, "limited", "a Quick scan tries a few buttons and sends no form");
  assert.equal(moduleReadiness("functional", "standard", env).runs, "yes");
  assert.equal(moduleReadiness("performance", "quick", env).runs, "limited", "no Lighthouse in a Quick scan");
  assert.equal(moduleReadiness("load", "full", env).runs, "no", "never without an approval record");
  assert.equal(moduleReadiness("data", "standard", env).runs, "no");
  assert.equal(moduleReadiness("data", "standard", { ...env, dataConnected: true }).runs, "yes");
  assert.equal(moduleReadiness("infrastructure", "standard", { ...env, telemetryConnected: true }).runs, "yes");
  assert.equal(moduleReadiness("security", "quick", env).runs, "limited", "a Quick scan does not wait for a slow ZAP scan");
  assert.equal(moduleReadiness("security", "standard", env).runs, "yes");
  for (const id of ["api", "visual", "accessibility", "seo", "reliability"] as const) assert.equal(moduleReadiness(id, "quick", env).runs, "yes", id);
});
