import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import pg from "pg";
import { SHOP_USER, startShop } from "./fixtures/shop-site.ts";
import { startOddShop } from "./fixtures/odd-shop.ts";
import { startMockAgentLlm } from "./mock-agent-llm.ts";

/**
 * Week 3: the guarded agent loop (plan -> act -> verify -> report) driven by a scripted mock model, annotated
 * screenshots, visible-error detection, and a run with the model offline. Needs TEST_DATABASE_URL ("<db>_agent" is used).
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let base = "", server: http.Server, outRoot = "";
let odd: Awaited<ReturnType<typeof startOddShop>>, shop: Awaited<ReturnType<typeof startShop>>, llm: Awaited<ReturnType<typeof startMockAgentLlm>>;
let mods: { db: typeof import("../src/app/db.ts"); jobs: typeof import("../src/app/jobs.ts"); bus: typeof import("../src/app/bus.ts") };
let jar = "";
async function call(method: string, p: string, body?: unknown) {
  const r = await fetch(`${base}/api${p}`, { method, headers: { "x-qa-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(jar ? { cookie: jar } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie()) jar = c.split(";")[0];
  const ct = r.headers.get("content-type") ?? "";
  return { status: r.status, json: ct.includes("json") ? ((await r.json()) as any) : undefined, buf: ct.includes("json") ? undefined : Buffer.from(await r.arrayBuffer()) };
}

before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_agent`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_ALLOW_PRIVATE: "1", QA_WEB_QUEUE: `qa-web-agent-${process.pid}` });
  delete process.env.REDIS_URL; delete process.env.QA_WEB_WORKER; delete process.env.QA_LLM_REASONING_EFFORT; delete process.env.QA_LLM_API_KEY;
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-agent-runs-")); process.env.QA_WEB_RUNS_DIR = outRoot;
  llm = await startMockAgentLlm();
  process.env.QA_LLM_BASE_URL = llm.url; process.env.QA_LLM_MODEL = "mock-vision";
  mods = { db: await import("../src/app/db.ts"), jobs: await import("../src/app/jobs.ts"), bus: await import("../src/app/bus.ts") };
  await mods.db.db().query("DROP TABLE IF EXISTS app_settings, app_messages, app_test_sessions, app_vault, app_oidc_states, app_auth_sessions, app_memberships, app_workspaces, app_users, app_audit CASCADE");
  await mods.db.migrate();
  const { appRouter } = await import("../src/app/routes.ts");
  const app = express(); app.use(express.json()); app.use("/api", appRouter());
  server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  odd = await startOddShop(); shop = await startShop();
  await call("POST", "/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: "Owner-pass-2026", workspace: "QA" });
});
after(async () => { server?.close(); odd?.close(); shop?.close(); llm?.close(); await mods?.jobs.stopJobs(); await mods?.bus.closeBus(); await mods?.db.closeDb(); if (outRoot) fs.rmSync(outRoot, { recursive: true, force: true }); });

async function runSession(url: string, answers: Record<string, unknown>) {
  const s = await call("POST", "/sessions", { url });
  const a = await call("POST", `/sessions/${s.json.id}/answers`, { answers: { authorized: true, placeOrder: "no", ...answers } });
  assert.equal(a.json.state, "ready", JSON.stringify(a.json.messages?.at(-1)));
  await call("POST", `/sessions/${s.json.id}/start`);
  for (let i = 0; i < 240; i++) {
    const r = await call("GET", `/sessions/${s.json.id}`);
    if (!["queued", "running"].includes(r.json.state)) return r.json;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("run did not finish");
}
const stepTexts = (s: any) => s.run.steps.map((x: { text: string }) => x.text) as string[];

test("agent: plans checks, logs in and shops where the fixed selectors fail, verifies expectations, stays inside the guardrails", { skip, timeout: 300_000 }, async () => {
  const s = await runSession(odd.url, { flows: ["public", "auth", "journey"], expected: "Product prices are shown on the home page",
    credentials: { mode: "new", label: "odd", username: SHOP_USER.email, password: SHOP_USER.password } });
  const steps = stepTexts(s), ag = s.run.agent;
  assert.equal(ag.used, true); assert.equal(ag.model, "mock-vision");
  // PLAN: the non-read-only proposal is dropped by the guardrails
  assert.deepEqual(ag.plannedChecks, ["The page shows a footer with an About link", "Product cards show a price"]);
  assert.ok(ag.dropped.some((d: string) => /not read-only.*Buy the blue shirt/.test(d)), JSON.stringify(ag.dropped));
  // ACT: fixed rules found no login link and no product link, the agent did both; "done" is confirmed by fixed checks
  assert.ok(steps.includes("No product link found on the start page") || steps.some((t) => /login form/i.test(t)));
  assert.ok(steps.some((t) => /AI task done and confirmed: signed in/.test(t)), steps.join("\n"));
  assert.equal(s.run.login, "passed");
  assert.ok(steps.some((t) => /AI task done and confirmed: cart page with a total/.test(t)), steps.join("\n"));
  // guardrails rejected the unsafe proposals and the real password never reached the model
  for (const why of ["goto must stay on the site", "password fields take {{password}}", "looks irreversible"]) assert.ok(steps.some((t) => t.includes(why)), why);
  for (const c of llm.calls) assert.ok(!c.text.includes(SHOP_USER.password) && !c.text.includes(SHOP_USER.email), "credentials in a prompt");
  const stored = JSON.stringify(s); // steps, agent log, messages: what the UI shows and the database keeps
  assert.ok(!stored.includes(SHOP_USER.password) && !stored.includes(SHOP_USER.email), "test account in the stored run");
  assert.ok(llm.calls.some((c) => c.hasImage), "screenshots are sent to the vision model");
  assert.ok(llm.calls.every((c) => c.text.includes("untrusted")), "page text is framed as untrusted");
  const net = (await call("GET", `/sessions/${s.id}/network`)).json as any[];
  assert.equal(net.find((n) => n.url.endsWith("/api/login"))?.status, 200, "the agent's login really happened");
  // VERIFY: the user's expectation failed with highlighted evidence; the footer check passed
  const defects = (await call("GET", `/sessions/${s.id}/defects`)).json as any[];
  const exp = defects.find((d) => d.kind === "expectation_failed" && /^Expectation not met: Product prices/.test(d.title));
  assert.ok(exp && exp.source === "ai" && exp.highlighted === true && exp.screenshot, JSON.stringify(defects));
  assert.ok(ag.goals.some((g: any) => g.goal.origin === "plan" && /footer/.test(g.goal.text) && g.outcome === "pass"));
  // visible error UI is a defect with the element highlighted; a guessed URL's 404 is not a defect
  const ui = defects.find((d) => d.kind === "ui_error");
  assert.ok(ui && /Failed to load team members/.test(ui.title) && ui.highlighted === true, JSON.stringify(defects));
  assert.ok(!defects.some((d) => d.kind === "http_4xx" && /\/login/.test(d.title)), "guessed /login 404 is not a site defect");
  assert.ok(!defects.some((d) => d.title === "Login form not found"), "no false 'login form not found' when the agent found and used it");
  assert.ok(!defects.some((d) => d.kind === "console_error" && /404/.test(d.title)), "the guessed /login 404 is not reported as a console error either");
  const png = await call("GET", `/sessions/${s.id}/files/${path.basename(ui.screenshot)}`);
  assert.equal(png.status, 200); assert.ok(png.buf!.length > 5000);
  // REPORT: the summary with an outside URL was dropped and replaced by the rules-based one
  assert.equal(ag.summarySource, "rules"); assert.ok(ag.dropped.some((d: string) => /summary dropped/.test(d)));
  assert.match(ag.summary, /defect/);
  assert.equal(s.state, "defect_detected");
});

test("agent offline: the run still completes with fixed rules and says why the AI part was skipped", { skip, timeout: 300_000 }, async () => {
  process.env.QA_LLM_BASE_URL = "http://127.0.0.1:9/v1"; // nothing listens there
  try {
    const s = await runSession(shop.url, { flows: ["public"], expected: "Product prices are shown", credentials: { mode: "skip" } });
    assert.match(s.run.agent.note, /AI agent unavailable/);
    assert.equal(s.run.agent.used, false);
    assert.ok(stepTexts(s).some((t) => /AI goals skipped/.test(t)));
    const defects = (await call("GET", `/sessions/${s.id}/defects`)).json as any[];
    assert.ok(defects.some((d) => d.kind === "http_5xx") && defects.some((d) => /Broken image/.test(d.title) && d.highlighted === true), JSON.stringify(defects.map((d) => [d.kind, d.title, d.highlighted])));
  } finally { process.env.QA_LLM_BASE_URL = llm.url; }
});

test("chat during a run: the message is saved as a hint for the AI agent (the runner reads intake.hints)", { skip }, async () => {
  const s = await call("POST", "/sessions", { url: shop.url });
  await mods.db.db().query("UPDATE app_test_sessions SET state='running' WHERE id=$1", [s.json.id]);
  const r = await call("POST", `/sessions/${s.json.id}/messages`, { text: "Click Login Here first, the form opens in sign-up mode" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.intake.hints, ["Click Login Here first, the form opens in sign-up mode"]);
  const [mine, reply] = r.json.messages.slice(-2);
  assert.equal(mine.role, "user"); assert.equal(mine.body.hint, true);
  assert.match(reply.body.text, /^Sent to the AI agent/);
  await call("POST", `/sessions/${s.json.id}/messages`, { text: "Then use the test account" });
  const again = await call("GET", `/sessions/${s.json.id}`);
  assert.deepEqual(again.json.intake.hints, ["Click Login Here first, the form opens in sign-up mode", "Then use the test account"]);
  await mods.db.db().query("UPDATE app_test_sessions SET state='failed' WHERE id=$1", [s.json.id]);
});
