import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright";
import { decideHost } from "@qa/core/egress.ts";
import { keepTrace, traceMode } from "@qa/core/scan-profile.ts";
import { isRetryable } from "@qa/core/runstate.ts";
import { startBrowserBox, type Box } from "@qa/runner/isolation/browser-box.ts";
import { startEgressProxy } from "@qa/runner/isolation/egress-proxy.ts";
import { browserInBox, openRunBrowser, sandboxEgress, sandboxMode, startRunBrowser, whyNotSandboxed } from "@qa/runner/isolation/run-browser.ts";
import { DockerRunner, docker } from "@qa/runner/isolation/docker.ts";
import { lighthouseAudit } from "@qa/runner/explore/perf.ts";
import { writeRegressionTests } from "@qa/runner/explore/regress.ts";

/** The sandbox of a live run's browser: the box is tested in this process, the container when Docker answers. */
const TOKEN = "a-test-token-of-this-file";
const ready = process.env.QA_DOCKER_TESTS === "0" ? { ok: false, reason: "QA_DOCKER_TESTS=0" } : await new DockerRunner().available().catch((e: Error) => ({ ok: false, reason: e.message }));
let site: http.Server, origin = "", box: Box;
before(async () => {
  site = http.createServer((q, s) => { s.writeHead(q.url === "/missing" ? 404 : 200, { "content-type": "text/html" }); s.end(`<!doctype html><html lang="en"><title>Hello</title><h1>who: ${/who=(\w+)/.exec(q.headers.cookie ?? "")?.[1] ?? "visitor"}</h1>`); });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
  origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
  box = await startBrowserBox({ token: TOKEN });
});
after(async () => { await box?.close(); site?.close(); site?.closeAllConnections(); });
const dial = () => net.connect(box.port, "127.0.0.1");

test("settings: a typo does not turn the sandbox off, and a run that cannot use it says why", () => {
  assert.equal(sandboxMode({}), "auto"); assert.equal(sandboxMode({ QA_RUN_SANDBOX: "Required" }), "required");
  assert.throws(() => sandboxMode({ QA_RUN_SANDBOX: "of" }), /not a choice/);
  const url = "https://shop.example.com/";
  assert.equal(whyNotSandboxed({ mode: "auto", target: url, watch: false }), undefined);
  assert.match(whyNotSandboxed({ mode: "auto", target: "http://localhost:3000", watch: false })!, /private address/);
  assert.match(whyNotSandboxed({ mode: "auto", target: url, watch: true })!, /window is shown/);
  assert.equal(whyNotSandboxed({ mode: "required", target: url, watch: true }), undefined, "required wins over the visible window");
  assert.match(whyNotSandboxed({ mode: "auto", target: url, watch: false, channel: "msedge" })!, /msedge/);
});

test("egress of a run: any public host on web ports and the site's own port, never private or metadata addresses", () => {
  const p = sandboxEgress("https://shop.example.com:9443/");
  assert.equal(decideHost("cdn.elsewhere.net", 443, p).allow, true);
  assert.equal(decideHost("shop.example.com", 9443, p).allow, true);
  assert.equal(decideHost("shop.example.com", 5432, p).allow, false);
  for (const h of ["127.0.0.1", "10.0.0.4", "192.168.1.1", "169.254.169.254", "metadata.google.internal", "[::1]"]) assert.equal(decideHost(h, 80, p).allow, false, h);
});

test("auto: a sandbox that cannot start does not fail the run; required: the run stops, and is tried again", async () => {
  const fake = {} as Browser, broken = async () => { throw new Error("Docker is not running"); };
  const o = { runId: "x", target: "https://shop.example.com/", watch: false };
  const r = await startRunBrowser({ ...o, mode: "auto" }, async () => fake, broken);
  assert.equal(r.browser, fake); assert.equal(r.sandbox, undefined); assert.match(r.note!, /could not start \(Docker is not running\)/);
  let local = 0; const count = async () => { local++; return fake; };
  await assert.rejects(startRunBrowser({ ...o, mode: "required" }, count, broken), (e) => /sandbox could not start/.test((e as Error).message) && isRetryable(e));
  await assert.rejects(startRunBrowser({ ...o, target: "http://10.0.0.4/", mode: "required" }, count, broken), (e) => /private address/.test((e as Error).message) && !isRetryable(e));
  assert.equal(local, 0, "never outside the sandbox when it is required");
});

