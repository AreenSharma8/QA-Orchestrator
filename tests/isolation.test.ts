import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideHost, decideIp, isNonPublicIp, type EgressPolicy } from "@qa/core/egress.ts";
import { startEgressProxy, type EgressLog } from "@qa/runner/isolation/egress-proxy.ts";
import { chooseTier, RunnerUnavailable } from "@qa/runner/isolation/runner.ts";
import { LocalRunner } from "@qa/runner/isolation/local.ts";
import { DockerRunner, docker } from "@qa/runner/isolation/docker.ts";
import { FirecrackerRunner } from "@qa/runner/isolation/firecracker.ts";
import { sweepSandboxes } from "@qa/runner/isolation/janitor.ts";
import { executeStep, runners } from "@qa/runner/executor.ts";

/**
 * Phase 3 isolation. Pure checks and the local tier always run. The Docker acceptance tests (metadata blocked, fork bomb
 * contained, nothing leaks between runs, orphans removed, timings per tier) run when Docker answers and the runner image
 * is built (npm run build:runner); otherwise they are skipped with that reason.
 */
const demo = fileURLToPath(new URL("../demo-app", import.meta.url));
let target: http.Server, targetPort = 0;
before(async () => {
  target = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/plain" }); s.end("hello from the target"); });
  await new Promise<void>((r) => target.listen(0, "0.0.0.0", () => r()));
  targetPort = (target.address() as { port: number }).port;
});
after(() => { target?.close(); });

// ---------- egress policy (pure) ----------
test("egress policy: metadata never, private only when allowed, scope and ports enforced, rebinding refused", () => {
  const p: EgressPolicy = { allowHosts: ["shop.example.com", "*.cdn.example.net"], allowPrivate: false };
  assert.equal(decideHost("shop.example.com", 443, p).allow, true);
  assert.equal(decideHost("img.cdn.example.net", 443, p).allow, true);
  assert.equal(decideHost("cdn.example.net", 443, p).allow, true, "*.x also allows x itself");
  assert.match(decideHost("evil.example", 443, p).reason, /not in the run's scope/);
  assert.match(decideHost("shop.example.com", 22, p).reason, /port 22/);
  for (const m of ["169.254.169.254", "metadata.google.internal"]) {
    assert.match(decideHost(m, 80, { allowHosts: [m], allowPrivate: true }).reason, /metadata/, `${m} even when listed and private allowed`);
    assert.match(decideIp("169.254.169.254", { allowHosts: [], allowPrivate: true }).reason, /metadata/);
  }
  assert.match(decideIp("10.0.0.5", p).reason, /private/, "a public name resolving to a private address (DNS rebinding)");
  assert.equal(decideIp("10.0.0.5", { ...p, allowPrivate: true }).allow, true);
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.ok(isNonPublicIp(ip), ip);
  for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111"]) assert.ok(!isNonPublicIp(ip), ip);
});

// ---------- egress proxy (in process) ----------
test("egress proxy: allowed requests go through; blocked ones get 403 and are logged", async () => {
  const log: EgressLog[] = [];
  const proxy = await startEgressProxy({ port: 0, host: "127.0.0.1", policy: { allowHosts: ["127.0.0.1"], allowPrivate: true, ports: [targetPort] }, log: (e) => log.push(e) });
  const pport = (proxy.address() as { port: number }).port;
  const viaProxy = (url: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const rq = http.request({ host: "127.0.0.1", port: pport, path: url, method: "GET" }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => resolve({ status: r.statusCode ?? 0, body: b })); });
    rq.on("error", reject); rq.end();
  });
  const connect = (hostport: string) => new Promise<number>((resolve, reject) => {
    const rq = http.request({ host: "127.0.0.1", port: pport, method: "CONNECT", path: hostport });
    rq.on("connect", (r, sock) => { sock.destroy(); resolve(r.statusCode ?? 0); }); rq.on("error", reject); rq.end();
  });
  try {
    const ok = await viaProxy(`http://127.0.0.1:${targetPort}/`);
    assert.equal(ok.status, 200); assert.equal(ok.body, "hello from the target");
    assert.equal((await viaProxy("http://169.254.169.254/latest/meta-data/")).status, 403);
    assert.equal((await viaProxy(`http://127.0.0.1:${targetPort + 1}/`)).status, 403, "port not in the policy");
    assert.equal(await connect(`127.0.0.1:${targetPort}`), 200, "HTTPS-style tunnel to an allowed host");
    assert.equal(await connect("169.254.169.254:443"), 403);
    assert.equal(await connect("example.com:443"), 403, "not in scope");
    const blocked = log.filter((e) => e.decision === "block");
    assert.deepEqual(blocked.map((e) => e.host).sort(), ["127.0.0.1", "169.254.169.254", "169.254.169.254", "example.com"]);
    assert.ok(blocked.every((e) => e.reason && e.at), "each block is logged with its reason and time");
  } finally { proxy.destroyAll(); proxy.close(); }
});

