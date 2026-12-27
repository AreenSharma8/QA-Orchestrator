import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPlanFrom, LoadPlanError } from "@qa/core/load-plan.ts";
import { assertLoadApproval } from "@qa/core/safety-policy.ts";
import { interactionSummary } from "@qa/core/latency-rules.ts";
import { triage } from "@qa/core/triage.ts";
import type { Defect } from "@qa/core/events.ts";

/** The load-test approval from the setup, and INP from the run's interactions. */
const ok = { mode: "stress", users: 20, rps: 10, durationSeconds: 120, stopErrorRatePct: 5, stopP95Ms: "2500", approver: "Priya, site owner", environment: "staging", paths: "/, /products?page=2", confirmed: true };

test("load approval: becomes a record the load engine accepts, for this site only, for 24 hours", () => {
  const now = Date.parse("2026-12-14T10:00:00Z");
  const { approval, profile } = loadPlanFrom(JSON.stringify(ok), "https://shop.test/start", "qa@shop.test", now);
  assert.equal(approval.targetOrigin, "https://shop.test");
  assert.match(approval.approvedBy, /Priya, site owner \(entered by qa@shop\.test\)/);
  assert.equal(approval.expiresAt, "2026-12-15T10:00:00.000Z");
  assert.deepEqual(profile, { mode: "stress", vus: 20, durationSeconds: 120, rps: 10, paths: ["/", "/products?page=2"] });
  assert.equal(approval.stopP95Ms, 2500);
  assertLoadApproval(approval, new URL("https://shop.test/"), { vus: profile.vus, rps: profile.rps, durationSeconds: profile.durationSeconds }, now + 1000);
  assert.throws(() => assertLoadApproval(approval, new URL("https://shop.test/"), { vus: 20, rps: 10, durationSeconds: 120 }, now + 25 * 3600_000), /expired/);
});

test("load approval: refusals say why", () => {
  const bad = (patch: object, re: RegExp) => assert.throws(() => loadPlanFrom(JSON.stringify({ ...ok, ...patch }), "https://shop.test/", "qa"), (e: Error) => e instanceof LoadPlanError && re.test(e.message));
  bad({ confirmed: false }, /approved this load test in writing/);
  bad({ approver: " " }, /name the person/);
  bad({ users: 500 }, /virtual users: between 1 and 200/);
  bad({ rps: 1000 }, /requests per second: between 1 and 100/);
  bad({ durationSeconds: 7200 }, /duration/);
  bad({ stopErrorRatePct: 80 }, /error-rate stop/);
  bad({ paths: "/, https://other.test/" }, /not on https:\/\/shop\.test/);
  bad({ mode: "ddos" }, /mode/);
  assert.deepEqual(loadPlanFrom(JSON.stringify({ ...ok, paths: "", stopP95Ms: "" }), "https://shop.test/", "qa").profile.paths, ["/"]);
});

test("INP: the slowest interaction per page (events of one interaction merged), p98 from 50 on", () => {
  const ev = (path: string, id: number, durationMs: number, target = "") => ({ path, id, durationMs, target });
  const s = interactionSummary([ev("/", 1, 40, "Menu"), ev("/", 1, 120), ev("/", 2, 610, "Add to cart"), ev("/about", 3, 90, "Next"), ev("/x", 0, 999)]);
  const home = s.find((p) => p.path === "/")!;
  assert.deepEqual([home.interactions, home.inpMs, home.rating, home.slowest.target], [2, 610, "poor", "Add to cart"]);
  assert.equal(s.find((p) => p.path === "/about")!.rating, "good");
  assert.ok(!s.some((p) => p.path === "/x"), "entries without an interaction id are not interactions");
  const many = interactionSummary(Array.from({ length: 100 }, (_, i) => ev("/list", i + 1, i === 99 ? 5000 : 100 + i)));
  assert.ok(many[0].inpMs < 5000, "from 50 interactions on, one outlier is not the INP");
});

test("a slow click is one LOW performance finding per page, titled as such", () => {
  const d = { id: "D1", kind: "check_failed", title: "Slow response to a click: /cart", url: "https://shop.test/cart", at: "", detail: "Interaction to Next Paint 700 ms", origin: { playbook: "latency", check: "interaction", element: "/cart" } } as Defect;
  const t = triage(d, { host: "shop.test" } as never);
  assert.deepEqual([t.category, t.check, t.severity, t.title], ["performance", "latency_interaction", "LOW", "Slow response to a click: /cart"]);
});
