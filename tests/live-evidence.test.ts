import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import Fastify from "fastify";
import { resetAppSchema } from "./db-reset.ts";
import { forgetSecrets, redactConsole, redactDeep, redactText, registerSecrets, secretsFor } from "@qa/core/redaction.ts";

/**
 * Phase 4: central redaction at every exit, numbered live events with replay (Last-Event-ID), frame throttling, and
 * evidence in object storage. Database tests need TEST_DATABASE_URL ("<db>_live" is used); the storage test needs an
 * S3 endpoint (docker compose up -d s3, or QA_TEST_S3_ENDPOINT) and is skipped without one.
 */
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
const SECRET = "Sup3r-Secret-Pass!", EMAIL = "tester.qa@example.com";

// ---------- central redaction (pure) ----------
test("redaction: registered values in plain, JSON-escaped and URL-encoded form, plus known patterns; forget ends it", () => {
  registerSecrets("run_a", [SECRET, EMAIL, "ab", undefined]);
  assert.deepEqual(secretsFor("run_a").sort(), [EMAIL, SECRET].sort(), "values shorter than 4 characters are not registered");
  const t = `login ${EMAIL} / ${SECRET} sent as ${encodeURIComponent(SECRET)} and {"password":"x"} Authorization: Bearer abc.def.ghi`;
  const r = redactText(t);
  assert.ok(!r.includes(SECRET) && !r.includes(EMAIL) && !r.includes(encodeURIComponent(SECRET)), r);
  assert.match(r, /"password":"\[redacted\]"/); assert.doesNotMatch(r, /abc\.def\.ghi/);
  assert.equal(redactText(r), r, "idempotent");
  const deep = redactDeep({ step: { text: `typed ${SECRET}` }, list: [EMAIL, 3, null] }, "run_a");
  assert.deepEqual(deep, { step: { text: "typed [redacted]" }, list: ["[redacted]", 3, null] });
  forgetSecrets("run_a");
  assert.match(redactText(`still ${SECRET}`), /Sup3r-Secret-Pass!/, "a finished run's values are no longer special");
});

test("redaction: the log exit hides registered values in strings and errors", () => {
  registerSecrets("run_log", [SECRET]);
  const lines: string[] = [], orig = process.stdout.write.bind(process.stdout);
  redactConsole();
  (process.stdout.write as unknown) = (chunk: string) => { lines.push(String(chunk)); return true; };
  try { console.log(`password was ${SECRET}`); } finally { (process.stdout.write as unknown) = orig; forgetSecrets("run_log"); }
  assert.ok(lines.join("").includes("password was [redacted]"), lines.join(""));
});

test("redaction: the AI exit removes registered values from every prompt sent to the model", async () => {
  const bodies: string[] = [];
  const llm = http.createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { bodies.push(b); s.writeHead(200, { "content-type": "application/json" }); s.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] })); }); });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  const saved = { url: process.env.QA_LLM_BASE_URL, model: process.env.QA_LLM_MODEL };
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock" });
  registerSecrets("run_ai", [SECRET]);
  try {
    const { chatJson } = await import("@qa/ai/client.ts");
    const out = await chatJson<{ ok: boolean }>(`system knows ${SECRET}`, `page text shows ${SECRET} and ${encodeURIComponent(SECRET)}`, { type: "object" });
    assert.deepEqual(out, { ok: true });
    assert.equal(bodies.length, 1);
    assert.ok(!bodies[0].includes(SECRET) && !bodies[0].includes(encodeURIComponent(SECRET)), bodies[0]);
    assert.match(bodies[0], /\[redacted\]/);
  } finally {
    forgetSecrets("run_ai"); llm.close();
    if (saved.url === undefined) delete process.env.QA_LLM_BASE_URL; else process.env.QA_LLM_BASE_URL = saved.url;
    if (saved.model === undefined) delete process.env.QA_LLM_MODEL; else process.env.QA_LLM_MODEL = saved.model;
  }
});

// ---------- with the database ----------
let mods: { db: typeof import("@qa/data/db.ts"); live: typeof import("@qa/data/live.ts"); store: typeof import("@qa/data/runstore.ts"); bus: typeof import("@qa/data/bus.ts"); evidence: typeof import("@qa/data/evidence.ts"); runs: typeof import("@qa/data/runs.ts") };
let base = "", api: Awaited<ReturnType<typeof Fastify>> | undefined, cookie = "", ws = "", outRoot = "";
before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_live`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`;
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-live-"));
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_WEB_WORKER: "0", QA_WEB_RUNS_DIR: outRoot, QA_SCREENCAST_FPS: "4" });
  delete process.env.REDIS_URL;
  mods = { db: await import("@qa/data/db.ts"), live: await import("@qa/data/live.ts"), store: await import("@qa/data/runstore.ts"), bus: await import("@qa/data/bus.ts"), evidence: await import("@qa/data/evidence.ts"), runs: await import("@qa/data/runs.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  const { appRoutes } = await import("@qa/api/routes.ts");
  api = Fastify({ forceCloseConnections: true }); await api.register(appRoutes, { prefix: "/api" });
  await api.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  const r = await fetch(`${base}/api/auth/bootstrap`, { method: "POST", headers: { "content-type": "application/json", "x-qa-csrf": "1" }, body: JSON.stringify({ email: "owner@example.com", name: "Owner", password: "Owner-Pass-2026!x", workspace: "Live" }) });
  cookie = (r.headers.getSetCookie()[0] ?? "").split(";")[0];
  ws = (await mods.db.db().query("SELECT id FROM app_workspaces LIMIT 1")).rows[0].id;
});
after(async () => { await api?.close(); await mods?.bus.closeBus(); await mods?.db.closeDb(); if (outRoot) fs.rmSync(outRoot, { recursive: true, force: true }); });

