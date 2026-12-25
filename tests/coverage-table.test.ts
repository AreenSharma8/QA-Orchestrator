import assert from "node:assert/strict";
import { test } from "node:test";
import { coverageHeadline, coverageRows, coverageTableHtml } from "@qa/reports/coverage-table.ts";
import type { ModuleResult } from "@qa/data/registry.ts";

/**
 * The coverage table never presents reused results as tests run now, says why a selected module did not run, and
 * does not credit a module that did not run with defects it did not re-check.
 */
const tests = (o: Partial<NonNullable<ModuleResult["tests"]>>) => ({ planned: 0, executed: 0, passed: 0, failed: 0, skipped: 0, blocked: 0, timedOut: 0, inconclusive: 0, flaky: 0, carriedOver: 0, percent: 100, ...o });
const mod = (o: Partial<ModuleResult>): ModuleResult => ({ id: "functional", label: "Functional testing", support: "available", selected: true, ran: true, status: "WARNING", active: 0, unconfirmed: 0, detail: "", ...o } as ModuleResult);

test("run now, reused and not run are separate; idle modules say why", () => {
  const rows = coverageRows([
    mod({ tests: tests({ planned: 165, executed: 64, passed: 62, inconclusive: 2, skipped: 101, carriedOver: 101 }), unconfirmed: 1 }),
    mod({ id: "crossBrowser", label: "Cross-browser testing", ran: false, status: "NOT_TESTED", active: 4, unconfirmed: 6, detail: "the Quick scan profile does not include the cross-browser grid",
      tests: tests({ planned: 1, skipped: 1 }) }),
    mod({ id: "load", label: "Load & stress testing", selected: false, ran: false, status: "NOT_SELECTED", detail: "not selected for this run" }),
    mod({ id: "api", label: "API & backend testing", tests: tests({ planned: 10, executed: 8, passed: 8, skipped: 1, blocked: 1 }) }),
  ]);
  const [fn, cb, load, api] = rows;
  assert.deepEqual([fn.planned, fn.runNow, fn.reused, fn.notRun, fn.inconclusive], [165, 64, 101, 0, 2]);
  assert.deepEqual([api.runNow, api.notRun], [8, 2], "skipped (not reused) and blocked tests are not run");
  assert.equal(cb.confirmed, undefined, "a module that did not run is not credited with defects");
  assert.match(cb.note, /Quick scan profile.*10 defect\(s\) from earlier runs were not re-checked/);
  assert.equal(load.note, "not selected for this run");
  assert.equal(coverageHeadline(rows), "2 of 4 testing modules ran in this run; 1 selected but not run (Cross-browser testing); 1 not selected.");
  const html = coverageTableHtml(rows);
  assert.match(html, /<th>Run now<\/th><th>Reused<\/th><th>Not run<\/th>/);
  assert.match(html, /<td class="n">64<\/td><td class="n">101<\/td>/);
  assert.match(html, /<td>Yes<\/td><td><b>No<\/b><\/td>/, "a selected module that did not run is marked");
  assert.doesNotMatch(html, /100\s*%/, "no percentage that counts reused results as completed");
});
