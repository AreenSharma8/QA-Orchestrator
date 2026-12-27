import { test, before, after } from "node:test";
import { resetAppSchema } from "./db-reset.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import Fastify from "fastify";
import pg from "pg";
import { startMockJira } from "@qa/reports/mock-jira.ts";
import { toAdf } from "@qa/reports/jira.ts";

/**
 * Week 4: Jira settings (token write-only), drafts from a run's defects, editing, push to a mock Jira REST v3 with the
 * annotated PNG and a HAR, the exported-tickets log, and refusals. Needs TEST_DATABASE_URL ("<db>_jira" is used).
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let base = "", server: http.Server, outRoot = "", jira: Awaited<ReturnType<typeof startMockJira>>;
let mods: { db: typeof import("@qa/data/db.ts") };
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
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_ALLOW_PRIVATE: "1", QA_WEB_WORKER: "0" });
  delete process.env.REDIS_URL;
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-jira-runs-")); process.env.QA_WEB_RUNS_DIR = outRoot;
  jira = await startMockJira(0, { email: "bot@example.test", token: "jira-secret-123" });
  mods = { db: await import("@qa/data/db.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  const { appRoutes } = await import("@qa/api/routes.ts");
  const app = Fastify({ forceCloseConnections: true }); await app.register(appRoutes, { prefix: "/api" });
  await app.listen({ port: 0, host: "127.0.0.1" }); server = app.server;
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
    [sid, ws, JSON.stringify({ outcome: "defect_detected", steps, profile: "desktop", agent: { model: "qwen3.5:4b" }, browser: "Chromium 141.0.7390.37 (headless)", appBuild: "not exposed by the site; front-end bundle index-AbC123x.js", startedAt: at(0), traceNote: "not kept: this run typed test-account values" })]);
  const dir = path.join(outRoot, sid); fs.mkdirSync(path.join(dir, "shots"), { recursive: true });
  fs.writeFileSync(path.join(dir, "shots", "D1.png"), PNG);
  fs.writeFileSync(path.join(dir, "shots", "D1-console.png"), PNG); fs.writeFileSync(path.join(dir, "shots", "D1-network.png"), PNG);
  fs.writeFileSync(path.join(dir, "console.json"), JSON.stringify([
    { type: "error", text: "Failed to load resource: the server responded with a status of 500 ()", at: at(3.6), source: "https://shop.example.test/api/cart:1" },
    { type: "warning", text: "old unrelated warning", at: new Date(t0 - 3600_000).toISOString() }]));
  fs.writeFileSync(path.join(dir, "defects.json"), JSON.stringify([
    { id: "D1", kind: "http_5xx", title: "HTTP 500 from POST /api/cart", detail: "{\"error\":\"db down\"}", url: "https://shop.example.test/shirts/blue", at: at(3.5), screenshot: "shots/D1.png", consoleShot: "shots/D1-console.png", networkShot: "shots/D1-network.png", highlighted: true, requestId: 7 },
    { id: "D2", kind: "expectation_failed", source: "ai", title: "Expectation not met: Product prices are shown on the home page", detail: "No price is shown (verdict by qwen3.5:4b; review before filing)", url: "https://shop.example.test/", at: at(4) },
  ]));
  fs.writeFileSync(path.join(dir, "network.json"), JSON.stringify([{ id: 7, method: "POST", url: "https://shop.example.test/api/cart", status: 500, ms: 120, type: "fetch", startedAt: at(3.4), initiator: "https://shop.example.test/assets/index-AbC123x.js:40", responseBody: "{\"error\":\"db down\"}", responseHeaders: { "x-vercel-id": "bom1::iad1::abc123", "set-cookie": "[redacted]" } }]));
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

test("drafts: the 8-section QA Issue Report with environment, evidence, root cause and fix; editable by members", { skip }, async () => {
  const d = (await member.req("POST", `/sessions/${sid}/drafts`)).json as any[];
  assert.equal(d.length, 2);
  const d1 = d.find((x) => x.defect_id === "D1"), d2 = d.find((x) => x.defect_id === "D2");
  const year = new Date().toISOString().slice(0, 4);
  assert.equal(d1.summary, `[QA-${year}-0001] Shirts page: server error (HTTP 500) when loading /api/cart`, "plain title: where and what");
  assert.match(d2.summary, new RegExp(`^\\[QA-${year}-0002\\] Home page: expectation not met — Product prices are shown`));
  assert.equal(d1.priority, "High"); assert.equal(d1.attach_png, true);
  const sections = ["# QA Issue Report", "## 1. Issue Summary", "## 2. Environment", "## 3. Reproduction Steps", "## 4. Expected vs Actual Result", "## 5. Technical Evidence", "### Network", "### Browser Console", "### Server Log", "## 6. Screenshot & Trace", "## 7. Root Cause Analysis", "## 8. Suggested Fix"];
  let pos = -1; for (const h of sections) { const k = d1.description.indexOf(h + "\n"); assert.ok(k > pos, `${h} in order`); pos = k; }
  const t = d1.description;
  assert.match(t, new RegExp(`Issue ID: QA-${year}-0001 · Priority: High`));
  assert.match(t, /- Browser and version: Chromium 141\.0\.7390\.37 \(headless\), desktop profile/);
  assert.match(t, /- Test environment: Test \/ development/); // the host ends in .test
  assert.match(t, /- Scan timestamp: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC \(run ts_jiratest01, started /);
  assert.match(t, /- Application build \/ commit ID: not exposed by the site; front-end bundle index-AbC123x\.js/);
  assert.match(t, /1\. Open https:\/\/shop\.example\.test\/\n2\. Opened the target: \/\n3\. click \[5\] a "Blue shirt"/);
  assert.match(t, /- Expected: The request succeeds \(2xx\)/); assert.match(t, /- Actual: POST https:\/\/shop\.example\.test\/api\/cart returned HTTP 500 after 0\.12 s\./);
  assert.match(t, /POST \/api\/cart — 500 \(0\.12 s\) · initiator https:\/\/shop\.example\.test\/assets\/index-AbC123x\.js:40\n```\n\{\n  "error": "db down"\n\}\n```/);
  assert.match(t, /### Browser Console\n```\n\[error\] Failed to load resource: the server responded with a status of 500 \(\)  \(cart:1\)\n```/);
  assert.ok(!t.includes("old unrelated warning"), "only console lines around the failure");
  assert.match(t, /### Server Log\nNot available to the scanner \(no server access\)\. Find the matching entry with: x-vercel-id: bom1::iad1::abc123/);
  assert.ok(!t.includes("set-cookie"));
  assert.match(t, /- D1-annotated\.png — the real failure screenshot[^\n]*\n- D1-console\.png — Console view[^\n]*\n- D1-network\.png — Network view with POST \/api\/cart selected/);
  assert.match(t, /- Playwright trace: not kept: this run typed test-account values/);
  assert.match(t, /## 7\. Root Cause Analysis\n- Probable cause: Unhandled server error in POST \/api\/cart \(HTTP 500\)\.[^\n]*\n- Related source file: Backend handler for \/api\/cart \(called from https:\/\/shop\.example\.test\/assets\/index-AbC123x\.js:40\)\.\n- Confidence: Low \(rules-based, from the captured evidence\)/);
  assert.match(t, /## 8\. Suggested Fix\n- Fix: [^\n]+\n- Recommended test to verify: Load \/shirts\/blue and assert that POST \/api\/cart returns a 2xx status within 3 s/);
  assert.equal(d1.rca.by, "rules");
  assert.match(d2.description, /Expected: Product prices are shown on the home page/);
  assert.match(d2.description, /AI verdict, reviewed before filing/); assert.ok(d2.labels.includes("ai-verdict")); assert.equal(d2.attach_png, false);
  assert.equal((await member.req("POST", `/sessions/${sid}/drafts`)).json.length, 2, "idempotent");
  const e = await member.req("PATCH", `/drafts/${d1.id}`, { summary: "Add to basket fails with HTTP 500", priority: "Highest" });
  assert.equal(e.json.summary, "Add to basket fails with HTTP 500");
  assert.equal((await member.req("PATCH", `/drafts/${d1.id}`, { summary: "" })).status, 400);
  assert.equal((await member.req("POST", `/drafts/${d1.id}/ai`)).status, 409, "no model configured: AI analysis refused, rules kept");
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
  assert.deepEqual(issue.attachments.map((x) => x.filename).sort(), ["D1-annotated.png", "D1-console.log", "D1-console.png", "D1-network.har", "D1-network.png"]);
  assert.match(issue.attachments.find((x) => x.filename === "D1-console.log")!.data.toString(), /\[error\] Failed to load resource: the server responded with a status of 500/);
  const adf = issue.fields.description as { content: { type: string; attrs?: { level: number } }[] };
  assert.ok(adf.content.some((n) => n.type === "codeBlock"), "response body and console lines as code blocks");
  assert.deepEqual(adf.content.filter((n) => n.type === "heading").slice(0, 3).map((n) => n.attrs!.level), [2, 3, 3]);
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

test("PDF: one defect and the whole run in the QA Issue Report format, saved and recorded", { skip, timeout: 120_000 }, async () => {
  const raw = async (c: Client, p: string) => { const r = await fetch(`${base}/api${p}`, { headers: { cookie: c.jar } }); return { status: r.status, type: r.headers.get("content-type") ?? "", disp: r.headers.get("content-disposition") ?? "", buf: Buffer.from(await r.arrayBuffer()) }; };
  const d2 = ((await member.req("GET", `/sessions/${sid}/drafts`)).json as any[]).find((x) => x.defect_id === "D2");
  const one = await raw(member, `/drafts/${d2.id}/pdf`);
  assert.equal(one.status, 200); assert.match(one.type, /application\/pdf/); assert.equal(one.buf.subarray(0, 5).toString(), "%PDF-");
  assert.match(one.disp, /attachment; filename="QA-\d{4}-0002\.pdf"/);
  assert.ok(((await member.req("GET", `/sessions/${sid}/drafts`)).json as any[]).find((x) => x.id === d2.id).pdf_at, "the draft records that it was saved as PDF");
  const all = await raw(member, `/sessions/${sid}/report.pdf`);
  assert.equal(all.status, 200); assert.equal(all.buf.subarray(0, 5).toString(), "%PDF-"); assert.ok(all.buf.length > one.buf.length, "run PDF has the cover page and every report");
  assert.ok(fs.readdirSync(path.join(outRoot, sid, "reports")).length >= 2, "PDFs are kept in the run folder");
  // the text of the PDF carries the eight sections (Chromium keeps text selectable)
  const { execFileSync } = await import("node:child_process");
  let text = ""; try { text = execFileSync("python", ["-c", "import sys,pymupdf;d=pymupdf.open(sys.argv[1]);print(''.join(p.get_text() for p in d))", path.join(outRoot, sid, "reports", fs.readdirSync(path.join(outRoot, sid, "reports")).find((f) => f.startsWith("QA-report"))!)], { encoding: "utf8" }); } catch { /* PyMuPDF not installed: skip the text check */ }
  if (text) for (const h of ["QA Test Report", "Issue Summary", "Environment", "Reproduction Steps", "Expected vs Actual Result", "Technical Evidence", "Screenshot & Trace", "Root Cause Analysis", "Suggested Fix", "POST /api/cart"]) assert.ok(text.includes(h), h);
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
  const pdfOther = await fetch(`${base}/api/drafts/${d2.id}/pdf`, { headers: { cookie: member.jar } }); assert.equal(pdfOther.status, 404, "another workspace cannot get the PDF");
  assert.equal((await fetch(`${base}/api/sessions/${sid}/report.pdf`, { headers: { cookie: member.jar } })).status, 404);
});

