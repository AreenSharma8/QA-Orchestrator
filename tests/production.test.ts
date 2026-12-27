import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import Fastify from "fastify";
import pg from "pg";
import { resetAppSchema } from "./db-reset.ts";

/** Production readiness: rate limits, idempotency keys, paging, request logs, p95 and alerts, readiness. Own "<db>_prod" database. */
const BASE_DB = process.env.TEST_DATABASE_URL, REDIS = process.env.TEST_REDIS_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let base = "", server: http.Server, site: http.Server, siteUrl = "", dbm: typeof import("@qa/data/db.ts");
let jar = "";
const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`${base}/api${p}`, { method, headers: { "x-qa-csrf": "1", cookie: jar, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie()) jar = c.split(";")[0];
  return { status: r.status, headers: r.headers, json: (await r.json().catch(() => undefined)) as any };
};
const key = () => crypto.randomUUID();

before(async () => {
  delete process.env.REDIS_URL; process.env.QA_WEB_QUEUE = `qa-prod-test-${process.pid}`;
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_prod`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end(); u.pathname = `/${name}`; process.env.DATABASE_URL = u.toString();
  process.env.QA_VAULT_KEY = crypto.randomBytes(32).toString("hex"); process.env.QA_ALLOW_PRIVATE = "1"; process.env.QA_WEB_WORKER = "0"; process.env.QA_GRID = "0";
  dbm = await import("@qa/data/db.ts"); await resetAppSchema(dbm.db()); await dbm.migrate();
  const { appRoutes } = await import("@qa/api/routes.ts");
  const app = Fastify({ forceCloseConnections: true }); await app.register(appRoutes, { prefix: "/api" }); await app.listen({ port: 0, host: "127.0.0.1" }); server = app.server;
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  site = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<title>Shop</title><h1>Hi</h1>"); }).listen(0, "127.0.0.1"); await new Promise((r) => site.once("listening", r));
  siteUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
  assert.equal((await call("POST", "/auth/bootstrap", { email: "o@example.com", name: "O", password: "Owner-pass-2026" })).status, 201);
  assert.equal((await call("POST", "/settings/domains", { host: "127.0.0.1", confirm: true })).status, 201);
});
after(async () => { server?.close(); site?.close(); await dbm?.closeDb(); await (await import("@qa/data/redis.ts")).closeQuickRedis(); });

test("migrations: an existing database is brought up to date, twice without harm", { skip }, async () => {
  assert.deepEqual((await dbm.migrate()).applied, []);
  assert.equal((await dbm.db().query("SHOW statement_timeout")).rows[0].statement_timeout, "1min", "queries have a time limit, also after a migration");
});

test("idempotency: the same request twice creates one session and one run", { skip }, async () => {
  const k = { "idempotency-key": key() }, before = Number((await dbm.db().query("SELECT count(*) FROM app_test_sessions")).rows[0].count);
  const [a, b] = await Promise.all([call("POST", "/sessions", { url: siteUrl }, k), call("POST", "/sessions", { url: siteUrl }, k)]);
  const ok = [a, b].filter((r) => r.status === 201); assert.ok(ok.length >= 1, JSON.stringify([a, b]));
  for (const r of [a, b]) if (r.status !== 201) { assert.equal(r.status, 409); assert.equal(r.json.code, "in_progress"); }
  const again = await call("POST", "/sessions", { url: siteUrl }, k);
  assert.equal(again.json.id, ok[0].json.id, "a repeat answers with the first result");
  assert.equal(Number((await dbm.db().query("SELECT count(*) FROM app_test_sessions")).rows[0].count), before + 1);
  assert.equal((await call("POST", "/sessions", { url: `${siteUrl}other` }, k)).status, 422, "the key belongs to another request");
  assert.equal((await call("POST", "/sessions", { url: siteUrl }, { "idempotency-key": "x" })).status, 400);

  const sid = again.json.id; await dbm.db().query("UPDATE app_test_sessions SET state='ready', intake = intake || '{\"plan\":{\"flows\":[\"public\"],\"allowPlaceOrder\":false,\"host\":\"x\"}}' WHERE id=$1", [sid]);
  const s = { "idempotency-key": key() }, r1 = await call("POST", `/sessions/${sid}/start`, undefined, s), r2 = await call("POST", `/sessions/${sid}/start`, undefined, s);
  assert.equal(r1.status, 200, JSON.stringify(r1.json)); assert.equal(r2.status, 200, "a retry after a lost answer is not an error");
  assert.equal(r2.json.latestRun.id, r1.json.latestRun.id);
  assert.equal(Number((await dbm.db().query("SELECT count(*) FROM app_runs WHERE session_id=$1", [sid])).rows[0].count), 1);
  assert.equal((await call("POST", `/sessions/${sid}/start`)).status, 409, "without a key a second start is refused as before");
});

test("idempotency: a failed request may be tried again with its key; an abandoned one is taken over", { skip }, async () => {
  const { once } = await import("@qa/data/idempotency.ts"), userId = (await dbm.db().query("SELECT id FROM app_users LIMIT 1")).rows[0].id;
  let n = 0; const o = { userId, key: key(), request: "r", ref: (x: string) => x, load: async (x: string) => `again:${x}` };
  await assert.rejects(once({ ...o, work: async () => { n++; throw new Error("down"); } }), /down/);
  assert.equal(await once({ ...o, work: async () => { n++; return "id1"; } }), "id1");
  assert.equal(await once({ ...o, work: async () => { n++; return "id2"; } }), "again:id1"); assert.equal(n, 2);
  const k2 = key(); let free = () => {}; const first = once({ ...o, key: k2, work: () => new Promise<string>((r) => { free = () => r("late"); }) });
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(once({ ...o, key: k2, work: async () => "x" }), /already being processed/);
  await dbm.db().query("UPDATE app_idempotency SET created_at = now() - interval '10 minutes' WHERE key=$1", [k2]);
  assert.equal(await once({ ...o, key: k2, work: async () => "taken" }), "taken", "the server that held it has gone"); free(); await first;
});

test("a finished run and its results appear together", { skip }, async () => {
  const { createRun, transition } = await import("@qa/data/runstore.ts"), sid = (await call("POST", "/sessions", { url: siteUrl })).json.id;
  const run = await createRun({ sessionId: sid }), row = async () => (await dbm.db().query("SELECT state, run FROM app_test_sessions WHERE id=$1", [sid])).rows[0];
  await transition(run.id, "running", { attempt: 1, started: true }); assert.deepEqual([(await row()).state, (await row()).run], ["running", null]);
  await transition(run.id, "passed", { outcome: "completed", finished: true }, {}, { outcome: "completed", steps: [] });
  assert.deepEqual(await row(), { state: "completed", run: { outcome: "completed", steps: [] } });
});

test("paging: every session once, newest first, also when many were created at the same moment", { skip }, async () => {
  const ws = (await dbm.db().query("SELECT id FROM app_workspaces LIMIT 1")).rows[0].id;
  await dbm.db().query(`INSERT INTO app_test_sessions(id, workspace_id, target_url, state, intake, created_at)
    SELECT 'ts_page' || lpad(i::text, 4, '0'), $1, 'https://x.example/', 'ready', '{}', '2026-01-01 00:00:00.123456+00'::timestamptz + (i / 40) * interval '1 microsecond' FROM generate_series(1, 260) i`, [ws]);
  const seen: string[] = []; let cursor: string | null = null, pages = 0;
  do { const r: any = await call("GET", `/sessions?limit=50${cursor ? `&cursor=${cursor}` : ""}`); assert.equal(r.status, 200); seen.push(...r.json.items.map((x: { id: string }) => x.id)); cursor = r.json.next; pages++; } while (cursor && pages < 20);
  const all = Number((await dbm.db().query("SELECT count(*) FROM app_test_sessions")).rows[0].count);
  assert.equal(seen.length, all); assert.equal(new Set(seen).size, all); assert.ok(all > 200, "past the old limit of 200");
  assert.equal((await call("GET", "/sessions?limit=5&cursor=nonsense")).status, 400);
  assert.ok(Array.isArray((await call("GET", "/sessions")).json), "without a limit the answer keeps its old shape");
  assert.deepEqual((await call("GET", "/exports?limit=5")).json, { items: [], next: null });
});

test("rate limit: requests over the limit get 429 with Retry-After; wrong passwords lock that email and address", { skip }, async () => {
  const ai = await Promise.all(Array.from({ length: 32 }, () => call("POST", "/drafts/none/ai")));
  const over = ai.filter((r) => r.status === 429); assert.equal(over.length, 2, "30 in 10 minutes");
  assert.equal(over[0].json.code, "rate_limited"); assert.ok(Number(over[0].headers.get("retry-after")) > 0);
  for (let i = 0; i < 8; i++) assert.equal((await call("POST", "/auth/login", { email: "o@example.com", password: "wrong-pass-1" })).status, 401);
  assert.equal((await call("POST", "/auth/login", { email: "o@example.com", password: "Owner-pass-2026" })).status, 429);
  assert.equal((await call("POST", "/auth/login", { email: "other@example.com", password: "wrong-pass-1" })).status, 401, "other accounts are not affected");
});

test("rate limit counters: shared through Redis, and counted here while Redis is away", { skip: REDIS ? false : "TEST_REDIS_URL not set" }, async () => {
  const { bump, countOf, clearCount, overLimit } = await import("@qa/data/ratelimit.ts"), R = await import("@qa/data/redis.ts");
  try {
    process.env.REDIS_URL = REDIS!; const k = `t${process.pid}`;
    assert.equal((await bump(k, 60)).n, 1); await R.closeQuickRedis(); // as after a restart
    const c = await bump(k, 60); assert.equal(c.n, 2, "the count survives a restart"); assert.ok(c.ttl > 50 && c.ttl <= 60);
    await clearCount(k); assert.equal(await countOf(k), 0);
    await R.closeQuickRedis(); process.env.REDIS_URL = "redis://127.0.0.1:1";
    const t = Date.now(); for (let i = 0; i < 3; i++) assert.equal(await overLimit(`${k}x`, 3, 60), undefined);
    assert.ok((await overLimit(`${k}x`, 3, 60))! > 0, "still limited without Redis"); assert.ok(Date.now() - t < 8000, "and requests are not held up");
  } finally { await R.closeQuickRedis(); delete process.env.REDIS_URL; }
});

test("own health: p95, error rate, alerts once per problem, readiness and guarded metrics", { skip }, async () => {
  const O = await import("@qa/api/observe.ts"); O.resetStats();
  for (let i = 1; i <= 100; i++) O.record("GET /api/x", i * 10, i > 90 ? 500 : 200);
  O.record("POST /api/drafts/:id/ai", 60_000, 200);
  const h = O.httpStats(); assert.equal(h.p95, 950, "a slow model does not count as a slow app"); assert.equal(h.errors, 10);
  const up = { ok: true, checks: { database: "ok", redis: "off" } } as const;
  assert.deepEqual(O.problems(h, up).map((p) => p.key), ["errors"]);
  assert.deepEqual(O.problems(O.httpStats(), { ok: false, checks: { database: "down", redis: "ok" } }).map((p) => p.key), ["database", "errors"]);
  const got: { state: string; alert: string }[] = []; const hook = http.createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { got.push(JSON.parse(b)); s.end(); }); }).listen(0, "127.0.0.1"); await new Promise((r) => hook.once("listening", r));
  process.env.QA_OPS_WEBHOOK = `http://127.0.0.1:${(hook.address() as { port: number }).port}/`;
  const p = [{ key: "p95", text: "slow" }]; await O.raise(p); await O.raise(p); await O.raise([]);
  assert.deepEqual(got.map((g) => `${g.alert} ${g.state}`), ["p95 firing", "p95 resolved"]); hook.close(); delete process.env.QA_OPS_WEBHOOK;

  const app = Fastify(); O.observe(app, (a, b) => a === b); process.env.QA_METRICS_TOKEN = "metrics-token-for-tests";
  const ready = await app.inject("/readyz"); assert.equal(ready.statusCode, 200); assert.equal(ready.json().checks.database, "ok"); assert.ok(ready.headers["x-request-id"]);
  assert.equal((await app.inject("/metrics")).statusCode, 404, "numbers are not public");
  const m = await app.inject({ url: "/metrics", headers: { authorization: "Bearer metrics-token-for-tests" } }); assert.match(m.body, /qa_http_p95_ms 950/); assert.match(m.body, /qa_up\{service="database"\} 1/);
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  try { const r = await app.inject("/readyz"); assert.equal(r.statusCode, 503); assert.equal(r.json().checks.redis, "down"); assert.equal((await app.inject("/healthz")).statusCode, 200, "alive, but not ready"); }
  finally { delete process.env.REDIS_URL; await (await import("@qa/data/redis.ts")).closeQuickRedis(); await app.close(); delete process.env.QA_METRICS_TOKEN; }
});

test("structured logs: one JSON object per line, secrets removed, errors with their stack", async () => {
  const { spawnSync } = await import("node:child_process");
  const code = `import { structuredConsole, logEvent } from "@qa/core/log.ts"; import { redactConsole, registerSecrets } from "@qa/core/redaction.ts";
    registerSecrets("t", ["hunter2-secret"]); structuredConsole("api"); redactConsole();
    console.log("hello", 3, "hunter2-secret"); console.error("[api]", new Error("bad hunter2-secret")); logEvent("info", "request", { route: "GET /x", status: 200, note: "hunter2-secret" });`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, QA_LOG_FORMAT: "json" } });
  const lines = `${r.stdout}${r.stderr}`.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3, r.stderr); assert.ok(!JSON.stringify(lines).includes("hunter2-secret"));
  assert.ok(lines.every((l) => l.time && l.service === "api")); const e = lines.find((l) => l.level === "error"); assert.match(e.err.stack, /Error: bad/);
  assert.equal(lines.find((l) => l.msg === "request").route, "GET /x");
});
