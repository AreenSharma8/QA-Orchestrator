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
let mods: { db: typeof import("@qa/data/db.ts"); jobs: typeof import("@qa/worker/jobs.ts"); bus: typeof import("@qa/data/bus.ts") };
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
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_ZAP: "0", QA_ALLOW_PRIVATE: "1", QA_WEB_QUEUE: `qa-web-agent-${process.pid}` });
  delete process.env.REDIS_URL; delete process.env.QA_WEB_WORKER; delete process.env.QA_LLM_REASONING_EFFORT; delete process.env.QA_LLM_API_KEY;
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-agent-runs-")); process.env.QA_WEB_RUNS_DIR = outRoot; process.env.QA_WEB_UPLOADS_DIR = path.join(outRoot, "uploads");
  llm = await startMockAgentLlm();
  process.env.QA_LLM_BASE_URL = llm.url; process.env.QA_LLM_MODEL = "mock-vision";
  mods = { db: await import("@qa/data/db.ts"), jobs: await import("@qa/worker/jobs.ts"), bus: await import("@qa/data/bus.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  const { appRoutes } = await import("@qa/api/routes.ts");
  const app = Fastify({ forceCloseConnections: true }); await app.register(appRoutes, { prefix: "/api" });
  await app.listen({ port: 0, host: "127.0.0.1" }); server = app.server;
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
  for (const why of ["goto must stay on the site", "password fields take {{password}}", "placing orders is off for this run"]) assert.ok(steps.some((t) => t.includes(why)), why);
  for (const c of llm.calls) assert.ok(!c.text.includes(SHOP_USER.password) && !c.text.includes(SHOP_USER.email), "credentials in a prompt");
  const stored = JSON.stringify(s); // steps, agent log, messages: what the UI shows and the database keeps
  assert.ok(!stored.includes(SHOP_USER.password) && !stored.includes(SHOP_USER.email), "test account in the stored run");
  assert.ok(llm.calls.some((c) => c.hasImage), "screenshots are sent to the vision model");
  assert.ok(llm.calls.filter((c) => !c.warmUp).every((c) => c.text.includes("untrusted")), "page text is framed as untrusted");
  // SPEED + TIMING: the model is loaded while the browser starts; steps without a reason to look go text-only;
  // planning runs in the background; every stage and model call is timed
  const tm = s.run.timing;
  assert.ok(llm.calls.some((c) => c.warmUp), "the model is warmed up at the start");
  assert.ok(llm.calls.some((c) => !c.warmUp && !c.hasImage && /GOAL \(task/.test(c.text)), "task steps without a reason to look are sent without the screenshot");
  assert.ok(tm && tm.stages.length >= 5 && tm.stages.every((x: any) => typeof x.ms === "number" && x.ms >= 0), JSON.stringify(tm));
  for (const name of ["Start the browser", "Open the site", "Sign-up and login", "AI tasks and checks", "AI summary of the functional pass", "Save evidence"]) assert.ok(tm.stages.some((x: any) => x.name === name), `stage ${name}: ${tm.stages.map((x: any) => x.name).join(", ")}`);
  assert.ok(tm.stages.some((x: any) => x.parallel && /AI plans extra checks/.test(x.name)), "planning ran in the background");
  assert.equal(tm.ai.calls, ag.aiCalls.length); assert.ok(tm.ai.calls >= ag.calls && tm.ai.textOnly > 0 && tm.ai.withImage > 0, JSON.stringify(tm.ai));
  assert.ok(typeof tm.queuedMs === "number" && tm.queuedMs >= 0, "queue wait recorded");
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
  assert.match(reply.body.text, /^Got it. The AI stops what it is doing and follows this next/);
  await call("POST", `/sessions/${s.json.id}/messages`, { text: "Then use the test account" });
  const again = await call("GET", `/sessions/${s.json.id}`);
  assert.deepEqual(again.json.intake.hints, ["Click Login Here first, the form opens in sign-up mode", "Then use the test account"]);
  await mods.db.db().query("UPDATE app_test_sessions SET state='failed' WHERE id=$1", [s.json.id]);
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
async function upload(sid: string, buf: Buffer, type: string, name: string) {
  const r = await fetch(`${base}/api/sessions/${sid}/uploads`, { method: "POST", headers: { "x-qa-csrf": "1", "content-type": type, "x-file-name": encodeURIComponent(name), cookie: jar }, body: new Uint8Array(buf) });
  return { status: r.status, json: (await r.json()) as any };
}
async function waitReply(sid: string, mid: number) {
  for (let i = 0; i < 150; i++) {
    const m = (await call("GET", `/sessions/${sid}`)).json.messages.find((x: any) => x.id === mid);
    if (m && !m.body.pending) return m;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the reply did not finish");
}

test("chat with the AI: instant acknowledgement, streamed answer about an attached screenshot, timing, stop, execution history", { skip, timeout: 90_000 }, async () => {
  const s = await call("POST", "/sessions", { url: shop.url }), sid = s.json.id as string;
  assert.equal((await call("POST", `/sessions/${sid}/answers`, { answers: { authorized: true, placeOrder: "no", flows: ["public"], credentials: { mode: "skip" }, expected: "" } })).json.state, "ready");
  // uploads: the content decides, not the declared type or the name
  assert.equal((await upload(sid, Buffer.from("not an image"), "image/png", "x.png")).status, 415);
  const webp = await upload(sid, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]), "image/webp", "a.webp");
  assert.equal(webp.status, 415); assert.match(webp.json.error, /converted to JPEG/);
  const up = await upload(sid, PNG, "application/octet-stream", "../../login screen.png");
  assert.equal(up.status, 201); assert.match(up.json.id, /^[0-9a-f]{24}\.png$/); assert.equal(up.json.name, "login screen.png", "path parts are dropped from the name");
  const got = await fetch(`${base}/api/sessions/${sid}/uploads/${up.json.id}`, { headers: { cookie: jar } });
  assert.equal(got.headers.get("content-type"), "image/png"); assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await fetch(`${base}/api/sessions/${sid}/uploads/..%2F..%2F.env`, { headers: { cookie: jar } })).status, 404);
  assert.equal((await call("POST", `/sessions/${sid}/messages`, { text: "x", attachments: [`${"ab".repeat(12)}.png`] })).status, 400, "unknown attachment");
  assert.equal((await call("POST", `/sessions/${sid}/messages`, { text: "x", attachments: Array(5).fill(up.json.id) })).status, 400, "too many attachments");

  // the message is acknowledged at once; the answer streams on the session's live channel
  const events: any[] = [];
  const unsub = await mods.bus.liveBus().subscribe(sid, (e) => { if (e.type === "chat") events.push(e); });
  const t0 = Date.now();
  const r = await call("POST", `/sessions/${sid}/messages`, { text: "What do you see on this screen?", attachments: [{ id: up.json.id, name: "login screen.png" }] });
  const ackMs = Date.now() - t0;
  assert.equal(r.status, 200); assert.ok(ackMs < 5000, `acknowledged in ${ackMs} ms`);
  const [mine, reply] = r.json.messages.slice(-2);
  assert.equal(mine.role, "user"); assert.equal(mine.body.attachments[0].id, up.json.id);
  // the reply placeholder is part of the acknowledgement (the fast mock model may already be writing by now)
  assert.equal(reply.role, "ai"); assert.equal(reply.body.ai, true); assert.ok(reply.body.pending === true || reply.body.text, JSON.stringify(reply.body));
  const first = (await mods.db.db().query("SELECT body FROM app_messages WHERE id=$1", [reply.id])).rows[0].body;
  assert.ok(first.timing.ackMs >= 0 && first.timing.ackMs < 5000, "acknowledgement time recorded");
  const done = await waitReply(sid, reply.id); unsub();
  assert.match(done.body.text, /login form with an email field/);
  assert.equal(done.body.model, "mock-vision");
  const t = done.body.timing;
  assert.ok(t.ackMs >= 0 && t.firstWordsMs > 0 && t.totalMs >= t.firstWordsMs && t.images === 1, JSON.stringify(t));
  for (const name of ["Message received and acknowledged", "Model: first words", "Model: full answer"]) assert.ok(t.stages.some((x: any) => x.name === name), name);
  const mine2 = events.filter((e) => Number(e.id) === Number(reply.id));
  assert.ok(mine2.filter((e) => e.delta).length > 3, "the answer arrived in pieces");
  assert.ok(mine2.some((e) => e.status) && mine2.at(-1).done === true, JSON.stringify(mine2.slice(0, 3)));
  assert.ok(llm.calls.some((c) => c.hasImage && c.text.includes("What do you see on this screen?")), "the screenshot went to the model");
  assert.ok(llm.calls.some((c) => c.text.includes("untrusted data") && c.text.includes(new URL(shop.url).host)), "session facts framed as untrusted");

  // a reply can be stopped while it is being written
  const slow = await call("POST", `/sessions/${sid}/messages`, { text: "Explain slowly what this session tests" });
  const sr = slow.json.messages.at(-1);
  await new Promise((res) => setTimeout(res, 1500));
  const cancel = (await call("POST", `/sessions/${sid}/messages/${sr.id}/cancel`)).json;
  assert.deepEqual(cancel, { stopped: true }, JSON.stringify((await call("GET", `/sessions/${sid}`)).json.messages.find((x: any) => x.id === sr.id)));
  const stopped = await waitReply(sid, sr.id);
  assert.equal(stopped.body.cancelled, true); assert.ok(stopped.body.timing.totalMs < 5000, "stopped before the end");

  // execution history: both replies with their timing
  const perf = (await call("GET", "/performance")).json;
  assert.ok(perf.replies.some((x: any) => x.id === reply.id && x.timing.totalMs === t.totalMs && x.model === "mock-vision"), JSON.stringify(perf.replies.slice(0, 2)));
  assert.ok(perf.replies.some((x: any) => x.id === sr.id && x.cancelled === true));
  assert.ok(Array.isArray(perf.runs));
});