test("push: the connection is lost after Jira created the ticket: the next push finds it instead of making a second one", { skip }, async () => {
  const d1 = ((await owner.req("GET", `/sessions/${sid}/drafts`)).json as any[]).find((x) => x.defect_id === "D1"), { db } = await import("@qa/data/db.ts");
  await db().query("UPDATE app_drafts SET status='draft', jira_key=NULL, jira_url=NULL, error=NULL WHERE id=$1", [d1.id]);
  jira.issues.length = 0; // the ticket of the earlier test is gone, so the draft is new to Jira
  let drop = true; // forwards to the mock, and hangs up instead of passing on the answer to the first "create issue"
  const lossy = http.createServer((q, s) => {
    const chunks: Buffer[] = []; q.on("data", (x) => chunks.push(x)); q.on("end", async () => {
      const r = await fetch(`${jira.url}${q.url}`, { method: q.method, headers: { authorization: q.headers.authorization ?? "", "content-type": q.headers["content-type"] ?? "application/json", "x-atlassian-token": "no-check" }, body: q.method === "GET" ? undefined : Buffer.concat(chunks) });
      const body = Buffer.from(await r.arrayBuffer());
      if (drop && q.method === "POST" && q.url === "/rest/api/3/issue") { drop = false; q.socket.destroy(); return; }
      s.writeHead(r.status, { "content-type": "application/json" }); s.end(body);
    });
  }).listen(0, "127.0.0.1"); await new Promise((r) => lossy.once("listening", r));
  try {
    assert.equal((await owner.req("PUT", "/settings/jira", { baseUrl: `http://127.0.0.1:${(lossy.address() as { port: number }).port}` })).status, 200);
    const before = jira.issues.length, lost = await owner.req("POST", `/drafts/${d1.id}/push`);
    assert.equal(lost.status, 502, JSON.stringify(lost.json)); assert.equal(jira.issues.length, before + 1, "Jira did create it");
    const ok = await owner.req("POST", `/drafts/${d1.id}/push`);
    assert.equal(ok.status, 200, JSON.stringify(ok.json)); assert.equal(ok.json.jira_key, jira.issues.at(-1)!.key);
    assert.equal(jira.issues.length, before + 1, "no second ticket"); assert.ok(jira.issues.at(-1)!.attachments.length > 0, "its files are added now");
  } finally { lossy.close(); await owner.req("PUT", "/settings/jira", { baseUrl: jira.url }); }
});

