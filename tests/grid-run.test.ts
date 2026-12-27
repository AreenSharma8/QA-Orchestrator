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

test("two websites, three browsers: a clean one full of traps gives no issue; a broken one gives every real one", { timeout: 600_000, skip: noEngines }, async () => {
  const { runGrid } = await import("@qa/runner/grid-run.ts"), dirs: string[] = [];
  const at = (x: number, y: number) => `position:absolute;left:${x}px;top:${y}px;width:120px;height:40px`, today = new Date().toISOString().slice(0, 10);
  // Traps: a request for "until today" (refused for a day in the past), a hidden menu over the logo, a scrolled-out panel, wrapped links, a floating button, text for screen readers.
  const clean = `<h1>Clinic</h1><div style="position:relative;height:300px"><a href="/" style="${at(0, 0)}">Logo</a><div style="opacity:0"><button style="${at(10, 5)}">Search</button></div><button style="${at(0, 120)}">Book</button>
    <div style="position:absolute;left:0;top:60px;width:300px;height:40px;overflow:auto"><div style="height:500px;position:relative"><a href="/x" style="${at(0, -60)}">Up</a></div></div></div>
    <p style="width:220px;font:16px/20px monospace">See <a href="/a">our long opening hours</a> and <a href="/b">the long price list page</a>.</p><span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap">Copy the address</span>
    <p style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">A description that is shortened on purpose</p><p style="width:120px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical">Another description that is shortened after two lines on purpose</p>
    <button style="position:fixed;left:20px;top:190px;width:120px;height:40px">Chat</button><script>fetch("/stats?until=" + new Date().toISOString().slice(0, 10));</script>`;
  const broken = `<h1>Shop</h1><div style="position:relative;height:100px"><button style="${at(0, 0)}">Buy now</button><button style="${at(30, 10)}">Cancel</button></div><div style="width:2200px;height:10px;background:#ccc"></div><img src="/gone.png" width="40" height="40" alt="x"><p style="width:80px;height:18px;overflow:hidden;white-space:nowrap">Total price 1,299.00</p><script>fetch("/api/cart");</script>`;
  const site = http.createServer((q, s) => { const u = new URL(q.url ?? "/", "http://x"), html = (b: string) => { s.writeHead(200, { "content-type": "text/html" }); s.end(`<!doctype html><html lang="en"><body style="margin:0;font:16px Arial">${b}</body></html>`); };
    if (u.pathname === "/clean") return html(clean); if (u.pathname === "/broken") return html(broken);
    s.writeHead(u.pathname === "/stats" ? (u.searchParams.get("until")! >= today ? 200 : 400) : u.pathname === "/api/cart" ? 500 : 404); s.end("{}"); });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r)); const o = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const look = async (page: string, mainNetwork: { url: string; status: number }[]) => { const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-two-")); dirs.push(outDir);
    const r = await runGrid({ target: o, pages: [o + page], outDir, browsers: ["chromium", "firefox", "webkit"], viewports: ["desktop"], isolation: "local", concurrency: 2, mainNetwork, scope: { allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" }, deadline: Date.now() + 280_000, emit: () => {} });
    assert.ok(r.cells.every((c) => c.status === "done"), JSON.stringify(r.cells.map((c) => c.error))); return r.defects.map((d) => d.title); };
  try {
    assert.deepEqual(await look("/clean", [{ url: `${o}/stats?until=${today}`, status: 200 }]), []);
    const t = await look("/broken", [{ url: `${o}/api/cart`, status: 200 }]); // a server error is kept even if it worked in the main run
    for (const b of ["chromium", "firefox", "webkit"]) for (const re of [/controls overlap/, /wider than the screen/, /did not load/, /failed request/, /cut off/]) assert.ok(t.some((x) => x.startsWith(`[${b} `) && re.test(x)), `${b} ${re}: ${t.join(" | ")}`);
  } finally { site.close(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }
});
