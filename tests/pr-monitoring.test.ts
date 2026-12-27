import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import pg from "pg";
import { resetAppSchema } from "./db-reset.ts";
import { globToRegExp, impactOf, nothingToTest, scopeConfig } from "@qa/core/impact.ts";
import { decideAlerts, defectKey, readOnlyPlan, type RunProblems } from "@qa/core/monitor.ts";
import type { QaConfig } from "@qa/core/types.ts";

/**
 * Phase 8: pull-request runs (changed files -> the routes, workflows and API checks they can affect, run against the
 * preview) and monitoring (scheduled read-only runs, alerts only on failures confirmed in 2 of 3 runs).
 * The database parts need TEST_DATABASE_URL ("<db>_phase8"); the BullMQ scheduler part also needs REDIS_URL.
 */
const cfg: QaConfig = {
  name: "shop", baseUrl: "http://localhost:4010", routes: ["/", "/shop", "/cart", "/about"],
  workflows: [{ name: "checkout with cash on delivery", steps: [{ action: "goto", url: "/cart" }] }, { name: "contact form", steps: [{ action: "goto", url: "/" }] }],
  api: [{ name: "orders api", method: "GET", path: "/api/orders/1", expectStatus: 200 }, { name: "health", method: "GET", path: "/api/health", expectStatus: 200 }],
  visual: { routes: ["/", "/shop"] },
};