test("messages during a run take over: the AI carries them out first and skips its own planned checks", { skip, timeout: 300_000 }, async () => {
  const s = await call("POST", "/sessions", { url: odd.url });
  const a = await call("POST", `/sessions/${s.json.id}/answers`, { answers: { authorized: true, placeOrder: "no", flows: ["public"], credentials: { mode: "skip" }, expected: "" } });
  assert.equal(a.json.state, "ready", JSON.stringify(a.json.messages?.at(-1)));
  await call("POST", `/sessions/${s.json.id}/start`);
  const m = await call("POST", `/sessions/${s.json.id}/messages`, { text: "Open the Blue shirt product page" });
  // The worker's own notes ("Run started ...") may land after the AI's acknowledgement: look at the latest few.
  assert.ok(m.json.messages.slice(-3).some((x: any) => /follows this/.test(x.body.text)), JSON.stringify(m.json.messages.slice(-3).map((x: any) => x.body.text)));
  let r: any;
  for (let i = 0; i < 240; i++) { r = (await call("GET", `/sessions/${s.json.id}`)).json; if (!["queued", "running"].includes(r.state)) break; await new Promise((res) => setTimeout(res, 1000)); }
  const steps = stepTexts(r);
  const k = steps.findIndex((t) => /^AI is now following your message/.test(t));
  assert.ok(k >= 0, steps.join("\n"));
  assert.ok(steps.slice(k).some((t) => /^Your instructions are done/.test(t)), steps.join("\n"));
  assert.ok(steps.some((t) => /^Skipped the AI's own \d+ remaining check\(s\): you are directing the AI/.test(t)), steps.join("\n"));
  assert.ok(!steps.some((t) => /^AI check: /.test(t)), "no planned checks after the takeover");
  assert.ok(r.run.agent.goals.some((g: any) => g.goal.id === "G-tester-1" && g.outcome === "done"), JSON.stringify(r.run.agent.goals.map((g: any) => [g.goal.id, g.outcome])));
});

test("chat: a new message while the AI is still answering stops that answer and answers the new one", { skip, timeout: 60_000 }, async () => {
  const s = await call("POST", "/sessions", { url: shop.url }), sid = s.json.id as string;
  await call("POST", `/sessions/${sid}/answers`, { answers: { authorized: true, placeOrder: "no", flows: ["public"], credentials: { mode: "skip" }, expected: "" } });
  const first = (await call("POST", `/sessions/${sid}/messages`, { text: "Explain slowly what this session tests" })).json.messages.at(-1);
  await new Promise((res) => setTimeout(res, 800));
  const second = (await call("POST", `/sessions/${sid}/messages`, { text: "Never mind: what is this session for?" })).json.messages.at(-1);
  const a = await waitReply(sid, first.id), b = await waitReply(sid, second.id);
  assert.equal(a.body.cancelled, true); assert.equal(a.body.superseded, true);
  assert.ok(!b.body.cancelled && b.body.text.length > 10, JSON.stringify(b.body));
});

test("form values in the chat during a run: the answer is stored for the runner, hidden in the chat, and not taken as an instruction", { skip }, async () => {
  const s = await call("POST", "/sessions", { url: shop.url }), sid = s.json.id as string;
  await mods.db.db().query("UPDATE app_test_sessions SET state='running' WHERE id=$1", [sid]);
  const ask = (id: string) => mods.db.db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text: "I found 3 fields", inputRequest: { id, fields: [{ key: "f1", label: "First name", type: "text", required: true }, { key: "f2", label: "City", type: "text", required: false }, { key: "f3", label: "Phone", type: "tel", required: false }] } })]);
  await ask("in-a");
  const r = await call("POST", `/sessions/${sid}/messages`, { text: "Areen, Pune, 9876543210" });
  assert.deepEqual(r.json.intake.inputAnswers, { "in-a": { f1: "Areen", f2: "Pune", f3: "9876543210" } });
  assert.equal(r.json.intake.hints, undefined, "not an instruction for the AI");
  const [req, mine, ack] = r.json.messages.slice(-3);
  assert.equal(req.body.answered, true);
  assert.equal(mine.body.text, "Values for: First name, City, Phone (hidden)"); assert.ok(!JSON.stringify(r.json.messages).includes("9876543210"), "values are not shown in the chat");
  assert.match(ack.body.text, /^Got it. Typing 3 values/);
  await ask("in-b");
  const f = await call("POST", `/sessions/${sid}/messages`, { text: "", inputs: { f2: "Goa", f9: "ignored" } });
  assert.deepEqual(f.json.intake.inputAnswers["in-b"], { f2: "Goa" });
  assert.match(f.json.messages.at(-1).body.text, /Typing 1 value into the form now \(2 fields left empty\)/);
  await ask("in-c");
  const k = await call("POST", `/sessions/${sid}/messages`, { text: "skip" });
  assert.equal(k.json.intake.inputAnswers["in-c"], null);
  const next = await call("POST", `/sessions/${sid}/messages`, { text: "Now open the cart" });
  assert.deepEqual(next.json.intake.hints, ["Now open the cart"], "with no open request, a message is an instruction again");
  await mods.db.db().query("UPDATE app_test_sessions SET state='failed' WHERE id=$1", [sid]);
});

