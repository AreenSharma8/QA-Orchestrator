import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium, type Browser, type Page } from "playwright";
import { NAME_SHIM } from "../src/discovery/discover.ts";

/**
 * Tester hints: the AI agent reads hints typed into the session chat before every step, and when it is stuck it asks
 * for one (once per goal) and carries on with it. A scripted model gives up unless a hint tells it which button to use.
 */
let browser: Browser, page: Page, llm: http.Server;
const prompts: string[] = [];
let mods: { agent: typeof import("../src/app/agent.ts"); run: typeof import("../src/app/live-run.ts") };

before(async () => {
  llm = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const user = JSON.parse(b).messages.find((m: { role: string }) => m.role === "user").content;
    const t: string = typeof user === "string" ? user : user.filter((x: { type: string }) => x.type === "text").map((x: { text: string }) => x.text).join("\n");
    prompts.push(t);
    const idx = (label: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z]+(?:\\[[a-z]+\\])? "${label}"`).exec(t)?.[1] ?? 0);
    const hinted = /Hints from the tester[^\n]*\n- [^\n]*Catalogue/i.test(t);
    const a = /Catalogue page/.test(t) ? { type: "done", index: 0, value: "", reason: "the catalogue is open" }
      : hinted ? { type: "click", index: idx("Catalogue"), value: "", reason: "the tester said to use Catalogue" }
      : { type: "give_up", index: 0, value: "", reason: "no button says shop" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(a) } }] }));
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock-vision" });
  delete process.env.QA_LLM_API_KEY; delete process.env.QA_LLM_REASONING_EFFORT; delete process.env.QA_WEB_WATCH;
  mods = { agent: await import("../src/app/agent.ts"), run: await import("../src/app/live-run.ts") };
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.addInitScript(NAME_SHIM); // the runner adds this too: tsx wraps functions sent to the page
});
after(async () => { await browser?.close(); llm?.close(); });

async function home() {
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: r.request().url().endsWith("/catalogue")
    ? "<title>Catalogue page</title><h1>Catalogue page</h1>"
    : `<title>Home</title><h1>Welcome</h1><a href="/catalogue">Catalogue</a> <a href="/about">About</a>` }));
  await page.goto("https://shop.test/");
}
function ctx(extra: Partial<import("../src/app/agent.ts").AgentContext>) {
  const steps: string[] = [];
  const report = { used: true, calls: 0, dropped: [], plannedChecks: [], goals: [] };
  const c = { page, target: new URL("https://shop.test/"), onSite: (u: string) => u.startsWith("https://shop.test"), step: (t: string) => { steps.push(t); },
    checkpoint: async () => {}, deadline: Date.now() + 60_000, report, lastTarget: () => {}, ...extra };
  return { c, steps };
}
const goal = { id: "g1", kind: "task" as const, text: "Open the shop", origin: "user" as const };

test("without a hint the stuck agent gives up", async () => {
  await home();
  const { c } = ctx({});
  const r = await mods.agent.runGoal(c, goal);
  assert.equal(r.outcome, "gave_up");
});

test("a hint sent during the run reaches the prompt and the agent follows it", async () => {
  await home(); prompts.length = 0;
  const { c, steps } = ctx({ hints: async () => ["Use the Catalogue link, that is the shop"] });
  const r = await mods.agent.runGoal(c, goal);
  assert.equal(r.outcome, "done", JSON.stringify(r));
  assert.ok(prompts[0].includes("Hints from the tester (newest last; use them for the next step when they fit the goal):\n- Use the Catalogue link, that is the shop"), prompts[0]);
  assert.ok(steps.some((s) => /click \[\d+\] .*Catalogue/.test(s)), steps.join("\n"));
});

test("when stuck the agent asks for a hint once, then carries on with the answer", async () => {
  await home(); prompts.length = 0;
  const hints: string[] = []; const questions: string[] = [];
  const { c, steps } = ctx({
    hints: async () => hints,
    askHelp: async (q) => { questions.push(q); hints.push("click Catalogue"); return "click Catalogue"; },
  });
  const r = await mods.agent.runGoal(c, goal);
  assert.equal(r.outcome, "done", JSON.stringify(r));
  assert.deepEqual(questions, [`I'm stuck on "Open the shop": no button says shop. What should I do next?`]);
  assert.ok(steps.some((s) => /AI step 1: give up/.test(s)) && steps.some((s) => /AI step 2: click \[\d+\] .*Catalogue/.test(s)), steps.join("\n"));
  assert.ok(prompts[1].includes("(stuck: no button says shop; the tester sent a hint)"), prompts[1]);
});

test("no answer in time: the agent asks only once per goal and gives up", async () => {
  await home();
  let asked = 0;
  const { c } = ctx({ hints: async () => [], askHelp: async () => { asked++; return undefined; } });
  const r = await mods.agent.runGoal(c, goal);
  assert.equal(r.outcome, "gave_up");
  assert.equal(asked, 1);
});

test("wait for a hint: 60 s when someone is watching, none otherwise, QA_AGENT_HELP_WAIT_S overrides", () => {
  delete process.env.QA_AGENT_HELP_WAIT_S;
  assert.equal(mods.run.helpWaitSeconds(true), 60);
  assert.equal(mods.run.helpWaitSeconds(false), 0);
  process.env.QA_AGENT_HELP_WAIT_S = "15"; assert.equal(mods.run.helpWaitSeconds(false), 15);
  process.env.QA_AGENT_HELP_WAIT_S = "9999"; assert.equal(mods.run.helpWaitSeconds(true), 600);
  delete process.env.QA_AGENT_HELP_WAIT_S;
});
