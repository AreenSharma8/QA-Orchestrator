import assert from "node:assert/strict";
import { test } from "node:test";
import { uniqueFailures } from "@qa/core/coverage.ts";

/** One problem seen on many pages is one problem: repeats ("also on", "the same issue as") are counted with it. */
test("failures are counted once per problem", () => {
  const r = [
    { name: "TC-015 color-contrast (serious) on /docs", result: "fail", details: ["10 element(s)"] },
    { name: "TC-015 color-contrast also on /memory", result: "fail", details: ["10 element(s)", "the same issue as TC-015"] },
    { name: "TC-015 color-contrast also on /compare", result: "fail", details: ["the same issue as TC-015"] },
    { name: "TC-020 label-content-name-mismatch on /", result: "fail", details: [] },
    { name: "TC-031 /pricing opens", result: "pass" },
    { name: "TC-040 /blog opens", result: "skipped" },
  ];
  assert.deepEqual(uniqueFailures(r), { failed: 4, problems: 2, repeats: 2 });
  assert.deepEqual(uniqueFailures([]), { failed: 0, problems: 0, repeats: 0 });
});