test("the box answers only with its token and tunnels only to its own browsers", async () => {
  const ask = (token: string, method: string, url: string) => new Promise<number>((resolve, reject) => { http.request({ host: "127.0.0.1", port: box.port, method, path: url, headers: { "x-box-token": token } }, (r) => { r.resume(); resolve(r.statusCode!); }).on("error", reject).end(); });
  assert.equal(await ask("wrong", "POST", "/browser"), 401); assert.equal(await ask(TOKEN, "GET", "/"), 200);
  const tunnel = (token: string, to: string) => new Promise<string>((resolve) => { const s = dial(); s.on("data", (d) => { resolve(String(d).split("\r\n")[0]); s.destroy(); }); s.write(`CONNECT ${to} HTTP/1.1\r\nHost: x\r\nx-box-token: ${token}\r\n\r\n`); });
  assert.match(await tunnel(TOKEN, new URL(origin).host), /403/, "another port of the same machine");
  assert.match(await tunnel(TOKEN, "10.0.0.1:80"), /403/);
});

test("a run's browser through the box: pages, HAR, trace, Lighthouse with the signed-in session, regression tests; closed at the end", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-box-")); let shut = 0;
  const { browser, sandbox } = await browserInBox("service", dial, TOKEN, async () => { shut++; });
  try {
    const ctx = await browser.newContext({ recordHar: { path: path.join(dir, "a.har") } });
    await ctx.tracing.start({ snapshots: true });
    const page = await ctx.newPage(); await page.goto(origin);
    assert.equal(await page.title(), "Hello");
    await ctx.tracing.stop({ path: path.join(dir, "t.zip") }); await ctx.close();
    assert.ok(fs.statSync(path.join(dir, "a.har")).size > 100 && fs.statSync(path.join(dir, "t.zip")).size > 100, "saved on this side");
    const state = { cookies: [{ name: "who", value: "tester", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const }], origins: [] };
    const [lh] = await lighthouseAudit([`${origin}/`], { outDir: dir, runs: 1, storageState: state, cdp: sandbox.cdp });
    assert.equal(lh.error, undefined); assert.ok(lh.scores!.performance > 0); assert.ok(lh.screenshot);
    const [r] = await writeRegressionTests([{ id: "B1", title: "no main landmark", origin, signedIn: false, recheck: { kind: "a11y", rule: "landmark-one-main", url: `${origin}/` } }], { outDir: path.join(dir, "reg"), wsEndpoint: sandbox.wsEndpoint });
    assert.equal(r.kept, true, r.note);
    assert.equal(browser.isConnected(), true, "the other tools did not end the run's browser");
  } finally { await browser.close(); await sandbox.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(box.count(), 0); assert.equal(shut, 1);
});

