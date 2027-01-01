import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseOf, tierOf } from "@qa/core/release.ts";
import { groupRun, triage } from "@qa/core/triage.ts";
import { candidatePaths, judgeBusinessOpen } from "@qa/runner/access-checks.ts";
import type { Defect } from "@qa/core/events.ts";

const row = (severity: string, category: string, check_id: string, status = "OPEN") => ({ severity, category, check_id, status, first_party: true, seenThisRun: true });
const HEADER = "header:content_security_policy_csp_header_not_set", ran = [{ id: "functional", ran: true }];
const D = (x: Partial<Defect>): Defect => ({ id: "D1", kind: "check_failed", title: "", detail: "", url: "https://site.test/", at: "2026-12-30T10:00:00Z", ...x });

test("launch decision: small things never hold a site up; real problems still do", () => {
  const small = [row("MEDIUM", "security", HEADER), row("LOW", "seo", "title_duplicate"), row("LOW", "accessibility", "color-contrast")];
  assert.equal(releaseOf([], ran).headline, "Ready to launch");
  const ready = releaseOf(small, ran);
  assert.equal(ready.verdict, "ready"); assert.equal(ready.later, 3); assert.match(ready.detail, /3 small improvements for later, which do not hold up/);
  const soon = releaseOf([...small, row("MEDIUM", "functional", "link_works")], ran);
  assert.equal(soon.verdict, "ready_fix_soon"); assert.equal(soon.headline, "OK to launch: fix 1 problem soon after");
  assert.equal(releaseOf([...small, row("HIGH", "http", "http_500")], ran).verdict, "not_ready");
  assert.equal(releaseOf([...small, row("HIGH", "http", "http_500", "NEEDS_VERIFICATION")], ran).verdict, "check_first");
  assert.equal(releaseOf([row("HIGH", "http", "http_500", "NOT_REPRODUCED"), row("HIGH", "http", "http_500", "RESOLVED"), row("HIGH", "http", "http_500", "FALSE_POSITIVE")], ran).verdict, "ready");
  assert.equal(releaseOf([], [{ id: "functional", ran: false }]).verdict, "not_enough_tested", "nothing found because nothing was tested is not a pass");
  const few = releaseOf(small, [{ id: "functional", ran: true, tests: { executed: 9, planned: 46, percent: 19.6 } }]);
  assert.equal(few.verdict, "not_enough_tested", "most tests skipped is not a pass"); assert.match(few.detail, /Only 9 of 46 functional tests ran/);
  const old = releaseOf([{ ...row("CRITICAL", "functional", "order"), seenThisRun: false }], ran);
  assert.equal(old.verdict, "not_ready"); assert.match(old.detail, /1 serious problem comes from an earlier run/);
  const locked = releaseOf(small, ran, { signInFailed: true });
  assert.equal(locked.verdict, "check_first", "a site whose sign-in the test could not pass is never cleared"); assert.match(locked.detail, /could not sign in/);
  assert.equal(releaseOf([row("HIGH", "http", "http_500")], ran, { signInFailed: true }).verdict, "not_ready");
  assert.equal(tierOf(row("MEDIUM", "security", "header:site_opens_over_plain_http_without_switching_to_https")), "soon");
  assert.equal(tierOf(row("HIGH", "security", HEADER)), "before", "the scanner's own High is never played down");
});

test("a page that opened but logged errors is not 'a page that does not open'", () => {
  const opens = (got: string, id = "D6") => triage(D({ id, title: `Test case TC-001 / opens: console errors: ${got}`.slice(0, 100), verification: "confirmed", origin: { playbook: "test_case", check: "page_opens", element: "/ opens" } as never, detail: `TC-001 / opens\nGot: console errors: ${got}\nVerification: Confirmed` }), { host: "site.test" });
  const beacon = opens("Access to XMLHttpRequest at 'https://site.test/cdn-cgi/rum?' from origin 'null' has been blocked by CORS policy");
  assert.equal(beacon.severity, "INFO"); assert.equal(beacon.firstParty, false);
  const both = opens("Failed to load resource: the server responded with a status of 500 () | TypeError: x is undefined");
  assert.equal(both.severity, "LOW"); assert.match(both.title, /TypeError/, "an echo never hides the error beside it");
  const real = triage(D({ title: "Test case TC-001 /a opens: it did not open", detail: "Got: it did not open", verification: "confirmed", origin: { playbook: "test_case", check: "page_opens", element: "/a opens" } as never }), { host: "site.test" });
  assert.equal(real.severity, "HIGH", "a page that really does not open still blocks");
  // The echo came back in a fresh browser: the server error behind it was reproduced, unless two calls could be meant.
  const err = (id: string, p: string) => triage(D({ id, kind: "http_5xx", title: `HTTP 500 from GET ${p}` }), { host: "site.test" }), echo = opens("Failed to load resource: the server responded with a status of 500 ()");
  const conf = (g: ReturnType<typeof groupRun>) => g.filter((x) => x.check === "http_500").map((x) => x.confidence);
  assert.deepEqual(conf(groupRun([err("D2", "/api/a"), echo])), ["confirmed"]);
  assert.deepEqual(conf(groupRun([err("D2", "/api/a"), err("D3", "/api/b"), echo])), ["observed", "observed"]);
  assert.equal(triage(D({ kind: "request_failed", title: "Request failed: POST https://site.test/cdn-cgi/rum" }), { host: "site.test" }).firstParty, false);
});

test("access: an open business tool is a question for a person; docs about accounts and a guest's cart are not findings", () => {
  const p = (path: string, body = "<h1>Records</h1>") => ({ path, status: 200, finalPath: path, body }), home = (t: string) => p("/", `<title>${t}</title>`), pages = ["/crm", "/inventory", "/billings"].map((x) => p(x));
  assert.match(judgeBusinessOpen(home("Ops - Owner Dashboard"), pages)!.title, /\/crm, \/inventory, \/billings/);
  assert.equal(judgeBusinessOpen(home("Best CRM and invoice software"), pages), undefined, "a product site that sells such a tool");
  assert.equal(judgeBusinessOpen(home("Owner Dashboard"), pages.map((x) => ({ ...x, finalPath: "/login" }))), undefined);
  assert.deepEqual(candidatePaths("https://site.test", ["/docs/accounts", "/cart", "/checkout", "/blog/orders", "/account", "/admin"]), ["/account", "/admin"]);
  const t = (check: string) => triage(D({ title: "x", verification: "confirmed", origin: { playbook: "access", check, element: "/account" } as never }), { host: "site.test" }).severity;
  assert.deepEqual(["signed_out_open", "other_account_visible", "session_after_logout"].map(t), ["MEDIUM", "CRITICAL", "HIGH"]);
});
