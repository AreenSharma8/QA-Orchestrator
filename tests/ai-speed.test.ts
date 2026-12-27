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

test("a short 429 (Retry-After of a second) is waited out and sent once more; without limits set, calls are not held back", async () => {
  let first429 = true, inFlight = 0, maxInFlight = 0;
  const busy = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (first429) { first429 = false; res.writeHead(429, { "retry-after": "1" }); res.end("slow down"); return; }
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 150));
    inFlight--;
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] }));
  });
  await new Promise<void>((r) => busy.listen(0, "127.0.0.1", () => r()));
  Object.assign(process.env, { QA_LLM_FAST_MODEL: "mock-fast", QA_LLM_FAST_BASE_URL: `http://127.0.0.1:${(busy.address() as { port: number }).port}/v1` });
  ai.resetFastTierPause();
  try {
    const log: import("@qa/ai/client.ts").AiCall[] = [], t0 = Date.now();
    assert.deepEqual(await ai.chatJson("s", '"ok-json"', { type: "object" }, undefined, undefined, { log }), { ok: true });
    assert.ok(Date.now() - t0 >= 900, "waited the Retry-After second");
    assert.equal(log.at(-1)!.tier, "fast", "answered by the fast model after the retry");
    assert.equal(ai.fastTierPause(), undefined, "a short 429 does not pause the fast tier");
    await Promise.all([1, 2, 3].map(() => ai.chatJson("s", '"ok-json"', { type: "object" })));
    assert.equal(maxInFlight, 3, "calls are sent at once: no concurrency limit");
  } finally { delete process.env.QA_LLM_FAST_MODEL; delete process.env.QA_LLM_FAST_BASE_URL; busy.close(); }
});

test("lasting refusals (no balance, used-up free allowance) are not retried and pause the fast tier", async () => {
  let hits = 0;
  const refusing = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits++;
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached. Free models work in the provider's own app." } }));
  });
  await new Promise<void>((r) => refusing.listen(0, "127.0.0.1", () => r()));
  Object.assign(process.env, { QA_LLM_FAST_MODEL: "mock-free", QA_LLM_FAST_BASE_URL: `http://127.0.0.1:${(refusing.address() as { port: number }).port}/v1` });
  ai.resetFastTierPause();
  try {
    reset(); const log: import("@qa/ai/client.ts").AiCall[] = [];
    const t0 = Date.now();
    assert.deepEqual(await ai.chatJson("s", '"ok-json"', { type: "object" }, undefined, undefined, { log }), { ok: true });
    assert.ok(Date.now() - t0 < 3000, "no Retry-After wait for a lasting refusal");
    assert.equal(hits, 1, "asked once, not retried");
    assert.deepEqual(log.map((l) => [l.tier, l.ok]), [["fast", false], ["vision", true]]);
    assert.match(ai.fastTierPause()!.reason, /HTTP 429.*Free usage limit/);
    await ai.chatJson("s", '"ok-json"', { type: "object" }, undefined, undefined, { log });
    assert.equal(hits, 1, "while paused, text calls go straight to the vision model");
    assert.equal(log.at(-1)!.tier, "vision");
  } finally { ai.resetFastTierPause(); delete process.env.QA_LLM_FAST_MODEL; delete process.env.QA_LLM_FAST_BASE_URL; refusing.close(); }
});

// ---------- free-tier quota ----------
for (const store of ["memory", "redis"] as const) {
  const redisUrl = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:16379";
  const redisUp = store === "memory" ? true : await (async () => { try { const { Redis } = await import("ioredis"); const r = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2000, retryStrategy: () => null }); r.on("error", () => {}); try { await r.connect(); await r.ping(); return true; } finally { r.disconnect(); } } catch { return false; } })();
  test(`free-tier quota (${store}): waits for room in the minute, then refuses for the rest of the day`, { skip: redisUp ? false : `no Redis at ${redisUrl}` }, async () => {
    const quota = await import("@qa/ai/quota.ts");
    const model = `mock-quota-${store}-${Date.now()}`; // a fresh counter
    Object.assign(process.env, { QA_LLM_MODEL: model, QA_LLM_RPM: "2", QA_LLM_RPD: "3", QA_LLM_QUOTA_WINDOW_S: "1", ...(store === "redis" ? { REDIS_URL: redisUrl } : {}) });
    if (store === "memory") delete process.env.REDIS_URL;
    await quota.closeQuota();
    try {
      reset(); const t0 = Date.now();
      for (let i = 0; i < 3; i++) await ai.chatJson("s", '"ok-json"', { type: "object" });
      assert.equal(vision.calls.length, 3);
      assert.ok(Date.now() - t0 >= 900, "the third call waited for room (2 per 1-second window)");
      const key = ai.quotaKey({ base: vision.url, model });
      assert.equal((await ai.quotaUsage(key)).today, 3);
      // The 4th of a 3-a-day limit is refused without reaching the provider, until midnight Pacific.
      await assert.rejects(ai.chatJson("s", '"ok-json"', { type: "object" }), (e: Error) => e instanceof ai.AgentUnavailable && /daily limit of 3 requests .* is used up.*midnight Pacific/.test(e.message));
      assert.equal(vision.calls.length, 3, "the provider was not called");
      const { resetAt } = quota.pacificDay();
      assert.ok(resetAt.getTime() > Date.now() && resetAt.getTime() - Date.now() <= 86_400_000);
    } finally {
      for (const k of ["QA_LLM_RPM", "QA_LLM_RPD", "QA_LLM_QUOTA_WINDOW_S", "REDIS_URL"]) delete process.env[k];
      process.env.QA_LLM_MODEL = "mock-vision";
      await quota.closeQuota();
    }
  });
}

test("free-tier quota: a fast tier past its daily limit is skipped until the reset and its calls go to the vision model", async () => {
  const quota = await import("@qa/ai/quota.ts");
  Object.assign(process.env, { QA_LLM_FAST_MODEL: `mock-fast-q-${Date.now()}`, QA_LLM_FAST_BASE_URL: fast.url, QA_LLM_FAST_RPD: "1" });
  ai.resetFastTierPause(); await quota.closeQuota();
  try {
    reset();
    await ai.chatJson("s", '"ok-json"', { type: "object" });
    const log: import("@qa/ai/client.ts").AiCall[] = [];
    await ai.chatJson("s", '"ok-json"', { type: "object" }, undefined, undefined, { log });
    assert.deepEqual([fast.calls.length, vision.calls.length], [1, 1], "the second call went to the vision model");
    assert.match(ai.fastTierPause()!.reason, /daily limit of 1 requests/);
    assert.ok(Date.parse(ai.fastTierPause()!.until) > Date.now() + 60_000, "paused until the Pacific reset, not just a few minutes");
  } finally { ai.resetFastTierPause(); for (const k of ["QA_LLM_FAST_MODEL", "QA_LLM_FAST_BASE_URL", "QA_LLM_FAST_RPD"]) delete process.env[k]; await quota.closeQuota(); }
});

test("free-tier quota: Pacific day and token estimate", async () => {
  const quota = await import("@qa/ai/quota.ts");
  const d = quota.pacificDay(new Date("2026-12-05T07:30:00Z")); // 23:30 on Dec 4 in Los Angeles (UTC-8)
  assert.equal(d.day, "2026-12-04"); assert.equal(d.resetAt.toISOString(), "2026-12-05T08:00:00.000Z");
  assert.equal(quota.estimateTokens([{ content: "x".repeat(400) }, { content: [{ type: "text", text: "y".repeat(40) }, { type: "image_url" }] }]), 100 + 10 + 1100);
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
