import { test } from "node:test";
import assert from "node:assert/strict";
import { areaOf, buildExploration } from "@qa/core/exploration.ts";

/**
 * Gap 11: exploratory testing notes. The run's record becomes a charter per area of the site and a timeline a reviewer
 * can follow. Pure, so the same run always yields the same notes.
 */
test("areaOf groups URLs into a tester's areas, not one per path", () => {
  assert.equal(areaOf("/"), "home");
  assert.equal(areaOf("/account/settings"), "account");
  assert.equal(areaOf("/admin/users"), "admin");
  assert.equal(areaOf("/checkout"), "checkout & orders");
  assert.equal(areaOf("/products/42"), "catalogue");
  assert.equal(areaOf("/login"), "sign-in & sign-up");
  assert.equal(areaOf("/search?q=x"), "search");
  assert.equal(areaOf("/contact"), "content & info");
});

test("buildExploration makes a charter per area, with mission, pages, findings and coverage", () => {
  const e = buildExploration({
    target: "https://shop.test/",
    pages: ["/", "/products/1", "/products/2", "/checkout", "/account"],
    modules: [{ id: "functional", label: "Functional testing", ran: true }, { id: "security", label: "Security testing", ran: false }],
    steps: [
      { text: "Open the site", status: "info", at: "t0" },
      { text: "Module 1 of 2 · Functional testing", status: "info", at: "t1" },
      { text: "Active forms · Form input shown back unescaped on /checkout", status: "fail", at: "t2" },
      { text: "Performance · Lighthouse on 3 pages", status: "info", at: "t3" },
    ],
    defects: [{ title: "Form input shown back unescaped on /checkout", page: "/checkout" }],
  });
  const areas = e.charters.map((c) => c.area);
  assert.ok(areas.includes("catalogue") && areas.includes("checkout & orders") && areas.includes("account") && areas.includes("home"));
  const cat = e.charters.find((c) => c.area === "catalogue")!;
  assert.equal(cat.coverage, "explored", "two product pages = explored");
  assert.ok(cat.mission.length > 10);
  const checkout = e.charters.find((c) => c.area === "checkout & orders")!;
  assert.equal(checkout.findings, 1, "the defect on /checkout is counted to its area");
  assert.ok(e.charters.every((c) => c.modules.includes("Functional testing") && !c.modules.includes("Security testing")), "only modules that ran are listed");
  // The timeline carries the finding as a notable observation and at least one milestone.
  assert.ok(e.timeline.some((t) => t.kind === "finding" && /unescaped/.test(t.note)));
  assert.ok(e.timeline.some((t) => t.kind === "milestone"));
  assert.match(e.summary, /area\(s\) explored/);
});

test("a page with one URL is 'partial'; an area reached by no page is not created", () => {
  const e = buildExploration({ target: "https://x.test/", pages: ["/about"], modules: [], steps: [], defects: [] });
  assert.equal(e.charters.length, 1);
  assert.equal(e.charters[0].coverage, "partial");
});
