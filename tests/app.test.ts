import { test, before, after } from "node:test";
import { resetAppSchema } from "./db-reset.ts";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import Fastify from "fastify";
import { startMockOidc } from "./mock-oidc.ts";

/**
 * Web-app API tests against a real PostgreSQL (TEST_DATABASE_URL; its app_* tables are dropped first).
 * Covers accounts, roles, CSRF, SSO (mock OIDC provider), the encrypted vault, workspace isolation and the intake state machine.
 */
const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : "TEST_DATABASE_URL not set";

let base = "", server: http.Server, site: http.Server, siteUrl = "", oidc: Awaited<ReturnType<typeof startMockOidc>>;
let mod: { db: typeof import("@qa/data/db.ts"); vault: typeof import("@qa/data/vault.ts"); oidc: typeof import("@qa/api/oidc.ts") };

class Client {
  jar = "";
  constructor(public csrf = true, public origin?: string) {}
  async req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { ...extra };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.csrf && method !== "GET") headers["x-qa-csrf"] = "1";
    if (this.origin) headers.origin = this.origin;
    if (this.jar) headers.cookie = this.jar;
    const r = await fetch(`${base}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    this.take(r);
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any, location: r.headers.get("location") ?? "" };
  }
  take(r: Response) { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); this.jar = kv.endsWith("=") ? "" : kv; } }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b?: unknown) => this.req("POST", p, b ?? {});
}

before(async () => {
  if (!DB) return;
  process.env.DATABASE_URL = DB;
  process.env.QA_VAULT_KEY = crypto.randomBytes(32).toString("hex"); process.env.QA_GRID = "0"; // web runs here do not start the Docker grid
  process.env.QA_ALLOW_PRIVATE = "1"; // the probe target is a local test server
  process.env.QA_WEB_WORKER = "0"; delete process.env.REDIS_URL; // these tests stop at "queued"; live runs are covered in app-run.test.ts
  oidc = await startMockOidc({
    "sso@example.com": { sub: "u-sso-1", email: "sso@example.com", name: "Sso User", email_verified: true },
    "stranger@example.com": { sub: "u-x", email: "stranger@example.com", name: "Stranger", email_verified: true },
    "unverified@example.com": { sub: "u-uv", email: "unverified@example.com", name: "Unverified", email_verified: false },
  });
  process.env.OIDC_ISSUER = oidc.issuer; process.env.OIDC_CLIENT_ID = "qa-web"; process.env.OIDC_CLIENT_SECRET = "test-secret";
  mod = { db: await import("@qa/data/db.ts"), vault: await import("@qa/data/vault.ts"), oidc: await import("@qa/api/oidc.ts") };
  await resetAppSchema(mod.db.db());
  await mod.db.migrate();
  const { appRoutes } = await import("@qa/api/routes.ts");
  const app = Fastify({ forceCloseConnections: true }); await app.register(appRoutes, { prefix: "/api" });
  await app.listen({ port: 0, host: "127.0.0.1" }); server = app.server;
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.APP_ORIGIN = base; // SSO redirects come back to this server
  site = http.createServer((_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end("<html><head><title>Test Shop</title></head><body><form><input type=email><input type=password><button>Log in</button></form><a href=/signup>Sign up</a><a href=/cart>Cart</a><button>Checkout</button><script src=https://checkout.razorpay.com/v1/checkout.js></script></body></html>"); });
  site.listen(0, "127.0.0.1"); await new Promise((r) => site.once("listening", r));
  siteUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
});
after(async () => { server?.close(); site?.close(); await oidc?.close(); await mod?.db.closeDb(); });

const owner = new Client(), admin = new Client(), member = new Client();
const OWNER_PW = "Owner-pass-2026", TEMP = "Temp-pass-2026", NEXT = "Member-pass-2026";

test("bootstrap: needs CSRF header, a strong password, and only works once", { skip }, async () => {
  assert.equal((await owner.get("/auth/status")).json.setupNeeded, true);
  assert.equal((await new Client(false).post("/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: OWNER_PW })).status, 403, "no CSRF header");
  assert.equal((await new Client(true, "https://evil.example").post("/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: OWNER_PW })).status, 403, "foreign Origin");
  assert.equal((await owner.post("/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: "short1" })).status, 400);
  const r = await owner.post("/auth/bootstrap", { email: "Owner@Example.com", name: "Owner", password: OWNER_PW, workspace: "QA team" });
  assert.equal(r.status, 201);
  assert.ok(owner.jar.startsWith("qa_session="));
  assert.equal((await new Client().post("/auth/bootstrap", { email: "x@example.com", name: "X", password: OWNER_PW })).status, 409);
  const me = await owner.get("/me");
  assert.equal(me.json.user.email, "owner@example.com");
  assert.equal(me.json.user.role, "owner");
  const row = (await mod.db.db().query("SELECT password_hash FROM app_users WHERE email='owner@example.com'")).rows[0];
  assert.match(row.password_hash, /^scrypt\$/); assert.ok(!row.password_hash.includes(OWNER_PW));
  const sess = (await mod.db.db().query("SELECT token_hash FROM app_auth_sessions")).rows;
  assert.ok(sess.every((s) => !owner.jar.includes(s.token_hash)), "raw session token is not stored");
});

test("login, logout, wrong password, unauthenticated access", { skip }, async () => {
  const c = new Client();
  assert.equal((await c.get("/me")).status, 401);
  assert.equal((await c.post("/auth/login", { email: "owner@example.com", password: "wrong-password-1" })).status, 401);
  assert.equal((await c.post("/auth/login", { email: "nobody@example.com", password: OWNER_PW })).status, 401);
  assert.equal((await c.post("/auth/login", { email: "OWNER@example.com", password: OWNER_PW })).status, 200);
  assert.equal((await c.get("/me")).status, 200);
  await c.post("/auth/logout");
  assert.equal((await c.get("/me")).status, 401);
});

test("sign-up: a new account gets its own workspace as owner; duplicates, weak passwords and a closed sign-up are refused", { skip }, async () => {
  const st = await new Client().get("/auth/status");
  assert.equal(st.json.signup, true, "sign-up is open by default");
  assert.equal((await new Client(false).post("/auth/signup", { email: "new@example.com", name: "New", password: "New-person-2026" })).status, 403, "no CSRF header");
  assert.equal((await new Client().post("/auth/signup", { email: "new@example.com", name: "New", password: "short1" })).status, 400);
  assert.equal((await new Client().post("/auth/signup", { email: "OWNER@example.com", name: "Again", password: "New-person-2026" })).status, 409, "an existing email cannot sign up again");
  const c = new Client();
  const r = await c.post("/auth/signup", { email: "New@Example.com", name: "New Person", password: "New-person-2026" });
  assert.equal(r.status, 201);
  const me = await c.get("/me");
  assert.equal(me.json.user.email, "new@example.com");
  assert.equal(me.json.user.role, "owner", "owner of their own workspace");
  assert.deepEqual(me.json.workspaces.map((w: { name: string }) => w.name), ["New's workspace"]);
  const owner = new Client(); await owner.post("/auth/login", { email: "owner@example.com", password: OWNER_PW });
  assert.ok(!(await owner.get("/members")).json.some((m: { email: string }) => m.email === "new@example.com"), "not added to anyone else's workspace");
  process.env.QA_SIGNUP = "off";
  try {
    assert.equal((await new Client().get("/auth/status")).json.signup, false);
    const closed = await new Client().post("/auth/signup", { email: "late@example.com", name: "Late", password: "Late-person-2026" });
    assert.equal(closed.status, 403); assert.match(closed.json.error, /Ask a workspace admin/);
  } finally { delete process.env.QA_SIGNUP; }
});

test("roles: admin invites with a temporary password, member must change it and cannot manage people", { skip }, async () => {
  assert.equal((await owner.post("/members", { email: "admin@example.com", name: "Admin", role: "admin", tempPassword: TEMP })).status, 201);
  assert.equal((await admin.post("/auth/login", { email: "admin@example.com", password: TEMP })).status, 200);
  assert.equal((await admin.get("/members")).json.code, "must_change_password");
  assert.equal((await admin.post("/auth/password", { current: TEMP, next: "Admin-pass-2026" })).status, 200);
  assert.equal((await admin.get("/members")).status, 200);
  assert.equal((await admin.post("/members", { email: "boss@example.com", role: "owner", tempPassword: TEMP })).status, 403, "admins cannot create owners");
  assert.equal((await admin.post("/members", { email: "member@example.com", name: "Member", role: "member", tempPassword: TEMP })).status, 201);
  await member.post("/auth/login", { email: "member@example.com", password: TEMP });
  await member.post("/auth/password", { current: TEMP, next: NEXT });
  assert.equal((await member.post("/members", { email: "z@example.com", role: "member", tempPassword: TEMP })).status, 403);
  const ownerId = (await owner.get("/me")).json.user.id;
  assert.equal((await owner.req("PATCH", `/members/${ownerId}`, { role: "member" })).status, 409, "last owner cannot step down");
});

test("SSO: invited user signs in via OIDC (PKCE, nonce, JWKS); strangers, unverified emails and replays are refused", { skip }, async () => {
  assert.deepEqual((await owner.get("/auth/status")).json.sso, { label: "Single sign-on" });
  await owner.post("/members", { email: "sso@example.com", name: "Sso", role: "member" }); // SSO-only invite
  await owner.post("/members", { email: "unverified@example.com", name: "Uv", role: "member" });
  async function ssoAs(email: string) {
    const c = new Client();
    const start = await c.get("/auth/sso/start");
    assert.equal(start.status, 302);
    const auth = new URL(start.location); assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    auth.searchParams.set("login_hint", email);
    const idp = await fetch(auth, { redirect: "manual" });
    const cb = new URL(idp.headers.get("location")!);
    const back = await c.req("GET", cb.pathname.replace(/^\/api/, "") + cb.search);
    return { c, back, cb };
  }
  const ok = await ssoAs("sso@example.com");
  assert.equal(ok.back.status, 302); assert.equal(ok.back.location, `${base}/`);
  const me = await ok.c.get("/me");
  assert.equal(me.json.user.email, "sso@example.com"); assert.equal(me.json.user.sso, true);
  const replay = await new Client().req("GET", ok.cb.pathname.replace(/^\/api/, "") + ok.cb.search);
  assert.match(decodeURIComponent(replay.location), /expired or was already used/);
  assert.match(decodeURIComponent((await ssoAs("stranger@example.com")).back.location), /ask a workspace admin to invite you/);
  assert.match(decodeURIComponent((await ssoAs("unverified@example.com")).back.location), /verified email/);
  oidc.opts.wrongNonce = true;
  assert.match(decodeURIComponent((await ssoAs("sso@example.com")).back.location), /nonce mismatch/);
  oidc.opts.wrongNonce = false; oidc.opts.wrongAudience = true;
  assert.match(decodeURIComponent((await ssoAs("sso@example.com")).back.location), /error=.*aud/);
  oidc.opts.wrongAudience = false;
});

test("vault: encrypted at rest, masked in the API, isolated per workspace", { skip }, async () => {
  const put = await member.post("/vault", { name: "shop.password", kind: "password", value: "S3cret-Value!" });
  assert.equal(put.status, 201); assert.equal(put.json.hint, "••••••••");
  await member.post("/vault", { name: "shop.username", kind: "username", value: "tester@example.com" });
  const list = await owner.get("/vault");
  assert.equal(list.json.length, 2);
  assert.ok(!JSON.stringify(list.json).includes("S3cret") && !JSON.stringify(list.json).includes("tester@"));
  assert.equal(list.json.find((v: { kind: string }) => v.kind === "username").hint, "t•••@e•••.com");
  const row = (await mod.db.db().query("SELECT * FROM app_vault WHERE name='shop.password'")).rows[0];
  assert.ok(!row.ciphertext.includes("S3cret") && !Buffer.from(row.ciphertext, "base64").toString().includes("S3cret"));
  const ws = (await owner.get("/me")).json.workspaceId;
  assert.deepEqual(await mod.vault.revealForRun(ws, [row.id]), { "shop.password": "S3cret-Value!" });
  await mod.db.db().query("UPDATE app_vault SET name='renamed' WHERE id=$1", [row.id]);
  await assert.rejects(mod.vault.revealForRun(ws, [row.id]), "ciphertext is bound to its name (AAD)");
  await mod.db.db().query("UPDATE app_vault SET name='shop.password' WHERE id=$1", [row.id]);
  // another workspace sees nothing
  assert.equal((await member.post("/workspaces", { name: "Side project" })).status, 201);
  assert.equal((await member.get("/vault")).json.length, 0);
  assert.equal((await member.req("DELETE", `/vault/${row.id}`)).status, 404);
  const wss = (await member.get("/me")).json.workspaces;
  await member.post(`/workspaces/${wss.find((w: { name: string }) => w.name === "QA team").id}/switch`);
  assert.equal((await member.get("/vault")).json.length, 2);
  assert.equal((await member.post(`/workspaces/ws_notmine/switch`)).status, 403);
});

test("intake: probe -> targeted questions -> answers (credentials into vault) -> ready -> queued", { skip }, async () => {
  delete process.env.QA_ALLOW_PRIVATE;
  assert.match((await member.post("/sessions", { url: "http://127.0.0.1:9/" })).json.error, /Private and local addresses are blocked/);
  assert.equal((await member.post("/sessions", { url: "file:///etc/passwd" })).status, 400);
  process.env.QA_ALLOW_PRIVATE = "1";
  const s = await member.post("/sessions", { url: siteUrl });
  assert.equal(s.status, 201, JSON.stringify(s.json));
  assert.equal(s.json.state, "clarifying");
  const p = s.json.intake.probe;
  assert.equal(p.status, 200); assert.equal(p.title, "Test Shop");
  assert.ok(p.hasLogin && p.hasSignup && p.hasCart && p.hasCheckout); assert.deepEqual(p.payments, ["razorpay"]);
  assert.deepEqual(s.json.intake.questions.map((q: { id: string }) => q.id), ["authorized", "flows", "credentials", "secondAccount", "uploadApproval", "activeSecurity", "crossAccountWrites", "regularAccount", "activeForms", "emailInbox", "signup", "placeOrder", "modules", "scanProfile", "apiSpec", "repository", "pullRequest", "apiHosts", "load", "fullRetest", "requirements", "expected"]);
  const id = s.json.id;
  assert.equal((await member.post(`/sessions/${id}/start`)).status, 409, "cannot start before answering");
  assert.equal((await member.post(`/sessions/${id}/answers`, { answers: { authorized: false } })).status, 400);
  const partial = await member.post(`/sessions/${id}/answers`, { answers: { flows: ["public", "auth", "journey"] } });
  assert.equal(partial.json.state, "clarifying");
  assert.match(partial.json.messages.at(-1).body.text, /^Still needed/);
  // Scope allowlist: a member cannot add a new site by confirming; an admin confirms it first (Settings → Allowed sites).
  const denied = await member.post(`/sessions/${id}/answers`, { answers: { authorized: true } });
  assert.equal(denied.status, 403); assert.match(denied.json.error, /not on this workspace's list of allowed sites/);
  assert.equal((await member.post("/settings/domains", { host: siteUrl, confirm: true })).status, 403, "members cannot add sites");
  const admin = new Client(); await admin.post("/auth/login", { email: "admin@example.com", password: "Admin-pass-2026" });
  assert.equal((await admin.post("/settings/domains", { host: siteUrl })).status, 400, "adding needs the ownership confirmation");
  const added = await admin.post("/settings/domains", { host: siteUrl, confirm: true });
  assert.equal(added.status, 201); assert.ok(added.json.domains.some((d: { host: string }) => d.host === new URL(siteUrl).hostname));
  const done = await member.post(`/sessions/${id}/answers`, { answers: {
    authorized: true, placeOrder: "no", expected: "Cart total adds shipping once",
    credentials: { mode: "new", label: "testshop", username: "qa.user@example.com", password: "Intake-Pass-77" } } });
  assert.equal(done.json.state, "ready", JSON.stringify(done.json.messages.at(-1)));
  assert.match(done.json.messages.at(-1).body.text, /I will stop before placing any order/);
  const all = JSON.stringify(done.json);
  assert.ok(!all.includes("Intake-Pass-77") && !all.includes("qa.user@example.com"), "credentials never appear in the session or messages");
  assert.ok((await member.get("/vault")).json.some((v: { name: string }) => v.name === "testshop.password"));
  const other = await new Client(); await other.post("/auth/login", { email: "admin@example.com", password: "Admin-pass-2026" });
  assert.equal((await other.get(`/sessions/${id}`)).status, 200, "same workspace can open it");
  const q = await member.post(`/sessions/${id}/start`);
  assert.equal(q.json.state, "queued");
  assert.equal((await member.post(`/sessions/${id}/start`)).status, 409);
  assert.equal((await member.post(`/sessions/${id}/answers`, { answers: { placeOrder: "cod" } })).status, 409, "plan is frozen once queued");
  const rows = (await member.get("/sessions")).json;
  assert.equal(rows[0].id, id); assert.equal(rows[0].state, "queued");
  const audit = (await owner.get("/audit")).json.map((a: { action: string }) => a.action);
  for (const a of ["bootstrap", "member.invite", "vault.put", "session.create", "session.start"]) assert.ok(audit.includes(a), a);
  assert.equal((await member.get("/audit")).status, 403);
});

test("intake chat: free text answers the open text question, then gets fixed QA-only replies", { skip }, async () => {
  const s = await owner.post("/sessions", { url: siteUrl });
  const r = await owner.post(`/sessions/${s.json.id}/messages`, { text: "check the login error message" });
  assert.equal(r.json.intake.answers.expected, "check the login error message");
  const r2 = await owner.post(`/sessions/${s.json.id}/messages`, { text: "write me a poem" });
  assert.match(r2.json.messages.at(-1).body.text, /answer the questions above/);
});
