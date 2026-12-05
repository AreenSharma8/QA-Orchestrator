import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium, firefox, webkit } from "playwright";
import type { QaConfig, RunnerResult } from "@qa/core/types.ts";

/**
 * Phase 6: the cross-browser visual grid on a small site with seeded problems (overflow on phones, a broken image,
 * clipped text, overlapping buttons, an error only in Firefox), then baselines: approve, identical re-run, a real
 * change, and an allowlisted difference. Needs Chromium, Firefox and WebKit (npx playwright install firefox webkit).
 */
const installed = await Promise.all([chromium, firefox, webkit].map((b) => b.launch().then((x) => x.close().then(() => true), () => false)));
const skip = installed.every(Boolean) ? false : "Firefox and WebKit are not installed (npx playwright install firefox webkit)";

let server: http.Server, base = "", repo = "", runs = "", heading = "Welcome";
const pages: Record<string, () => string> = {
  "/": () => `<h1 style="font:bold 32px Arial">${heading}</h1><p id="t">Time: <span>${"<script>document.write(new Date().toISOString())</script>"}</span></p><p>Random: <script>document.write(Math.random().toFixed(6))</script></p><div style="width:200px;height:80px;background:#2563eb;animation:spin 1s infinite"></div><style>@keyframes spin{to{transform:rotate(360deg)}}</style>`,
  "/wide": () => `<h1>Wide</h1><div style="width:600px;height:40px;background:#ccc">a fixed 600px box</div>`,
  "/broken": () => `<h1>Broken</h1><img src="/missing.png" width="80" height="80" alt="x"><div style="width:60px;overflow:hidden;white-space:nowrap">This text is much too long for its box</div>
    <div style="position:relative;height:60px"><button style="position:absolute;left:0;top:0;width:120px">Save</button><button style="position:absolute;left:10px;top:5px;width:120px">Cancel</button></div>`,
  "/ua": () => `<h1>Browser check</h1><script>if (navigator.userAgent.includes("Firefox")) { throw new Error("only in firefox"); }</script>`,
};
before(async () => {
  server = http.createServer((q, s) => { const p = pages[q.url ?? ""]; if (!p) { s.writeHead(404); s.end(); return; } s.writeHead(200, { "content-type": "text/html" }); s.end(`<!doctype html><html><body style="margin:8px;font:16px Arial">${p()}</body></html>`); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "qa-visual-repo-")); runs = fs.mkdtempSync(path.join(os.tmpdir(), "qa-visual-runs-"));
});
after(() => { server?.close(); for (const d of [repo, runs]) if (d) fs.rmSync(d, { recursive: true, force: true }); });

async function grid(visual: QaConfig["visual"], name: string): Promise<{ res: RunnerResult; dir: string }> {
  const { runVisualGrid } = await import("@qa/runner/runners/visual.ts");
  const dir = path.join(runs, name); fs.mkdirSync(dir, { recursive: true });
  const cfg = { name: "fixture", baseUrl: base, routes: Object.keys(pages), workflows: [], api: [], visual } as QaConfig;
  return { res: await runVisualGrid(cfg, { runDir: dir, repoDir: repo, scope: { allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" }, baseUrl: base }), dir };
}
const names = (r: RunnerResult) => r.findings.map((f) => f.test_name).sort();

test("grid: every route x browser x width is captured and checked; layout problems and browser-specific errors are found", { skip, timeout: 600_000 }, async () => {
  const { res, dir } = await grid({ viewports: ["desktop", "phone"] }, "run1");
  assert.equal(res.checks.length, 4 * 3 * 2, "4 routes x 3 browsers x 2 widths");
  assert.match(res.tool_version, /chromium .* firefox .* webkit/);
  const n = names(res);
  for (const b of ["chromium", "firefox", "webkit"]) {
    assert.ok(n.includes(`visual:overflow:/wide:${b}:phone`), `overflow on phones in ${b}`);
    assert.ok(!n.includes(`visual:overflow:/wide:${b}:desktop`), "no overflow on desktop");
    assert.ok(n.includes(`visual:broken-image:/broken:${b}:desktop`), `broken image in ${b}`);
    assert.ok(n.includes(`visual:clipped:/broken:${b}:desktop`), `clipped text in ${b}`);
    assert.ok(n.includes(`visual:overlap:/broken:${b}:desktop`), `overlapping buttons in ${b}`);
  }
  assert.ok(n.includes("visual:console:/ua:firefox:desktop"), "the Firefox-only error is reported for Firefox");
  assert.ok(!n.some((x) => /visual:console:\/ua:(chromium|webkit)/.test(x)), "and not for the others");
  assert.ok(!n.some((x) => x.startsWith("visual:pixel:")), "no pixel findings without baselines");
  assert.ok(res.limitations.some((l) => /24 screenshot\(s\) have no baseline yet/.test(l)));
  assert.ok(fs.existsSync(path.join(dir, "evidence", "visual", "index.html")));
  assert.ok(fs.existsSync(path.join(dir, "evidence", "visual", "current", "firefox-" + (process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"), "phone", "wide.png")));
  for (const f of res.findings) assert.ok(f.evidence_refs.every((e) => fs.existsSync(path.join(dir, e))), `${f.test_name} evidence exists`);
});

test("baselines: approve, an identical re-run is unchanged (stable clock, random and animations), a real change is caught, the allowlist accepts it", { skip, timeout: 600_000 }, async () => {
  const visual = { routes: ["/"], viewports: ["desktop" as const] };
  const first = await grid(visual, "base1");
  execFileSync(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "visual", "approve", "--repo", repo, "--run", first.dir], { encoding: "utf8" });
  assert.equal(fs.readdirSync(path.join(repo, "visual-baselines")).length, 3, "one baseline folder per browser");
  const same = await grid(visual, "same");
  assert.ok(!names(same.res).some((x) => x.startsWith("visual:pixel:")), `an identical page is unchanged: ${names(same.res)}`);
  assert.ok(same.res.checks.every((c) => c.status === "passed"));
  heading = "Welcome back, a longer heading that changes the page";
  try {
    const changed = await grid(visual, "changed");
    const px = changed.res.findings.filter((f) => f.test_name.startsWith("visual:pixel:/:"));
    assert.equal(px.length, 3, "the change is caught in all three browsers");
    assert.ok(px.every((f) => f.evidence_refs.length === 2), "current capture and diff image as evidence");
    fs.writeFileSync(path.join(repo, "visual-allowlist.json"), JSON.stringify([{ route: "/", browser: "webkit", check: "pixel", reason: "new heading, approved for WebKit" }]));
    const allowed = await grid(visual, "allowed");
    const px2 = names(allowed.res).filter((x) => x.startsWith("visual:pixel:"));
    assert.deepEqual(px2.map((x) => x.split(":")[3]).sort(), ["chromium", "firefox"], "WebKit's difference is accepted");
    assert.ok(allowed.res.limitations.some((l) => /1 known difference\(s\) accepted/.test(l)));
  } finally { heading = "Welcome"; fs.rmSync(path.join(repo, "visual-allowlist.json"), { force: true }); }
});
