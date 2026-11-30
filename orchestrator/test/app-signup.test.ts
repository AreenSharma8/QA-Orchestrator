import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import pg from "pg";
import { startForeverShop } from "./fixtures/forever-shop.ts";

/**
 * Login -> (not registered) -> sign up -> log in -> home page, on a local shop built like the Forever storefront.
 * Needs TEST_DATABASE_URL ("<db>_signup" is used). Test values only.
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
const ACCOUNT = { name: "Areen", username: "areen.qa@example.test", password: "Test-Pass-123" };
let base = "", server: http.Server, outRoot = "", shop: Awaited<ReturnType<typeof startForeverShop>>, slowShop: Awaited<ReturnType<typeof startForeverShop>>, liveShop: Awaited<ReturnType<typeof startForeverShop>>, downShop: Awaited<ReturnType<typeof startForeverShop>>;
let mods: { db: typeof import("../src/app/db.ts"); jobs: typeof import("../src/app/jobs.ts"); bus: typeof import("../src/app/bus.ts") };
let jar = "";
async function call(method: string, p: string, body?: unknown) {
  const r = await fetch(`${base}/api${p}`, { method, headers: { "x-qa-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(jar ? { cookie: jar } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie()) jar = c.split(";")[0];
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
}

before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_signup`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end(); u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_ALLOW_PRIVATE: "1", QA_WEB_AGENT: "0", QA_ZAP: "0", QA_WEB_QUEUE: `qa-web-signup-${process.pid}` });
  delete process.env.REDIS_URL; delete process.env.QA_WEB_WORKER;
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-signup-runs-")); process.env.QA_WEB_RUNS_DIR = outRoot;
  mods = { db: await import("../src/app/db.ts"), jobs: await import("../src/app/jobs.ts"), bus: await import("../src/app/bus.ts") };
  await mods.db.db().query("DROP TABLE IF EXISTS app_drafts, app_settings, app_messages, app_test_sessions, app_vault, app_oidc_states, app_auth_sessions, app_memberships, app_workspaces, app_users, app_audit CASCADE");
  await mods.db.migrate();
  const { appRouter } = await import("../src/app/routes.ts");
  const app = express(); app.use(express.json()); app.use("/api", appRouter());
  server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  shop = await startForeverShop();
  slowShop = await startForeverShop(0, { brokenProducts: true, loginDelayMs: 5000 }); // like the live site: a product-list error toast and a slow login API
  liveShop = await startForeverShop(0, { liveLike: true, registerTimeouts: 1 }); // the live front end: inputs without name attributes; backend DB waking up
  downShop = await startForeverShop(0, { liveLike: true, registerTimeouts: 99 });
  await call("POST", "/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: "Owner-pass-2026", workspace: "QA" });
});
after(async () => { server?.close(); shop?.close(); slowShop?.close(); liveShop?.close(); downShop?.close(); await mods?.jobs.stopJobs(); await mods?.bus.closeBus(); await mods?.db.closeDb(); if (outRoot) fs.rmSync(outRoot, { recursive: true, force: true }); });

async function run(credentials: Record<string, unknown>, signup: "yes" | "no" | "first", url = shop.url, flows = ["auth"]) {
  const s = await call("POST", "/sessions", { url });
  assert.ok(s.json.intake.questions.some((q: { id: string }) => q.id === "signup"), "the intake asks about sign-up");
  const asked = new Set((s.json.intake.questions as { id: string }[]).map((q) => q.id));
  const all: Record<string, unknown> = { authorized: true, flows, credentials, signup, placeOrder: "no", expected: "" };
  const a = await call("POST", `/sessions/${s.json.id}/answers`, { answers: Object.fromEntries(Object.entries(all).filter(([k]) => asked.has(k))) });
  assert.equal(a.json.state, "ready", JSON.stringify(a.json.messages?.at(-1)));
  await call("POST", `/sessions/${s.json.id}/start`);
  for (let i = 0; i < 180; i++) {
    const r = await call("GET", `/sessions/${s.json.id}`);
    if (!["queued", "running"].includes(r.json.state)) return r.json;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("run did not finish");
}
const texts = (s: any) => s.run.steps.map((x: { text: string }) => x.text) as string[];
const idx = (t: string[], re: RegExp) => t.findIndex((x) => re.test(x));

test("not registered: log in -> sign up with name, email, password -> log in -> home page", { skip, timeout: 240_000 }, async () => {
  const s = await run({ mode: "new", label: "kana", ...ACCOUNT }, "yes");
  const t = texts(s);
  const order = [/^Step 1 · Log in/, /^Login did not succeed: "User doesn't exists"/, /^Step 2 · The account is not registered/, /^Sign-up form found/, /^Filled name, email and password/, /^Account created/,
    /signed the new account in directly.*clearing the session/, /^Step 3 · Log in with the new account/, /^Logged in with the new account/, /^Step 4 · Home page after login/, /^Opened the home page/];
  let last = -1;
  for (const re of order) { const k = idx(t, re); assert.ok(k > last, `${re} after the previous step:\n${t.join("\n")}`); last = k; }
  assert.equal(s.run.login, "passed");
  assert.deepEqual(shop.users.get(ACCOUNT.username), { name: ACCOUNT.name, password: ACCOUNT.password }, "the account was created with the saved name, email and password");
  assert.ok(shop.calls.includes("POST /api/user/register") && shop.calls.filter((c) => c === "POST /api/user/login").length === 2);
  const defects = (await call("GET", `/sessions/${s.id}/defects`)).json as any[];
  assert.ok(!defects.some((d) => /Login|Sign-up/.test(d.title)), JSON.stringify(defects.map((d) => d.title)));
  const stored = JSON.stringify(s);
  assert.ok(!stored.includes(ACCOUNT.password) && !stored.includes(ACCOUNT.username), "no account values in the stored run");
  assert.equal(s.intake.plan.allowSignup, true); assert.match(s.messages.find((m: any) => /Plan for/.test(m.body.text)).body.text, /sign up with it first, then log in and open the home page/);
});

test("already registered: logs in directly, no second sign-up", { skip, timeout: 240_000 }, async () => {
  const vault = (await call("GET", "/vault")).json as any[];
  const before = shop.calls.filter((c) => c === "POST /api/user/register").length;
  const s = await run({ mode: "vault", usernameId: vault.find((v) => v.name === "kana.username").id, passwordId: vault.find((v) => v.name === "kana.password").id }, "yes");
  const t = texts(s);
  assert.ok(idx(t, /^Logged in \(now at \/\)/) > idx(t, /^Step 1 · Log in/), t.join("\n"));
  assert.equal(idx(t, /^Step 2 · The account is not registered/), -1, "no sign-up step");
  assert.ok(idx(t, /^Step 2 · Home page after login/) > idx(t, /^Logged in/), t.join("\n"));
  assert.equal(shop.calls.filter((c) => c === "POST /api/user/register").length, before);
});

test("sign-up not allowed: the failed login is reported with the site's message and a hint", { skip, timeout: 240_000 }, async () => {
  const s = await run({ mode: "new", label: "ghost", name: "Ghost", username: "ghost@example.test", password: "Ghost-Pass-123" }, "no");
  assert.equal(s.run.login, "failed");
  const d = ((await call("GET", `/sessions/${s.id}/defects`)).json as any[]).find((x) => /^Login with the test account failed/.test(x.title));
  assert.ok(d, "login failure reported"); assert.match(d.title, /User doesn't exists/); assert.match(d.detail, /allow sign-up in the intake/);
  assert.ok(!shop.users.has("ghost@example.test"), "no account created without permission");
});

test("wrong password: never signs up, reports the site's message", { skip, timeout: 240_000 }, async () => {
  const s = await run({ mode: "new", label: "wrongpw", name: "Areen", username: ACCOUNT.username, password: "Not-The-Password-1" }, "yes");
  const t = texts(s);
  assert.equal(idx(t, /^Step 2 · The account is not registered/), -1, "a wrong password never triggers a sign-up");
  const d = ((await call("GET", `/sessions/${s.id}/defects`)).json as any[]).find((x) => /^Login with the test account failed/.test(x.title));
  assert.ok(d && /Invalid credentials/.test(d.title), JSON.stringify(d));
});

test("slow login API and an unrelated error toast already on screen: waits for the login's own answer", { skip, timeout: 240_000 }, async () => {
  const s = await run({ mode: "new", label: "slow", name: "Slow", username: "slow@example.test", password: "Slow-Pass-123" }, "yes", slowShop.url);
  const t = texts(s);
  assert.ok(idx(t, /^Login did not succeed: "User doesn't exists"/) > 0, `the login API's answer (after 5 s), not the product-list toast:\n${t.join("\n")}`);
  assert.ok(!t.some((x) => /Login did not succeed: "Operation/.test(x)), "the old toast is not taken as the login answer");
  assert.ok(idx(t, /^Logged in with the new account/) > idx(t, /^Account created/), t.join("\n"));
  assert.equal(s.run.login, "passed");
  const net = (await call("GET", `/sessions/${s.id}/network`)).json as any[];
  assert.ok(net.filter((n) => n.url.endsWith("/api/user/login")).every((n) => n.status === 200), "login requests completed, none aborted");
});

test("create the account first (Create account on the login page) -> log in -> home page; UI review, security check, one PDF", { skip, timeout: 240_000 }, async () => {
  const acc = { name: "Areen", username: "first.qa@example.test", password: "First-Pass-123" };
  const s = await run({ mode: "new", label: "first", ...acc }, "first", shop.url, ["auth", "security"]);
  const t = texts(s);
  const order = [/^Login form found/, /^Step 1 · Create the account/, /^Sign-up form found/, /^Account created/, /^Step 2 · Log in with the account/, /^Logged in \(now at \/\)/, /^Step 3 · Home page after login/, /^Opened the home page/, /^Security check done/];
  let last = -1;
  for (const re of order) { const k = idx(t, re); assert.ok(k > last, `${re} after the previous step:\n${t.join("\n")}`); last = k; }
  assert.equal(s.run.login, "passed");
  assert.deepEqual(shop.users.get(acc.username), { name: acc.name, password: acc.password });
  assert.match(s.messages.find((m: any) => /Plan for/.test(m.body.text)).body.text, /create the account first/);
  // UI review of the login page, sign-up form and home page; security results with the header check (ZAP off in tests)
  assert.ok(t.some((x) => /^UI review · Login page/.test(x)) && t.some((x) => /^UI review · Home page \(signed in\)/.test(x)), t.join("\n"));
  const dir = path.join(outRoot, s.id), ui = JSON.parse(fs.readFileSync(path.join(dir, "ui.json"), "utf8")), sec = JSON.parse(fs.readFileSync(path.join(dir, "security.json"), "utf8"));
  assert.ok(ui.length >= 2 && ui.every((p: any) => p.checks.length && fs.existsSync(path.join(dir, p.desktopShot))));
  assert.equal(sec.zap.ran, false); assert.ok(sec.findings.some((f: any) => /Content Security Policy/.test(f.title)), JSON.stringify(sec.findings.map((f: any) => f.title)));
  assert.equal(s.run.security.findings, sec.findings.length);
  // everything in one PDF
  const r = await fetch(`${base}/api/sessions/${s.id}/report.pdf`, { headers: { cookie: jar } });
  assert.equal(r.status, 200); const pdf = Buffer.from(await r.arrayBuffer()).toString("latin1");
  assert.ok(pdf.startsWith("%PDF") && (pdf.match(/\/Type\s*\/Page[^s]/g) ?? []).length >= 3);
  assert.ok(!JSON.stringify(s).includes(acc.password), "no password in the stored run");
});

test("live-like site (fields without name attributes): sign-up times out once, the retry works, then login and home page", { skip, timeout: 240_000 }, async () => {
  const acc = { name: "Areen", username: "retry.qa@example.test", password: "Retry-Pass-123" };
  const s = await run({ mode: "new", label: "retry", ...acc }, "first", liveShop.url);
  const t = texts(s);
  const order = [/^Step 1 · Create the account/, /^Sign-up form found/, /server did not answer the sign-up properly \("Operation `users\.findOne\(\)` buffering timed out/, /^Account created/,
    /^Step 2 · Log in with the account/, /^Logged in \(now at \/\)/, /^Step 3 · Home page after login/, /^Opened the home page/];
  let last = -1;
  for (const re of order) { const k = idx(t, re); assert.ok(k > last, `${re} after the previous step:\n${t.join("\n")}`); last = k; }
  assert.equal(s.run.login, "passed");
  assert.deepEqual(liveShop.users.get(acc.username), { name: acc.name, password: acc.password });
  const drafts = (await call("POST", `/sessions/${s.id}/drafts`)).json as any[];
  assert.ok(drafts.some((d) => /Sign-up fails at times — the site's server timed out \("Operation `users\.findOne\(\)`/.test(d.summary)), JSON.stringify(drafts.map((d) => d.summary)));
});

test("sign-up keeps failing: the failure shows the site's message, and step 2 really logs in (not a second sign-up)", { skip, timeout: 240_000 }, async () => {
  const acc = { name: "Down", username: "down.qa@example.test", password: "Down-Pass-1234" };
  const s = await run({ mode: "new", label: "down", ...acc }, "first", downShop.url);
  const t = texts(s);
  assert.ok(idx(t, /^Sign-up did not succeed: "Operation `users\.findOne\(\)` buffering timed out/) > 0, t.join("\n"));
  const k = idx(t, /^Step 2 · Log in with the account/);
  assert.ok(k > 0 && t.slice(k).some((x) => /^Login did not succeed: "User doesn't exists"/.test(x)), `the login form was used:\n${t.join("\n")}`);
  const afterStep2 = downShop.calls.slice(downShop.calls.lastIndexOf("POST /api/user/register") + 1);
  assert.ok(afterStep2.includes("POST /api/user/login"), `a login request was sent after the sign-up attempts: ${downShop.calls.join(", ")}`);
  assert.equal(downShop.calls.filter((c) => c === "POST /api/user/register").length, 2, "one sign-up and one retry, no sign-up during the login step");
});
