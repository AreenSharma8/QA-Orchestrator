import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GridCell } from "@qa/core/events.ts";
import { chromium, firefox, webkit } from "playwright";
import { DockerRunner } from "@qa/runner/isolation/docker.ts";

// The grid needs all three engines; the Docker tier also needs the runner image. Without them the tests say why and
// skip (CI installs Chromium only and builds no image), like the visual grid tests.
const engines = await Promise.all([chromium, firefox, webkit].map((b) => b.launch().then((x) => x.close().then(() => true), () => false)));
const noEngines = engines.every(Boolean) ? false : "Firefox and WebKit are not installed (npx playwright install firefox webkit)";
const dockerTier = await new DockerRunner().available().catch((e: Error) => ({ ok: false, reason: e.message }));
const noDocker = noEngines || (dockerTier.ok ? false : `Docker tier not available: ${dockerTier.reason}`);

/**
 * The cross-browser grid of a web run: every browser x screen size at the same time, each in its own sandbox, issues
 * attributed to the cell that saw them and compared across cells. Docker part needs Docker and the runner image
 * (npm run build:runner); the local-process tier always runs.
 */
let server: http.Server, base = "";
before(async () => {
  server = http.createServer((q, s) => {
    const page = (body: string) => { s.writeHead(200, { "content-type": "text/html" }); s.end(`<!doctype html><html><body style="margin:8px;font:16px Arial">${body}</body></html>`); };
    if (q.url === "/") return page(`<h1>Shop</h1><a href="/wide">Wide</a> <a href="/ua">UA</a>`);
    if (q.url === "/wide") return page(`<h1>Wide</h1><div style="width:700px;height:30px;background:#ccc">fixed 700px</div><img src="/missing.png" width="40" height="40" alt="x">`);
    if (q.url === "/ua") return page(`<h1>Browser check</h1><script>if (navigator.userAgent.includes("Firefox")) throw new Error("firefox only failure");</script>`);
    s.writeHead(404); s.end();
  });
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", () => r())); // containers reach the host through host.docker.internal
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server?.close());

async function grid(isolation: "local" | "docker", browsers: string[], viewports: ("desktop" | "phone")[]) {
  const { runGrid } = await import("@qa/runner/grid-run.ts");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `qa-grid-${isolation}-`));
  const events: GridCell[] = [];
  const res = await runGrid({ target: base, pages: [`${base}/`, `${base}/wide`, `${base}/ua`, "https://elsewhere.example/x"], outDir, browsers, viewports, isolation, concurrency: 3,
    scope: { allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" }, deadline: Date.now() + 540_000, emit: (c) => events.push(c) });
  return { res, outDir, events };
}

test("grid, local tier: every browser x size, issues attributed to their cell, browser-only errors named", { timeout: 600_000, skip: noEngines }, async () => {
  const { res, outDir, events } = await grid("local", ["chromium", "firefox", "webkit"], ["desktop", "phone"]);
  try {
    assert.equal(res.isolation, "local");
    assert.equal(res.cells.length, 6);
    assert.ok(res.cells.every((c) => c.status === "done"), JSON.stringify(res.cells.map((c) => [c.id, c.status, c.error])));
    assert.ok(res.cells.every((c) => c.pages === 3), "only the site's own pages are visited");
    for (const c of res.cells) assert.deepEqual([...new Set(events.filter((e) => e.id === c.id).map((e) => e.status))].slice(0, 3), ["queued", "starting", "running"], `${c.id} streams its progress`);
    const t = res.defects.map((d) => d.title);
    for (const b of ["chromium", "firefox", "webkit"]) {
      assert.ok(t.some((x) => x.startsWith(`[${b} · phone 390px]`) && /wider than the screen/.test(x)), `${b}: overflow on phones`);
      assert.ok(!t.some((x) => x.startsWith(`[${b} · desktop`) && /wider than the screen/.test(x)), `${b}: no overflow on desktop`);
      assert.ok(t.some((x) => x.startsWith(`[${b} · desktop`) && /image\(s\) did not load/.test(x)), `${b}: broken image`);
    }
    assert.ok(t.some((x) => /^\[firefox · desktop 1440px\] 1 console error\(s\) on \/ua \(only in firefox\)/.test(x)), `the Firefox-only error is named: ${t.join(" | ")}`);
    assert.ok(!t.some((x) => /^\[(chromium|webkit)[^\]]*\] .*console error.* on \/ua/.test(x)), "and not reported for the others");
    for (const c of res.cells) {
      assert.match(c.thumb ?? "", /^data:image\/png;base64,/);
      assert.ok(c.shot && fs.existsSync(path.join(outDir, c.shot)), `${c.id} has its capture`);
      assert.ok(fs.existsSync(path.join(outDir, "grid", c.id, "evidence", "visual", "raw.json")), "each cell writes only to its own folder");
    }
    const g = JSON.parse(fs.readFileSync(path.join(outDir, "grid.json"), "utf8"));
    assert.equal(g.cells.length, 6); assert.ok(g.cells.every((c: GridCell) => !c.thumb), "grid.json keeps no inline images");
    assert.ok(res.defects.every((d) => !d.screenshot || fs.existsSync(path.join(outDir, d.screenshot))), "defect screenshots exist");
  } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
});

test("grid, Docker tier: each cell in its own hardened container, run at the same time, removed afterwards", { timeout: 600_000, skip: noDocker }, async () => {
  const t0 = Date.now();
  const { res, outDir } = await grid("docker", ["chromium", "firefox", "webkit"], ["phone"]);
  try {
    assert.equal(res.isolation, "docker");
    assert.ok(res.cells.every((c) => c.status === "done"), JSON.stringify(res.cells.map((c) => [c.id, c.status, c.error])));
    const ids = res.cells.map((c) => c.sandbox);
    assert.equal(new Set(ids).size, 3, `three different sandboxes: ${ids.join(", ")}`);
    const serial = res.cells.reduce((s, c) => s + (c.ms ?? 0), 0);
    assert.ok(Date.now() - t0 < serial, `cells ran at the same time (${Date.now() - t0} ms wall clock < ${serial} ms of work)`);
    assert.ok(res.defects.some((d) => /^\[firefox · phone 390px\] .*wider than the screen/.test(d.title)));
    const { execFileSync } = await import("node:child_process");
    const left = execFileSync("docker", ["ps", "-a", "--filter", "label=qa.managed=1", "--format", "{{.Label \"qa.run\"}}"], { encoding: "utf8" }).split("\n").filter((n) => n.startsWith("grid-"));
    assert.deepEqual(left, [], "every cell's container is removed");
  } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
});

test("grid page choice: the start page, core journey pages, then one page per template", async () => {
  const { pickGridRoutes } = await import("@qa/runner/grid-run.ts");
  const visited = ["/", "/product/12", "/product/40", "/product/77", "/about", "/cart", "/blog/2024/hello", "/blog/2025/again"];
  assert.deepEqual(pickGridRoutes(visited, 4), ["/", "/cart", "/product/12", "/about"]);
  assert.deepEqual(pickGridRoutes(visited, 20).length, 8, "with room, every page");
});