// ---------- impact: changed files -> what to test ----------
test("globs: ** spans folders, * stays in one", () => {
  assert.ok(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")); assert.ok(globToRegExp("src/**/*.ts").test("src/c.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/c.ts"));
  assert.ok(globToRegExp("**/server.*").test("server.js")); assert.ok(globToRegExp("**/server.*").test("apps/api/server.ts"));
  assert.ok(!globToRegExp("docs/**").test("src/docs.ts"));
});

test("impact: names map to routes, workflows and APIs; docs and tests run nothing; shared or unknown files run everything", () => {
  const cart = impactOf(["public/cart.html"], cfg);
  assert.equal(cart.full, false);
  assert.deepEqual(cart.routes, ["/cart"]);
  assert.deepEqual(cart.workflows, ["checkout with cash on delivery"], "a workflow that visits /cart is affected too");
  const home = impactOf(["views/Home.tsx"], cfg);
  assert.deepEqual(home.routes, ["/"], "home and index belong to /");
  assert.deepEqual(home.workflows, ["contact form"], "a workflow that starts on / is affected");
  const orders = impactOf(["src/routes/OrdersApi.ts"], cfg);
  assert.deepEqual(orders.api, ["orders api"], "plural and camelCase file names still match");
  const docs = impactOf(["README.md", "docs/setup.md", "tests/cart.test.ts", ".github/workflows/ci.yml"], cfg);
  assert.ok(!docs.full && !docs.routes.length && !docs.api.length && docs.files.every((f) => f.effect === "ignored"));
  assert.ok(nothingToTest(scopeConfig(cfg, docs)), "nothing to run");
  for (const f of ["server.js", "package-lock.json", "public/styles.css", "src/lib/money.ts", "public/shop-common.js"]) assert.ok(impactOf([f], cfg).full, `${f} is shared`);
  const unknown = impactOf(["public/cart.html", "src/xyzzy.go"], cfg);
  assert.ok(unknown.full, "an unknown file widens the run to everything");
  assert.match(unknown.reasons[0], /xyzzy.*no route, workflow or API check matches/);
  assert.deepEqual(unknown.routes, ["/", "/shop", "/cart", "/about"]);
});

test("impact: explicit rules win; scopeConfig narrows routes, workflows, API checks and the visual grid", () => {
  const ruled = { ...cfg, impact: { rules: [{ files: "src/payments/**", routes: ["/cart"], workflows: ["checkout with cash on delivery"], why: "payment code" }, { files: "src/theme/**", full: true }], ignore: ["scripts/**"] } };
  const im = impactOf(["src/payments/cod.ts", "scripts/seed.js"], ruled);
  assert.equal(im.full, false);
  assert.deepEqual([im.routes, im.workflows], [["/cart"], ["checkout with cash on delivery"]]);
  assert.equal(im.files[0].why, "payment code"); assert.equal(im.files[1].effect, "ignored");
  assert.ok(impactOf(["src/theme/colors.ts"], ruled).full);
  const sc = scopeConfig(cfg, impactOf(["public/shop.html"], cfg));
  assert.deepEqual(sc.routes, ["/shop"]); assert.deepEqual(sc.workflows, []); assert.deepEqual(sc.api, []);
  assert.deepEqual(sc.visual?.routes, ["/shop"], "the grid only captures affected routes");
  assert.equal(scopeConfig(cfg, impactOf(["public/about.html"], cfg)).visual, undefined, "no grid when no grid route is affected");
});

test("qa pr: changed files from git; a docs-only change needs no run", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p8-git-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd: repo, encoding: "utf8" });
    git("init", "-q"); fs.writeFileSync(path.join(repo, "qa.config.json"), JSON.stringify(cfg)); fs.writeFileSync(path.join(repo, "README.md"), "a"); git("add", "."); git("commit", "-qm", "one");
    fs.writeFileSync(path.join(repo, "README.md"), "b"); fs.mkdirSync(path.join(repo, "docs")); fs.writeFileSync(path.join(repo, "docs", "x.md"), "c"); git("add", "."); git("commit", "-qm", "two");
    const out = spawnSync(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "pr", "--config", path.join(repo, "qa.config.json"), "--repo", repo, "--base", "HEAD~1", "--head", "HEAD", "--authorized-by", "test", "--allow-private", "--out", path.join(repo, "runs")], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /2 changed file\(s\)/);
    assert.match(out.stdout, /skip\s+README\.md/); assert.match(out.stdout, /skip\s+docs\/x\.md/);
    assert.match(out.stdout, /no run needed/);
    assert.ok(!fs.existsSync(path.join(repo, "runs")), "no run was made");
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("qa pr: only the affected route runs, against the preview URL, and the report says why", { timeout: 300_000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p8-pr-"));
  try {
    const r = spawnSync(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "pr", "--config", "demo-app/qa.config.json", "--repo", "demo-app", "--changed", "public/about.html,README.md",
      "--head", "pr-123", "--revision", "pr-123", "--start", "--allow-private", "--authorized-by", "test", "--preview-url", "http://127.0.0.1:4010", "--out", out, "--data", path.join(out, "data")], { encoding: "utf8", timeout: 280_000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /RUN\s+public\/about\.html/);
    assert.match(r.stdout, /1 route\(s\) \[\/about\], 0 workflow\(s\), 0 API check\(s\)/);
    const run = fs.readdirSync(out).find((d) => d.startsWith("run-"))!, dir = path.join(out, run);
    const impact = JSON.parse(fs.readFileSync(path.join(dir, "impact.json"), "utf8"));
    assert.equal(impact.previewUrl, "http://127.0.0.1:4010"); assert.deepEqual(impact.impact.routes, ["/about"]);
    const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8")) as { steps: { tool: string }[]; notes: string[] };
    assert.ok(!plan.steps.some((s) => s.tool === "api_checks"), "no API checks were affected");
    assert.ok(plan.notes.some((n) => /Pull-request run .*only 1 route/.test(n)));
    const scope = JSON.parse(fs.readFileSync(path.join(dir, "scope.json"), "utf8"));
    assert.equal(scope.target, "http://127.0.0.1:4010", "tested on the preview");
    const html = fs.readFileSync(path.join(dir, "report.html"), "utf8");
    assert.match(html, /Pull request scope/); assert.match(html, /public\/about\.html/); assert.match(html, /runs its checks/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

// ---------- monitoring rules ----------
test("scheduled runs are read-only whatever the session planned", () => {
  const p = readOnlyPlan({ flows: ["public", "auth", "journey", "security"], credentials: { usernameId: "a", passwordId: "b", label: "x" }, allowPlaceOrder: true, allowSignup: true, signupFirst: true, authorizedBy: "o", host: "h" });
  assert.deepEqual(p.flows, ["public", "security"]);
  assert.equal(p.credentials, undefined); assert.equal(p.allowPlaceOrder, false); assert.equal(p.allowSignup, false); assert.equal(p.signupFirst, false);
  assert.deepEqual(readOnlyPlan({ flows: ["journey"], allowPlaceOrder: false, authorizedBy: "o", host: "h" }).flows, ["public"]);
});

test("alert keys: the same problem keeps its key when numbers, ids and quoted values change", () => {
  assert.equal(defectKey("http_5xx", "HTTP 500 on /api/orders/123 (took 845 ms)"), defectKey("http_5xx", "HTTP 500 on /api/orders/987 (took 1203 ms)"));
  assert.equal(defectKey("console_error", "TypeError at https://shop.example.com/app.js?v=7: x is \"abc\""), defectKey("console_error", "TypeError at https://shop.example.com/app.js?v=9: x is \"def\""));
  assert.notEqual(defectKey("http_5xx", "HTTP 500 on /api/orders/1"), defectKey("http_4xx", "HTTP 500 on /api/orders/1"));
});

test("alerts: one failure is a possible flake; 2 of the last 3 opens an alert once; 2 clean runs resolve it", () => {
  const R = (id: string, ...k: string[]): RunProblems => ({ runId: id, keys: new Map(k.map((x) => [x, `title ${x}`])) });
  assert.deepEqual(decideAlerts([R("r1", "A")], new Set()), { open: [], resolve: [], flakes: ["A"] });
  assert.deepEqual(decideAlerts([R("r2"), R("r1", "A")], new Set()).open, [], "seen once and then gone: nothing");
  const d = decideAlerts([R("r3", "A"), R("r2"), R("r1", "A")], new Set());
  assert.deepEqual(d.open, [{ key: "A", title: "title A", seen: 2, runs: ["r3", "r1"] }], "2 of the last 3");
  assert.deepEqual(decideAlerts([R("r4", "A"), R("r3", "A"), R("r2")], new Set(["A"])).open, [], "already open: not opened again");
  assert.deepEqual(decideAlerts([R("r5"), R("r4", "A")], new Set(["A"])).resolve, [], "one clean run is not enough");
  assert.deepEqual(decideAlerts([R("r6"), R("r5"), R("r4", "A")], new Set(["A"])).resolve, ["A"]);
  assert.deepEqual(decideAlerts([R("r9", "B"), R("r8", "A"), R("r7", "C")], new Set()).open, [], "three different one-off problems: no alert");
});

// ---------- with the database: schedules, ticks, alerts ----------
const BASE_DB = process.env.TEST_DATABASE_URL, REDIS = process.env.REDIS_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let mods: { db: typeof import("@qa/data/db.ts"); sch: typeof import("@qa/data/schedules.ts"); store: typeof import("@qa/data/runstore.ts"); runs: typeof import("@qa/data/runs.ts"); jobs: typeof import("@qa/worker/jobs.ts") };
const user = { id: "usr_p8", email: "o@example.com", name: "Owner", workspaceId: "ws_p8", role: "owner" as const, mustChangePassword: false, sso: false };
const member = { ...user, id: "usr_p8m", role: "member" as const };
let hook: http.Server, hookUrl = "";
const received: { event: string; alert: { title: string; state: string } }[] = [];
before(async () => {
  hook = http.createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { received.push(JSON.parse(b)); s.writeHead(204); s.end(); }); });
  await new Promise<void>((r) => hook.listen(0, "127.0.0.1", () => r()));
  hookUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}/alerts`;
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_phase8`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_WEB_WORKER: "0", QA_WEB_QUEUE: `qa-p8-${process.pid}` });
  delete process.env.REDIS_URL; // the in-memory queue: queued runs wait, nothing runs a browser here
  mods = { db: await import("@qa/data/db.ts"), sch: await import("@qa/data/schedules.ts"), store: await import("@qa/data/runstore.ts"), runs: await import("@qa/data/runs.ts"), jobs: await import("@qa/worker/jobs.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  const q = (sql: string, p: unknown[] = []) => mods.db.db().query(sql, p);
  for (const x of [user, member]) await q("INSERT INTO app_users(id,email,name) VALUES ($1,$2,'U')", [x.id, `${x.id}@example.com`]);
  await q("INSERT INTO app_workspaces(id,name) VALUES ($1,'Phase 8')", [user.workspaceId]);
  await q("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,'owner'),($3,$2,'member')", [user.id, user.workspaceId, member.id]);
  await q("INSERT INTO app_scope_domains(workspace_id, host, confirmed_by, source) VALUES ($1,'shop.example.com',$2,'settings')", [user.workspaceId, user.id]);
});
after(async () => { hook?.close(); await mods?.jobs.stopJobs(); await mods?.db.closeDb(); });

