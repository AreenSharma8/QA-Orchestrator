import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import pg from "pg";
import { startMockJira } from "../src/app/mock-jira.ts";
import { toAdf } from "../src/app/jira.ts";

/**
 * Week 4: Jira settings (token write-only), drafts from a run's defects, editing, push to a mock Jira REST v3 with the
 * annotated PNG and a HAR, the exported-tickets log, and refusals. Needs TEST_DATABASE_URL ("<db>_jira" is used).
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let base = "", server: http.Server, outRoot = "", jira: Awaited<ReturnType<typeof startMockJira>>;
let mods: { db: typeof import("../src/app/db.ts") };
class Client {
  jar = "";
  async req(method: string, p: string, body?: unknown) {
    const r = await fetch(`${base}/api${p}`, { method, headers: { "x-qa-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(this.jar ? { cookie: this.jar } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) this.jar = c.split(";")[0];
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  }
}
const owner = new Client(), member = new Client();
let sid = "", ws = "";
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_jira`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end(); u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_ALLOW_PRIVATE: "1", QA_WEB_WORKER: "0" });
  delete process.env.REDIS_URL;
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-jira-runs-")); process.env.QA_WEB_RUNS_DIR = outRoot;
  jira = await startMockJira(0, { email: "bot@example.test", token: "jira-secret-123" });
  mods = { db: await import("../src/app/db.ts") };
  await mods.db.db().query("DROP TABLE IF EXISTS app_drafts, app_settings, app_messages, app_test_sessions, app_vault, app_oidc_states, app_auth_sessions, app_memberships, app_workspaces, app_users, app_audit CASCADE");
  await mods.db.migrate();
  const { appRouter } = await import("../src/app/routes.ts");
  const app = express(); app.use(express.json()); app.use("/api", appRouter());
  server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  await owner.req("POST", "/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: "Owner-pass-2026", workspace: "QA" });
  await owner.req("POST", "/members", { email: "m@example.com", name: "M", role: "member", tempPassword: "Temp-pass-2026" });
  await member.req("POST", "/auth/login", { email: "m@example.com", password: "Temp-pass-2026" });
  await member.req("POST", "/auth/password", { current: "Temp-pass-2026", next: "Member-pass-2026" });
  ws = (await owner.req("GET", "/me")).json.workspaceId;
  // A finished run with two defects (written the way the live runner writes them).
  sid = "ts_jiratest01";
  const t0 = Date.now(), at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const steps = [{ text: "Opened the target: / (HTTP 200, page ready in 0.2 s, network settled in 0.6 s)", status: "pass", at: at(1) },
    { text: "AI step 2: click [5] a \"Blue shirt\" -> /shirts/blue — open a product", status: "info", at: at(2) },
    { text: "AI step 3: click [8] button \"Put in basket\" — add", status: "info", at: at(3) }];
  await mods.db.db().query("INSERT INTO app_test_sessions(id, workspace_id, target_url, state, intake, run) VALUES ($1,$2,'https://shop.example.test/','defect_detected','{}',$3)",
    [sid, ws, JSON.stringify({ outcome: "defect_detected", steps, profile: "desktop", agent: { model: "qwen3.5:4b" } })]);
  const dir = path.join(outRoot, sid); fs.mkdirSync(path.join(dir, "shots"), { recursive: true });
  fs.writeFileSync(path.join(dir, "shots", "D1.png"), PNG);
  fs.writeFileSync(path.join(dir, "defects.json"), JSON.stringify([
    { id: "D1", kind: "http_5xx", title: "HTTP 500 from POST /api/cart", detail: "{\"error\":\"db down\"}", url: "https://shop.example.test/shirts/blue", at: at(3.5), screenshot: "shots/D1.png", highlighted: true, requestId: 7 },
    { id: "D2", kind: "expectation_failed", source: "ai", title: "Expectation not met: Product prices are shown on the home page", detail: "No price is shown (verdict by qwen3.5:4b; review before filing)", url: "https://shop.example.test/", at: at(4) },
  ]));
  fs.writeFileSync(path.join(dir, "network.json"), JSON.stringify([{ id: 7, method: "POST", url: "https://shop.example.test/api/cart", status: 500, ms: 120, responseBody: "{\"error\":\"db down\"}" }]));
  fs.writeFileSync(path.join(dir, "network.har"), JSON.stringify({ log: { version: "1.2", entries: [
    { startedDateTime: at(3.4), request: { method: "POST", url: "https://shop.example.test/api/cart" }, response: { status: 500 } },
    { startedDateTime: new Date(t0 - 3600_000).toISOString(), request: { method: "GET", url: "https://shop.example.test/old" }, response: { status: 200 } }] } }));
});
after(async () => { server?.close(); await jira?.close(); await mods?.db.closeDb(); if (outRoot) fs.rmSync(outRoot, { recursive: true, force: true }); });

test("settings: admin-only, URL rules, token stored encrypted and never returned", { skip }, async () => {
  assert.equal((await owner.req("GET", "/settings/jira")).json.configured, false);
  assert.equal((await member.req("PUT", "/settings/jira", { baseUrl: jira.url, email: jira.email, token: jira.token, projectKey: "QA" })).status, 403);
  assert.match((await owner.req("PUT", "/settings/jira", { baseUrl: "http://jira.example.com", email: jira.email, token: "x", projectKey: "QA" })).json.error, /https/);
  assert.match((await owner.req("PUT", "/settings/jira", { baseUrl: jira.url, email: jira.email, projectKey: "QA" })).json.error, /token is required/);
  const s = await owner.req("PUT", "/settings/jira", { baseUrl: jira.url, email: jira.email, token: jira.token, projectKey: "qa", labels: ["qa orchestrator"] });
  assert.equal(s.status, 200, JSON.stringify(s.json));
  assert.equal(s.json.projectKey, "QA"); assert.equal(s.json.hasToken, true); assert.deepEqual(s.json.labels, ["qa-orchestrator"]);
  assert.ok(!JSON.stringify(s.json).includes(jira.token) && !("token" in s.json));
  const row = (await mods.db.db().query("SELECT value FROM app_settings WHERE key='jira'")).rows[0].value;
  assert.ok(!JSON.stringify(row).includes(jira.token), "token encrypted at rest");
  assert.equal((await owner.req("GET", "/vault")).json.length, 0, "the Jira token is not in the test-data vault the AI can use");
  const t = await owner.req("POST", "/settings/jira/test");
  assert.equal(t.json.ok, true); assert.equal(t.json.user, "QA Bot (mock)"); assert.equal(t.json.issueTypeOk, true);
});

test("drafts: one per defect with steps, expected/actual and environment; editable by members", { skip }, async () => {
  const d = (await member.req("POST", `/sessions/${sid}/drafts`)).json as any[];
  assert.equal(d.length, 2);
  const d1 = d.find((x) => x.defect_id === "D1"), d2 = d.find((x) => x.defect_id === "D2");
  assert.equal(d1.summary, "[QA] HTTP 500 from POST /api/cart"); assert.equal(d1.priority, "High"); assert.equal(d1.attach_png, true);
  assert.match(d1.description, /## Steps to reproduce\n1\. Open https:\/\/shop\.example\.test\/\n2\. Opened the target: \/\n3\. click \[5\] a "Blue shirt"/);
  assert.match(d1.description, /## Actual result\nPOST https:\/\/shop\.example\.test\/api\/cart returned HTTP 500 after 120 ms\.\n\{"error":"db down"\}/);
  assert.match(d2.description, /## Expected result\nProduct prices are shown on the home page/);
  assert.match(d2.description, /verdict by the AI agent qwen3\.5:4b/); assert.ok(d2.labels.includes("ai-verdict")); assert.equal(d2.attach_png, false);
  assert.equal((await member.req("POST", `/sessions/${sid}/drafts`)).json.length, 2, "idempotent");
  const e = await member.req("PATCH", `/drafts/${d1.id}`, { summary: "Add to basket fails with HTTP 500", priority: "Highest" });
  assert.equal(e.json.summary, "Add to basket fails with HTTP 500");
  assert.equal((await member.req("PATCH", `/drafts/${d1.id}`, { summary: "" })).status, 400);
});

test("push: creates the issue (ADF), attaches PNG and a trimmed HAR, logs the export; no double tickets", { skip }, async () => {
  const d1 = ((await member.req("GET", `/sessions/${sid}/drafts`)).json as any[]).find((x) => x.defect_id === "D1");
  const [a, b] = await Promise.all([member.req("POST", `/drafts/${d1.id}/push`), member.req("POST", `/drafts/${d1.id}/push`)]);
  const okRes = [a, b].find((r) => r.status === 200)!, other = [a, b].find((r) => r !== okRes)!;
  assert.ok(okRes, JSON.stringify([a.json, b.json])); assert.equal(other.status, 409, "second click does not create a second ticket");
  assert.equal(okRes.json.status, "exported"); assert.equal(okRes.json.jira_key, "QA-1"); assert.equal(okRes.json.jira_url, `${jira.url}/browse/QA-1`);
  assert.equal(jira.issues.length, 1);
  const issue = jira.issues[0];
  assert.equal(issue.fields.summary, "Add to basket fails with HTTP 500"); assert.equal(issue.fields.priority?.name, "Highest");
  assert.equal((issue.fields.description as { type: string }).type, "doc"); assert.ok(issue.fields.labels!.includes("qa-orchestrator"));
  assert.deepEqual(issue.attachments.map((x) => x.filename).sort(), ["D1-annotated.png", "D1-network.har"]);
  assert.ok(issue.attachments.find((x) => x.filename.endsWith(".png"))!.data.equals(PNG), "PNG uploaded unchanged");
  const har = JSON.parse(issue.attachments.find((x) => x.filename.endsWith(".har"))!.data.toString());
  assert.equal(har.log.entries.length, 1, "HAR trimmed to the minute around the defect");
  assert.equal((await member.req("POST", `/drafts/${d1.id}/push`)).status, 409);
  assert.equal((await member.req("PATCH", `/drafts/${d1.id}`, { summary: "x" })).status, 409, "exported drafts are edited in Jira");
  const log = (await member.req("GET", "/exports")).json as any[];
  assert.equal(log.length, 1); assert.equal(log[0].jira_key, "QA-1"); assert.equal(log[0].exported_by, "m@example.com"); assert.equal(log[0].target_url, "https://shop.example.test/");
  const audit = (await owner.req("GET", "/audit")).json.map((x: { action: string }) => x.action);
  assert.ok(audit.includes("jira.push") && audit.includes("settings.jira"));
});

test("push errors are recorded on the draft (bad project), and another workspace cannot see drafts", { skip }, async () => {
  await owner.req("PUT", "/settings/jira", { projectKey: "NOPE" });
  const d2 = ((await owner.req("GET", `/sessions/${sid}/drafts`)).json as any[]).find((x) => x.defect_id === "D2");
  const r = await owner.req("POST", `/drafts/${d2.id}/push`);
  assert.equal(r.status, 400); assert.match(r.json.error, /Jira 400: project/);
  const after = ((await owner.req("GET", `/sessions/${sid}/drafts`)).json as any[]).find((x) => x.defect_id === "D2");
  assert.equal(after.status, "failed"); assert.match(after.error, /project/);
  await owner.req("PUT", "/settings/jira", { projectKey: "QA" });
  const ok = await owner.req("POST", `/drafts/${d2.id}/push`);
  assert.equal(ok.json.jira_key, "QA-2", "a failed draft can be pushed again");
  await member.req("POST", "/workspaces", { name: "Other" });
  assert.equal((await member.req("GET", `/sessions/${sid}/drafts`)).status, 404);
  assert.equal((await member.req("POST", `/drafts/${d2.id}/push`)).status, 404);
  assert.equal((await member.req("GET", "/exports")).json.length, 0);
});

test("ADF conversion: headings, ordered and bullet lists, paragraphs", () => {
  const doc = toAdf("## Steps\n1. Open /\n2. Click\n## Notes\n- a\n- b\nplain");
  assert.deepEqual(doc.content.map((n: any) => n.type), ["heading", "orderedList", "heading", "bulletList", "paragraph"]);
  assert.equal((doc.content[1] as any).content.length, 2);
});