async function newRun(state = "running") {
  const sid = `ts_${crypto.randomBytes(6).toString("hex")}`;
  await mods.db.db().query("INSERT INTO app_test_sessions(id, workspace_id, target_url, state, intake) VALUES ($1,$2,'https://shop.example.com/',$3,'{}')", [sid, ws, state]);
  const run = await mods.store.createRun({ sessionId: sid });
  await mods.store.transition(run.id, "running", { attempt: 1, started: true });
  return { sid, run };
}
/** Reads a session's SSE stream for `ms` and returns the events (with their ids). */
async function readStream(sid: string, ms: number, lastId?: string) {
  const ctl = new AbortController(), events: { id?: string; event: string; data: any }[] = [];
  const r = await fetch(`${base}/api/sessions/${sid}/stream`, { headers: { cookie, ...(lastId ? { "last-event-id": lastId } : {}) }, signal: ctl.signal });
  const reader = r.body!.getReader(), dec = new TextDecoder(); let buf = "";
  const stop = setTimeout(() => ctl.abort(), ms);
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        if (block.startsWith(":")) continue;
        const f = Object.fromEntries(block.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]));
        events.push({ id: f.id, event: f.event, data: JSON.parse(f.data) });
      }
    }
  } catch { /* aborted */ } finally { clearTimeout(stop); }
  return events;
}