// ---------- tiers ----------
test("tier policy: trusted work runs in Docker; user URLs ask for a microVM and fall back to Docker with the reason", async () => {
  const saved = process.env.QA_ISOLATION_TIER; delete process.env.QA_ISOLATION_TIER;
  try {
    assert.deepEqual(await chooseTier({ trusted: true }, runners), { tier: "docker" });
    const u = await chooseTier({ trusted: false }, runners);
    assert.equal(u.tier, "docker"); assert.match(u.note!, /microVM not used/);
    assert.equal((await chooseTier({ trusted: false, requested: "local" }, runners)).tier, "local");
    process.env.QA_ISOLATION_TIER = "microvm";
    assert.equal((await chooseTier({ trusted: true }, runners)).tier, "microvm");
  } finally { if (saved === undefined) delete process.env.QA_ISOLATION_TIER; else process.env.QA_ISOLATION_TIER = saved; }
  await assert.rejects(new FirecrackerRunner().start({ runId: "x", egress: { allowHosts: [], allowPrivate: false } }), RunnerUnavailable);
});

test("local tier: fresh output folder, egress through the proxy, evidence collected, removed on stop", async () => {
  const sb = await new LocalRunner().start({ runId: "local-test", egress: { allowHosts: ["127.0.0.1"], allowPrivate: true, ports: [targetPort] } });
  try {
    assert.ok(sb.proxyUrl.startsWith("http://127.0.0.1:"));
    await sb.writeFile("job.json", "{}");
    const script = `const fs=require("fs");fs.writeFileSync(${JSON.stringify(path.join(sb.outDir, "made.txt"))},"x");
      Promise.all([fetch("http://127.0.0.1:${targetPort}/").then(r=>r.status),fetch("http://169.254.169.254/").then(r=>r.status,e=>"error")]).then(s=>console.log(JSON.stringify(s)));`;
    const r = await sb.exec([process.execPath, "-e", script], { timeoutS: 30 });
    assert.equal(r.code, 0, r.log);
    // The child's fetch goes through the proxy (NODE_USE_ENV_PROXY). Node 24 tunnels plain HTTP with CONNECT too, so a
    // blocked request is a failed fetch there (Node 26 in the container gets the proxy's 403); the proxy log is the proof.
    const [allowed, metadata] = JSON.parse(r.log.trim().split("\n").at(-1)!);
    assert.equal(allowed, 200); assert.ok(metadata === 403 || metadata === "error", String(metadata));
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "qa-ev-"));
    await sb.collectEvidence(dest);
    assert.ok(fs.existsSync(path.join(dest, "made.txt")) && fs.existsSync(path.join(dest, "job.json")));
    assert.ok((await sb.egressLog()).some((e) => e.decision === "block" && e.host === "169.254.169.254"));
    fs.rmSync(dest, { recursive: true, force: true });
  } finally { await sb.stop(); }
  assert.ok(!fs.existsSync(sb.outDir), "the sandbox folder is removed");
  assert.ok(sb.timings.startMs >= 0 && sb.timings.execMs > 0);
});

