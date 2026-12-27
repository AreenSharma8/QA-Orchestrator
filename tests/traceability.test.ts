import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRequirements, related, trace, words } from "@qa/core/traceability.ts";

/**
 * Gap 6: requirements traceability. The matcher maps each requirement to the tests, defects and pages about it, and
 * flags requirements that no test covers. Matching is by shared significant words (no shared ids needed).
 */
test("parse: ids are kept when present, assigned when not, bullets stripped, duplicates made unique", () => {
  const rs = parseRequirements(["REQ-1: Users can reset their password", "- A guest can add an item to the cart", "FR-2) Checkout shows shipping in the total", "2.1 - Orders appear in the order history", "REQ-1: Password must be at least 8 characters"].join("\n"));
  assert.deepEqual(rs.map((r) => r.id), ["REQ-1", "REQ-2", "FR-2", "2.1", "REQ-1#2"]);
  assert.equal(rs[1].text, "A guest can add an item to the cart");
});

test("words: stopwords and short words dropped, crude singular so orders ~ order", () => {
  const w = words("Users can view their orders in the order history");
  assert.ok(w.has("order") && w.has("history") && w.has("view"));
  assert.ok(!w.has("the") && !w.has("can") && !w.has("in"));
});

test("related: two shared words, or one distinctive word, counts; one short word does not", () => {
  const rw = words("Checkout shows shipping in the total");
  assert.equal(related(rw, "TC-9 Checkout total includes shipping"), true); // many shared
  assert.equal(related(rw, "Shipping calculator"), true); // one distinctive word (shipping)
  assert.equal(related(rw, "Home page loads"), false);
});

test("trace: covered, covered-failing and not-covered are decided from the matched evidence", () => {
  const reqs = parseRequirements(["REQ-1: Users can reset their password by e-mail", "REQ-2: The checkout total includes shipping", "REQ-3: An administrator can export the sales report"].join("\n"));
  const ev = {
    tests: [{ id: "TC-1", name: "Password reset e-mail arrives and the link opens", passed: true }, { id: "TC-2", name: "Checkout total adds shipping", passed: false }],
    defects: [{ title: "Checkout total does not include shipping on /cart" }],
    pages: ["/reset-password", "/checkout", "/admin/reports"],
  };
  const r = trace(reqs, ev);
  const byId = Object.fromEntries(r.rows.map((x) => [x.id, x]));
  assert.equal(byId["REQ-1"].status, "covered", "a passing test covers the reset requirement");
  assert.equal(byId["REQ-2"].status, "covered_failing", "a failing test / defect marks it failing");
  assert.equal(byId["REQ-3"].status, "not_covered", "no test touches the export report requirement");
  assert.ok(byId["REQ-3"].pages.includes("/admin/reports"), "a related page is still shown as context");
  assert.equal(r.total, 3); assert.equal(r.covered, 1); assert.equal(r.failing, 1); assert.equal(r.notCovered, 1);
  assert.equal(r.percentCovered, 66.7);
});

test("trace: empty requirements give an undefined percent, not 100", () => {
  const r = trace([], { tests: [], defects: [], pages: [] });
  assert.equal(r.total, 0); assert.equal(r.percentCovered, undefined);
});