const plan = { flows: ["public", "journey"], authorizedBy: "test", allowPlaceOrder: true, host: "shop.example.com" };
async function session(url = "https://shop.example.com/", withPlan = true) {
  const id = `ts_${crypto.randomBytes(6).toString("hex")}`;
  await mods.db.db().query("INSERT INTO app_test_sessions(id, workspace_id, created_by, target_url, state, intake) VALUES ($1,$2,$3,$4,'ready',$5)", [id, user.workspaceId, user.id, url, JSON.stringify(withPlan ? { plan } : {})]);
  return id;
}
/** Plays a scheduled run to its end with these defects, as the worker would. */
async function finish(runId: string, defects: { kind: string; title: string }[], fail = false) {
  await mods.store.transition(runId, "running", { attempt: 1, started: true });
  const run = (await mods.store.getRun(runId))!;
  await mods.store.saveDefects(run, defects.map((d, i) => ({ id: `d${i}`, kind: d.kind as never, title: d.title, detail: "", url: "https://shop.example.com/", at: new Date().toISOString() })));
  await mods.store.transition(runId, fail ? "failed" : "passed", fail ? { outcome: "failed", error: "browser crashed", error_kind: "fatal", finished: true } : { outcome: defects.length ? "defect_detected" : "completed", finished: true });
  return mods.sch.evaluateAlerts(runId);
}
const due = (id: string) => mods.db.db().query("UPDATE app_schedules SET next_due_at = now() - interval '1 second' WHERE id=$1", [id]);

