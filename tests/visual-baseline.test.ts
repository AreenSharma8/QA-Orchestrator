import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { approvalPrompt, approveRun, baselineRoot, compareWithBaselines } from "@qa/runner/visual-baseline.ts";
import { buildResults } from "../packages/data/src/results.ts";

/** Visual baselines of web runs: new → approve → same; a changed page is reported with a diff, for review. */
const png = (file: string, w: number, h: number, paint?: (x: number, y: number) => boolean) => {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, on = paint?.(x, y); p.data[i] = on ? 0 : 255; p.data[i + 1] = on ? 0 : 255; p.data[i + 2] = 255; p.data[i + 3] = 255; }
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, PNG.sync.write(p));
};

test("baselines: the first run has none; approved captures become the baseline; a change is found and drawn", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "qa-vb-")), runs = path.join(repo, "runs-web");
  const run1 = path.join(runs, "ts_1"), run2 = path.join(runs, "ts_2"), host = "shop.test";
  const cap = (run: string, route: string, paint?: (x: number, y: number) => boolean) => { const rel = `grid/chromium-desktop/${route.replace(/\W+/g, "_") || "home"}.png`; png(path.join(run, rel), 100, 80, paint); return { cell: "chromium-desktop", route, current: rel }; };
  const first = compareWithBaselines(run1, host, [cap(run1, "/"), cap(run1, "/about")]);
  assert.deepEqual(first.map((r) => r.status), ["new", "new"]);
  assert.equal(approveRun(run1, host), 2);
  assert.ok(fs.existsSync(path.join(baselineRoot(run1, host), "chromium-desktop", "home.png")));
  assert.equal(baselineRoot(run1, host), path.join(repo, "visual-baselines-web", host), "outside the run folders");
  const second = compareWithBaselines(run2, host, [cap(run2, "/"), cap(run2, "/about", (x, y) => x < 30 && y < 30)]);
  assert.equal(second[0].status, "same"); assert.equal(second[1].status, "changed"); assert.ok(second[1].ratio! > 0.1);
  assert.ok(fs.existsSync(path.join(run2, second[1].diff!)), "a diff image for the reviewer");
  const t = buildResults(run2, "ts_2", host, ["visual"]).tests.filter((x) => x.ruleId === "visual:baseline");
  assert.deepEqual(t.map((x) => x.status).sort(), ["FAILED", "PASSED"]); assert.equal(t.find((x) => x.status === "FAILED")!.advisory, true, "a change is for review, not a defect");
  fs.rmSync(repo, { recursive: true, force: true });
});

test("after a run the tester is asked to approve what waits for them, and not once everything is approved", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-ask-"));
  const put = (...status: string[]) => fs.writeFileSync(path.join(dir, "visual-baseline.json"), JSON.stringify({ results: status.map((s) => ({ status: s })) }));
  assert.equal(approvalPrompt(dir), undefined, "a run without captures asks nothing");
  put("new", "new"); assert.match(approvalPrompt(dir)!, /^2 screenshots have no approved look yet\. Review them/);
  put("same", "changed", "size-changed", "new"); assert.match(approvalPrompt(dir)!, /^1 screenshot has no approved look yet and 2 look different from the approved one\./);
  put("changed"); assert.match(approvalPrompt(dir)!, /^1 looks different from the approved one\./);
  put("same"); assert.equal(approvalPrompt(dir), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
