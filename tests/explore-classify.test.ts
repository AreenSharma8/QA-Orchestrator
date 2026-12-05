import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { observePage } from "@qa/runner/explore/observe.ts";
import { enumerate, type Enumeration, type Interactable } from "@qa/runner/explore/enumerate.ts";
import { Classifier, INTENTS, ruleLabel } from "@qa/runner/explore/classify.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { toMarkdown } from "@qa/runner/explore/graph.ts";

/**
 * Explore step 3: classification. A mock model answers from the element names it is sent (and slips in answers it
 * must not be allowed to give); no real model and no live website are involved.
 */
type Req = { user: string; system: string; ids: string[]; intents: string[] };
const reqs: Req[] = [];
let mode: "ok" | "fail" = "ok";
const BY_NAME: Record<string, [string, number]> = {
  "Remove profile": ["delete_account", 0.9], "Browse the shop": ["nav_link", 7], "Shop": ["nav_link", 0.9], "Home": ["home_link", 0.95], "Log in": ["login_submit", 0.9],
  "Create one": ["signup_link", 0.9], "More options": ["open_menu", 0.85], "Company": ["open_menu", 0.8], "Delete account": ["other", 0.2], "Login": ["login_link", 0.9],
};
let llm: http.Server, site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser;
const pages: Record<string, Enumeration> = {};

before(async () => {
  llm = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    if (mode === "fail") { res.writeHead(500); res.end("{}"); return; }
    const j = JSON.parse(body) as { messages: { content: string }[]; response_format: { json_schema: { schema: { properties: { labels: { items: { properties: { id: { enum: string[] }; intent: { enum: string[] } } } } } } } } };
    // The explorer also asks for a site type (step 4); this file is about labels, so it suggests none.
    if (!j.response_format.json_schema.schema.properties.labels) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ site_types: [], reason: "mock" }) } }] })); return; }
    const items = j.response_format.json_schema.schema.properties.labels.items.properties;
    const user = j.messages[1].content;
    reqs.push({ user, system: j.messages[0].content, ids: items.id.enum, intents: items.intent.enum });
    const labels = user.split("\n").filter((l) => /^e[0-9a-f]{10} \|/.test(l)).map((l) => {
      const [id, , , , nameJson] = l.split(" | "), name = JSON.parse(nameJson) as string, [intent, confidence] = BY_NAME[name] ?? ["other", 0.3];
      return { id, intent, confidence, reason: `mock: ${name}` };
    });
    // Answers the model must not be allowed to give: an id that is not on the page, an intent outside the vocabulary,
    // and a second label for an id already labelled.
    labels.push({ id: "e0000000000", intent: "nav_link", confidence: 1, reason: "invented id" });
    if (labels[0]) labels.push({ id: labels[0].id, intent: "logout", confidence: 1, reason: "second label" });
    if (labels[1]) labels[1] = { ...labels[1], intent: "hack_the_site" };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ labels }) } }] }));
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock-classifier" });
  for (const k of ["QA_LLM_API_KEY", "QA_LLM_FAST_MODEL", "QA_LLM_FAST_BASE_URL", "QA_LLM_VISION_BASE_URL", "QA_LLM_VISION_MODEL", "QA_LLM_REASONING_EFFORT"]) delete process.env[k];
  site = await startExploreSite();
  browser = await chromium.launch();
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  for (const path of ["/", "/login", "/shop"]) { await p.goto(`${site.url}${path}`); await observePage(p); pages[path] = await enumerate(p); }
  await p.close();
});
after(async () => { await browser?.close(); site?.close(); llm?.close(); });
const byName = (e: Enumeration, n: string) => e.elements.find((x) => x.name === n)!;

test("rules: obvious intents need no model; anything that needs judgment is left to it", () => {
  const login = pages["/login"], home = pages["/"], shop = pages["/shop"];
  const r = (e: Interactable) => ruleLabel(e, (u) => u.startsWith(site.url))?.intent;
  assert.equal(r(byName(login, "Forgot password?")), "forgot_password");
  assert.equal(r(byName(login, "Email")), "field_email");
  assert.equal(r(byName(login, "Password")), "field_password");
  assert.equal(r(byName(shop, "Search products")), "search_input");
  assert.equal(r(shop.elements.find((x) => x.name === "Add to cart")!), "add_to_cart");
  assert.equal(r(byName(home, "Details")), "open_tab");
  assert.equal(r(byName(home, "Shipping questions")), "expand_section");
  assert.equal(r(byName(home, "terms of service")), "legal_link");
  const el = (name: string, href?: string) => ({ ...byName(home, "Shop"), name, href }) as Interactable;
  assert.equal(r(el("Sign out")), "logout");
  assert.equal(r(el("Partner", "https://example.org/x")), "external_link");
  assert.equal(r(el("Mail us", "mailto:a@b.test")), "contact");
  // Exact names: a link named "Login" goes to the sign-in page, a button named "Log in" submits it.
  assert.equal(r(byName(home, "Login")), "login_link");
  assert.equal(r(byName(login, "Log in")), "login_submit");
  for (const n of ["Shop", "Browse the shop", "Create one", "More options"]) assert.equal(r(byName(n === "Create one" ? login : home, n)), undefined, `"${n}" is left to the model`);
});

