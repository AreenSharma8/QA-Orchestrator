import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type BrowserServer } from "playwright";
import { allTargets, availability, baselineKey, cloudEndpoint, findTarget, guardScope, HOST_OS, openTarget } from "@qa/runner/browsers/targets.ts";
import { redactText } from "@qa/core/redaction.ts";
import type { QaConfig } from "@qa/core/types.ts";

/**
 * Phase 9: browser targets. Playwright's builds, the real Chrome and Edge installed on this machine, a Playwright
 * browser server on another machine (here: one started by the test, the same protocol a VM uses), and cloud device
 * providers (endpoints and keys checked without an account). Installed-browser checks are skipped where none is installed.
 */
let site: http.Server, base = "", server: BrowserServer;
before(async () => {
  site = http.createServer((q, s) => { s.writeHead(q.url === "/" ? 200 : 404, { "content-type": "text/html" }); s.end(`<!doctype html><html><body style="margin:8px;font:16px Arial"><h1>Shop</h1><p id="ua"></p><script>document.getElementById("ua").textContent = navigator.userAgent.includes("Edg/") ? "edge" : "other";</script></body></html>`); });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  server = await chromium.launchServer({ headless: true }); // a browser server, as `npx playwright run-server` on a VM
  process.env.QA_BROWSER_SERVERS = JSON.stringify({ vm: { ws: server.wsEndpoint(), engine: "chromium", os: "linux", label: "Chromium on the test VM" } });
});
after(async () => { site?.close(); await server?.close(); delete process.env.QA_BROWSER_SERVERS; });
const scope = () => ({ allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" });

test("targets: one catalogue, unique ids, bundled builds keep their baseline folders, iOS Safari says why it is not possible", async () => {
  const ids = allTargets().map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, "unique ids");
  for (const id of ["chromium", "firefox", "webkit", "chrome", "msedge", "server:vm", "browserstack:safari-macos", "lambdatest:chrome-android", "safari-ios"]) assert.ok(ids.includes(id), id);
  assert.equal(baselineKey(findTarget("chromium").target), `chromium-${HOST_OS}`, "Phase 6 baselines are still found");
  assert.equal(baselineKey(findTarget("browserstack:safari-macos").target), "browserstack-safari-macos-macos");
  assert.ok(findTarget("chrome").target.real && !findTarget("chromium").target.real, "branded browsers are real, Playwright builds are test builds");
  assert.ok(findTarget("browserstack:chrome-android").target.device);
  assert.match((await availability("safari-ios")).reason!, /Appium/);
  assert.throws(() => findTarget("netscape"), /unknown browser target "netscape"/);
  await assert.rejects(openTarget("safari-ios"), /cannot be driven through Playwright/);
});

test("cloud providers: endpoint with the right capabilities; keys come from the environment and are redacted", async () => {
  delete process.env.QA_BROWSERSTACK_USERNAME; delete process.env.QA_BROWSERSTACK_ACCESS_KEY;
  assert.match((await availability("browserstack:edge-windows")).reason!, /no BrowserStack account configured/);
  assert.throws(() => cloudEndpoint("browserstack:edge-windows"), /QA_BROWSERSTACK_USERNAME and QA_BROWSERSTACK_ACCESS_KEY are not set/);
  Object.assign(process.env, { QA_BROWSERSTACK_USERNAME: "qa-user", QA_BROWSERSTACK_ACCESS_KEY: "bs-key-1234567890", QA_LT_USERNAME: "lt-user", QA_LT_ACCESS_KEY: "lt-key-0987654321" });
  try {
    assert.equal((await availability("browserstack:edge-windows")).ok, true);
    const bs = cloudEndpoint("browserstack:edge-windows", "build-7");
    assert.ok(bs.url.startsWith("wss://cdp.browserstack.com/playwright?caps="));
    const caps = JSON.parse(decodeURIComponent(bs.url.split("caps=")[1]));
    assert.deepEqual([caps.browser, caps.os, caps.os_version, caps.build, caps["browserstack.username"]], ["edge", "Windows", "11", "build-7", "qa-user"]);
    assert.match(caps["client.playwrightVersion"], /^\d+\.\d+/);
    assert.ok(!redactText(`connecting to ${bs.url}`).includes("bs-key-1234567890"), "the access key never appears in output");
    const sa = JSON.parse(decodeURIComponent(cloudEndpoint("browserstack:safari-macos").url.split("caps=")[1]));
    assert.deepEqual([sa.browser, sa.os, sa.os_version], ["playwright-webkit", "osx", "Sonoma"]);
    const an = cloudEndpoint("browserstack:chrome-android");
    assert.equal(an.device, true, "a phone is opened as a device");
    const lt = cloudEndpoint("lambdatest:chrome-windows");
    assert.ok(lt.url.startsWith("wss://cdp.lambdatest.com/playwright?capabilities="));
    const lc = JSON.parse(decodeURIComponent(lt.url.split("capabilities=")[1]));
    assert.deepEqual([lc.browserName, lc["LT:Options"].platform, lc["LT:Options"].user], ["Chrome", "Windows 11", "lt-user"]);
    assert.ok(!redactText(lt.url).includes("lt-key-0987654321"));
  } finally { for (const k of ["QA_BROWSERSTACK_USERNAME", "QA_BROWSERSTACK_ACCESS_KEY", "QA_LT_USERNAME", "QA_LT_ACCESS_KEY"]) delete process.env[k]; }
});

test("browser server (a VM): reachable, opens pages, and scope is enforced on the remote browser's requests", async () => {
  assert.equal((await availability("server:vm")).ok, true);
  const o = await openTarget("server:vm");
  try {
    const ctx = await o.browser!.newContext();
    const g = await guardScope(ctx, scope());
    const page = await ctx.newPage();
    await page.goto(base);
    assert.equal(await page.textContent("h1"), "Shop");
    await assert.rejects(page.goto("https://example.com/"), /ERR_BLOCKED_BY_CLIENT|blocked/i, "out of scope: refused");
    assert.ok(g.blocked.has("example.com"));
    await ctx.close();
  } finally { await o.close(); }
  process.env.QA_BROWSER_SERVERS = JSON.stringify({ vm: JSON.parse(process.env.QA_BROWSER_SERVERS!).vm, down: { ws: "ws://127.0.0.1:9/", engine: "webkit", os: "macos" } });
  assert.match((await availability("server:down")).reason!, /cannot reach the browser server/);
});

test("visual grid on targets: Playwright build, a VM and the installed real browsers; separate baselines; unsupported ones skipped with the reason", { timeout: 600_000 } /* slow when the whole suite shares the machine */, async () => {
  const { runVisualGrid } = await import("@qa/runner/runners/visual.ts");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p9-repo-")), runDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p9-run-"));
  try {
    const real = (await Promise.all(["chrome", "msedge"].map(async (id) => ((await availability(id)).ok ? id : undefined)))).filter((x): x is string => !!x);
    const targets = ["chromium", "server:vm", ...real, "safari-ios"];
    const cfg = { name: "t", baseUrl: base, routes: ["/"], workflows: [], api: [], visual: { targets, viewports: ["desktop" as const] } } as QaConfig;
    const res = await runVisualGrid(cfg, { runDir, repoDir: repo, scope: scope(), baseUrl: base });
    assert.deepEqual([...new Set(res.checks.map((c) => c.test_name.split(":")[2]))].sort(), ["chromium", "server", ...real].sort().map((x) => x === "server" ? "server" : x), "one row of checks per usable target");
    assert.ok(res.limitations.some((l) => /safari-ios was skipped: .*Appium/.test(l)));
    assert.ok(res.limitations.some((l) => /server:vm runs on another machine/.test(l)));
    const cur = path.join(runDir, "evidence", "visual", "current");
    const dirs = fs.readdirSync(cur).sort();
    assert.deepEqual(dirs, [`chromium-${HOST_OS}`, "server-vm-linux", ...real.map((r) => `${r}-${HOST_OS}`)].sort(), "each target has its own baseline folder");
    assert.match(res.tool_version, /server:vm \d+\./);
    for (const r of real) assert.match(res.tool_version, new RegExp(`${r} \\d+\\.`), `${r} reports its real version`);
    if (real.includes("msedge")) {
      // the real Edge says so in its user agent (our page prints it): the capture is from Edge, not a Chromium build
      const raw = JSON.parse(fs.readFileSync(path.join(runDir, "evidence", "visual", "raw.json"), "utf8")) as { cells: { browser: string; status: string }[] };
      assert.ok(raw.cells.some((c) => c.browser === "msedge" && c.status === "new"));
    }
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(runDir, { recursive: true, force: true }); }
});

test("qa browsers: lists availability; --check opens the page on each ready target", { timeout: 300_000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p9-cli-"));
  try {
    // async: the site and the browser server live in this process and must keep answering while the CLI runs
    const r = await promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "browsers", "--targets", "chromium,server:vm,safari-ios", "--check", base, "--allow-private", "--authorized-by", "test", "--out", out], { encoding: "utf8", env: process.env, timeout: 280_000 });
    assert.match(r.stdout, /ready\s+chromium/); assert.match(r.stdout, /ready\s+server:vm/); assert.match(r.stdout, /-\s+safari-ios.*Appium/);
    assert.match(r.stdout, /ok\s+chromium .*"".*Mozilla/); assert.match(r.stdout, /ok\s+server:vm/);
    const shots = fs.readdirSync(fs.readdirSync(out).map((d) => path.join(out, d))[0]);
    assert.deepEqual(shots.sort(), ["chromium.png", "server-vm.png"]);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
