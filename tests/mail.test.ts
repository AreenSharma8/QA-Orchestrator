import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import crypto from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { resetAppSchema } from "./db-reset.ts";

/** Forgotten passwords and alert e-mails, against a small SMTP server in this process. Own "<db>_mail" database. */
const BASE_DB = process.env.TEST_DATABASE_URL, skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
const inbox: { to: string[]; raw: string; text: string }[] = [];
let smtp: net.Server, app: ReturnType<typeof Fastify>, base = "", dbm: typeof import("@qa/data/db.ts");
const OLD = "Owner-pass-2026", NEW = "Fresh-pass-2027";

const smtpServer = () => net.createServer((s) => {
  let buf = "", data = false, to: string[] = []; s.on("error", () => {}); s.write("220 test\r\n");
  s.on("data", (d) => {
    buf += d.toString("utf8");
    for (;;) {
      if (data) {
        const end = buf.indexOf("\r\n.\r\n"); if (end < 0) return;
        const raw = buf.slice(0, end); buf = buf.slice(end + 5); data = false;
        const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
        inbox.push({ to, raw, text: /quoted-printable/i.test(raw) ? body.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) : body }); to = []; s.write("250 ok\r\n"); continue;
      }
      const i = buf.indexOf("\r\n"); if (i < 0) return;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (/^RCPT TO:<(.+?)>/i.test(line)) to.push(/<(.+?)>/.exec(line)![1]);
      if (/^DATA/i.test(line)) { data = true; s.write("354 go\r\n"); } else if (/^QUIT/i.test(line)) { s.end("221 bye\r\n"); return; } else s.write("250 ok\r\n");
    }
  });
});
const call = async (method: string, p: string, body?: unknown, cookie = "") => {
  const r = await fetch(`${base}/api${p}`, { method, headers: { "x-qa-csrf": "1", cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json().catch(() => undefined)) as any, cookie: r.headers.getSetCookie()[0]?.split(";")[0] ?? "" };
};
const mails = async (n: number) => { for (let i = 0; i < 100 && inbox.length < n; i++) await new Promise((r) => setTimeout(r, 50)); assert.equal(inbox.length, n); return inbox[n - 1]; };
const tokenIn = (t: string) => /\/reset#token=([\w-]+)/.exec(t)![1];

before(async () => {
  if (!BASE_DB) return;
  delete process.env.REDIS_URL;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_mail`, admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end(); u.pathname = `/${name}`;
  smtp = smtpServer().listen(0, "127.0.0.1"); await new Promise((r) => smtp.once("listening", r));
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_WEB_WORKER: "0", QA_GRID: "0", QA_SMTP_URL: `smtp://127.0.0.1:${(smtp.address() as net.AddressInfo).port}` });
  dbm = await import("@qa/data/db.ts"); await resetAppSchema(dbm.db()); await dbm.migrate();
  app = Fastify({ forceCloseConnections: true }); await app.register((await import("@qa/api/routes.ts")).appRoutes, { prefix: "/api" });
  base = await app.listen({ port: 0, host: "127.0.0.1" }); process.env.APP_ORIGIN = base;
});
after(async () => { await app?.close(); smtp?.close(); await dbm?.closeDb(); });

test("forgotten password: one link by e-mail, used once, signs out everywhere; unknown addresses get the same answer", { skip }, async () => {
  const boot = await call("POST", "/auth/bootstrap", { email: "o@example.com", name: "O", password: OLD });
  assert.equal(boot.status, 201); assert.equal((await call("GET", "/auth/status")).json.reset, true);
  const known = await call("POST", "/auth/forgot", { email: "O@example.com" }), first = tokenIn((await mails(1)).text);
  assert.deepEqual(inbox[0].to, ["o@example.com"]); assert.ok(!inbox[0].text.includes(OLD));
  const unknown = await call("POST", "/auth/forgot", { email: "nobody@example.com" });
  assert.deepEqual([known.status, known.json], [unknown.status, unknown.json]);
  await call("POST", "/auth/forgot", { email: "o@example.com" });
  const second = tokenIn((await mails(2)).text); // two in all: the unknown address got none
  assert.equal((await call("POST", "/auth/reset", { token: first, next: NEW })).status, 400, "a newer link replaces the older one");
  assert.equal((await call("POST", "/auth/reset", { token: second, next: "short" })).status, 400);
  assert.equal((await dbm.db().query("SELECT 1 FROM app_password_resets WHERE token_hash=$1", [second])).rowCount, 0, "only the hash is stored");
  assert.equal((await call("GET", "/me", undefined, boot.cookie)).status, 200);
  assert.equal((await call("POST", "/auth/reset", { token: second, next: NEW })).status, 200, "a refused password does not use the link up");
  assert.equal((await call("GET", "/me", undefined, boot.cookie)).status, 401, "signed out everywhere");
  assert.equal((await call("POST", "/auth/reset", { token: second, next: NEW })).status, 400, "works once");
  assert.equal((await call("POST", "/auth/login", { email: "o@example.com", password: OLD })).status, 401);
  assert.equal((await call("POST", "/auth/login", { email: "o@example.com", password: NEW })).status, 200);
});

test("forgotten password: expired links are refused; accounts with single sign-on only and disabled ones get none", { skip }, async () => {
  const { resetLink } = await import("@qa/api/reset.ts"), q = (s: string, p: unknown[] = []) => dbm.db().query(s, p);
  const token = tokenIn((await resetLink("o@example.com"))!.link);
  await q("UPDATE app_password_resets SET expires_at = now() - interval '1 minute'");
  assert.match((await call("POST", "/auth/reset", { token, next: NEW })).json.error, /expired/);
  await q("INSERT INTO app_users(id,email,name) VALUES ('usr_sso','sso@example.com','S')");
  assert.equal(await resetLink("sso@example.com"), undefined);
  await q("INSERT INTO app_users(id,email,name,password_hash,active) VALUES ('usr_off','off@example.com','X','x',false)");
  assert.equal(await resetLink("off@example.com"), undefined);
});

test("changing the password while signed in cancels an open reset link", { skip }, async () => {
  const { resetLink } = await import("@qa/api/reset.ts"), token = tokenIn((await resetLink("o@example.com"))!.link);
  const me = await call("POST", "/auth/login", { email: "o@example.com", password: NEW });
  assert.equal((await call("POST", "/auth/password", { current: NEW, next: OLD }, me.cookie)).status, 200);
  assert.equal((await call("POST", "/auth/reset", { token, next: NEW })).status, 400);
});

test("alert e-mails: an admin sets the addresses and can send a test; both settings are kept apart", { skip }, async () => {
  const c = (await call("POST", "/auth/login", { email: "o@example.com", password: OLD })).cookie, n = inbox.length;
  assert.equal((await call("POST", "/settings/alerts/test", {}, c)).status, 400, "no address yet");
  assert.equal((await call("POST", "/settings/alerts", { emails: ["not an address"] }, c)).status, 400);
  assert.equal((await call("POST", "/settings/alerts", { webhook: "https://hooks.example.com/x" }, c)).status, 200);
  const s = await call("POST", "/settings/alerts", { emails: ["qa@example.com", "QA@example.com", "dev@example.com"] }, c);
  assert.deepEqual(s.json, { webhook: "https://hooks.example.com/x", emails: ["qa@example.com", "dev@example.com"], mail: true });
  assert.equal((await call("POST", "/settings/alerts/test", {}, c)).status, 200);
  assert.deepEqual((await mails(n + 1)).to, ["qa@example.com", "dev@example.com"]);
});

test("without a mail server: reset is not offered and nothing breaks", { skip }, async () => {
  const url = process.env.QA_SMTP_URL, n = inbox.length; delete process.env.QA_SMTP_URL;
  try {
    assert.equal((await call("GET", "/auth/status")).json.reset, false);
    assert.equal((await call("POST", "/auth/forgot", { email: "o@example.com" })).status, 200); assert.equal(inbox.length, n);
  } finally { process.env.QA_SMTP_URL = url; }
});

test("an alert is e-mailed when it opens and when it resolves; a mail server that is down does not break the run", { skip }, async () => {
  const { notify } = await import("@qa/data/schedules.ts"), q = (s: string, p: unknown[] = []) => dbm.db().query(s, p), n = inbox.length, log = console.log; console.log = () => {};
  const ws = (await q("SELECT id FROM app_workspaces LIMIT 1")).rows[0].id;
  await q("INSERT INTO app_test_sessions(id,workspace_id,target_url,state) VALUES ('ts_mail',$1,'https://shop.example.com/','ready')", [ws]);
  await q("INSERT INTO app_schedules(id,workspace_id,session_id,every_minutes) VALUES ('sch_mail',$1,'ts_mail',60)", [ws]);
  const a = (await q("INSERT INTO app_alerts(id,workspace_id,schedule_id,project,key,title,state,seen,runs) VALUES ('alr_mail',$1,'sch_mail','shop.example.com','k','HTTP 500 on /cart','open',2,'{}') RETURNING *", [ws])).rows[0];
  await dbm.db().query("UPDATE app_settings SET value = value - 'webhook' WHERE key='alerts'");
  try {
    assert.equal((await notify(a, "alert.opened")).notified["alert.opened.email"], "sent");
    const m = await mails(n + 1); assert.match(m.raw, /Subject: Problem on shop\.example\.com: HTTP 500 on \/cart/); assert.match(m.text, /2 of the last scheduled runs/);
    await notify(a, "alert.resolved"); assert.match((await mails(n + 2)).raw, /Subject: Resolved on shop/);
    const url = process.env.QA_SMTP_URL; process.env.QA_SMTP_URL = "smtp://127.0.0.1:1";
    try { assert.match(String((await notify(a, "alert.opened")).notified["alert.opened.email"]), /^error: /); } finally { process.env.QA_SMTP_URL = url; }
  } finally { console.log = log; }
});
