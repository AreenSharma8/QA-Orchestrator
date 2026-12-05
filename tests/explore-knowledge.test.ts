import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { resetAppSchema } from "./db-reset.ts";
import { openKnowledge, sqliteSchema, type KnowledgeStore } from "@qa/data/knowledge.ts";
import { Classifier, type Known } from "@qa/runner/explore/classify.ts";
import { classifierFor, lessons, recordRun, siteOf } from "@qa/runner/explore/learn.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import type { ElementRecord, ExploreGraph } from "@qa/runner/explore/graph.ts";
import type { Interactable } from "@qa/runner/explore/enumerate.ts";

/**
 * Explore step 5: the knowledge store (SQLite here; Postgres through the web API below when TEST_DATABASE_URL is set),
 * learning only from verified outcomes, people's corrections winning, and the dataset export. A mock model counts
 * its calls; no real model and no live website are involved.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-kn-"));
const calls: string[] = [];
let llm: http.Server, site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser;
before(async () => {
  llm = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const j = JSON.parse(body) as { messages: { content: string }[]; response_format: { json_schema: { schema: { properties: Record<string, unknown> } } } };
    const user = j.messages[1].content; calls.push(user);
    const answer = "labels" in j.response_format.json_schema.schema.properties
      ? { labels: user.split("\n").filter((l) => /^e[0-9a-f]{10} \|/.test(l)).map((l) => { const [id, , , , n] = l.split(" | "); return { id, intent: JSON.parse(n) === "Try again" ? "login_link" : "other", confidence: 0.8, reason: "mock" }; }) }
      : { site_types: [], reason: "mock" };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(answer) } }] }));
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock" });
  for (const k of ["QA_LLM_API_KEY", "QA_LLM_FAST_MODEL", "QA_LLM_FAST_BASE_URL", "QA_LLM_VISION_BASE_URL", "QA_LLM_VISION_MODEL", "QA_LLM_REASONING_EFFORT", "QA_KNOWLEDGE_MAX_AGE_DAYS"]) delete process.env[k];
  site = await startExploreSite();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); site?.close(); llm?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

// A small graph by hand: one passing click, one failing click, a submit that filled a field, and a model label nobody verified.
const el = (id: string, x: Partial<ElementRecord>): ElementRecord => ({ id, role: "button", name: id, key: `/p|${id}`, status: "acted", ...x });
function graph(): ExploreGraph {
  const pass = [{ id: "no_http_error", playbook: "core", expected: "", actual: "none", pass: true }];
  return {
    start: "s1", startUrl: "https://shop.test/p", stoppedBecause: "done", budget: { maxSteps: 9, maxDepth: 3, maxMs: 1 }, steps: 3, ms: 1000, log: [],
    states: [{ id: "s1", url: "https://shop.test/p", normUrl: "https://shop.test/p", title: "P", depth: 0, elements: [
      el("ok", { intent: "add_to_cart", intentSource: "model", confidence: 0.9, tag: "button" }),
      el("bad", { intent: "checkout", intentSource: "model", confidence: 0.7 }),
      el("go", { intent: "form_submit", intentSource: "rule", confidence: 0.95, form: "f0" }),
      el("mail", { role: "textbox", field: true, intent: "field_email", intentSource: "rule", confidence: 0.95, form: "f0" }),
      el("idle", { status: "untried", intent: "wishlist", intentSource: "model", confidence: 0.6 }),
    ], firstSeenStep: 0, visits: 1 }],
    edges: [
      { step: 1, from: "s1", to: "s1", element: "ok", elementName: "ok", role: "button", action: "click", intent: "add_to_cart", status: "ok", assertions: pass },
      { step: 2, from: "s1", to: "s1", element: "bad", elementName: "bad", role: "button", action: "click", intent: "checkout", status: "ok", assertions: [{ ...pass[0], pass: false, actual: "HTTP 500" }] },
      { step: 3, from: "s1", to: "s1", element: "go", elementName: "go", role: "button", action: "click", intent: "form_submit", status: "ok", assertions: pass, fills: [{ element: "mail", name: "mail", kind: "email", value: "qa-x+1@example.com" }] },
    ],
    findings: [{ kind: "fail", playbook: "core", check: "no_http_error", step: 2, element: "bad" }], playbooks: { names: ["ecommerce"], source: "set", checksFrom: ["ecommerce"] }, data: { seed: 5, locale: "en_IN" },
  };
}

test("learning: only actions that passed every check teach a reusable label; the model's other guesses stay unverified", () => {
  const l = lessons(graph());
  assert.deepEqual(l.filter((x) => x.source === "verified").map((x) => `${x.elementKey}=${x.intent}`).sort(), ["/p|go=form_submit", "/p|mail=field_email", "/p|ok=add_to_cart"], "the field filled for a passing submit counts too");
  assert.deepEqual(l.filter((x) => x.source === "llm_unverified").map((x) => x.elementKey).sort(), ["/p|bad", "/p|idle"], "a failed check, and an element never acted on");
});

test("store (SQLite): runs saved; people's labels never overwritten; unverified never replaces anything; export holds verified and human only", async () => {
  assert.match(sqliteSchema(), /CREATE TABLE IF NOT EXISTS app_kn_labels/);
  assert.ok(!/\bjsonb\b|\btimestamptz\b/.test(sqliteSchema()), "the Postgres types are translated");
  const k = await openKnowledge({ sqliteFile: path.join(tmp, "a.sqlite") });
  assert.equal(k.kind, "sqlite");
  const r1 = await recordRun(k, graph());
  assert.deepEqual([r1.domain, r1.verified, r1.unverified, r1.keptHuman], ["shop.test", 3, 2, 0]);
  await k.correct({ workspaceId: "", domain: "shop.test", elementKey: "/p|ok", intent: "wishlist", by: "areen", note: "it saves for later" });
  await k.correct({ workspaceId: "", domain: "shop.test", elementKey: "/p|bad", intent: "place_order", by: "areen" });
  const r2 = await recordRun(k, graph());
  assert.equal(r2.keptHuman, 2, "the run did not overwrite the two corrections");
  const by = new Map((await k.labels("", "shop.test")).map((x) => [x.elementKey, x]));
  assert.deepEqual([by.get("/p|ok")!.intent, by.get("/p|ok")!.source, by.get("/p|ok")!.updatedBy], ["wishlist", "human", "areen"]);
  assert.deepEqual([by.get("/p|go")!.source, by.get("/p|go")!.verifiedRuns], ["verified", 2], "verified twice");
  assert.equal(by.get("/p|idle")!.source, "llm_unverified");
  assert.deepEqual((await k.corrections("", "shop.test")).map((c) => `${c.oldIntent}->${c.intent}`).sort(), ["add_to_cart->wishlist", "checkout->place_order"]);
  assert.equal(await k.uncorrect("", "shop.test", "/p|ok", "areen"), true);
  assert.deepEqual([(await k.labels("", "shop.test")).find((x) => x.elementKey === "/p|ok")!.source], ["verified"], "back to what runs verified");
  assert.equal(await k.uncorrect("", "shop.test", "/p|go", "areen"), false, "only a correction can be removed");
  assert.deepEqual((await k.sites("")).map((s) => [s.domain, s.runs, s.human]), [["shop.test", 2, 1]]);
  const rows = await k.exportRows("");
  assert.ok(rows.length && rows.every((x) => x.source === "verified" || x.source === "human"));
  assert.ok(!rows.some((x) => x.element.key === "/p|idle" || (x.source === "verified" && x.element.key === "/p|bad")), "unverified and failed never exported as verified");
  assert.deepEqual(rows.filter((x) => x.source === "human").map((x) => x.intent), ["place_order"]);
  assert.equal((await k.labels("other-ws", "shop.test")).length, 0, "workspaces are separate");
  await k.close();
});

test("classifier memory: a person's label beats the rules; a verified one is reused while fresh; an unverified guess never", async () => {
  const e = (id: string, name: string, extra: Partial<Interactable> = {}) => ({ id, frame: "", tag: "a", role: "link", name, position: { x: 0, y: 0, width: 1, height: 1 }, snippet: "<a>", visible: true, inViewport: true, disabled: false, attrs: {}, source: ["dom"], signature: id, ...extra }) as Interactable;
  const now = new Date().toISOString(), old = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const known = new Map<string, Known>([
    ["k-login", { intent: "signup_link", source: "human", confidence: 1, name: "Login", role: "link", updatedBy: "areen" }],
    ["k-fresh", { intent: "nav_link", source: "verified", confidence: 0.9, lastVerifiedAt: now, name: "Fresh", role: "link" }],
    ["k-old", { intent: "nav_link", source: "verified", confidence: 0.9, lastVerifiedAt: old, name: "Old", role: "link" }],
    ["/p|k-page", { intent: "nav_link", source: "verified", confidence: 0.9, lastVerifiedAt: now, stateFp: "s-other", name: "Page", role: "button" }],
    ["k-guess", { intent: "nav_link", source: "llm_unverified", confidence: 0.4, name: "Guess", role: "link" }],
  ]);
  calls.length = 0;
  const c = new Classifier({ known, examples: [{ name: "Fresh arrivals", role: "link", intent: "nav_link" }] });
  const els = [e("e00000000a1", "Login", { href: "https://s.test/login" }), e("e00000000b2", "Fresh"), e("e00000000c3", "Old"), e("e00000000d4", "Page", { role: "button", tag: "button" }), e("e00000000f5", "Guess")];
  const keys: Record<string, string> = { e00000000a1: "k-login", e00000000b2: "k-fresh", e00000000c3: "k-old", e00000000d4: "/p|k-page", e00000000f5: "k-guess" };
  const got = await c.classify(els, { url: "https://s.test/", title: "S", state: "s-here" }, (x) => keys[x.id]);
  assert.deepEqual([got.get("e00000000a1")!.intent, got.get("e00000000a1")!.source], ["signup_link", "human"], "the person's label wins over the 'Login' rule");
  assert.equal(got.get("e00000000b2")!.source, "verified");
  for (const id of ["e00000000c3", "e00000000d4", "e00000000f5"]) assert.equal(got.get(id)!.source, "model", `${id} was asked again`);
  assert.deepEqual(c.reuse, { human: 1, verified: 1, stale: 2 }, "too old, and verified on another state of a page-level control");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /Labels confirmed on this site before \(name \| role -> intent\):\n"Fresh arrivals" \| link -> nav_link/, "verified examples go to the model");
  assert.ok(!/"Fresh" \|/.test(calls[0].split("Elements")[1]), "a reused label is not asked about");
});

test("learning loop: the second run reuses what the first verified (no model call); a correction changes the third", async () => {
  const k = await openKnowledge({ sqliteFile: path.join(tmp, "loop.sqlite") });
  const run = async () => {
    const { classifier } = await classifierFor(k, "", siteOf(site.url));
    const p = await browser.newPage();
    const before = calls.length;
    const g = await exploreGraph(p, `${site.url}/bare/login`, { playbooks: ["auth"], data: new TestData({ seed: 9 }), classifier });
    await p.close();
    return { g, calls: calls.length - before, learnt: await recordRun(k, g) };
  };
  const tryAgain = (g: ExploreGraph) => g.states.flatMap((s) => s.elements).find((x) => x.name === "Try again")!;
  const first = await run();
  assert.equal(first.calls, 1, "the model labelled the one control the rules do not know");
  assert.deepEqual([tryAgain(first.g).intent, tryAgain(first.g).intentSource], ["login_link", "model"]);
  assert.ok(first.learnt.verified >= 5);
  const second = await run();
  assert.equal(second.calls, 0, "nothing left for the model: the label was verified");
  assert.deepEqual([tryAgain(second.g).intent, tryAgain(second.g).intentSource], ["login_link", "verified"]);
  assert.equal(second.g.labels!.verified, 1);
  await k.correct({ workspaceId: "", domain: siteOf(site.url), elementKey: tryAgain(second.g).key, intent: "nav_link", by: "areen", note: "it is a plain link" });
  const third = await run();
  assert.deepEqual([tryAgain(third.g).intent, tryAgain(third.g).intentSource], ["nav_link", "human"]);
  assert.equal(third.learnt.keptHuman, 1, "the run kept the correction");
  const out = await k.exportRows("", siteOf(site.url));
  assert.ok(out.some((r) => r.source === "human" && r.intent === "nav_link" && r.element.name === "Try again"));
  assert.equal((await k.sites(""))[0].runs, 3);
  await k.close();
});

// ---------------- the web API (Postgres) ----------------
const BASE_DB = process.env.TEST_DATABASE_URL;
const skipPg = BASE_DB ? false : "TEST_DATABASE_URL not set";
test("web API: per-workspace knowledge, corrections by members (audited), undo, and the JSONL export", { skip: skipPg }, async () => {
  const u = new URL(BASE_DB!), name = `${u.pathname.slice(1)}_kn`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end(); u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_WEB_WORKER: "0" }); delete process.env.REDIS_URL;
  const dbm = await import("@qa/data/db.ts");
  await resetAppSchema(dbm.db()); await dbm.migrate();
  const { appRoutes } = await import("@qa/api/routes.ts");
  const app = Fastify({ forceCloseConnections: true }); await app.register(appRoutes, { prefix: "/api" }); await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`; process.env.APP_ORIGIN = base;
  let jar = "";
  const call = async (method: string, p: string, body?: unknown, cookie = jar) => {
    const r = await fetch(`${base}/api${p}`, { method, headers: { "x-qa-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) jar = c.split(";")[0];
    const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text, type: r.headers.get("content-type") ?? "", disposition: r.headers.get("content-disposition") ?? "" };
  };
  try {
    await call("POST", "/auth/bootstrap", { email: "owner@example.com", name: "Owner", password: "Owner-pass-2026", workspace: "QA" });
    const ws = (await call("GET", "/me")).json.workspaceId as string;
    // A run recorded into this workspace (as `qa explore --workspace <id>` does), and one into another workspace.
    const k: KnowledgeStore = await openKnowledge({ postgres: true });
    assert.equal(k.kind, "postgres");
    await recordRun(k, graph(), { workspaceId: ws });
    await recordRun(k, { ...graph(), startUrl: "https://elsewhere.test/" }, { workspaceId: "someone-else" });
    assert.equal((await call("GET", "/knowledge/sites", undefined, "")).status, 401, "signed-in users only");
    const sites = (await call("GET", "/knowledge/sites")).json as { domain: string; runs: number; verified: number }[];
    assert.deepEqual(sites.map((s) => [s.domain, s.runs, s.verified]), [["shop.test", 1, 3]], "only this workspace's sites");
    assert.ok(((await call("GET", "/knowledge/intents")).json.intents as string[]).includes("add_to_cart"));
    const labels = (await call("GET", "/knowledge/labels?domain=shop.test")).json as { elementKey: string; source: string }[];
    assert.equal(labels.length, 5);
    assert.equal((await call("PUT", "/knowledge/labels", { domain: "shop.test", key: "/p|ok", intent: "teleport" })).status, 400);
    const put = await call("PUT", "/knowledge/labels", { domain: "shop.test", key: "/p|ok", intent: "wishlist", note: "saves for later" });
    assert.deepEqual([put.status, put.json.source, put.json.intent, put.json.updatedBy], [200, "human", "wishlist", "owner@example.com"]);
    assert.deepEqual(((await call("GET", "/knowledge/corrections?domain=shop.test")).json as { intent: string; note: string }[]).map((c) => [c.intent, c.note]), [["wishlist", "saves for later"]]);
    const audit = (await call("GET", "/audit")).json as { action: string }[];
    assert.ok(audit.some((a) => a.action === "knowledge.correct"));
    // the next run keeps the correction
    assert.equal((await recordRun(k, graph(), { workspaceId: ws })).keptHuman, 1);
    const ex = await call("GET", "/knowledge/export?domain=shop.test");
    assert.match(ex.type, /application\/x-ndjson/); assert.match(ex.disposition, /knowledge-shop\.test\.jsonl/);
    const rows = ex.text.trim().split("\n").map((l) => JSON.parse(l) as { source: string; intent: string });
    assert.ok(rows.some((r) => r.source === "human" && r.intent === "wishlist") && rows.every((r) => r.source !== "llm_unverified"));
    assert.equal((await call("DELETE", "/knowledge/labels?domain=shop.test&key=%2Fp%7Cok")).status, 200);
    assert.equal((await call("DELETE", "/knowledge/labels?domain=shop.test&key=%2Fp%7Cok")).status, 404, "nothing left to undo");
    assert.equal(((await call("GET", "/knowledge/labels?domain=shop.test")).json as { elementKey: string; source: string }[]).find((x) => x.elementKey === "/p|ok")!.source, "verified");
  } finally { await app.close(); await dbm.closeDb(); }
});
