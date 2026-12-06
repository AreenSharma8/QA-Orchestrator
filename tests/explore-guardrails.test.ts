import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { assertInScope, productionReason } from "@qa/core/scope.ts";
import { scrubText } from "@qa/core/scrub.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { aiCost, exploreGraph, type ExploreOptions } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import { buildReport, decisions, reportMarkdown } from "@qa/runner/explore/report.ts";
import type { ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * Explore step 6: guardrails (production list, logout once at the end, orders only with a test-mode payment or Cash
 * on Delivery, an AI budget) and reporting (report.json / report.md, decisions.jsonl, replay). Local fixture only;
 * the "gateway" is the fixture's own card frame with a test or live publishable key.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-g6-"));
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser;
before(async () => {
  for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL", "QA_LLM_API_KEY", "QA_LLM_FAST_MODEL", "QA_PRODUCTION_HOSTS", "QA_LLM_PRICE_IN", "QA_LLM_PRICE_OUT"]) delete process.env[k];
  site = await startExploreSite(); browser = await chromium.launch();
});
after(async () => { await browser?.close(); site?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const run = async (start: string, o: ExploreOptions = {}) => {
  const p = await browser.newPage();
  try { return await exploreGraph(p, `${site.url}${start}`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 21 }), ...o }); } finally { await p.close(); }
};
const orderHits = () => [...site.hits].filter(([k]) => k.startsWith("ORDER")).map(([k, n]) => `${k}:${n}`).sort();

test("production list: every run refuses those hosts (exact, www, *. wildcard); empty by default", () => {
  const env = { QA_PRODUCTION_HOSTS: "shop.example.com, *.bank.test" };
  assert.match(productionReason("https://www.shop.example.com/cart", env)!, /shop\.example\.com is a production site/);
  assert.equal(productionReason("https://staging.shop.example.com", env), undefined, "a staging subdomain is fine");
  assert.ok(productionReason("https://pay.bank.test", env) && productionReason("bank.test", env));
  assert.equal(productionReason("https://foreverfrontend-sigma.vercel.app", {}), undefined, "nothing is refused by default");
  process.env.QA_PRODUCTION_HOSTS = "shop.example.com";
  try { assert.throws(() => assertInScope("https://shop.example.com/", { allowedHosts: ["shop.example.com"], allowPrivate: false, authorizedBy: "t" }), /production site/); }
  finally { delete process.env.QA_PRODUCTION_HOSTS; }
});

test("redaction: a password in a URL is hidden without swallowing the rest of the text", () => {
  assert.equal(scrubText("Page: https://s.test/a?password=Hunter2!&x=1\nnext line", []), "Page: https://s.test/a?password=[redacted]&x=1\nnext line");
  assert.equal(scrubText("token=abc", []), "token=[redacted]");
});

test("orders: a test-mode key gets the gateway's published test card; one order per run; the order is confirmed", async () => {
  const g = await run("/store?gw=test", { orders: "auto", playbooks: ["ecommerce"] });
  const o = g.edges.filter((e) => e.action === "order");
  assert.equal(o.length, 1);
  assert.equal(o[0].payment, "stripe-test");
  assert.match(o[0].fills!.find((f) => f.kind === "test_card")!.value, /^4242 4242 4242 4242/);
  assert.ok(o[0].fills!.some((f) => f.kind === "address") && o[0].fills!.some((f) => f.kind === "phone"), "the shipping form was filled");
  assert.ok(o[0].assertions!.find((a) => a.id === "order_placed")?.pass);
  assert.deepEqual(orderHits(), ["ORDER card:1"]);
});

test("orders: a live key never gets a card (Cash on Delivery instead, or refused); off means blocked; cod means cod", async () => {
  const live = await run("/store?gw=live", { orders: "auto", playbooks: ["ecommerce"] });
  assert.deepEqual(live.edges.filter((e) => e.action === "order").map((e) => e.payment), ["cod"]);
  const none = await run("/store?gw=live&cod=0", { orders: "auto", playbooks: ["ecommerce"] });
  const po = none.states.flatMap((s) => s.elements).find((e) => e.name === "Place order")!;
  assert.deepEqual([po.status, none.edges.filter((e) => e.action === "order").length], ["blocked", 0]);
  assert.match(po.reason!, /live payment keys \(pk_live_…\): a card is never entered on a live gateway, and there is no Cash on Delivery option/);
  const off = await run("/store?gw=test", { playbooks: ["ecommerce"] });
  assert.match(off.states.flatMap((s) => s.elements).find((e) => e.name === "Place order")!.reason!, /orders are off for this run/);
  const cod = await run("/store?gw=test", { orders: "cod", playbooks: ["ecommerce"] });
  assert.deepEqual(cod.edges.filter((e) => e.action === "order").map((e) => e.payment), ["cod"], "cod mode never pays by card");
  assert.deepEqual(orderHits(), ["ORDER card:1", "ORDER cod:2"], "no other order was placed");
});

