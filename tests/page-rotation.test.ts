import { test } from "node:test";
import assert from "node:assert/strict";
import { markChecked, pickPages, rotationNote, type PageLedger } from "@qa/core/page-rotation.ts";
import { exploreBudgetMin, SCAN_PROFILES } from "@qa/core/scan-profile.ts";

// Every page over a few runs: changed pages first, then never checked, then the oldest; a changed page is always checked.
test("page rotation: changed first, then never checked, then oldest; every page covered over runs", () => {
  const all = ["/", "/a", "/b", "/c", "/d", "/e"];
  let ledger: PageLedger = {};
  const seen = new Set<string>();
  for (let run = 0; run < 3; run++) {
    const r = pickPages(all, new Set(), ledger, "grid", 2);
    assert.equal(r.pick.length, 2);
    for (const p of r.pick) { assert.ok(!seen.has(p), `${p} not checked twice before every page was checked once`); seen.add(p); }
    ledger = markChecked(ledger, r.pick, "grid", new Date(2026, 0, run + 1).toISOString());
  }
  assert.equal(seen.size, all.length, "three runs of two pages cover all six");
  // a changed page jumps the queue even though it was checked recently
  const r = pickPages(all, new Set(["/e"]), ledger, "grid", 2);
  assert.equal(r.pick[0], "/e");
  assert.ok(["/", "/a"].includes(r.pick[1]), "then the one checked longest ago");
  assert.match(rotationNote(r, "the grid"), /the grid on 2 of 6 page\(s\) this run \(1 changed or new/);
  // the kinds are independent
  assert.equal(pickPages(all, new Set(), ledger, "lighthouse", 6).never, 0);
  assert.equal(pickPages(all, new Set(), ledger, "lighthouse", 1).never, 5);
});

test("every page: profiles cover the whole site map; the explorer budget grows with the site", () => {
  for (const p of Object.values(SCAN_PROFILES)) assert.ok(p.maxPages >= 1000, `${p.name} covers every page`);
  assert.equal(exploreBudgetMin("standard", {}, 0), 18);
  assert.equal(exploreBudgetMin("standard", {}, 111), 18 + 3);
  assert.equal(exploreBudgetMin("standard", {}, 5000), 38, "at most 20 minutes more");
  assert.equal(exploreBudgetMin("standard", { QA_EXPLORE_MAX_MIN: "9" }, 500), 9);
});
