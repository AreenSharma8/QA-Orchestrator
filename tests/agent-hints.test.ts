import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium, type Browser, type Page } from "playwright";
import { NAME_SHIM } from "@qa/runner/discovery/discover.ts";

/**
 * Tester hints: the AI agent reads hints typed into the session chat before every step, and when it is stuck it asks
 * for one (once per goal) and carries on with it. A scripted model gives up unless a hint tells it which button to use.
 */
let browser: Browser, page: Page, llm: http.Server;
const prompts: string[] = [], images: number[] = [];
let mods: { agent: typeof import("@qa/runner/agent.ts"); run: typeof import("@qa/runner/live-run.ts") };

before(async () => {
  llm = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const user = JSON.parse(b).messages.find((m: { role: string }) => m.role === "user").content;
    const t: string = typeof user === "string" ? user : user.filter((x: { type: string }) => x.type === "text").map((x: { text: string }) => x.text).join("\n");
    prompts.push(t); images.push(typeof user === "string" ? 0 : user.filter((x: { type: string }) => x.type === "image_url").length);
    const idx = (label: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z]+(?:\\[[a-z]+\\])? "${label}"`).exec(t)?.[1] ?? 0);
    if (/GOAL \(task[^\n]*Log me out/.test(t)) {
      const a = { type: "click", index: idx("Logout"), value: "", reason: "log out" };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(a) } }] })); return;
    }
    if (/GOAL \(task[^\n]*Place the order/.test(t)) { // a careless model: presses Place Order first, then picks Cash on Delivery
      const hist = /Done so far:\n([\s\S]*?)\n\n/.exec(t)?.[1] ?? "";
      const a = /Current page: \S+\/orders/.test(t) ? { type: "done", index: 0, value: "", reason: "order placed" }
        : !/choose Cash on Delivery first|placing orders is off/.test(hist) ? { type: "click", index: idx("PLACE ORDER"), value: "", reason: "place it" }
        : /placing orders is off/.test(hist) ? { type: "click", index: idx("PLACE ORDER"), value: "", reason: "try again" }
        : !/CASH ON DELIVERY/.test(hist) ? { type: "click", index: idx("CASH ON DELIVERY"), value: "", reason: "choose COD" }
        : { type: "click", index: idx("PLACE ORDER"), value: "", reason: "place it" };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(a) } }] })); return;
    }
    if (/GOAL \(task[^\n]*Open my orders/.test(t)) { // the profile menu opens on mouse-over (no text on the icon)
      const icon = Number(/\[(\d+)\] img "" \(icon: profile icon\)/.exec(t)?.[1] ?? 0), orders = idx("Orders");
      const a = /Current page: \S+\/orders/.test(t) ? { type: "done", index: 0, value: "", reason: "orders page" }
        : orders ? { type: "click", index: orders, value: "", reason: "open Orders" }
        : icon ? { type: "hover", index: icon, value: "", reason: "open the profile menu" } : { type: "give_up", index: 0, value: "", reason: "no profile icon in the list" };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(a) } }] })); return;
    }
    if (/Plan QA quests/.test(t)) { // the quest planner: one good quest, one from an undiscovered route, one that pays, one over budget
      const q = { quests: [
        { goal: "Add a dish to the order and check the subtotal", kind: "task", startPath: "/menu", requiresAuth: false, maxSteps: 40, successCriteria: "the order shows the dish and a subtotal" },
        { goal: "Check the admin panel", kind: "check", startPath: "/admin", successCriteria: "it opens" },
        { goal: "Pay for the order with a card", kind: "task", startPath: "/menu", successCriteria: "paid" },
        { goal: "Check the menu shows prices", kind: "check", startPath: "/menu", maxSteps: 1, successCriteria: "every dish shows a price" } ] };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(q) } }] })); return;
    }
    if (/GOAL \(task[^\n]*Press next until something happens/.test(t)) { // a stubborn model: always the same click
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ type: "click", index: idx("Next"), value: "", reason: "next" }) } }] })); return;
    }
    if (/GOAL \(task[^\n]*Open the catalogue for the cache/.test(t)) { // the workflow-cache tests: Catalogue (or Shop all), then done
      const a = /Current page: https:\/\/shop\.test\/(catalogue|shop)\b/.test(t) ? { type: "done", index: 0, value: "", reason: "the catalogue is open" }
        : idx("Catalogue") ? { type: "click", index: idx("Catalogue"), value: "", reason: "open the catalogue" } : { type: "click", index: idx("Shop all"), value: "", reason: "open the shop" };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(a) } }] })); return;
    }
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
  mods = { agent: await import("@qa/runner/agent.ts"), run: await import("@qa/runner/live-run.ts") };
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
function ctx(extra: Partial<import("@qa/runner/agent.ts").AgentContext>) {
  const steps: string[] = [];
  const report: import("@qa/runner/agent.ts").AgentReport = { used: true, calls: 0, dropped: [], plannedChecks: [], goals: [] };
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

test("forms: the agent asks the tester for empty field values once, types them in, never asks for payment, search or password fields", async () => {
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: `<title>Delivery</title><h1>Delivery details</h1>
    <form><label>First name <input name="first"></label><label>City <input name="city"></label><input name="phone" placeholder="Phone" type="tel">
    <select name="state" aria-label="State"><option value="">Select</option><option>Goa</option><option>Kerala</option></select>
    <input placeholder="Search products" name="q"><label>Card number <input name="cardnumber"></label><textarea placeholder="Write your review..."></textarea><input type="checkbox" aria-label="Save"></form><a href="/">Home</a>` }));
  await page.goto("https://shop.test/checkout");
  prompts.length = 0;
  const asked: string[][] = [];
  const { c, steps } = ctx({ askInputs: async (fields) => { asked.push(fields.map((f) => f.label)); return Object.fromEntries(fields.map((f) => [f.key, ({ "First name": "Areen", City: "Pune", Phone: "9876543210", State: "Kerala" } as Record<string, string>)[f.label] ?? ""])); } });
  const r = await mods.agent.runGoal(c, { id: "g-form", kind: "task", origin: "user", text: "Fill the delivery details" });
  assert.deepEqual(asked, [["First name", "City", "Phone", "State"]], "asked once, without search, card or check box fields");
  assert.equal(await page.inputValue("input[name=first]"), "Areen");
  assert.equal(await page.inputValue("input[name=phone]"), "9876543210");
  assert.equal(await page.locator("select[name=state] option:checked").innerText(), "Kerala");
  assert.equal(await page.inputValue("input[name=cardnumber]"), "", "payment fields are never filled");
  assert.ok(steps.some((s) => s === "Filled 4 field(s) with your values: First name, City, Phone, State"), steps.join("\n"));
  assert.ok(prompts.some((p) => p.includes("the tester's values were typed into: First name, City, Phone, State")), "the model is told the form is filled");
  void r;
});

test("forms: no asking on a login or sign-up form (the test account fills it)", async () => {
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: `<title>Login</title><input name="email" placeholder="Email"><input type="password" name="pw"><button>Login</button>` }));
  await page.goto("https://shop.test/login");
  let asked = 0;
  const { c } = ctx({ askInputs: async () => { asked++; return undefined; } });
  await mods.agent.runGoal(c, goal);
  assert.equal(asked, 0);
});

test("icon-only, script-clickable elements are listed by their icon name, and hover opens mouse-over menus", async () => {
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: r.request().url().endsWith("/orders") ? "<title>Orders</title><h1>My orders</h1><a href='/'>Home</a>" : `<title>Home</title>
    <style>.group .menu{display:none}.group:hover .menu{display:block}</style>
    <header><a href="/">Kana by Kavya</a><div class="group" style="display:inline-block;position:relative">
      <img src="/assets/profile_icon-3fa9c1d2.png" alt="" style="cursor:pointer;width:20px;height:20px;display:inline-block">
      <div class="menu"><p style="cursor:pointer;width:80px" id="o">Orders</p></div></div></header>
    <script>document.getElementById("o").addEventListener("click", () => { location.href = "/orders"; });</script>` }));
  await page.goto("https://shop.test/");
  prompts.length = 0;
  const { c, steps } = ctx({});
  const r = await mods.agent.runGoal(c, { id: "g-orders", kind: "task", origin: "user", text: "Open my orders from the profile icon" });
  assert.equal(r.outcome, "done", JSON.stringify(r) + "\n" + prompts[0]);
  assert.ok(prompts[0].includes('img "" (icon: profile icon)'), prompts[0]);
  assert.ok(steps.some((x) => /AI step 1: hover \[\d+\] img "" \(icon: profile icon\)/.test(x)), steps.join("\n"));
  assert.ok(steps.some((x) => /AI step 2: click \[\d+\] p "Orders"/.test(x)), steps.join("\n"));
  assert.match(page.url(), /\/orders$/);
});

test("orders: Place Order only when the run allows a COD order; the runner picks Cash on Delivery itself; no COD option, no order", async () => {
  const checkout = async (withCod = true) => {
    await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: r.request().url().endsWith("/orders") ? "<title>Orders</title><h1>Order placed</h1><a href='/'>Home</a>" : `<title>Checkout</title>
      ${withCod ? `<div style="cursor:pointer;width:200px" id="cod"><p>CASH ON DELIVERY</p></div>` : ""}
      <div style="cursor:pointer;width:80px" id="stripe"><img src="/assets/stripe_logo-9f8e7d6c.png" alt="" style="width:40px;height:20px;display:inline-block"></div>
      <button id="po">PLACE ORDER</button>
      <script>let m = "stripe"; ${withCod ? `document.getElementById("cod").onclick = () => { m = "cod"; };` : ""}
        document.getElementById("po").onclick = () => { if (m === "cod") location.href = "/orders"; else document.title = "Card form"; };</script>` }));
    await page.goto("https://shop.test/place-order");
  };
  // 1. the run does not allow orders: refused, nothing placed
  await checkout();
  const off = ctx({});
  const r1 = await mods.agent.runGoal(off.c, { id: "g-o1", kind: "task", origin: "user", text: "Place the order" });
  assert.notEqual(r1.outcome, "done");
  assert.ok(off.steps.some((x) => /rejected \(placing orders is off for this run/.test(x)), off.steps.join("\n"));
  assert.match(page.url(), /place-order$/, "no order without the plan's permission");
  // 2. allowed: the model presses Place Order straight away; the runner chooses Cash on Delivery first
  await checkout();
  const on = ctx({ allowCodOrder: true });
  const r2 = await mods.agent.runGoal(on.c, { id: "g-o2", kind: "task", origin: "user", text: "Place the order with Cash on Delivery" });
  assert.equal(r2.outcome, "done", on.steps.join("\n"));
  const k = on.steps.indexOf("Chose Cash on Delivery before placing the order");
  assert.ok(k >= 0 && on.steps.slice(k).some((x) => /AI step 1: click \[\d+\] button "PLACE ORDER"/.test(x)), on.steps.join("\n"));
  assert.ok(on.steps.includes("Placed a Cash on Delivery test order (this run allows it)"), on.steps.join("\n"));
  assert.match(page.url(), /\/orders$/, "the order went through with Cash on Delivery");
  // 3. allowed, but the page offers no Cash on Delivery: no order
  await checkout(false);
  const nocod = ctx({ allowCodOrder: true });
  await mods.agent.runGoal(nocod.c, { id: "g-o3", kind: "task", origin: "user", text: "Place the order" });
  assert.ok(nocod.steps.some((x) => /rejected \(there is no Cash on Delivery option on this page/.test(x)), nocod.steps.join("\n"));
  assert.match(page.url(), /place-order$/);
});

test("a one-step instruction is done once its target was clicked; several steps or other targets are not", () => {
  const f = mods.agent.clickFulfils;
  assert.equal(f("click on place order button", 'button[submit] "Place Order · ₹2,196"'), true);
  assert.equal(f("click on the Orders link", 'p "Orders"'), true);
  assert.equal(f("open the cart", 'a "4" (icon: cart) -> /cart'), true);
  assert.equal(f("click the bag icon", 'a "4" (icon: Cart) -> /cart'), false, "a different name");
  assert.equal(f("click on profile icon and hover over it and click orders", 'img "" (icon: profile)'), false, "several steps");
  assert.equal(f("scroll down a bit", 'button "Place Order"'), false, "not a click");
  assert.equal(f(undefined, 'button "Place Order"'), false);
});

test("the agent never logs out (it would end the test account's session)", async () => {
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: `<title>Home</title><a href="/">Home</a><p style="cursor:pointer;width:60px" id="lo">Logout</p><script>document.getElementById("lo").onclick = () => { document.title = "Logged out"; };</script>` }));
  await page.goto("https://shop.test/");
  const { c, steps } = ctx({});
  await mods.agent.runGoal(c, { id: "g-lo", kind: "task", origin: "user", text: "Log me out" });
  assert.ok(steps.some((x) => /rejected \(logging out would end the test account's session/.test(x)), steps.join("\n"));
  assert.equal(await page.title(), "Home");
});

test("coverage graph: the prompt tags each control by what the session already tested, and the agent's clicks are recorded", async () => {
  const { SiteCoverageGraph, controlKey } = await import("@qa/core/coverage-graph.ts");
  await home();
  const cov = new SiteCoverageGraph();
  cov.markTested(controlKey({ href: "https://shop.test/about", name: "About" }, "https://shop.test/").key, { by: "explorer" });
  const { c } = ctx({ coverage: cov, hints: async () => ["use Catalogue"] });
  const n = prompts.length;
  const r = await mods.agent.runGoal(c, goal);
  assert.equal(r.outcome, "done");
  const p = prompts.slice(n).find((x) => x.includes("Interactive elements"))!;
  assert.match(p, /\[\d+\] a "About"[^\n]*\(ALREADY TESTED by the explorer: use only if the goal needs it\)/);
  assert.match(p, /\[\d+\] a "Catalogue"[^\n]*\(UNTESTED: priority\)/);
  assert.equal(cov.statusOf(controlKey({ href: "https://shop.test/catalogue", name: "Catalogue" }, "https://shop.test/").key), "VISITED");
  assert.equal(cov.testedBy(controlKey({ href: "https://shop.test/catalogue", name: "Catalogue" }, "https://shop.test/").key), "agent");
});


test("workflow cache: learned once by the AI, replayed with no model call, found again after a rename, healed by the AI when the site changed", async () => {
  const { memoryWorkflowCache } = await import("@qa/core/workflows.ts");
  const cache = memoryWorkflowCache();
  let body: (p: string) => string = (p: string) => p.endsWith("/catalogue") ? `<title>Catalogue page</title><h1>Catalogue page</h1><a href="/">Home</a>` : `<title>Home</title><h1>Welcome</h1><a href="/catalogue">Catalogue</a> <a href="/about">About</a>`;
  await page.unroute("https://shop.test/**").catch(() => {});
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: body(r.request().url()) }));
  const g = { id: "w1", kind: "task" as const, text: "Open the catalogue for the cache", origin: "user" as const };
  const run = async () => { await page.goto("https://shop.test/"); const { c } = ctx({ workflows: cache }); const n = prompts.length; const r = await mods.agent.runGoalWithWorkflows(c, g); return { r, calls: prompts.length - n, w: c.report.workflows! }; };
  const first = await run();
  assert.equal(first.r.outcome, "done", JSON.stringify(first.r)); assert.ok(first.calls >= 1, `the AI did it: ${first.calls} call(s), ${JSON.stringify(first.r.steps)}`); assert.equal(first.w.saved, 1, `saved: ${JSON.stringify(first.w)} result: ${JSON.stringify(first.r).slice(0, 600)}`);
  const e = [...cache.entries.values()][0];
  assert.deepEqual(e.steps.map((s) => `${s.action} ${s.locator.role} ${s.locator.name} ${s.locator.href}`), ["click link Catalogue /catalogue"]);
  assert.equal(e.endRoute, "/catalogue"); assert.equal(e.quest, "task");
  const second = await run();
  assert.equal(second.r.fromWorkflow, true); assert.equal(second.calls, 0, "no model call"); assert.equal(second.w.replayed, 1);
  assert.match(page.url(), /\/catalogue$/);
  // Renamed, same destination: the semantic locator falls back to the link's destination.
  body = (p: string) => p.endsWith("/catalogue") ? `<title>Catalogue page</title><h1>Catalogue page</h1>` : `<title>Home</title><h1>Welcome</h1><a href="/catalogue">Browse everything</a>`;
  const renamed = await run();
  assert.equal(renamed.r.fromWorkflow, true); assert.equal(renamed.calls, 0);
  // The site changed for real: the replay fails, the AI heals it, and the new path replaces the old one.
  body = (p: string) => p.endsWith("/shop") ? `<title>Catalogue page</title><h1>Catalogue page</h1>` : `<title>Home</title><h1>Welcome</h1><a href="/shop">Shop all</a>`;
  const healed = await run();
  assert.equal(healed.r.outcome, "done"); assert.ok(healed.calls >= 1); assert.equal(healed.w.healed, 1);
  const e2 = [...cache.entries.values()][0];
  assert.equal(e2.steps[0].locator.name, "Shop all"); assert.equal(e2.endRoute, "/shop"); assert.equal(e2.heals, 1);
  assert.equal((await run()).calls, 0, "and the healed path replays without the AI again");
});

test("workflow cache: a live payment key stops a payment replay; secrets are stored as templates only", async () => {
  const { storableValue } = await import("@qa/core/workflows.ts");
  assert.equal(storableValue("{{password}}", "password"), "{{password}}");
  assert.equal(storableValue("hunter2", "password"), undefined, "a typed password is never stored");
  assert.equal(storableValue("blue shirt", "text"), "blue shirt");
  await page.unroute("https://shop.test/**").catch(() => {});
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: `<title>Checkout</title><script>var key="rzp_live_AbCdEf123456"</script><button>Pay now</button>` }));
  await page.goto("https://shop.test/checkout");
  const { c } = ctx({});
  const r = await mods.agent.replayWorkflow(c, { signature: "x", quest: "checkout", goal: "pay", startRoute: "/checkout", endRoute: "/done", steps: [{ action: "click", locator: { role: "button", name: "Pay now", tag: "button" } }], savedAt: "", lastVerifiedAt: "", replays: 0, heals: 0 });
  assert.equal(r.ok, false); assert.match((r as { why: string }).why, /LIVE payment key/);
});


test("quest planner: structured quests from discovered routes; undiscovered routes, payments and silly budgets are fixed or dropped", async () => {
  await home();
  const { c } = ctx({});
  const qs = await mods.agent.planQuests(c, ["https://shop.test/", "https://shop.test/menu"], ["login"]);
  assert.deepEqual(qs.map((q) => `${q.id} ${q.kind} ${q.startPath} ${q.maxSteps}`), ["Q1 task /menu 12", "Q2 check /menu 3"]);
  assert.equal(qs[0].successCriteria, "the order shows the dish and a subtotal");
  assert.ok(c.report.dropped.some((d) => /start route \/admin was not discovered/.test(d)));
  assert.ok(c.report.dropped.some((d) => /not allowed/.test(d)));
});

test("loop-breaker: after two steps that change nothing the model is told, and the same click is refused", async () => {
  await page.unroute("https://shop.test/**").catch(() => {});
  await page.route("https://shop.test/**", (r) => r.fulfill({ contentType: "text/html", body: `<title>Wizard</title><h1>Step 1</h1><button>Next</button><button>Skip</button>` }));
  await page.goto("https://shop.test/wizard");
  const { c } = ctx({});
  const n = prompts.length;
  const r = await mods.agent.runGoal(c, { id: "lb", kind: "task", text: "Press next until something happens", origin: "quest", maxSteps: 6 });
  const mine = prompts.slice(n).filter((p) => p.includes("Press next"));
  assert.ok(mine.some((p) => /STATE_UNCHANGED: your last two actions did not change the page/.test(p)), "the model is warned");
  assert.ok(r.steps.some((s) => !s.ok && /STATE_UNCHANGED/.test(s.note ?? "")), JSON.stringify(r.steps));
  assert.ok(mine.length <= 6, "the quest's own budget");
  assert.notEqual(r.outcome, "done");
});

test("Set-of-Mark: the screenshot carries the element numbers, and the overlay is removed afterwards", async () => {
  await home();
  await mods.agent.observe(page);
  const shot = await mods.agent.markedShot(page);
  assert.ok(shot && shot.length > 1000);
  assert.equal(await page.locator("#__qa_marks").count(), 0, "nothing left on the page");
});
