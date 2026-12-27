import assert from "node:assert/strict";
import { test } from "node:test";
import { aiPhaseBudget } from "@qa/core/scan-profile.ts";

/** The AI phase never takes whatever the run has left: a budget per scan depth, and a cap per check. */
test("AI phase budget per scan depth, overridable", () => {
  assert.deepEqual(aiPhaseBudget("quick", {}), { phaseMs: 90_000, checkMs: 90_000 });
  assert.equal(aiPhaseBudget("standard", {}).phaseMs, 300_000);
  assert.equal(aiPhaseBudget("full", {}).phaseMs, 600_000);
  assert.deepEqual(aiPhaseBudget("quick", { QA_AI_PHASE_S: "60", QA_AI_CHECK_S: "30" }), { phaseMs: 60_000, checkMs: 30_000 });
  assert.equal(aiPhaseBudget("quick", { QA_AI_PHASE_S: "nonsense" }).phaseMs, 90_000);
});

test("explorer budget per scan depth, and the step limit", async () => {
  const { exploreBudgetMin, exploreStepMs } = await import("@qa/core/scan-profile.ts");
  assert.deepEqual(["quick", "standard", "full"].map((p) => exploreBudgetMin(p as "quick", {})), [5, 18, 35]);
  assert.equal(exploreBudgetMin("standard", { QA_EXPLORE_MAX_MIN: "10" }), 10);
  assert.equal(exploreBudgetMin("quick", {}, 1000), 5, "a large site does not make a Quick scan long");
  assert.equal(exploreStepMs({}), 90_000);
  assert.equal(exploreStepMs({ QA_EXPLORE_STEP_S: "30" }), 30_000);
});

test("a Quick scan waits briefly for the work after the functional pass and never scans twice", async () => {
  const { phaseLimits } = await import("@qa/core/scan-profile.ts"), q = phaseLimits("quick"), s = phaseLimits("standard");
  assert.equal(q.zapRetryMs, 0);
  assert.ok(q.zapWaitMs + q.seoMs + q.ideasMs <= 150_000);
  assert.deepEqual([q.trace, q.environments, q.askForHints, s.trace, s.environments, s.askForHints], [false, false, false, true, true, true]);
  assert.deepEqual([s.zapRetryMs, s.seoMs, s.ideasMs], [360_000, 180_000, 300_000], "Standard keeps its times");
});

test("a security scan that is not done in time is stopped and reported as not finished, never as clean", async () => {
  const { zapWithin } = await import("@qa/runner/websec.ts"); let stopped = 0;
  const late = await zapWithin(new Promise(() => {}), 20, () => { stopped++; });
  assert.deepEqual([late.ran, late.findings.length, stopped], [false, 0, 1]);
  assert.match(late.note, /did not finish.*not checked/);
  const done = await zapWithin(Promise.resolve({ ran: true, note: "ok", findings: [] }), 20, () => { stopped++; });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual([done.ran, stopped], [true, 1], "a finished scan is not stopped");
});