test("chat as orchestrator: 'start' starts a ready plan; 'rerun' after a run starts a new one with the instructions that were not done", { skip, timeout: 120_000 }, async () => {
  const mk = async () => { const s = await call("POST", "/sessions", { url: shop.url }); await call("POST", `/sessions/${s.json.id}/answers`, { answers: { authorized: true, placeOrder: "no", flows: ["public"], credentials: { mode: "skip" }, expected: "Open a product, then add it to the cart. Stop before placing the order." } }); return s.json.id as string; };
  const a = await mk();
  const started = await call("POST", `/sessions/${a}/messages`, { text: "start the test" });
  assert.ok(["queued", "running"].includes(started.json.state), started.json.state);
  await call("POST", `/sessions/${a}/cancel`);
  const b = await mk();
  await mods.db.db().query(`UPDATE app_test_sessions SET state='defect_detected', run='{"outcome":"defect_detected","unfollowed":["Open the profile menu and click Orders","so rerun the order placement workflow"]}' WHERE id=$1`, [b]);
  const r = await call("POST", `/sessions/${b}/messages`, { text: "rerun and place the order" });
  const reply = r.json.messages.at(-1);
  assert.match(reply.body.text, /^Started a new run with the same plan, including the instruction that was not carried out\. It may place one Cash on Delivery test order/);
  const n = (await call("GET", `/sessions/${reply.body.newSession}`)).json;
  assert.ok(["queued", "running"].includes(n.state), n.state);
  assert.equal(n.intake.plan.allowPlaceOrder, true);
  assert.equal(n.intake.plan.expected, "Open a product, then add it to the cart, then Open the profile menu and click Orders, then choose Cash on Delivery and click Place Order.");
  await call("POST", `/sessions/${reply.body.newSession}/cancel`);
  const plain = await mk();
  await mods.db.db().query(`UPDATE app_test_sessions SET state='completed', run='{"outcome":"completed"}' WHERE id=$1`, [plain]);
  const r2 = (await call("POST", `/sessions/${plain}/messages`, { text: "rerun" })).json.messages.at(-1);
  const n2 = (await call("GET", `/sessions/${r2.body.newSession}`)).json;
  assert.equal(n2.intake.plan.allowPlaceOrder, false, "no order unless asked");
  assert.match(n2.intake.plan.expected, /Stop before placing the order\.$/);
  await call("POST", `/sessions/${r2.body.newSession}/cancel`);
});