test("in the box every address goes through the egress proxy, loopback included; an abandoned browser ends by itself", async () => {
  const proxy = await startEgressProxy({ policy: sandboxEgress("https://shop.example.com/"), host: "127.0.0.1", port: 0, log: () => {} });
  const b = await startBrowserBox({ token: TOKEN, proxyUrl: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`, idleMs: 1500 });
  const { browser, sandbox } = await browserInBox("service", () => net.connect(b.port, "127.0.0.1"), TOKEN, async () => {});
  try {
    const page = await browser.newPage(), res = await page.goto(origin);
    assert.equal(res?.status(), 403); assert.equal(res?.headers()["x-qa-egress"], "blocked");
    await new Promise((r) => setTimeout(r, 2500)); assert.equal(b.count(), 1, "in use: it stays");
    await browser.close(); // the worker went away without ending it
    await new Promise((r) => setTimeout(r, 3500)); assert.equal(b.count(), 0);
  } finally { await sandbox.close(); await b.close(); proxy.destroyAll(); proxy.close(); }
});

test("QA_TRACE: kept for runs that failed or have a confirmed defect, unless told otherwise", () => {
  assert.equal(traceMode({}), "on-failure"); assert.equal(traceMode({ QA_TRACE: "always" }), "always"); assert.equal(traceMode({ QA_TRACE: "off" }), "off");
  assert.equal(keepTrace("on-failure", "completed", []), false);
  assert.equal(keepTrace("on-failure", "defect_detected", [{ verification: "suspected" }]), false);
  assert.equal(keepTrace("on-failure", "defect_detected", [{ verification: "confirmed" }]), true);
  assert.equal(keepTrace("on-failure", "defect_detected", [{}]), true, "seen directly by the run");
  assert.equal(keepTrace("on-failure", "failed", []), true); assert.equal(keepTrace("always", "completed", []), true); assert.equal(keepTrace("off", "failed", []), false);
});

test("Docker: the browser runs in its own container, reaches no private address and leaves nothing behind", { skip: ready.ok ? false : ready.reason }, async () => {
  const id = `boxtest${process.pid}`;
  const { browser, sandbox } = await openRunBrowser({ runId: id, target: "https://shop.example.com/", maxRuntimeS: 300 });
  const names = async () => (await docker(["ps", "-a", "--format", "{{.Names}}"])).out.split("\n").filter((n) => n.includes(id));
  try {
    assert.equal(sandbox.kind, "docker"); assert.equal((await names()).length, 2, "the browser and its egress proxy");
    const page = await browser.newPage();
    for (const u of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:3200/", "http://host.docker.internal/"]) assert.equal((await page.goto(u))?.headers()["x-qa-egress"], "blocked", u);
    const name = (await names()).find((n) => n.startsWith("qa-run-"))!;
    const direct = await docker(["exec", name, "node", "-e", "require('net').connect(443,'1.1.1.1').on('connect',()=>{console.log('OUT');process.exit()}).on('error',e=>{console.log(e.code);process.exit()}).setTimeout(4000,()=>{console.log('timeout');process.exit()})"]);
    assert.doesNotMatch(direct.out, /OUT/, "no way out past the proxy");
  } finally { await browser.close(); await sandbox.close(); }
  assert.deepEqual(await names(), []);
});

test("production's containers: asked to stop, the browser service and the proxy let the running test finish", { skip: process.platform === "win32" ? "Windows has no SIGTERM to handle" : false, timeout: 90_000 }, async () => {
  const start = async (file: string, env: Record<string, string>) => {
    const p = spawn(process.execPath, ["--import", "tsx", `packages/runner/src/isolation/${file}`], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
    const ended = new Promise<void>((r) => p.on("close", () => r()));
    await new Promise<void>((resolve, reject) => { p.stdout.on("data", (d) => { if (String(d).includes('"ready":true')) resolve(); }); p.on("close", () => reject(new Error(`${file} ended`))); });
    return { p, ended };
  };
  const proxy = await start("egress-proxy.ts", { QA_EGRESS_PROXY_MAIN: "1", QA_EGRESS_PORT: "43128", QA_EGRESS_POLICY: JSON.stringify({ allowHosts: ["*"], allowPrivate: true, ports: [Number(new URL(origin).port)] }) });
  const service = await start("browser-box.ts", { QA_BROWSER_BOX_MAIN: "1", QA_BROWSER_BOX_PORT: "43200", QA_BROWSER_BOX_TOKEN: TOKEN, QA_EGRESS_PROXY_URL: "http://127.0.0.1:43128" });
  const { browser, sandbox } = await browserInBox("service", () => net.connect(43200, "127.0.0.1"), TOKEN, async () => {});
  const page = await browser.newPage(); await page.goto(origin);
  service.p.kill("SIGTERM"); await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await page.goto(`${origin}/again`))?.status(), 200, "the run goes on");
  await browser.close(); await sandbox.close(); await service.ended;
  proxy.p.kill("SIGTERM"); await proxy.ended;
});