test("executor: a step runs through the runner and reports its tier, timings and egress", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-exec-"));
  try {
    const cfg = { name: "demo", baseUrl: "http://127.0.0.1:4010", routes: [], workflows: [], apiChecks: [] } as never;
    const res = await executeStep({ step: { tool: "static_scan", args: {}, timeout_s: 120 } as never, cfg, scope: { allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" }, runDir, repoDir: demo, isolation: "local" });
    assert.equal(res.error, undefined, res.error);
    assert.equal(res.sandbox?.tier, "local"); assert.ok(res.sandbox!.execMs > 0);
    assert.ok(res.findings.some((f) => f.test_name === "static:eval-usage"), "the seeded static bugs are still found");
    assert.ok(fs.existsSync(path.join(runDir, "result-static_scan.json")), "evidence collected into the run folder");
    assert.match(res.environment, /NOT ISOLATED/);
  } finally { fs.rmSync(runDir, { recursive: true, force: true }); }
});

// ---------- Docker acceptance (needs Docker and the runner image) ----------
const dockerReady = await new DockerRunner().available().catch((e) => ({ ok: false, reason: String(e) }));
const skipDocker = process.env.QA_DOCKER_TESTS === "0" ? "QA_DOCKER_TESTS=0" : dockerReady.ok ? false : `Docker tier not available: ${dockerReady.reason}`;
const policyFor = (): EgressPolicy => ({ allowHosts: ["host.docker.internal"], allowPrivate: true, ports: [targetPort] });

test("docker: hardened container, no host mounts, metadata and direct internet blocked, scope reachable via the proxy", { skip: skipDocker, timeout: 300_000 }, async () => {
  const sb = await new DockerRunner().start({ runId: "accept-hardening", egress: policyFor(), limits: { maxRuntimeS: 300 } });
  try {
    const sh = async (c: string) => (await sb.exec(["sh", "-c", c], { timeoutS: 60 })).log.trim();
    assert.notEqual(await sh("id -u"), "0", "not root");
    const status = await sh("grep -E '^(Seccomp|NoNewPrivs|CapEff):' /proc/self/status");
    assert.match(status, /Seccomp:\s+2/); assert.match(status, /NoNewPrivs:\s+1/); assert.match(status, /CapEff:\s+0+$/m);
    assert.match(await sh("touch /etc/x 2>&1 || echo READONLY"), /READONLY|Read-only/i);
    assert.equal(await sh("test -e /var/run/docker.sock && echo SOCKET || echo none"), "none");
    const insp = JSON.parse((await docker(["inspect", `qa-run-${sb.id}`])).out)[0];
    assert.deepEqual(insp.Mounts.map((m: { Type: string }) => m.Type), ["volume"], "only the run's own volume, no bind mounts from the host");
    assert.equal(insp.HostConfig.ReadonlyRootfs, true); assert.ok(insp.HostConfig.PidsLimit > 0 && insp.HostConfig.Memory > 0);
    // Through the proxy: the scope is reachable, the metadata address is not.
    const js = `Promise.all([fetch("http://host.docker.internal:${targetPort}/").then(r=>r.status,e=>"error:"+e.cause?.code),fetch("http://169.254.169.254/latest/meta-data/").then(r=>r.status,e=>"error")]).then(s=>console.log(JSON.stringify(s)))`;
    assert.deepEqual(JSON.parse((await sh(`node -e '${js}'`)).split("\n").at(-1)!), [200, 403]);
    // Around the proxy: no route out of the run network.
    const direct = await sh(`node -e 'const s=require("net").connect({host:"1.1.1.1",port:443,timeout:5000});s.on("connect",()=>{console.log("CONNECTED");process.exit(0)});s.on("timeout",()=>{console.log("NO ROUTE");process.exit(0)});s.on("error",e=>{console.log("NO ROUTE "+e.code);process.exit(0)})'`);
    assert.match(direct, /NO ROUTE/); assert.doesNotMatch(direct, /CONNECTED/);
    const meta = await sh(`node -e 'const s=require("net").connect({host:"169.254.169.254",port:80,timeout:5000});s.on("connect",()=>{console.log("CONNECTED");process.exit(0)});s.on("timeout",()=>{console.log("NO ROUTE");process.exit(0)});s.on("error",e=>{console.log("NO ROUTE "+e.code);process.exit(0)})'`);
    assert.doesNotMatch(meta, /CONNECTED/, "the metadata address is not reachable directly either");
    const log = await sb.egressLog();
    assert.ok(log.some((e) => e.decision === "block" && e.host === "169.254.169.254" && /metadata/.test(e.reason)), "the blocked attempt is logged");
    assert.ok(log.some((e) => e.decision === "allow" && e.host === "host.docker.internal"));
  } finally { await sb.stop(); }
});

test("docker: a fork bomb is contained by the process limit and the sandbox stays usable", { skip: skipDocker, timeout: 300_000 }, async () => {
  const sb = await new DockerRunner().start({ runId: "accept-forkbomb", egress: policyFor(), limits: { pids: 128, maxRuntimeS: 300 } });
  try {
    const bomb = await sb.exec(["sh", "-c", "f(){ f | f & }; f; sleep 20"], { timeoutS: 15 });
    assert.ok(bomb.timedOut || bomb.code !== 0 || /fork|resource/i.test(bomb.log), "the bomb hits the limit or the time limit");
    const alive = await sb.exec(["sh", "-c", "echo alive"], { timeoutS: 30 });
    assert.equal(alive.log.trim(), "alive", alive.log);
  } finally { await sb.stop(); }
});

test("docker: nothing leaks between runs, and stop removes containers, network and volumes", { skip: skipDocker, timeout: 300_000 }, async () => {
  const a = await new DockerRunner().start({ runId: "accept-leak-a", egress: policyFor() });
  await a.exec(["sh", "-c", "echo secret > /out/a.txt && echo secret > /tmp/a.txt"]);
  const aid = a.id;
  await a.stop();
  const left = await docker(["ps", "-a", "--filter", "label=qa.run=accept-leak-a", "--format", "{{.Names}}"]);
  assert.equal(left.out.trim(), "", "no containers left");
  for (const kind of ["network", "volume"]) assert.doesNotMatch((await docker([kind, "ls", "--format", "{{.Name}}"])).out, new RegExp(aid), `no ${kind} left`);
  const b = await new DockerRunner().start({ runId: "accept-leak-b", egress: policyFor() });
  try { assert.equal((await b.exec(["sh", "-c", "ls -A /out /tmp | grep -c a.txt || true"])).log.trim(), "0"); }
  finally { await b.stop(); }
});

test("docker: the janitor removes an orphaned sandbox past its maximum runtime, and leaves a fresh one", { skip: skipDocker, timeout: 300_000 }, async () => {
  const old = Math.floor(Date.now() / 1000) - 3600;
  const mk = (name: string, created: number) => docker(["run", "-d", "--name", name, "--label", "qa.managed=1", "--label", `qa.created=${created}`, "--label", "qa.max_runtime_s=60", "--label", "qa.run=janitor-test", "qa-runner:dev", "sleep", "infinity"]);
  await docker(["rm", "-f", "qa-orphan-old", "qa-orphan-new"]);
  assert.equal((await mk("qa-orphan-old", old)).code, 0); assert.equal((await mk("qa-orphan-new", Math.floor(Date.now() / 1000))).code, 0);
  try {
    const r = await sweepSandboxes();
    assert.ok(r.containers.includes("qa-orphan-old"), JSON.stringify(r));
    assert.ok(!r.containers.includes("qa-orphan-new"));
    assert.equal((await docker(["ps", "-a", "--filter", "name=qa-orphan-new", "--format", "{{.Names}}"])).out.trim(), "qa-orphan-new");
  } finally { await docker(["rm", "-f", "qa-orphan-old", "qa-orphan-new"]); }
});

test("docker vs local: start-up and run times recorded per tier", { skip: skipDocker, timeout: 300_000 }, async () => {
  const rows: string[] = [];
  for (const tier of ["local", "docker"] as const) {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `qa-tier-${tier}-`));
    try {
      const cfg = { name: "demo", baseUrl: "http://127.0.0.1:4010", routes: [], workflows: [], apiChecks: [] } as never;
      const res = await executeStep({ step: { tool: "static_scan", args: {}, timeout_s: 180 } as never, cfg, scope: { allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" }, runDir, repoDir: demo, isolation: tier });
      assert.equal(res.error, undefined, res.error);
      assert.equal(res.sandbox?.tier, tier);
      assert.ok(res.findings.some((f) => f.test_name === "static:eval-usage"), `${tier}: the seeded static bug is found`);
      rows.push(`${tier}: start ${res.sandbox!.startMs} ms, run ${res.sandbox!.execMs} ms, collect ${res.sandbox!.collectMs} ms, stop ${res.sandbox!.stopMs} ms`);
    } finally { fs.rmSync(runDir, { recursive: true, force: true }); }
  }
  console.log(`[tier timings]\n  ${rows.join("\n  ")}`);
});
