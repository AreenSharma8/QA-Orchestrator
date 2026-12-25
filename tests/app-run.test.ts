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
import { startShop, SHOP_USER } from "./fixtures/shop-site.ts";

/**
 * Week 2 end to end: intake -> queue (BullMQ when TEST_REDIS_URL is set, else in-process) -> live Playwright run
 * -> live stream (SSE), network log with payloads, HAR, defect screenshots. Needs TEST_DATABASE_URL; uses its own "<db>_run" database.
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let base = "", server: http.Server, shop: Awaited<ReturnType<typeof startShop>>, outRoot = "";
let mods: { db: typeof import("@qa/data/db.ts"); jobs: typeof import("@qa/worker/jobs.ts"); bus: typeof import("@qa/data/bus.ts") };

class Client {
  jar = "";
  async req(method: string, p: string, body?: unknown) {
    const headers: Record<string, string> = { "x-qa-csrf": "1" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.jar) headers.cookie = this.jar;
    const r = await fetch(`${base}/api${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) this.jar = c.split(";")[0];
    const ct = r.headers.get("content-type") ?? "";
    return { status: r.status, ct, json: ct.includes("json") ? ((await r.json()) as any) : undefined, buf: ct.includes("json") ? undefined : Buffer.from(await r.arrayBuffer()) };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: unknown = {}) => this.req("POST", p, b);
}
const owner = new Client();

before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_run`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`;
  process.env.DATABASE_URL = u.toString();
  if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL; else delete process.env.REDIS_URL;
  process.env.QA_VAULT_KEY = crypto.randomBytes(32).toString("hex"); process.env.QA_GRID = "0"; // web runs here do not start the Docker grid
  process.env.QA_ALLOW_PRIVATE = "1";
  // These tests are about streaming and results: no OWASP ZAP scan (minutes in Docker; tested on its own) and Lighthouse on 3 pages.
  process.env.QA_ZAP ??= "0"; process.env.QA_LIGHTHOUSE_PAGES ??= "3";
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-web-runs-"));
  process.env.QA_WEB_RUNS_DIR = outRoot;
  process.env.QA_WEB_QUEUE = `qa-web-runs-test-${process.pid}`; // never shared with a running dev worker
  mods = { db: await import("@qa/data/db.ts"), jobs: await import("@qa/worker/jobs.ts"), bus: await import("@qa/data/bus.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  if (process.env.REDIS_URL) { const { Queue } = await import("bullmq"); const q = new Queue(process.env.QA_WEB_QUEUE!, { connection: { host: new URL(process.env.REDIS_URL).hostname, port: Number(new URL(process.env.REDIS_URL).port || 6379) } }); await q.obliterate({ force: true }); await q.close(); }
  mods.jobs.startWorker();
  const { appRoutes } = await import("@qa/api/routes.ts");
  const app = Fastify({ forceCloseConnections: true }); await app.register(appRoutes, { prefix: "/api" });
  await app.listen({ port: 0, host: "127.0.0.1" }); server = app.server;
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  shop = await startShop();
  await owner.post("/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: "Owner-pass-2026", workspace: "QA" });
});
after(async () => {
  server?.close(); shop?.close(); await mods?.jobs.stopJobs();
  if (process.env.REDIS_URL) { const { Queue } = await import("bullmq"); const u = new URL(process.env.REDIS_URL); const q = new Queue(process.env.QA_WEB_QUEUE!, { connection: { host: u.hostname, port: Number(u.port || 6379) } }); await q.obliterate({ force: true }); await q.close(); } await mods?.bus.closeBus(); await mods?.db.closeDb(); if (outRoot) fs.rmSync(outRoot, { recursive: true, force: true });
});

async function readySession(withAccount: boolean) {
  const s = await owner.post("/sessions", { url: shop.url });
  assert.equal(s.status, 201, JSON.stringify(s.json));
  const answers: Record<string, unknown> = { authorized: true, flows: ["public", "auth", "journey"], placeOrder: "no", expected: "" };
  answers.credentials = withAccount ? { mode: "new", label: "shop", username: SHOP_USER.email, password: SHOP_USER.password } : { mode: "skip" };
  const r = await owner.post(`/sessions/${s.json.id}/answers`, { answers });
  assert.equal(r.json.state, "ready", JSON.stringify(r.json.messages?.at(-1)));
  return s.json.id as string;
}
/** Reads the SSE stream until `until` returns true or the time runs out. */
async function readStream(sid: string, until: (events: { event: string; data: any }[]) => boolean, ms = 150_000) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms), events: { event: string; data: any }[] = [];
  try {
    const r = await fetch(`${base}/api/sessions/${sid}/stream`, { headers: { cookie: owner.jar }, signal: ctl.signal });
    assert.equal(r.headers.get("content-type"), "text/event-stream");
    const dec = new TextDecoder(); let buf = "";
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i; while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
        if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
      }
      if (until(events)) break;
    }
  } catch (e) { if ((e as Error).name !== "AbortError") throw e; } finally { clearTimeout(t); ctl.abort(); }
  return events;
}