test("live events: redacted, numbered and stored in order; net bodies capped; frames throttled and not stored", { skip }, async () => {
  const { sid, run } = await newRun();
  registerSecrets(run.id, [SECRET]);
  const got: { e: { type: string }; id?: string }[] = [];
  const unsub = await mods.bus.liveBus().subscribe(sid, (e) => got.push({ e, id: e._eid }));
  const em = mods.live.runEmitter(run);
  em.emit({ type: "step", text: `Logging in with ${SECRET}`, status: "info", at: new Date().toISOString() });
  em.emit({ type: "net", entry: { id: 1, method: "POST", url: "https://shop.example.com/api/login", status: 200, type: "fetch", ms: 12, startedAt: new Date().toISOString(), requestBody: "x".repeat(10_000), responseBody: `{"token":"abc","echo":"${SECRET}"}` } });
  for (let i = 0; i < 20; i++) em.emit({ type: "frame", data: `frame-${i}` }); // 20 frames at once
  em.emit({ type: "phase", phase: "act" });
  await em.flush();
  unsub(); forgetSecrets(run.id);
  const stored = await mods.live.liveEventsAfter(run.id);
  assert.deepEqual(stored.map((x) => x.event.type), ["step", "net", "phase"], "frames are not stored");
  assert.deepEqual(stored.map((x) => x.seq), [...stored.map((x) => x.seq)].sort((a, b) => a - b));
  assert.ok(stored.every((x) => x.id === `${run.id}:${x.seq}`));
  const all = JSON.stringify(stored);
  assert.ok(!all.includes(SECRET), "nothing secret is stored");
  const net = stored[1].event as { entry: { requestBody: string } };
  assert.ok(net.entry.requestBody.length < 4200 && /more characters in the run's network log/.test(net.entry.requestBody), "stored bodies are capped");
  const frames = got.filter((x) => x.e.type === "frame");
  assert.ok(frames.length >= 1 && frames.length <= 3, `20 frames in a burst are cut to the newest (got ${frames.length})`);
  assert.equal((frames.at(-1)!.e as unknown as { data: string }).data, "frame-19", "the newest frame is always sent");
  assert.ok(got.filter((x) => x.e.type !== "frame").every((x) => x.id), "stored events are published with their id");
  assert.ok(!JSON.stringify(got).includes(SECRET), "the live copy is redacted too");
});

test("stream: first connect replays the run's steps; a reconnect with Last-Event-ID gets only what it missed", { skip, timeout: 60_000 }, async () => {
  const { sid, run } = await newRun();
  const em = mods.live.runEmitter(run);
  for (let i = 1; i <= 3; i++) em.emit({ type: "step", text: `step ${i}`, status: "pass", at: new Date().toISOString() });
  await em.flush();
  const first = await readStream(sid, 1500);
  assert.equal(first[0].event, "snapshot"); assert.equal(first[0].data.run, run.id);
  const steps = first.filter((e) => e.event === "step");
  assert.deepEqual(steps.map((e) => e.data.text), ["step 1", "step 2", "step 3"], "steps from before the browser connected");
  const lastId = steps.at(-1)!.id!;
  // The browser is away while two more steps happen.
  em.emit({ type: "step", text: "step 4", status: "pass", at: new Date().toISOString() });
  em.emit({ type: "step", text: "step 5", status: "fail", at: new Date().toISOString() });
  await em.flush();
  const again = await readStream(sid, 1500, lastId);
  assert.ok(!again.some((e) => e.event === "snapshot"), "no snapshot on a resume");
  assert.deepEqual(again.filter((e) => e.event === "step").map((e) => e.data.text), ["step 4", "step 5"], "exactly the missed steps, no duplicates");
  // While connected, new events arrive live with ids that continue the sequence.
  const pending = readStream(sid, 2500, again.filter((e) => e.event === "step").at(-1)!.id);
  await new Promise((r) => setTimeout(r, 700));
  em.emit({ type: "step", text: "step 6", status: "info", at: new Date().toISOString() }); await em.flush();
  const liveRead = await pending;
  const s6 = liveRead.filter((e) => e.event === "step");
  assert.deepEqual(s6.map((e) => e.data.text), ["step 6"]);
  assert.ok(Number(s6[0].id!.split(":")[1]) > Number(lastId.split(":")[1]));
  // An id from an older run of the session starts over with a snapshot.
  const stale = await readStream(sid, 1000, "run_0000:5");
  assert.equal(stale[0].event, "snapshot");
});

const S3 = process.env.QA_TEST_S3_ENDPOINT ?? "http://127.0.0.1:8333";
const s3up = await fetch(S3, { signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
test("evidence: uploaded with redaction and size limits, restored when the local folder is gone, removed after retention", { skip: skip || (s3up ? false : `no S3 endpoint at ${S3} (docker compose up -d s3)`), timeout: 120_000 }, async () => {
  Object.assign(process.env, { QA_S3_ENDPOINT: S3, QA_S3_BUCKET: `qa-test-${Date.now()}`, QA_S3_ACCESS_KEY: "test", QA_S3_SECRET_KEY: "test", QA_EVIDENCE_MAX_FILE_MB: String(5000 / (1024 * 1024)) });
  mods.evidence.resetEvidenceClient();
  try {
    const { sid, run } = await newRun();
    const dir = path.join(outRoot, sid);
    fs.mkdirSync(path.join(dir, "shots"), { recursive: true });
    fs.writeFileSync(path.join(dir, "defects.json"), JSON.stringify([{ id: "D1", detail: `server echoed ${SECRET}` }]));
    fs.writeFileSync(path.join(dir, "shots", "D1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    fs.writeFileSync(path.join(dir, "trace.zip"), Buffer.alloc(8000, 1)); // over the 5 KB test limit
    registerSecrets(run.id, [SECRET]);
    const rep = await mods.evidence.uploadRunEvidence({ ...run, workspace_id: ws }, dir);
    forgetSecrets(run.id);
    assert.equal(rep.stored, 2); assert.deepEqual(rep.skipped.map((x) => x.file), ["trace.zip"]);
    const rows = (await mods.db.db().query("SELECT rel_path, object_key, redacted, skipped FROM app_evidence WHERE run_id=$1 ORDER BY rel_path", [run.id])).rows;
    assert.deepEqual(rows.map((r) => [r.rel_path, !!r.object_key, r.redacted, r.skipped]), [["defects.json", true, true, null], ["shots/D1.png", true, false, null], ["trace.zip", false, false, "larger than 0 MB"]]);
    // The local folder is gone (another machine, a cleaned disk): reading the run restores it from storage.
    fs.rmSync(dir, { recursive: true, force: true });
    const back = await mods.evidence.ensureRunDir(sid);
    assert.equal(back, dir);
    const restored = fs.readFileSync(path.join(dir, "defects.json"), "utf8");
    assert.ok(!restored.includes(SECRET) && restored.includes("[redacted]"), "the stored copy was redacted before upload");
    assert.deepEqual([...fs.readFileSync(path.join(dir, "shots", "D1.png"))], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3], "binary files come back byte for byte");
    // Past retention: the janitor's sweep deletes the objects.
    await mods.db.db().query("UPDATE app_evidence SET expires_at = now() - interval '1 day' WHERE run_id=$1", [run.id]);
    assert.equal((await mods.evidence.sweepEvidence()).objects, 2);
    fs.rmSync(dir, { recursive: true, force: true });
    await mods.evidence.ensureRunDir(sid);
    assert.ok(!fs.existsSync(path.join(dir, "defects.json")), "expired evidence is not restored");
  } finally {
    for (const k of ["QA_S3_ENDPOINT", "QA_S3_BUCKET", "QA_S3_ACCESS_KEY", "QA_S3_SECRET_KEY", "QA_EVIDENCE_MAX_FILE_MB"]) delete process.env[k];
    mods.evidence.resetEvidenceClient();
  }
});
