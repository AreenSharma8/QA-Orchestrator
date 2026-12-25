import assert from "node:assert/strict";
import { test } from "node:test";
import { aiPhaseBudget } from "@qa/core/scan-profile.ts";

/** The AI phase never takes whatever the run has left: a budget per scan depth, and a cap per check. */
test("AI phase budget per scan depth, overridable", () => {
  assert.deepEqual(aiPhaseBudget("quick", {}), { phaseMs: 180_000, checkMs: 90_000 });
  assert.equal(aiPhaseBudget("standard", {}).phaseMs, 300_000);
  assert.equal(aiPhaseBudget("full", {}).phaseMs, 600_000);
  assert.deepEqual(aiPhaseBudget("quick", { QA_AI_PHASE_S: "60", QA_AI_CHECK_S: "30" }), { phaseMs: 60_000, checkMs: 30_000 });
  assert.equal(aiPhaseBudget("quick", { QA_AI_PHASE_S: "nonsense" }).phaseMs, 180_000);
});

test("explorer budget per scan depth, and the step limit", async () => {
  const { exploreBudgetMin, exploreStepMs } = await import("@qa/core/scan-profile.ts");
  assert.deepEqual(["quick", "standard", "full"].map((p) => exploreBudgetMin(p as "quick", {})), [12, 18, 35]);
  assert.equal(exploreBudgetMin("standard", { QA_EXPLORE_MAX_MIN: "10" }), 10);
  assert.equal(exploreStepMs({}), 90_000);
  assert.equal(exploreStepMs({ QA_EXPLORE_STEP_S: "30" }), 30_000);
});