test("live run: streams frames, network and defects; records a scrubbed HAR and screenshots", { skip, timeout: 240_000 }, async () => {
  const sid = await readySession(true);
  const started = await owner.post(`/sessions/${sid}/start`);
  assert.equal(started.json.state, "queued");
  const events = await readStream(sid, (ev) => ev.some((e) => e.event === "state" && ["completed", "defect_detected", "failed"].includes(e.data.state)));
  const kinds = new Set(events.map((e) => e.event));
  for (const k of ["snapshot", "frame", "nav", "step", "net", "defect", "state"]) assert.ok(kinds.has(k), `stream had a ${k} event`);
  assert.ok(events.find((e) => e.event === "frame")!.data.data.length > 1000, "frame is a JPEG");

  const s = (await owner.get(`/sessions/${sid}`)).json;
  assert.equal(s.state, "defect_detected", JSON.stringify(s.run?.steps?.slice(-4)));
  assert.equal(s.run.login, "passed", JSON.stringify(s.run.steps));
  assert.ok(s.run.steps.some((x: { text: string }) => /Did not click "Place order"/.test(x.text)) || !s.run.steps.some((x: { text: string }) => /Place order/.test(x.text)));
  assert.ok(s.run.steps.some((x: { text: string }) => x.text === "Cart shows a total"), "journey reached the cart");
  // The chat counts confirmed defects from the registry, and says how many raw findings they came from.
  assert.match(s.messages.at(-1).body.text, /Run finished across \d+ page\(s\) and \d+ requests: \d+ confirmed defects? in the registry \(\d+ new, \d+ resolved\), from \d+ raw findings?\./);

  const net = (await owner.get(`/sessions/${sid}/network`)).json as any[];
  const broken = net.find((n) => n.url.endsWith("/api/broken"));
  assert.equal(broken.status, 500); assert.match(broken.responseBody, /db down/);
  const login = net.find((n) => n.url.endsWith("/api/login") && n.status === 200);
  assert.equal(login.status, 200);
  assert.ok(!login.requestBody.includes(SHOP_USER.password) && !login.requestBody.includes(SHOP_USER.email), login.requestBody);
  assert.equal(login.failure, "net::ERR_ABORTED", "the page navigated before reading the body; the real status is still kept");
  const session = net.find((n) => n.url.endsWith("/api/session"));
  assert.match(session.responseBody, /"token":\s*"\[redacted\]"/); assert.match(session.responseBody, /"refreshToken":\s*"\[redacted\]"/);

  const defects = (await owner.get(`/sessions/${sid}/defects`)).json as any[];
  const d5 = defects.find((d) => d.kind === "http_5xx");
  assert.ok(d5 && d5.screenshot && d5.requestId === broken.id, JSON.stringify(defects));
  assert.ok(defects.some((d) => d.kind === "console_error" && /boom/.test(d.title)));
  assert.ok(defects.some((d) => d.kind === "check_failed" && /Broken image/.test(d.title)));
  const png = await owner.get(`/sessions/${sid}/files/${path.basename(d5.screenshot)}`);
  assert.equal(png.status, 200); assert.equal(png.buf!.subarray(1, 4).toString(), "PNG");
  assert.equal((await owner.get(`/sessions/${sid}/files/..%2Fsummary.json`)).status, 400);
  assert.equal((await owner.get(`/sessions/${sid}/files/final.png`)).status, 200);
  // DevTools-style Console / Network images for the 500, the console log file, and no trace (the run typed the test account)
  assert.ok(d5.consoleShot && d5.networkShot, JSON.stringify(d5));
  for (const f of [d5.consoleShot, d5.networkShot]) { const r = await owner.get(`/sessions/${sid}/files/${path.basename(f)}`); assert.equal(r.status, 200); assert.equal(r.buf!.subarray(1, 4).toString(), "PNG"); }
  const clog = await owner.get(`/sessions/${sid}/files/console.log`);
  assert.match(clog.buf!.toString(), /\[error\] boom: widget failed/); assert.ok(!clog.buf!.toString().includes(SHOP_USER.password));
  assert.equal(s.run.trace, undefined); assert.match(s.run.traceNote, /typed test-account values/);
  assert.match(s.run.browser, /^Chromium \d+/); assert.ok(s.run.appBuild);
  assert.ok(net.some((n) => n.url.endsWith("/api/broken") && n.initiator), "the initiator script of the failing request is recorded");

  const har = await owner.get(`/sessions/${sid}/har`);
  assert.equal(har.status, 200);
  const harText = har.json ? JSON.stringify(har.json) : har.buf!.toString();
  const harJson = JSON.parse(harText);
  assert.ok(harJson.log.entries.length >= 10);
  assert.ok(harJson.log.entries.some((e: any) => e.request.url.endsWith("/api/broken") && e.response.status === 500 && /db down/.test(e.response.content.text ?? "")), "HAR keeps payloads");
  assert.ok(!harText.includes(SHOP_USER.password) && !harText.includes(SHOP_USER.email) && !harText.includes("tok.en.value") && !harText.includes("refresh-xyz-123"), "HAR has no credentials or tokens");

  const other = new Client();
  await owner.post("/members", { email: "m2@example.com", name: "M2", role: "member", tempPassword: "Temp-pass-2026" });
  await other.post("/auth/login", { email: "m2@example.com", password: "Temp-pass-2026" });
  await other.post("/auth/password", { current: "Temp-pass-2026", next: "Member-pass-2026" });
  await other.post("/workspaces", { name: "Elsewhere" });
  assert.equal((await other.get(`/sessions/${sid}/har`)).status, 404, "other workspaces cannot read the HAR");
});

