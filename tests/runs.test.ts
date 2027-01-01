import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { resetAppSchema } from "./db-reset.ts";
import { backoffMs, canTransition, crashToRetry, isRetryable, projectOf, sessionStateFor, PRIORITY, type RunState } from "@qa/core/runstate.ts";
import { keepReasons, type RunAge } from "@qa/data/retention.ts";
import { decide, type PolicyContext } from "@qa/core/policy.ts";

/**
 * Phase 2: migrations, the run state machine with its event log, idempotent steps, the dead-letter list and retry,
 * cancellation, and recovery of runs nothing is executing. Needs TEST_DATABASE_URL ("<db>_runs" is used).
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let mods: { allow: typeof import("@qa/data/allowlist.ts"); db: typeof import("@qa/data/db.ts"); store: typeof import("@qa/data/runstore.ts"); runs: typeof import("@qa/data/runs.ts"); jobs: typeof import("@qa/worker/jobs.ts"); intake: typeof import("@qa/api/intake.ts") };
const user = { id: "usr_runs", email: "o@example.com", name: "Owner", workspaceId: "ws_runs", role: "owner" as const, mustChangePassword: false, sso: false };

// ---------- pure rules ----------
test("run lifecycle: allowed and refused transitions", () => {
  const ok: [RunState, RunState][] = [["queued", "running"], ["queued", "failed"], ["running", "passed"], ["running", "retrying"], ["retrying", "running"], ["running", "running"], ["queued", "cancelled"], ["running", "interrupted"]];
  const no: [RunState, RunState][] = [["passed", "running"], ["failed", "queued"], ["queued", "passed"], ["cancelled", "running"], ["interrupted", "running"], ["retrying", "passed"]];
  for (const [a, b] of ok) assert.ok(canTransition(a, b), `${a} -> ${b}`);
  for (const [a, b] of no) assert.ok(!canTransition(a, b), `${a} -/-> ${b}`);
  assert.equal(sessionStateFor("retrying"), "queued");
  assert.equal(sessionStateFor("passed", "defect_detected"), "defect_detected");
  assert.equal(sessionStateFor("passed", "completed"), "completed");
  assert.equal(sessionStateFor("interrupted"), "failed");
  assert.deepEqual([1, 2, 3, 10].map((n) => backoffMs(n)), [5000, 10_000, 20_000, 120_000]);
  assert.ok(PRIORITY.interactive < PRIORITY.pr && PRIORITY.pr < PRIORITY.scheduled);
  assert.equal(projectOf("https://www.Shop.example.com/cart?x=1"), "shop.example.com");
});

test("retryable errors: infrastructure yes, our bugs and refusals no", () => {
  for (const e of [Object.assign(new Error("connect"), { code: "ECONNREFUSED" }), new Error("browserType.launch: Failed to launch chromium"), new Error("Target page, context or browser has been closed"), new Error("Connection terminated unexpectedly")]) assert.ok(isRetryable(e), e.message);
  for (const e of [new TypeError("Cannot read properties of undefined (reading 'plan')"), new Error("action blocked by policy: logout"), new Error("the session has no plan")]) assert.ok(!isRetryable(e), e.message);
});

test("a browser that died during the run is retried while attempts are left; other failures are not", () => {
  const died = { outcome: "failed", error: "page.evaluate: Target page, context or browser has been closed" };
  assert.equal(crashToRetry(died, { attempt: 1, max_attempts: 3 })?.message, died.error);
  assert.ok(crashToRetry({ outcome: "failed", error: "page.goto: Page crashed" }, { attempt: 2, max_attempts: 3 }));
  assert.equal(crashToRetry(died, { attempt: 3, max_attempts: 3 }), undefined, "no attempt left");
  assert.equal(crashToRetry({ ...died, outcome: "cancelled" }, { attempt: 1, max_attempts: 3 }), undefined, "a cancel closes the browser too");
  assert.equal(crashToRetry({ outcome: "failed", error: "the target did not load" }, { attempt: 1, max_attempts: 3 }), undefined);
});

// ---------- with the database ----------
before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_runs`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_WEB_WORKER: "0" }); // jobs wait in memory; nothing runs a browser here
  delete process.env.REDIS_URL;
  mods = { allow: await import("@qa/data/allowlist.ts"), db: await import("@qa/data/db.ts"), store: await import("@qa/data/runstore.ts"), runs: await import("@qa/data/runs.ts"), jobs: await import("@qa/worker/jobs.ts"), intake: await import("@qa/api/intake.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  const q = (sql: string, p: unknown[] = []) => mods.db.db().query(sql, p);
  await q("INSERT INTO app_users(id,email,name) VALUES ($1,$2,'Owner')", [user.id, user.email]);
  await q("INSERT INTO app_workspaces(id,name) VALUES ($1,'Runs')", [user.workspaceId]);
  await q("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,'owner')", [user.id, user.workspaceId]);
  for (const h of ["shop.example.com", "busy.example.com"]) await q("INSERT INTO app_scope_domains(workspace_id, host, confirmed_by, source) VALUES ($1,$2,$3,'settings')", [user.workspaceId, h, user.id]);
});
after(async () => { await mods?.jobs.stopJobs(); await mods?.db.closeDb(); });

const plan = { flows: ["public"], authorizedBy: "test", allowPlaceOrder: false };
async function session(state = "ready", url = "https://shop.example.com/") {
  const id = `ts_${crypto.randomBytes(6).toString("hex")}`;
  await mods.db.db().query("INSERT INTO app_test_sessions(id, workspace_id, created_by, target_url, state, intake) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, user.workspaceId, user.id, url, state, JSON.stringify({ probe: {}, questions: [], answers: {}, plan })]);
  return id;
}
const sessionState = async (sid: string) => (await mods.db.db().query("SELECT state FROM app_test_sessions WHERE id=$1", [sid])).rows[0].state as string;

test("migrations: recorded once with checksums; a changed applied migration is refused", { skip }, async () => {
  const again = await mods.db.migrate();
  assert.deepEqual(again.applied, [], "nothing new to apply");
  const rows = (await mods.db.db().query("SELECT version, name FROM schema_migrations ORDER BY version")).rows;
  assert.deepEqual(rows.map((r) => `${r.version}_${r.name}`), mods.db.migrations().map((m) => `${m.version}_${m.name}`));
  await mods.db.db().query("UPDATE schema_migrations SET checksum='x' WHERE version=3");
  await assert.rejects(mods.db.migrate(), /was changed after it was applied/);
  await mods.db.db().query("UPDATE schema_migrations SET checksum=$1 WHERE version=3", [mods.db.migrations().find((m) => m.version === 3)!.checksum]);
});

test("runs: one active run per session; every transition is an event with the next sequence number", { skip }, async () => {
  const sid = await session();
  const run = await mods.runs.enqueueRun(sid, { createdBy: user.id });
  assert.equal(run.state, "queued"); assert.equal(run.project, "shop.example.com"); assert.equal(await sessionState(sid), "queued");
  assert.ok(mods.runs.memoryQueued().includes(run.id), "delivered to the (waiting) in-memory queue");
  await assert.rejects(mods.runs.enqueueRun(sid), /already queued or running/);
  await mods.store.transition(run.id, "running", { attempt: 1, started: true });
  assert.equal(await sessionState(sid), "running");
  await assert.rejects(mods.store.transition(run.id, "queued"), /cannot go from running to queued/);
  await mods.store.transition(run.id, "retrying", { error: "browser crashed", error_kind: "retryable" });
  assert.equal(await sessionState(sid), "queued", "a retrying run shows as queued");
  await mods.store.transition(run.id, "running", { attempt: 2 });
  await mods.store.transition(run.id, "passed", { outcome: "defect_detected", finished: true });
  assert.equal(await sessionState(sid), "defect_detected");
  const ev = await mods.store.eventsOf(run.id);
  assert.deepEqual(ev.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(ev.map((e) => e.to_state), ["queued", "running", "retrying", "running", "passed"]);
  assert.equal(ev[2].data.error, "browser crashed");
  assert.deepEqual((await mods.store.eventsOf(run.id, 3)).map((e) => e.seq), [4, 5], "read after a known sequence number (Phase 4 replay)");
  const r = (await mods.store.getRun(run.id))!;
  assert.equal(r.attempt, 2); assert.ok(r.started_at && r.finished_at);
});

test("steps and defects are written idempotently", { skip }, async () => {
  const sid = await session(), run = await mods.runs.enqueueRun(sid);
  const steps = [{ text: "Open home", status: "pass", at: new Date().toISOString() }, { text: "Open cart", status: "fail", at: new Date().toISOString() }];
  await mods.store.saveSteps(run.id, 1, steps);
  await mods.store.saveSteps(run.id, 2, steps); // a retry writes the same steps again
  await mods.store.saveSteps(run.id, 3, steps.slice(0, 1)); // a shorter recovery leaves no stale tail
  const rows = (await mods.db.db().query("SELECT step_id, attempt, text FROM app_run_steps WHERE run_id=$1 ORDER BY step_id", [run.id])).rows;
  assert.deepEqual(rows, [{ step_id: "s0001", attempt: 3, text: "Open home" }]);
  const d = { id: "D1", kind: "http_5xx" as const, title: "500 on /api/users/3", detail: "", url: "https://shop.example.com/", at: new Date().toISOString(), screenshot: "shots/D1.png" };
  await mods.store.saveDefects(run, [d]); await mods.store.saveDefects(run, [{ ...d, title: "500 on /api/users/3 (again)" }]);
  const def = (await mods.db.db().query("SELECT title, evidence FROM app_defects WHERE run_id=$1", [run.id])).rows;
  assert.equal(def.length, 1); assert.equal(def[0].title, "500 on /api/users/3 (again)"); assert.equal(def[0].evidence.screenshot, "shots/D1.png");
});

test("cancel: a queued run ends at once and cannot be cancelled twice", { skip }, async () => {
  const sid = await session(), run = await mods.runs.enqueueRun(sid);
  await mods.intake.cancel(user, sid);
  const r = (await mods.store.getRun(run.id))!;
  assert.equal(r.state, "cancelled"); assert.equal(r.outcome, "cancelled"); assert.equal(await sessionState(sid), "failed");
  await assert.rejects(mods.intake.cancel(user, sid), /nothing to cancel/);
  assert.equal(await mods.jobs.processRun(run.id), undefined, "a delivered job for a cancelled run does nothing");
});

test("dead-letter list and retry: failed and interrupted runs, retried once, linked to the original", { skip }, async () => {
  const sid = await session(), run = await mods.runs.enqueueRun(sid);
  await mods.store.transition(run.id, "running", { attempt: 1, started: true });
  await mods.store.transition(run.id, "interrupted", { error: "the run stalled too often", error_kind: "stalled", outcome: "failed", finished: true });
  const dead = await mods.store.deadRuns(user.workspaceId);
  assert.ok(dead.some((d) => d.id === run.id && d.retried === 0));
  const s = await mods.intake.retry(user, run.id);
  assert.equal(s.state, "queued"); assert.equal(s.latestRun!.retryOf, run.id); assert.equal(s.latestRun!.state, "queued");
  assert.equal((await mods.store.deadRuns(user.workspaceId)).find((d) => d.id === run.id)!.retried, 1);
  await assert.rejects(mods.intake.retry(user, run.id), /already queued or running/, "no second retry while the first is active");
  const other = { ...user, workspaceId: "ws_other" };
  await assert.rejects(mods.intake.retry(other, run.id), /run not found/, "another workspace cannot retry it");
  const ok = await session(), done = await mods.runs.enqueueRun(ok);
  await mods.store.transition(done.id, "running", { attempt: 1 }); await mods.store.transition(done.id, "passed", { outcome: "completed", finished: true });
  await assert.rejects(mods.intake.retry(user, done.id), /only failed or interrupted runs/);
});

test("recovery: a stalled run is picked up again, then ends as interrupted after too many recoveries", { skip }, async () => {
  // Runs left by a process that died: in the database, but in no queue (createRun records without delivering).
  const sid = await session(), run = await mods.store.createRun({ sessionId: sid });
  await mods.store.transition(run.id, "running", { attempt: 1, started: true });
  await mods.db.db().query("UPDATE app_runs SET heartbeat_at = now() - interval '10 minutes' WHERE id=$1", [run.id]);
  assert.ok(!mods.runs.memoryQueued().includes(run.id));
  await mods.jobs.recoverRuns({ startup: true });
  assert.ok(mods.runs.memoryQueued().includes(run.id), "no heartbeat for 10 minutes and in no queue: delivered again");
  // It already used its recoveries: the delivery ends it as interrupted without starting a browser.
  await mods.db.db().query("UPDATE app_runs SET recoveries = 2 WHERE id=$1", [run.id]);
  assert.equal(await mods.jobs.processRun(run.id), undefined);
  const r = (await mods.store.getRun(run.id))!;
  assert.equal(r.state, "interrupted"); assert.equal(r.error_kind, "stalled"); assert.equal(await sessionState(sid), "failed");
  // All its time used, or stopped more than a day ago: ends as interrupted instead of being delivered.
  for (const [start, beat] of [["3 hours", "1 hour"], ["26 hours", "25 hours"]]) {
    const old = await mods.store.createRun({ sessionId: await session() });
    await mods.store.transition(old.id, "running", { attempt: 1, started: true });
    await mods.db.db().query("UPDATE app_runs SET created_at = now() - $2::interval, started_at = now() - $2::interval, heartbeat_at = now() - $3::interval WHERE id=$1", [old.id, start, beat]);
    await mods.jobs.recoverRuns({ startup: true });
    assert.equal((await mods.store.getRun(old.id))!.state, "interrupted", start);
  }
  // Docker and the app were closed overnight, 7 minutes into the test: it is started again.
  const night = await mods.store.createRun({ sessionId: await session() });
  await mods.store.transition(night.id, "running", { attempt: 1, started: true });
  await mods.db.db().query("UPDATE app_runs SET created_at = now() - interval '16 hours', started_at = now() - interval '16 hours', heartbeat_at = now() - interval '16 hours' + interval '7 minutes' WHERE id=$1", [night.id]);
  await mods.jobs.recoverRuns({ startup: true });
  assert.ok(mods.runs.memoryQueued().includes(night.id), "the hours the computer was off do not count");
  const again = (await mods.store.transition(night.id, "running", { recoveries: 1, restarted: true })).run;
  assert.ok(mods.jobs.workedMs(again) < 60_000, "started again from the beginning: yesterday's start no longer counts");
  // Hours in the queue do not count: one that started just before the restart, and one that never started, both go on.
  for (const started of [true, false]) {
    const q = await mods.store.createRun({ sessionId: await session() });
    if (started) await mods.store.transition(q.id, "running", { attempt: 1, started: true });
    await mods.db.db().query("UPDATE app_runs SET created_at = now() - interval '3 hours', heartbeat_at = now() - interval '10 minutes' WHERE id=$1", [q.id]);
    await mods.jobs.recoverRuns({ startup: true });
    assert.ok(mods.runs.memoryQueued().includes(q.id), started ? "started recently: delivered again" : "never started: still delivered");
  }
  // A session left "running" from before run records existed is marked failed.
  const legacy = await session("running");
  await mods.jobs.recoverRuns({ startup: true });
  assert.equal(await sessionState(legacy), "failed");
});

test("per-project limit: a second run on the same site waits without using an attempt", { skip }, async () => {
  const a = await mods.runs.enqueueRun(await session("ready", "https://busy.example.com/a"));
  await mods.store.transition(a.id, "running", { attempt: 1 });
  const b = await mods.runs.enqueueRun(await session("ready", "https://www.busy.example.com/b"));
  await assert.rejects(mods.jobs.processRun(b.id), (e: Error) => e instanceof mods.runs.RetryLater && (e as InstanceType<typeof mods.runs.RetryLater>).reason === "busy");
  const rb = (await mods.store.getRun(b.id))!;
  assert.equal(rb.state, "queued"); assert.equal(rb.attempt, 0);
  assert.ok((await mods.store.eventsOf(b.id)).some((e) => e.type === "waiting"));
  await mods.store.transition(a.id, "passed", { outcome: "completed", finished: true });
});

// ---------- action policy ----------
test("action policy: read, safe, risky with approval, blocked; the model cannot change approvals", () => {
  const site = (u: string) => { try { return new URL(u, "https://shop.example.com").hostname.endsWith("shop.example.com"); } catch { return false; } };
  const ctx = (o: Partial<PolicyContext> = {}): PolicyContext => ({ onSite: site, approvals: [], ...o });
  const d = (a: Parameters<typeof decide>[0], c = ctx()) => decide(a, c);
  assert.equal(d({ type: "scroll" }).class, "read");
  assert.deepEqual([d({ type: "goto", url: "https://shop.example.com/cart" }).allowed, d({ type: "goto", url: "https://evil.example/login" }).allowed], [true, false]);
  assert.equal(d({ type: "click", desc: 'button "Add to cart"' }).class, "safe");
  assert.equal(d({ type: "fill", desc: 'input "Email"' }).class, "safe");
  for (const desc of ['button "Pay now"', 'button "Delete account"', 'button "Buy now"', 'button "Confirm payment"']) assert.deepEqual([d({ type: "click", desc }).class, d({ type: "click", desc }).allowed], ["blocked", false], desc);
  assert.match(d({ type: "click", desc: 'a "Log out"' }).reason!, /logging out would end/);
  assert.match(d({ type: "click", desc: 'a "Docs"', href: "https://other.example/docs" }).reason!, /link leaves the site/);
  for (const desc of ['input "Card number"', 'input "CVV"', 'input "UPI ID"', 'input "Expiry (MM/YY)"']) assert.match(d({ type: "fill", desc }).reason!, /payment details are never entered/, desc);
  // Place Order: risky. Without the run's approval it is refused; with it, only once Cash on Delivery is the chosen method.
  const order = { type: "click" as const, desc: 'button "PLACE ORDER"' };
  assert.match(d(order).reason!, /placing orders is off for this run/);
  assert.match(d(order, ctx({ approvals: ["cod-order"] })).reason!, /no Cash on Delivery option/);
  const ok = d(order, ctx({ approvals: ["cod-order"], codChosen: true }));
  assert.deepEqual([ok.class, ok.allowed, ok.rule], ["risky", true, "cod-order"]);
});

// ---------- scope allowlist ----------
test("allowlist: owners and admins confirm sites, members cannot; runs start only on listed sites", { skip }, async () => {
  const member = { ...user, id: "usr_member", role: "member" as const };
  await mods.db.db().query("INSERT INTO app_users(id,email,name) VALUES ($1,'m@example.com','Member') ON CONFLICT DO NOTHING", [member.id]);
  await mods.db.db().query("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING", [member.id, user.workspaceId]);
  assert.equal(mods.allow.normalizeHost("https://WWW.New-Shop.example.com:8443/path"), "new-shop.example.com");
  assert.throws(() => mods.allow.normalizeHost("not a host!"), /host name/);
  assert.equal(await mods.allow.isAllowed(user.workspaceId, "https://new-shop.example.com/"), false);
  await assert.rejects(mods.allow.confirmDomain(member, "new-shop.example.com", "settings"), /only an owner or admin/);
  // A session on an unlisted site: Start is refused.
  const sid = await session("ready", "https://new-shop.example.com/");
  await assert.rejects(mods.intake.start(user, sid), /not on this workspace's list of allowed sites/);
  assert.equal(await mods.allow.confirmDomain(user, "www.new-shop.example.com", "settings"), true);
  assert.equal(await mods.allow.confirmDomain(user, "new-shop.example.com", "settings"), false, "already listed");
  assert.equal(await mods.allow.isAllowed(user.workspaceId, "https://new-shop.example.com/x"), true);
  assert.equal(await mods.allow.isAllowed(user.workspaceId, "https://api.new-shop.example.com/"), false, "subdomains are not included");
  assert.equal(await mods.allow.isAllowed("ws_other", "https://new-shop.example.com/"), false, "per workspace");
  const started = await mods.intake.start(user, sid);
  assert.equal(started.state, "queued");
  // Removed after it was queued: the worker refuses it (defence in depth).
  await mods.allow.removeDomain(user, "new-shop.example.com");
  await mods.jobs.processRun(started.latestRun!.id);
  const r = (await mods.store.getRun(started.latestRun!.id))!;
  assert.equal(r.state, "failed"); assert.match(r.error!, /no longer on the workspace's list of allowed sites/);
  const audit = (await mods.db.db().query("SELECT action FROM app_audit WHERE workspace_id=$1 AND action LIKE 'scope.%' ORDER BY id", [user.workspaceId])).rows.map((x) => x.action);
  assert.deepEqual(audit.slice(-2), ["scope.confirm", "scope.remove"]);
});

// ---------- recordings of old runs ----------
test("recordings: only old, superseded runs without an open defect or exported ticket may go", () => {
  const r = (sid: string, day: number, o: Partial<RunAge> = {}): RunAge => ({ sid, workspaceId: "w", site: "a.example", finishedAt: `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`, ok: true, openDefects: 0, exported: 0, ...o });
  const k = keepReasons([r("old", 1), r("open", 2, { openDefects: 1 }), r("sent", 3, { exported: 1 }), r("recent", 18), r("newest", 19), r("failed", 20, { ok: false }), r("oldFailed", 4, { ok: false }),
    r("going", 1, { finishedAt: undefined }), r("only", 1, { site: "b.example", ok: false }), r("other", 1, { workspaceId: "w2" })], { days: 14, now: Date.parse("2026-12-21T00:00:00Z") });
  assert.deepEqual(Object.fromEntries(k), { old: undefined, open: "has an open defect", sent: "exported to Jira", recent: "recent", newest: "newest run of its site", failed: "recent", oldFailed: undefined,
    going: "running", only: "newest run of its site", other: "newest run of its site" });
});

test("recordings: the sweep removes the two files, keeps the report's files and takes the links out", { skip }, async () => {
  const { listRecordings, sweepRecordings } = await import("@qa/data/retention.ts"), root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-rec-")), before = process.env.QA_WEB_RUNS_DIR;
  process.env.QA_WEB_RUNS_DIR = root;
  try {
    const old = await session("completed", "https://rec.example.com/"), latest = await session("completed", "https://rec.example.com/");
    for (const [sid, days] of [[old, 30], [latest, 20]] as const) {
      await mods.db.db().query("UPDATE app_test_sessions SET updated_at = now() - make_interval(days => $2), run = $3 WHERE id=$1", [sid, days, JSON.stringify({ outcome: "completed", trace: "trace.zip", har: "network.har" })]);
      fs.mkdirSync(path.join(root, sid)); for (const f of ["trace.zip", "network.har", "defects.json"]) fs.writeFileSync(path.join(root, sid, f), "x".repeat(10));
      fs.writeFileSync(path.join(root, sid, "summary.json"), JSON.stringify({ outcome: "completed", trace: "trace.zip", har: "network.har" }));
    }
    fs.mkdirSync(path.join(root, "unknown")); fs.writeFileSync(path.join(root, "unknown", "trace.zip"), "x");
    assert.deepEqual((await listRecordings(14)).map((x) => [x.sid, x.keep, x.bytes]).sort(), [[old, undefined, 20], [latest, "newest run of its site", 20]].sort());
    assert.deepEqual((await sweepRecordings(14)).map((x) => x.sid), [old]);
    assert.deepEqual(fs.readdirSync(path.join(root, old)).sort(), ["defects.json", "summary.json"]); assert.equal(fs.readdirSync(path.join(root, latest)).length, 4); assert.ok(fs.existsSync(path.join(root, "unknown", "trace.zip")));
    const run = (await mods.db.db().query("SELECT run FROM app_test_sessions WHERE id=$1", [old])).rows[0].run;
    assert.equal(run.trace, undefined); assert.equal(run.har, undefined); assert.match(run.traceNote, /removed after 14 day/); assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, old, "summary.json"), "utf8")), run);
    assert.deepEqual(await sweepRecordings(14), []);
  } finally { if (before === undefined) delete process.env.QA_WEB_RUNS_DIR; else process.env.QA_WEB_RUNS_DIR = before; fs.rmSync(root, { recursive: true, force: true }); }
});
