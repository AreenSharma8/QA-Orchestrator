import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium, type Browser, type Page } from "playwright";
import { NAME_SHIM } from "@qa/runner/discovery/discover.ts";

/**
 * Phase 5: two model tiers (text → fast, images → vision, fast failures retried on vision), the decision cache (an
 * identical situation reuses the decision, no model call), the per-run AI call budget, and self-healing locators.
 */
interface Mock { server: http.Server; url: string; calls: { model: string; images: number; text: string }[]; reply: (text: string) => unknown }
async function mockLlm(reply: (text: string) => unknown): Promise<Mock> {
  const m = { calls: [] as Mock["calls"], reply } as Mock;
  m.server = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const body = JSON.parse(b), user = body.messages.find((x: { role: string }) => x.role === "user").content;
    const text: string = typeof user === "string" ? user : user.filter((x: { type: string }) => x.type === "text").map((x: { text: string }) => x.text).join("\n");
    m.calls.push({ model: body.model, images: typeof user === "string" ? 0 : user.filter((x: { type: string }) => x.type === "image_url").length, text });
    const out = m.reply(text);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: typeof out === "string" ? out : JSON.stringify(out) } }] }));
  });
  await new Promise<void>((r) => m.server.listen(0, "127.0.0.1", () => r()));
  m.url = `http://127.0.0.1:${(m.server.address() as { port: number }).port}/v1`;
  return m;
}
let vision: Mock, fast: Mock, browser: Browser, page: Page;
let ai: typeof import("@qa/ai/client.ts"), agent: typeof import("@qa/runner/agent.ts"), heal: typeof import("@qa/runner/heal.ts");
const keys = ["QA_LLM_BASE_URL", "QA_LLM_MODEL", "QA_LLM_API_KEY", "QA_LLM_REASONING_EFFORT", "QA_LLM_FAST_MODEL", "QA_LLM_FAST_BASE_URL", "QA_LLM_FAST_API_KEY", "QA_AGENT_MAX_CALLS", "QA_WEB_WATCH"];
const saved: Record<string, string | undefined> = {};

