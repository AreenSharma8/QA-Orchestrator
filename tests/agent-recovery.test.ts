import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium, type Browser, type Page } from "playwright";
import { NAME_SHIM } from "@qa/runner/discovery/discover.ts";

/**
 * A check never ends as an error because of how the model words things or because its actions do not work:
 * odd verdict wording is read as pass / fail / unclear, an element named instead of numbered is found, and a model
 * that only proposes impossible actions still gets one verdict-only question about the page.
 */
let browser: Browser, page: Page, llm: http.Server;
const prompts: string[] = [];
let mods: { agent: typeof import("@qa/runner/agent.ts") };
const reply = (res: http.ServerResponse, a: object) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(a) } }] })); };

before(async () => {
  llm = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const user = JSON.parse(b).messages.find((m: { role: string }) => m.role === "user").content;
    const t: string = typeof user === "string" ? user : user.filter((x: { type: string }) => x.type === "text").map((x: { text: string }) => x.text).join("\n");
    prompts.push(t);
    if (t.startsWith("CHECK:")) return reply(res, { verdict: /price/i.test(t) ? "pass" : "unclear", reason: "the page shows prices next to each product" }); // the verdict-only question
    if (/GOAL \(check[^\n]*wording/.test(t)) return reply(res, { type: "verdict", verdict: "Looks good", index: 0, value: "", reason: "Everything passes: the heading is there" });
    if (/GOAL \(check[^\n]*named/.test(t)) {
      if (!/Done so far/.test(t)) return reply(res, { type: "click", index: "Show prices", value: "", reason: "open the prices" }); // a name, not a number
      return reply(res, { type: "verdict", verdict: "pass", index: 0, value: "", reason: "prices are shown" });
    }
    if (/GOAL \(check[^\n]*prices/.test(t)) return reply(res, { type: "click", index: 999, value: "", reason: "click the price filter" }); // never works
    return reply(res, { type: "give_up", index: 0, value: "", reason: "unknown" });
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock-vision" });
  delete process.env.QA_LLM_API_KEY; delete process.env.QA_LLM_REASONING_EFFORT; delete process.env.QA_WEB_WATCH; delete process.env.QA_LLM_FAST_BASE_URL; delete process.env.QA_LLM_FAST_MODEL;
  mods = { agent: await import("@qa/runner/agent.ts") };
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.addInitScript(NAME_SHIM);
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: `<title>Shop</title><h1>Shop</h1><button onclick="document.getElementById('p').hidden=false">Show prices</button><p id="p" hidden>Shirt ₹799</p>` }));
});
after(async () => { await browser?.close(); llm?.close(); });

function ctx() {
  const steps: string[] = [];
  const report: import("@qa/runner/agent.ts").AgentReport = { used: true, calls: 0, dropped: [], plannedChecks: [], goals: [] };
  return { c: { page, target: new URL("https://shop.test/"), onSite: (u: string) => u.startsWith("https://shop.test"), step: (t: string) => { steps.push(t); }, checkpoint: async () => {}, deadline: Date.now() + 60_000, report, lastTarget: () => {} }, steps };
}
const check = (text: string) => ({ id: text, kind: "verify" as const, text, origin: "plan" as const });

test("a verdict worded oddly is read, not rejected", async () => {
  await page.goto("https://shop.test/");
  const r = await mods.agent.runGoal(ctx().c, check("Heading is shown (odd wording)"));
  assert.equal(r.outcome, "pass", "\"Looks good\" + a reason that says it passes");
  assert.ok(!r.steps.some((s) => !s.ok), "nothing was rejected");
});

test("an element named instead of numbered is found and used", async () => {
  await page.goto("https://shop.test/");
  const r = await mods.agent.runGoal(ctx().c, check("Prices are shown (element named)"));
  assert.equal(r.outcome, "pass");
  assert.match(r.steps[0].action, /^click \[\d+\] button "Show prices"/);
  assert.equal(await page.locator("#p").isVisible(), true, "the button was really clicked");
});

test("a model that only proposes impossible actions still gets a verdict from the page (never an error)", async () => {
  await page.goto("https://shop.test/");
  const { c, steps } = ctx();
  const r = await mods.agent.runGoal(c, check("Product prices are listed"));
  assert.equal(r.outcome, "pass", r.reason);
  assert.match(r.reason, /prices next to each product/);
  assert.ok(prompts.some((p) => p.startsWith("CHECK: Product prices are listed")), "one verdict-only question was asked");
  assert.ok(steps.some((s) => /judged from the page/.test(s)));
  assert.ok(r.steps.filter((s) => !s.ok).length >= 3, "the impossible actions were refused first");
});