test("schedules: need a planned session on an allowed site; at least every 5 minutes; the plan's write actions are dropped", { skip }, async () => {
  await assert.rejects(mods.sch.createSchedule(user, await session("https://shop.example.com/", false), 60), /plan the session first/);
  await assert.rejects(mods.sch.createSchedule(user, await session("https://elsewhere.example.org/"), 60), /not on the workspace's list/);
  await assert.rejects(mods.sch.createSchedule(user, await session(), 2), /5 to 10080/);
  const { schedule, readOnly } = await mods.sch.createSchedule(user, await session(), 30);
  assert.equal(schedule.every_minutes, 30);
  assert.deepEqual(readOnly, ['the "journey" checks', "placing an order"], "what the schedule will not do is shown");
  assert.equal((await mods.sch.updateSchedule(user, schedule.id, { enabled: false })).enabled, false);
  await assert.rejects(mods.sch.setAlertSettings(member, { webhook: hookUrl }), /only an admin/);
  await assert.rejects(mods.sch.setAlertSettings(user, { webhook: "ftp://x" }), /http or https/);
  await mods.sch.deleteSchedule(user, schedule.id);
});

test("tick: a due schedule starts one scheduled run, even with two ticks at once; a busy session is skipped and noted", { skip }, async () => {
  const sid = await session();
  const { schedule } = await mods.sch.createSchedule(user, sid, 15);
  const [a, b] = await Promise.all([mods.sch.tick(), mods.sch.tick()]);
  const started = [...a.started, ...b.started];
  assert.equal(started.length, 1, "the slot is claimed once");
  const run = (await mods.store.getRun(started[0]))!;
  assert.equal(run.kind, "scheduled"); assert.equal(run.session_id, sid);
  const sc = (await mods.sch.listSchedules(user.workspaceId)).find((x) => x.id === schedule.id)!;
  assert.ok(Date.parse(sc.next_due_at) - Date.now() > 14 * 60_000, "next run in 15 minutes");
  assert.equal(sc.last_run_id, run.id);
  assert.deepEqual((await mods.sch.tick()).started, [], "not due again yet");
  await due(schedule.id);
  const t = await mods.sch.tick();
  assert.deepEqual(t.started, []);
  assert.match(t.skipped[0].why, /previous run of this session is still queued or running/);
  await mods.db.db().query("DELETE FROM app_scope_domains WHERE workspace_id=$1", [user.workspaceId]);
  try { await finish(run.id, []); await due(schedule.id); assert.match((await mods.sch.tick()).skipped[0].why, /no longer on the list of allowed sites/, "removed sites are not tested"); }
  finally { await mods.db.db().query("INSERT INTO app_scope_domains(workspace_id, host, confirmed_by, source) VALUES ($1,'shop.example.com',$2,'settings')", [user.workspaceId, user.id]); }
  await mods.sch.deleteSchedule(user, schedule.id);
});

test("alerts: confirmed in 2 of 3 scheduled runs, sent to the webhook once, resolved after 2 clean runs; single flakes stay quiet", { skip }, async () => {
  await mods.sch.setAlertSettings(user, { webhook: hookUrl });
  const sid = await session();
  const { schedule } = await mods.sch.createSchedule(user, sid, 5);
  const next = async () => { await due(schedule.id); const t = await mods.sch.tick(); assert.equal(t.started.length, 1, JSON.stringify(t.skipped)); return t.started[0]; };
  const cartBug = { kind: "http_5xx", title: "HTTP 500 on /api/cart/41" };
  let r = await finish(await next(), [cartBug, { kind: "console_error", title: "flaky widget 1" }]);
  assert.deepEqual(r.opened, [], "seen once: a possible flake");
  assert.equal(r.flakes.length, 2);
  r = await finish(await next(), [{ ...cartBug, title: "HTTP 500 on /api/cart/42" }]);
  assert.deepEqual(r.opened.map((a) => [a.key, a.seen]), [[defectKey("http_5xx", cartBug.title), 2]], "the same bug twice (another id): confirmed");
  assert.equal(r.opened[0].notified["alert.opened"], 204, "delivered to the webhook");
  r = await finish(await next(), [cartBug]);
  assert.deepEqual(r.opened, [], "already open: no second alert");
  r = await finish(await next(), []);
  assert.deepEqual(r.resolved, [], "one clean run is not enough");
  r = await finish(await next(), []);
  assert.equal(r.resolved.length, 1); assert.equal(r.resolved[0].state, "resolved");
  assert.deepEqual(received.map((x) => [x.event, x.alert.state]), [["alert.opened", "open"], ["alert.resolved", "resolved"]], "one message each way");
  // a run that cannot finish twice in a row is an alert too
  await finish(await next(), [], true);
  r = await finish(await next(), [], true);
  assert.deepEqual(r.opened.map((a) => a.key), ["run:failed"]);
  assert.match(r.opened[0].title, /did not finish: browser crashed/);
  const open = await mods.sch.listAlerts(user.workspaceId, "open");
  assert.deepEqual(open.map((a) => a.key), ["run:failed"]);
  assert.equal((await mods.sch.listAlerts(user.workspaceId)).length, 2);
  // interactive runs never open alerts
  const sid2 = await session(); const ir = await mods.runs.enqueueRun(sid2, { kind: "interactive" });
  assert.deepEqual((await finish(ir.id, [cartBug])).opened, []);
});

test("scheduler with Redis: one BullMQ job scheduler tick starts due runs", { skip: BASE_DB && REDIS ? false : "TEST_DATABASE_URL and REDIS_URL needed" }, async () => {
  const sid = await session();
  const { schedule } = await mods.sch.createSchedule(user, sid, 60);
  process.env.REDIS_URL = REDIS; process.env.QA_SCHEDULE_TICK_S = "1";
  try {
    await mods.sch.startScheduler();
    let runId: string | null = null;
    for (let i = 0; i < 40 && !runId; i++) { await new Promise((r) => setTimeout(r, 250)); runId = (await mods.sch.listSchedules(user.workspaceId)).find((x) => x.id === schedule.id)!.last_run_id; }
    assert.ok(runId, "the BullMQ tick started the scheduled run");
    assert.equal((await mods.store.getRun(runId!))!.kind, "scheduled");
  } finally {
    await mods.sch.stopScheduler();
    const { Queue } = await import("bullmq"), u = new URL(REDIS!);
    for (const name of [`${process.env.QA_WEB_QUEUE}-schedules`, process.env.QA_WEB_QUEUE!]) { const q = new Queue(name, { connection: { host: u.hostname, port: Number(u.port || 6379) } }); await q.obliterate({ force: true }).catch(() => {}); await q.close(); }
    await mods.runs.closeQueue();
    delete process.env.REDIS_URL; delete process.env.QA_SCHEDULE_TICK_S;
  }
});