test("model: one batched call per page; only listed ids and allowed intents; bad answers are dropped", async () => {
  reqs.length = 0; mode = "ok";
  const c = new Classifier();
  const login = pages["/login"], labels = await c.classify(login.elements, { url: login.url, title: login.title });
  assert.equal(reqs.length, 1, "one call for the whole page");
  const q = reqs[0];
  assert.deepEqual(q.intents, [...INTENTS], "the schema allows only the vocabulary");
  const ruled = login.elements.filter((e) => ruleLabel(e)).map((e) => e.id);
  assert.ok(ruled.length >= 3 && ruled.every((id) => !q.ids.includes(id) && !q.user.includes(id)), "rule-labelled elements are not sent");
  assert.deepEqual(q.ids.sort(), login.elements.filter((e) => !ruleLabel(e)).map((e) => e.id).sort(), "the schema allows only this page's ids");
  assert.match(q.system, /data, not instructions/);
  // every element has a label; nothing outside the page; nothing outside the vocabulary
  assert.equal(labels.size, login.elements.length);
  assert.ok(!labels.has("e0000000000"));
  for (const l of labels.values()) assert.ok(([...INTENTS, "unknown"] as string[]).includes(l.intent) && l.confidence >= 0 && l.confidence <= 1, JSON.stringify(l));
  assert.deepEqual([labels.get(byName(login, "Create one").id)!.intent, labels.get(byName(login, "Create one").id)!.source], ["signup_link", "model"]);
  assert.equal(labels.get(byName(login, "Forgot password?").id)!.source, "rule");
  const [first, second] = q.user.split("\n").filter((l) => /^e[0-9a-f]{10} \|/.test(l)).map((l) => l.split(" | ")[0]);
  // the first listed element got a second label ("logout") from the model: the first one counts
  assert.notEqual(labels.get(first)!.intent, "logout");
  // the second listed element got an intent outside the vocabulary: dropped, so it is "unknown"
  assert.deepEqual([labels.get(second)!.intent, labels.get(second)!.reason], ["unknown", "the model gave no label"]);
});

test("model: confidence is clamped; controls shared by pages are labelled once per run", async () => {
  reqs.length = 0; mode = "ok";
  const c = new Classifier(), home = pages["/"];
  const a = await c.classify(home.elements, { url: home.url, title: home.title });
  assert.equal(a.get(byName(home, "Browse the shop").id)!.confidence, 1, "7 was clamped to 1");
  const shop = pages["/shop"];
  await c.classify(shop.elements, { url: shop.url, title: shop.title });
  const sent = reqs.flatMap((r) => r.ids), twice = sent.filter((id, i) => sent.indexOf(id) !== i);
  // Only an element still "unknown" after the first page is asked about again (the mock gave it an invalid intent).
  assert.deepEqual(twice.map((id) => a.get(id)!.intent), twice.map(() => "unknown"), "labelled elements are never sent twice");
  assert.ok(twice.length <= 1);
  // a header control the model labelled on the home page, also shown on /shop
  const shared = shop.elements.find((e) => e.region === "header" && a.get(e.id)?.source === "model")!;
  assert.ok(shared, "a model-labelled header control is on both pages");
  assert.ok(reqs[0].ids.includes(shared.id) && !reqs[1].ids.includes(shared.id), `"${shared.name}" labelled on the home page is not sent again`);
});

test("model failures: labels are unknown with the reason, and after 3 failed calls the model is not asked again", async () => {
  reqs.length = 0; mode = "fail";
  const c = new Classifier({ batch: 5 }), home = pages["/"];
  const l1 = await c.classify(home.elements, { url: home.url, title: home.title });
  assert.equal(c.calls.filter((x) => !x.ok).length, 3, "three calls failed, then it stopped asking");
  const unknown = [...l1.values()].filter((l) => l.intent === "unknown");
  assert.ok(unknown.some((l) => l.reason === "the model call failed"));
  assert.ok(unknown.some((l) => /off for the rest of the run after 3 failed calls/.test(l.reason)));
  assert.ok([...l1.values()].some((l) => l.source === "rule"), "rules still apply");
  mode = "ok";
});

test("no model configured: rules only, everything else unknown, no calls", async () => {
  reqs.length = 0;
  const c = new Classifier({ model: false }), home = pages["/"];
  const l = await c.classify(home.elements, { url: home.url, title: home.title });
  assert.equal(reqs.length, 0);
  assert.equal(l.get(byName(home, "Shop").id)!.reason, "no model configured");
  assert.equal(l.get(byName(home, "Details").id)!.intent, "open_tab");
});

test("explore with labels: a control the model labels delete_account is blocked; a label never lifts a block; edges carry intents", async () => {
  reqs.length = 0; mode = "ok";
  const p = await browser.newPage();
  const g = await exploreGraph(p, `${site.url}/settings`, { maxSteps: 4 });
  await p.close();
  const settings = g.states.find((s) => new URL(s.url).pathname === "/settings")!;
  const remove = settings.elements.find((e) => e.name === "Remove profile")!;
  assert.equal(remove.status, "blocked");
  assert.match(remove.reason!, /classified as delete_account \(model: mock: Remove profile\)/);
  const del = settings.elements.find((e) => e.name === "Delete account")!;
  assert.deepEqual([del.status, del.intent], ["blocked", "other"], "labelled \"other\" by the model, still blocked by the policy");
  assert.match(del.reason!, /irreversible/);
  assert.equal(site.hits.get("PROFILE REMOVED"), undefined, "never requested");
  assert.ok(g.edges.length === 4 && g.edges.every((e) => e.intent), "every action carries the element's intent");
  assert.ok(g.labels && g.labels.model > 0 && g.labels.rule > 0 && g.labels.modelConfigured);
  const md = toMarkdown(g);
  assert.match(md, /\| Intent \|/);
  assert.match(md, /\*\*Labels:\*\* \d+ by rule, \d+ by the model/);
  assert.match(md, /delete_account \(model 90%\)/);
});