// The scripted agent model: on the home page click "Catalogue", on the catalogue page report done.
const agentReply = (t: string) => {
  const idx = (label: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z]+(?:\\[[a-z]+\\])? "${label}"`).exec(t)?.[1] ?? 0);
  if (/"ok-json"/.test(t)) return { ok: true };
  return /Catalogue page/.test(t) ? { type: "done", index: 0, value: "", reason: "open" } : { type: "click", index: idx("Catalogue"), value: "", reason: "go to the catalogue" };
};
before(async () => {
  for (const k of keys) saved[k] = process.env[k];
  vision = await mockLlm(agentReply);
  fast = await mockLlm(agentReply);
  Object.assign(process.env, { QA_LLM_BASE_URL: vision.url, QA_LLM_MODEL: "mock-vision" });
  for (const k of ["QA_LLM_API_KEY", "QA_LLM_REASONING_EFFORT", "QA_LLM_FAST_MODEL", "QA_LLM_FAST_BASE_URL", "QA_LLM_FAST_API_KEY", "QA_AGENT_MAX_CALLS", "QA_WEB_WATCH"]) delete process.env[k];
  ai = await import("@qa/ai/client.ts"); agent = await import("@qa/runner/agent.ts"); heal = await import("@qa/runner/heal.ts");
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage(); await page.addInitScript(NAME_SHIM);
});
after(async () => { await browser?.close(); vision?.server.close(); fast?.server.close(); for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
const reset = () => { vision.calls.length = 0; fast.calls.length = 0; };

// ---------- tiers ----------
test("tiers: without a fast model everything uses the vision model (as before)", async () => {
  reset();
  await ai.chatJson("s", '"ok-json"', { type: "object" });
  assert.deepEqual([vision.calls.length, fast.calls.length], [1, 0]);
  assert.deepEqual(ai.aiTiers(), { vision: "mock-vision", fast: undefined });
});

test("tiers: text-only calls go to the fast model, calls with images to the vision model; the log says which", async () => {
  Object.assign(process.env, { QA_LLM_FAST_MODEL: "mock-fast", QA_LLM_FAST_BASE_URL: fast.url });
  try {
    reset(); const log: import("@qa/ai/client.ts").AiCall[] = [];
    await ai.chatJson("s", '"ok-json"', { type: "object" }, undefined, undefined, { log, kind: "text" });
    await ai.chatJson("s", '"ok-json"', { type: "object" }, [{ data: "AAAA", type: "image/jpeg" }], undefined, { log, kind: "image" });
    await ai.chatJson("s", '"ok-json"', { type: "object" }, undefined, undefined, { log, kind: "forced", tier: "vision" });
    assert.deepEqual(fast.calls.map((c) => c.model), ["mock-fast"]);
    assert.deepEqual(vision.calls.map((c) => [c.model, c.images]), [["mock-vision", 1], ["mock-vision", 0]]);
    assert.deepEqual(log.map((l) => [l.kind, l.tier, l.model]), [["text", "fast", "mock-fast"], ["image", "vision", "mock-vision"], ["forced", "vision", "mock-vision"]]);
    assert.deepEqual(ai.aiTiers(), { vision: "mock-vision", fast: "mock-fast" });
  } finally { delete process.env.QA_LLM_FAST_MODEL; delete process.env.QA_LLM_FAST_BASE_URL; }
});

test("tiers: a fast-model failure is asked again once on the vision model", async () => {
  const broken = await mockLlm(() => "this is not json");
  Object.assign(process.env, { QA_LLM_FAST_MODEL: "mock-fast", QA_LLM_FAST_BASE_URL: broken.url });
  try {
    reset(); const log: import("@qa/ai/client.ts").AiCall[] = [];
    const out = await ai.chatJson<{ ok: boolean }>("s", '"ok-json"', { type: "object" }, undefined, undefined, { log });
    assert.deepEqual(out, { ok: true });
    assert.deepEqual(log.map((l) => [l.tier, l.ok, !!l.fallback]), [["fast", false, false], ["vision", true, true]]);
  } finally { delete process.env.QA_LLM_FAST_MODEL; delete process.env.QA_LLM_FAST_BASE_URL; broken.server.close(); }
});

// ---------- decision cache and budget ----------
async function shop() {
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: r.request().url().endsWith("/catalogue")
    ? "<title>Catalogue page</title><h1>Catalogue page</h1><a href=\"/\">Home</a>" : "<title>Home</title><h1>Welcome</h1><a href=\"/catalogue\">Catalogue</a> <a href=\"/about\">About</a>" }));
  await page.goto("https://shop.test/");
}
function ctx(extra: Partial<import("@qa/runner/agent.ts").AgentContext> = {}) {
  const report: import("@qa/runner/agent.ts").AgentReport = { used: true, calls: 0, dropped: [], plannedChecks: [], goals: [] };
  return { page, target: new URL("https://shop.test/"), onSite: (u: string) => u.startsWith("https://shop.test"), step: () => {}, checkpoint: async () => {}, deadline: Date.now() + 60_000, report, lastTarget: () => {}, ...extra };
}
const goal = { id: "g1", kind: "task" as const, text: "Open the catalogue", origin: "user" as const };

test("decision cache: the same situation again makes no model calls and reaches the same result", async () => {
  const cache = agent.memoryDecisionCache();
  reset(); await shop();
  const c1 = ctx({ decisions: cache }), r1 = await agent.runGoal(c1, goal);
  assert.equal(r1.outcome, "done"); assert.equal(c1.report.calls, 2); assert.equal(cache.size(), 2);
  const before = vision.calls.length;
  await shop();
  const c2 = ctx({ decisions: cache }), r2 = await agent.runGoal(c2, goal);
  assert.equal(r2.outcome, "done");
  assert.equal(vision.calls.length, before, "no model call the second time");
  assert.equal(c2.report.calls, 0); assert.equal(c2.report.cacheHits, 2);
  assert.ok(c2.report.aiCalls!.every((x) => x.cached && x.ms === 0));
});

test("decision cache: a remembered decision that is now refused is forgotten; tester hints bypass the cache", async () => {
  const cache = agent.memoryDecisionCache();
  await shop();
  const key = agent.decisionKey(goal, await agent.observe(page), []);
  await cache.put(key, { action: { type: "goto", path: "https://evil.example/", reason: "stale" } }); // off-site: the policy refuses it
  reset();
  const c = ctx({ decisions: cache }), r = await agent.runGoal(c, goal);
  assert.equal(r.outcome, "done", "carries on with the model");
  assert.ok(r.steps.some((s) => /goto must stay on the site/.test(s.note ?? "")), "the cached decision was checked like any other");
  assert.notDeepEqual((await cache.get(key))?.action.type, "goto", "and dropped (replaced by the model's decision)");
  // With hints in play the cache is not used at all.
  reset(); await shop();
  const ch = ctx({ decisions: cache, hints: async () => ["use the Catalogue link"] });
  await agent.runGoal(ch, goal);
  assert.equal(ch.report.cacheHits ?? 0, 0); assert.ok(ch.report.calls > 0);
});

test("AI budget: past QA_AGENT_MAX_CALLS the agent stops asking", async () => {
  process.env.QA_AGENT_MAX_CALLS = "1";
  try {
    reset(); await shop();
    const c = ctx(), r = await agent.runGoal(c, goal);
    assert.equal(r.outcome, "gave_up"); assert.match(r.reason, /AI call budget \(1\) is used up/);
    assert.equal(c.report.calls, 1);
  } finally { delete process.env.QA_AGENT_MAX_CALLS; }
});

// ---------- self-healing locators ----------
test("self-healing: a broken selector is found again by role, label, text, test id or AI, and every healing is reported", async () => {
  const memory: Record<string, import("@qa/runner/heal.ts").ElementMemory> = {}, healed: import("@qa/runner/heal.ts").Healing[] = [];
  const o = { memory, onHeal: (h: import("@qa/runner/heal.ts").Healing) => healed.push(h) };
  await page.setContent(`<form><label for="em">Email address</label><input id="em" name="email"><button id="login-btn">Sign in</button>
    <label for="bd">Birthday</label><input id="bd" type="date"><span class="badge">New</span><span id="cart" data-testid="cart-count">2</span></form>`);
  // Working selectors: nothing healed, their elements remembered.
  for (const sel of ["#login-btn", "#em", "#bd", "span.badge", "#cart"]) await heal.locate(page, page, sel, "w1", o);
  assert.equal(healed.length, 0);
  assert.equal(memory["#login-btn"].role, "button"); assert.equal(memory["#login-btn"].name, "Sign in");
  assert.equal(memory["#bd"].label, "Birthday"); assert.equal(memory["#bd"].role, undefined, "a date field has no ARIA role here");
  assert.equal(memory["#cart"].testId, "cart-count");
  // The page changes: ids and classes renamed, the cart count changed.
  await page.setContent(`<form><label for="mail">Email address</label><input id="mail"><button id="signin">Sign in</button>
    <label for="dob">Birthday</label><input id="dob" type="date"><span class="tag">New</span><span id="basket" data-testid="cart-count">3</span></form>`);
  assert.equal(await (await heal.locate(page, page, "#login-btn", "w1, step 3", o)).innerText(), "Sign in");
  assert.equal(await (await heal.locate(page, page, "#em", "w1, step 2", o)).getAttribute("id"), "mail");
  assert.equal(await (await heal.locate(page, page, "#bd", "w1, step 4", o)).getAttribute("id"), "dob");
  assert.equal(await (await heal.locate(page, page, "span.badge", "w1, step 5", o)).getAttribute("class"), "tag");
  assert.equal(await (await heal.locate(page, page, "#cart", "w2", o)).innerText(), "3");
  assert.deepEqual(healed.map((h) => [h.selector, h.strategy]), [["#login-btn", "role"], ["#em", "role"], ["#bd", "label"], ["span.badge", "text"], ["#cart", "testid"]]);
  assert.equal(healed[0].where, "w1, step 3");
  // Nothing matches by memory: the AI picks from the page's elements.
  await page.setContent(`<div><a href="#">Help</a><button>Log in now</button></div>`);
  const viaAi = await heal.locate(page, page, "#submit", "w3", { ...o, ai: async (_want, els) => els.findIndex((e) => /Log in now/.test(e)) });
  assert.equal(await viaAi.innerText(), "Log in now"); assert.equal(healed.at(-1)!.strategy, "ai");
  // Nothing at all: the original locator comes back and the step fails as it always did.
  const none = await heal.locate(page, page, "#missing", "w4", o);
  assert.equal(await none.count(), 0); assert.equal(healed.length, 6);
});
