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
  assert.equal(moduleStatus(m("load"), { selected: true, ran: true, active: 0, unconfirmed: 0 }), "NOT_TESTED");
  assert.equal(moduleStatus(m("infrastructure"), { selected: true, ran: true, active: 0, unconfirmed: 0 }), "REQUIRES_ACCESS");
  assert.equal(moduleOf({ category: "http", check: "http_500", route: "/cart", request: { path: "/api/cart" } }), "api");
  assert.equal(moduleOf({ category: "http", check: "http_500", route: "/status", request: { path: "/status" } }), "functional");
  assert.equal(moduleOf({ category: "visual", check: "cross_browser" }), "crossBrowser");
});

// SEO rules are tested in tests/seo.test.ts.