test("live run without an account: login is found but not attempted; journey runs to the cart", { skip, timeout: 240_000 }, async () => {
  const sid = await readySession(false);
  await owner.post(`/sessions/${sid}/start`);
  await readStream(sid, (ev) => ev.some((e) => e.event === "state" && ["completed", "defect_detected", "failed"].includes(e.data.state)));
  const s = (await owner.get(`/sessions/${sid}`)).json;
  assert.equal(s.run.login, "skipped");
  assert.ok(s.run.steps.some((x: { text: string }) => /Login form found/.test(x.text)));
  assert.deepEqual(s.intake.plan.flows, ["public", "auth"], "journey dropped from the plan without an account");
  assert.equal(s.run.trace, "trace.zip", "nothing secret was typed, so the Playwright trace is kept");
  const tz = await owner.get(`/sessions/${sid}/files/trace.zip`); assert.equal(tz.status, 200); assert.equal(tz.buf!.subarray(0, 2).toString(), "PK");
});

test("cancel: a running session stops between steps", { skip, timeout: 240_000 }, async () => {
  const sid = await readySession(true);
  await owner.post(`/sessions/${sid}/start`);
  await readStream(sid, (ev) => ev.some((e) => e.event === "step"), 60_000);
  const c = await owner.post(`/sessions/${sid}/cancel`);
  assert.ok([200, 409].includes(c.status));
  await readStream(sid, (ev) => ev.some((e) => e.event === "state" && e.data.state === "failed") || ev.some((e) => e.event === "snapshot" && e.data.state === "failed"), 90_000);
  const s = (await owner.get(`/sessions/${sid}`)).json;
  assert.equal(s.state, "failed"); assert.equal(s.run.outcome, "cancelled");
  assert.equal((await owner.get("/settings/browser")).json.profile, "desktop");
  assert.equal((await owner.req("PUT", "/settings/browser", { profile: "mobile" })).json.profile, "mobile");
});
