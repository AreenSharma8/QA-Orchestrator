import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyFinding } from "@qa/runner/explore/verify.ts";

/** Each entry: what a re-run shows (true: the problem again; "stuck": it could not be run). */
async function verify(results: (boolean | "stuck")[], o: { oracle?: "objective" | "subjective"; time?: boolean } = {}) {
  let tries = 0, open = 0;
  const v = await verifyFinding({ kind: "fail", check: "c", playbook: "survey", oracle: o.oracle ?? "objective", recheck: { kind: "case", case: { id: "TC-001" } } } as never, {
    openContext: async () => { open++; return { page: {} as never, close: async () => { open--; } }; },
    rerunCase: async () => { const r = results[tries++]; if (r === undefined) throw new Error("one try too many"); if (r === "stuck") throw new Error("browser closed"); return { failed: r, detail: r ? "HTTP 500" : "opened" }; },
    ...(o.time === false ? { timeLeft: () => false } : {}),
  });
  assert.equal(open, 0, "every browser is closed");
  return { ...v, tries };
}

test("third try: only when the re-run disagrees with the first sighting; 2 of 3 is a bug", async () => {
  const same = await verify([true]);
  assert.deepEqual([same.label, same.tries], ["confirmed", 1], "failed again: no third try");
  const flaky = await verify([false, true]);
  assert.deepEqual([flaky.label, flaky.tries, flaky.reproduced], ["confirmed", 2, true]); assert.match(flaky.note, /2 of 3 tries/);
  const gone = await verify([false, false]);
  assert.deepEqual([gone.label, gone.tries, gone.reproduced], ["not_reproduced", 2, false]); assert.match(gone.note, /third try worked too/);
});

test("third try: a judgment stays a judgment; no time or a stuck browser never turns a working try into a bug", async () => {
  assert.equal((await verify([false, true], { oracle: "subjective" })).label, "suspected");
  const late = await verify([false], { time: false });
  assert.deepEqual([late.label, late.tries], ["not_reproduced", 1]); assert.match(late.note, /no time was left/);
  assert.equal((await verify([false, "stuck"])).label, "not_reproduced");
  const stuck = await verify(["stuck"]);
  assert.deepEqual([stuck.label, stuck.tries], ["unverified", 1]);
});