test("logout: held back during the run, done once at the very end, and checked; --no-logout keeps it blocked", async () => {
  const before = site.hits.get("/logout") ?? 0;
  const g = await run("/account", { maxSteps: 3 });
  const last = g.edges[g.edges.length - 1];
  assert.deepEqual([last.elementName, g.edges.length], ["Log out", 4], "three actions, then the logout (outside the step budget)");
  assert.ok(last.assertions!.find((a) => a.id === "logout_works")!.pass, "a way to sign in is offered again");
  assert.equal((site.hits.get("/logout") ?? 0) - before, 1);
  const kept = await run("/account", { maxSteps: 2, logoutAtEnd: false });
  assert.equal(kept.edges.some((e) => e.elementName === "Log out"), false);
  assert.match(kept.states[0].elements.find((e) => e.name === "Log out")!.reason!, /logging out would end/);
});

test("AI budget: once the run's model cost reaches the budget, the model is not asked again", async () => {
  let calls = 0;
  const llm = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c; calls++;
    const user = (JSON.parse(body) as { messages: { content: string }[] }).messages[1].content;
    const labels = user.split("\n").filter((l) => /^e[0-9a-f]{10} \|/.test(l)).map((l) => ({ id: l.split(" | ")[0], intent: "other", confidence: 0.5, reason: "mock" }));
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ labels }) } }], usage: { prompt_tokens: 500, completion_tokens: 50 } }));
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock", QA_LLM_PRICE_IN: "2", QA_LLM_PRICE_OUT: "10" });
  try {
    const g = await run("/store?gw=test", { classifier: new Classifier({ batch: 2 }), maxAiUsd: 0.0015, playbooks: ["ecommerce"], maxSteps: 2 });
    assert.equal(calls, 1, "500 in at $2/M + 50 out at $10/M = $0.0015: the budget is spent after one call");
    assert.deepEqual([g.ai!.calls, g.ai!.tokensIn, g.ai!.tokensOut, g.ai!.usd, g.ai!.budgetSpent], [1, 500, 50, 0.0015, true]);
    assert.ok(g.states.flatMap((s) => s.elements).some((e) => e.intentSource === "none" && /AI budget of \$0\.0015 is spent/.test(e.intentReason ?? "")));
    assert.equal(aiCost([{ kind: "x", ms: 1, images: 0, ok: true, at: "", tokensIn: 1_000_000, tokensOut: 0 }], { QA_LLM_PRICE_IN: "0" }).usd, 0, "a free tier costs nothing");
  } finally { llm.close(); for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL", "QA_LLM_PRICE_IN", "QA_LLM_PRICE_OUT"]) delete process.env[k]; }
});

let stored: ExploreGraph;
test("report: every element pass / fail / skipped with the reason and evidence; decisions log every choice", async () => {
  stored = await run("/store?gw=test", { orders: "auto", playbooks: ["ecommerce"], evidenceDir: path.join(tmp, "ev") });
  const r = buildReport(stored);
  const all = r.pages.flatMap((p) => p.elements);
  assert.equal(all.length, stored.states.reduce((n, s) => n + s.elements.length, 0), "every element of every page");
  const by = (n: string) => all.find((e) => e.name === n)!;
  assert.deepEqual([by("Place order").result, by("Place order").evidence?.url?.includes("/store/placed")], ["pass", true]);
  assert.match(by("Full name").why!, /filled for "Place order"/);
  assert.match(by("Card number").why!, /^blocked: payment details are never entered/, "the run itself never types into payment fields; only the gateway step does, in test mode");
  assert.deepEqual(r.summary.elements, { pass: all.filter((e) => e.result === "pass").length, fail: 0, skipped: all.filter((e) => e.result === "skipped").length });
  assert.deepEqual(r.findings.filter((f) => f.kind === "absent").map((f) => f.check), ["browse_products", "search", "cart"]);
  const md = reportMarkdown(r);
  for (const h of ["# QA exploration report", "## Failed checks", "## Absent", "## Pages", "## Graph", "**Coverage:**", "**AI:** 0 model call(s)"]) assert.ok(md.includes(h), h);
  const lines = decisions(stored).trim().split("\n").map((l) => JSON.parse(l) as { kind: string; reason?: string; action?: string; values?: { kind: string }[]; seed?: number });
  assert.equal(lines[0].kind, "run");
  const order = lines.find((l) => l.action === "order")!;
  assert.match(order.reason!, /orders allowed for this run; paid with stripe-test/);
  assert.equal(order.seed, 21);
  assert.ok(order.values!.some((v) => v.kind === "test_card"));
  assert.ok(lines.some((l) => l.kind === "block" && /payment details/.test(l.reason ?? "")));
  assert.ok(lines.filter((l) => l.kind === "act").length === stored.edges.length);
});

