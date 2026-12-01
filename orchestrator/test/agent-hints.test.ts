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
const prompts: string[] = [], images: number[] = [];
let mods: { agent: typeof import("../src/app/agent.ts"); run: typeof import("../src/app/live-run.ts") };

before(async () => {
  llm = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const user = JSON.parse(b).messages.find((m: { role: string }) => m.role === "user").content;
    const t: string = typeof user === "string" ? user : user.filter((x: { type: string }) => x.type === "text").map((x: { text: string }) => x.text).join("\n");
    prompts.push(t); images.push(typeof user === "string" ? 0 : user.filter((x: { type: string }) => x.type === "image_url").length);
    const idx = (label: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z]+(?:\\[[a-z]+\\])? "${label}"`).exec(t)?.[1] ?? 0);
    const hinted = /Hints from the tester[^\n]*\n- [^\n]*Catalogue/i.test(t);
    const a = /Catalogue page/.test(t) ? { type: "done", index: 0, value: "", reason: "the catalogue is open" }
      : hinted ? { type: "click", index: idx("Catalogue"), value: "", reason: "the tester said to use Catalogue" }
      : { type: "give_up", index: 0, value: "", reason: "no button says shop" };
    if (/^GOAL[^\n]*slowly/.test(t) && !hinted) await new Promise((r) => setTimeout(r, 6000)); // a slow model that is still thinking
    if (res.destroyed || res.socket?.destroyed) return; // the caller gave up (a hint interrupted it)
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
    ? `<title>Catalogue page</title><h1>Catalogue page</h1><a href="/">Home</a>`
    : `<title>Home</title><h1>Welcome</h1><a href="/catalogue">Catalogue</a> <a href="/about">About</a>` }));
  await page.goto("https://shop.test/");
}
function ctx(extra: Partial<import("../src/app/agent.ts").AgentContext>) {
  const steps: string[] = [];
  const report: import("../src/app/agent.ts").AgentReport = { used: true, calls: 0, dropped: [], plannedChecks: [], goals: [] };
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

test("a hint sent while the model is still thinking stops that call and the step is asked again at once", async () => {
  await home(); prompts.length = 0;
  const t0 = Date.now();
  const { c, steps } = ctx({ hints: async () => (Date.now() - t0 > 1000 ? ["Use the Catalogue link, that is the shop"] : []) });
  const r = await mods.agent.runGoal(c, { ...goal, text: "Open the shop slowly" });
  const took = Date.now() - t0;
  assert.equal(r.outcome, "done", JSON.stringify(r));
  assert.ok(took < 5500, `took ${took} ms: the 6 s call was not waited for`);
  assert.ok(steps.some((x) => x === "AI step 1: your new hint came in; asking again with it"), steps.join("\n"));
  const calls = c.report.aiCalls ?? [];
  assert.ok(calls[0].interrupted === true && calls[0].ok === false && calls[1].ok === true, JSON.stringify(calls));
});

test("screenshots: task steps go text-only; a tester's screenshot is sent once, after the page screenshot", async () => {
  await home(); prompts.length = 0; images.length = 0;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const plain = ctx({ hints: async () => ["Use the Catalogue link, that is the shop"] });
  await mods.agent.runGoal(plain.c, goal);
  assert.deepEqual(images, [0, 0], "two task steps, no screenshot needed");
  assert.ok(!prompts[0].includes("A screenshot of the viewport is attached"));
  await home(); prompts.length = 0; images.length = 0;
  const withShot = ctx({ hints: async () => [{ text: "Click the Catalogue link circled here", images: [{ data: png, type: "image/png" }] }] });
  const r = await mods.agent.runGoal(withShot.c, goal);
  assert.equal(r.outcome, "done");
  assert.deepEqual(images, [2, 0], "page screenshot + the tester's screenshot on the first step, nothing again after");
  assert.ok(prompts[0].includes("The tester's screenshot is attached after it") && prompts[0].includes("Click the Catalogue link circled here (with 1 screenshot)"), prompts[0]);
});

test("screenshot policy: checks look at the page, tasks only when something went wrong; QA_AGENT_SCREENSHOT overrides", () => {
  const w = mods.agent.wantScreenshot, base = { n: 2, pageChanged: false, lastFailed: false, noElements: false };
  delete process.env.QA_AGENT_SCREENSHOT;
  assert.equal(w({ ...base, kind: "task" }), false);
  assert.equal(w({ ...base, kind: "task", lastFailed: true }), true);
  assert.equal(w({ ...base, kind: "task", noElements: true }), true);
  assert.equal(w({ ...base, kind: "verify", n: 1 }), true);
  assert.equal(w({ ...base, kind: "verify" }), false);
  assert.equal(w({ ...base, kind: "verify", pageChanged: true }), true);
  process.env.QA_AGENT_SCREENSHOT = "always"; assert.equal(w({ ...base, kind: "task" }), true);
  process.env.QA_AGENT_SCREENSHOT = "never"; assert.equal(w({ ...base, kind: "verify", n: 1 }), false);
  delete process.env.QA_AGENT_SCREENSHOT;
});

test("takeover: a message sent while the AI works ends its current goal at once, for the runner to carry it out", async () => {
  await home(); prompts.length = 0;
  const t0 = Date.now();
  const { c, steps } = ctx({ takeover: true, hints: async () => (Date.now() - t0 > 1000 ? ["Stop that and open the About page"] : []) });
  const r = await mods.agent.runGoal(c, { ...goal, text: "Open the shop slowly" });
  assert.equal(r.outcome, "replaced", JSON.stringify(r));
  assert.ok(Date.now() - t0 < 4000, "the model call in flight was stopped, not waited for");
  assert.ok(!steps.some((x) => /asking again/.test(x)), steps.join("\n"));
});

test("takeover: the answer to the agent's own question continues the same goal", async () => {
  await home();
  const hints: string[] = [];
  const { c } = ctx({ takeover: true, hints: async () => hints, askHelp: async () => { hints.push("click Catalogue"); return "click Catalogue"; } });
  const r = await mods.agent.runGoal(c, goal);
  assert.equal(r.outcome, "done", JSON.stringify(r));
});

test("an 'anything to check?' answer written as steps runs as a task, a statement stays a check", () => {
  const s = mods.run.looksLikeSteps;
  for (const t of ["Click the bag icon, then proceed to checkout", "go to /collection", "1. open a product\n2. add it to the cart", "bag icon → COD → track order", "Add a shirt to the cart"]) assert.equal(s(t), true, t);
  for (const t of ["Product prices are shown on the home page", "The cart total must include shipping", "Footer has a contact email"]) assert.equal(s(t), false, t);
});