test("ADF conversion: headings, ordered and bullet lists, paragraphs", () => {
  const doc = toAdf("## Steps\n1. Open /\n2. Click\n## Notes\n- a\n- b\nplain\n```\n{\"a\": 1}\n```\n### Sub");
  assert.deepEqual(doc.content.map((n: any) => n.type), ["heading", "orderedList", "heading", "bulletList", "paragraph", "codeBlock", "heading"]);
  assert.equal((doc.content[5] as any).content[0].text, '{"a": 1}'); assert.equal((doc.content[6] as any).attrs.level, 4);
  assert.equal((doc.content[1] as any).content.length, 2);
});

test("run PDF: drafts still missing (the run writes them in the background) are made on the spot instead of an error", { skip, timeout: 120_000 }, async () => {
  const { db } = await import("@qa/data/db.ts");
  const before = ((await owner.req("GET", `/sessions/${sid}/drafts`)).json as any[]).length;
  await db().query("DELETE FROM app_drafts WHERE session_id=$1 AND defect_id='D1'", [sid]);
  const r = await fetch(`${base}/api/sessions/${sid}/report.pdf`, { headers: { cookie: owner.jar } });
  assert.equal(r.status, 200, await r.clone().text().catch(() => ""));
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
  const after = (await owner.req("GET", `/sessions/${sid}/drafts`)).json as any[];
  assert.equal(after.length, before); assert.ok(after.some((d) => d.defect_id === "D1"), "the missing draft was made");
});