test("replay: the same actions with the same seed give the same results; a changed site is reported, step by step", async () => {
  const again = await run("/store?gw=test", { orders: "auto", playbooks: ["ecommerce"], replay: stored, maxSteps: 50 });
  assert.equal(again.replay!.steps.length, stored.edges.length);
  assert.ok(again.replay!.steps.every((s) => s.result === "same"), JSON.stringify(again.replay!.steps));
  const o1 = stored.edges.find((e) => e.action === "order")!, o2 = again.edges.find((e) => e.action === "order")!;
  assert.deepEqual(o2.fills!.map((f) => f.value), o1.fills!.map((f) => f.value), "same seed, same form data");
  // The site changed: the same checkout URL now has a live key and no Cash on Delivery. The order cannot be replayed.
  site.settings.checkoutLive = true;
  try {
    const changed = await run("/store?gw=test", { orders: "auto", playbooks: ["ecommerce"], replay: stored, maxSteps: 50 });
    const order = changed.replay!.steps.find((s) => s.recorded === o1.step)!;
    assert.equal(order.result, "diverged");
    assert.match(order.note!, /live payment keys|was not reached/, "the checkout changed (no Cash on Delivery, a live key)");
    assert.equal(changed.replay!.steps[0].result, "same", "the store page itself did not change, so its step still replays");
  } finally { site.settings.checkoutLive = false; }
  assert.deepEqual(orderHits(), ["ORDER card:3", "ORDER cod:2"], "only the original run and the faithful replay placed card orders");
});

test("qa explore: writes report.md, report.json and decisions.jsonl; --replay repeats a run; production hosts and bad --orders refused", { timeout: 240_000 }, async () => {
  const out = path.join(tmp, "cli"), env = { ...process.env, QA_KNOWLEDGE_DB: path.join(tmp, "k.sqlite") };
  const cli = (args: string[], e: NodeJS.ProcessEnv = env) => promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "explore", ...args], { encoding: "utf8", env: e, timeout: 200_000 });
  const r = await cli([`${site.url}/store?gw=test`, "--authorized-by", "test", "--allow-private", "--out", out, "--no-ai", "--orders", "auto", "--playbook", "ecommerce", "--seed", "4"]);
  assert.match(r.stdout, /elements: \d+ pass, 0 fail, \d+ skipped; logout: no log-out control was found \(also not under the profile icon\); AI: 0 call\(s\), \$0/);
  for (const f of ["report.md", "report.json", "decisions.jsonl", "graph.json", "graph.md"]) assert.ok(fs.existsSync(path.join(out, f)), f);
  assert.equal((JSON.parse(fs.readFileSync(path.join(out, "report.json"), "utf8")) as { run: { data: { seed: number } } }).run.data.seed, 4);
  const rp = await cli(["--replay", out, "--authorized-by", "test", "--allow-private", "--out", path.join(tmp, "cli2"), "--no-ai", "--orders", "auto"]);
  assert.match(rp.stdout, /replay: recorded step 1 -> same/);
  assert.ok(!/-> (other|diverged)/.test(rp.stdout), rp.stdout.split("\n").filter((l) => l.startsWith("replay")).join("\n"));
  await assert.rejects(cli([`${site.url}/store`, "--authorized-by", "t", "--allow-private", "--orders", "maybe"]), /--orders is one of off, cod, test, auto/);
  await assert.rejects(cli([`${site.url}/store`, "--authorized-by", "t", "--allow-private"], { ...env, QA_PRODUCTION_HOSTS: "127.0.0.1" }), /production site/);
});
