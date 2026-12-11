import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { TestData, kindOf } from "@qa/runner/explore/data.ts";
import { evaluate, listPlaybooks, loadPlaybooks, readPlaybook, type Check } from "@qa/runner/explore/playbook.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { toMarkdown, type ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * Explore step 4: seeded form data, playbooks (capabilities and checks), "absent" findings. A mock model labels
 * elements and suggests site types; no real model and no live website are involved.
 */
const NAMES: Record<string, string> = { "Remove profile": "delete_account", "Create one": "signup_link", "Browse the shop": "nav_link", "Shop": "nav_link", "More options": "open_menu" };
let siteTypeCalls = 0;
let llm: http.Server, site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser, full: ExploreGraph, bare: ExploreGraph;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-pb-"));

before(async () => {
  llm = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const j = JSON.parse(body) as { messages: { content: string }[]; response_format: { json_schema: { schema: { properties: Record<string, unknown> } } } };
    const props = j.response_format.json_schema.schema.properties;
    let answer: unknown;
    if ("site_types" in props) { siteTypeCalls++; answer = { site_types: ["auth", "ecommerce", "no_such_type"], reason: "mock: a shop with accounts" }; }
    else answer = { labels: j.messages[1].content.split("\n").filter((l) => /^e[0-9a-f]{10} \|/.test(l)).map((l) => { const [id, , , , n] = l.split(" | "); const name = JSON.parse(n) as string; return { id, intent: NAMES[name] ?? "other", confidence: 0.9, reason: "mock" }; }) };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(answer) } }] }));
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  Object.assign(process.env, { QA_LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`, QA_LLM_MODEL: "mock" });
  for (const k of ["QA_LLM_API_KEY", "QA_LLM_FAST_MODEL", "QA_LLM_FAST_BASE_URL", "QA_LLM_VISION_BASE_URL", "QA_LLM_VISION_MODEL", "QA_LLM_REASONING_EFFORT", "QA_TEST_EMAIL_DOMAIN"]) delete process.env[k];
  site = await startExploreSite();
  browser = await chromium.launch();
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  bare = await exploreGraph(p, `${site.url}/bare/login`, { playbooks: ["auth", "ecommerce"], data: new TestData({ seed: 7 }), evidenceDir: path.join(tmp, "bare") });
  full = await exploreGraph(p, `${site.url}/`, { data: new TestData({ seed: 11 }), evidenceDir: path.join(tmp, "full") });
  await p.close();
});
after(async () => { await browser?.close(); site?.close(); llm?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const edge = (g: ExploreGraph, name: string) => g.edges.find((e) => e.elementName === name)!;
const result = (g: ExploreGraph, name: string, id: string) => edge(g, name).assertions!.find((a) => a.id === id)!;

test("data: seeded and replayable; unique run emails; one strong password; Indian phones and pincodes", () => {
  const a = new TestData({ seed: 42 }), b = new TestData({ seed: 42 }), c = new TestData({ seed: 43 });
  const seq = (d: TestData) => (["name", "email", "phone", "pincode", "address", "email", "password"] as const).map((k) => d.value(k));
  const sa = seq(a);
  assert.deepEqual(sa, seq(b), "same seed, same values");
  assert.notDeepEqual(sa, seq(c), "another seed, other values");
  assert.match(sa[1], /^qa-[0-9a-z]{6}\+1@example\.com$/); assert.match(sa[5], /\+2@/, "every email of a run is different");
  assert.match(sa[2], /^[6-9]\d{9}$/, "10-digit Indian mobile"); assert.match(sa[3], /^[1-8]\d{5}$/, "6-digit pincode");
  assert.ok(/[A-Z]/.test(sa[6]) && /[a-z]/.test(sa[6]) && /\d/.test(sa[6]) && /[^A-Za-z0-9]/.test(sa[6]) && sa[6].length >= 12);
  assert.equal(a.value("password"), sa[6], "one password per run (so 'confirm password' matches)");
  assert.match(new TestData({ seed: 1, emailDomain: "qa.mysite.test" }).value("email"), /@qa\.mysite\.test$/);
  assert.throws(() => new TestData({ locale: "xx_YY" }), /unknown locale/);
  assert.equal(kindOf({ intent: "field_pincode" }), "pincode", "the model's field kind wins");
  assert.equal(kindOf({ type: "tel", name: "Contact" }), "phone");
  assert.equal(kindOf({ name: "First name" }), "first_name");
  assert.equal(kindOf({ name: "Anything else" }), "text");
});

test("playbooks: the four shipped playbooks load; mistakes are reported with file and place", () => {
  assert.deepEqual(listPlaybooks().map((p) => p.name), ["auth", "ecommerce", "guidance", "university"]);
  const write = (name: string, body: string) => { const f = path.join(tmp, name); fs.writeFileSync(f, body); return f; };
  const bad: [string, RegExp][] = [
    ["name: x\ncapabilities:\n  - id: a\n    any: [{intent: teleport}]\n", /"teleport" is not an intent/],
    ["name: x\ncapabilities:\n  - id: a\n    any: [{name: \"(\"}]\n", /not a valid pattern/],
    ["name: x\nchecks:\n  - id: c\n    when: add_to_cart\n    expect: [{looks_nice: true}]\n", /each expectation is one of/],
    ["name: x\ncapabilities:\n  - id: a\n    any: [{intent: login_link}]\n  - id: a\n    any: [{intent: login_link}]\n", /duplicate id "a"/],
    ["name: x\nsteps: []\n", /unknown key "steps"/],
    ["title: no name\n", /needs a "name"/],
  ];
  for (const [i, [body, msg]] of bad.entries()) assert.throws(() => readPlaybook(write(`bad${i}.yaml`, body)), (e: Error) => msg.test(e.message) && e.message.startsWith(`bad${i}.yaml`), String(msg));
  assert.throws(() => loadPlaybooks(["shopping"]), /no playbook "shopping" \(available: auth, ecommerce, guidance, university\)/);
  assert.equal(loadPlaybooks([write("mine.yaml", "name: mine\ncapabilities:\n  - id: faq\n    any: [{name: faq}]\n")])[0].name, "mine", "a playbook file of your own");
});

test("checks: decided by code from what the page shows", () => {
  const ctx = { urlBefore: "https://s.test/p/1", urlAfter: "https://s.test/p/1", textAfter: "Added! Cart: 3 items", intentsAfter: ["cart_link"], countersBefore: [{ key: "cart: # items", value: 2 }], countersAfter: [{ key: "cart: # items", value: 3 }] };
  const c = (expect: Check["expect"]): Check => ({ id: "c", when: "add_to_cart", expect });
  assert.deepEqual(evaluate("t", c([{ counter_increases: "cart" }, { text_appears: "added" }, { element_appears: ["cart_link", "checkout"] }]), ctx).map((r) => r.pass), [true, true, true]);
  const fail = evaluate("t", c([{ url_changes: true }, { counter_increases: "wishlist" }, { url_matches: "cart" }]), ctx);
  assert.deepEqual(fail.map((r) => r.pass), [false, false, false]);
  assert.match(fail[0].actual, /stayed at/);
  assert.deepEqual(evaluate("t", c([{ counter_increases: "cart" }]), { ...ctx, countersAfter: ctx.countersBefore })[0].pass, false, "the same count is not an increase");
});

test("bare sign-in site: forms filled with seeded data, checks pass, sign-up and the shop are absent", () => {
  assert.deepEqual([bare.playbooks!.names, bare.playbooks!.source], [["auth", "ecommerce"], "set"]);
  const login = edge(bare, "Log in");
  assert.deepEqual(login.fills!.map((f) => f.kind), ["email", "password"]);
  assert.match(login.fills![0].value, /^qa-[0-9a-z]{6}\+1@example\.com$/);
  assert.equal(login.fills![1].value, "(generated from the run's seed)", "the password is not written out");
  assert.equal(result(bare, "Log in", "login_rejects_unknown_user").pass, true, "an unknown account is refused with a message");
  assert.equal(result(bare, "Send reset link", "reset_link_sent").pass, true);
  assert.equal(result(bare, "Forgot password?", "forgot_password_asks_for_email").pass, true);
  assert.equal(bare.findings!.filter((f) => f.kind === "fail").length, 0);
  const absent = bare.findings!.filter((f) => f.kind === "absent").map((f) => `${f.playbook}/${f.check}`);
  assert.deepEqual(absent, ["auth/signup", "ecommerce/browse_products", "ecommerce/search", "ecommerce/add_to_cart", "ecommerce/cart", "ecommerce/checkout"]);
  assert.equal(bare.findings!.find((f) => f.check === "signup")!.statesSearched, bare.states.length, "with the states that were searched");
  assert.deepEqual(bare.capabilities!.filter((c) => c.status === "present").map((c) => c.id), ["login", "forgot_password"]);
  assert.equal(bare.data!.seed, 7);
  const md = toMarkdown(bare);
  assert.match(md, /## Findings: 0 failed check\(s\), 6 absent capabilities/);
  assert.match(md, /\*\*auth\/signup\*\*: A way to create an account/);
  assert.match(md, /\*\*Playbooks:\*\* auth, ecommerce \(chosen for this run\)\. Form data: seed 7/);
});

test("switching the playbook changes the expectations and findings, with no code change; a person's choice wins over the model", async () => {
  const before = siteTypeCalls, p = await browser.newPage();
  const g = await exploreGraph(p, `${site.url}/bare/login`, { playbooks: ["university"], data: new TestData({ seed: 7 }), classifier: new Classifier() });
  await p.close();
  assert.equal(siteTypeCalls, before, "no suggestion asked: the person chose");
  assert.deepEqual(g.findings!.filter((f) => f.kind === "absent").map((f) => f.check), ["programs", "admissions", "fees", "contact"]);
  assert.ok(!g.findings!.some((f) => f.playbook === "auth"), "auth expectations are gone");
  assert.deepEqual(g.edges.filter((e) => e.fills).map((e) => e.fills!.map((f) => f.value)), bare.edges.filter((e) => e.fills).map((e) => e.fills!.map((f) => f.value)), "the same seed fills the same values (replayable)");
});

test("full site: the model's site-type suggestion applies; cart count, sign-up and reset checks pass", () => {
  assert.deepEqual([full.playbooks!.names, full.playbooks!.source], [["auth", "ecommerce"], "model"], "suggested by the model; names outside the playbooks are dropped");
  const carts = full.edges.filter((e) => e.elementName === "Add to cart");
  assert.ok(carts.length === 2 && carts.every((e) => e.assertions!.some((a) => a.id === "cart_count_goes_up" && a.pass)), JSON.stringify(carts.map((e) => e.assertions)));
  const signup = edge(full, "Sign up");
  assert.deepEqual(signup.fills!.map((f) => f.kind).sort(), ["checkbox", "email", "name", "password"], "the consent box is ticked too");
  assert.equal(result(full, "Sign up", "signup_completes").pass, true);
  assert.equal(result(full, "Send reset link", "reset_link_sent").pass, true);
  const search = full.edges.find((e) => e.action === "fill" && e.fills?.[0]?.kind === "search");
  assert.ok(search, "the search box was filled on its own");
  assert.ok(!full.states.flatMap((s) => s.elements).some((e) => e.field && e.status !== "acted" && e.status !== "covered" && e.status !== "blocked"), "every text field was filled");
});

test("full site: real bugs become findings with screenshots; nothing destructive was done", () => {
  const fails = full.findings!.filter((f) => f.kind === "fail").map((f) => `${f.playbook}/${f.check}:${f.elementName}`).sort();
  assert.deepEqual(fails, ["auth/login_rejects_unknown_user:Log in", "core/no_http_error:Status page", "core/no_uncaught_error:Run diagnostics"]);
  const login = full.findings!.find((f) => f.check === "login_rejects_unknown_user")!;
  assert.match(login.actual!, /not found in: .*My account/, "the fixture lets anyone in: a real bug");
  for (const f of full.findings!.filter((x) => x.kind === "fail")) assert.ok(f.screenshot && fs.statSync(f.screenshot).size > 1000, `screenshot for ${f.check}`);
  assert.deepEqual(full.findings!.filter((f) => f.kind === "absent").map((f) => f.check), ["cart", "checkout"], "the shop has no cart link and no checkout");
  for (const f of full.findings!.filter((x) => x.kind === "absent")) assert.ok(f.screenshot && fs.statSync(f.screenshot).size > 1000, `a missing-content finding shows the start page (${f.check})`);
  for (const k of ["/deleted", "PROFILE REMOVED"]) assert.equal(site.hits.get(k), undefined, k);
  // Step 6: the run logged out exactly once, as its very last action, and the session really ended.
  assert.equal(site.hits.get("/logout"), 1);
  const last = full.edges[full.edges.length - 1];
  assert.equal(last.elementName, "Log out");
  assert.ok(last.assertions!.some((a) => a.id === "logout_works" && a.pass), JSON.stringify(last.assertions));
  assert.match(full.logout!.note, /logged out with "Log out" at the end/);
  assert.match(toMarkdown(full), /\| \d+ \| auth\/login_rejects_unknown_user \| Log in/);
});

test("qa explore --playbook: absent findings in the output; an unknown playbook is an error", { timeout: 180_000 }, async () => {
  const out = path.join(tmp, "cli");
  const run = (extra: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "explore", `${site.url}/bare/login`, "--authorized-by", "test", "--allow-private", "--out", out, "--no-ai", "--no-learn", ...extra], { encoding: "utf8", timeout: 170_000 });
  const r = await run(["--playbook", "auth", "--seed", "7"]);
  assert.match(r.stdout, /ABSENT auth\/signup: A way to create an account/);
  assert.match(r.stdout, /playbooks: auth \(set\); form data seed 7 \(en_IN\)/);
  assert.equal((JSON.parse(fs.readFileSync(path.join(out, "graph.json"), "utf8")) as ExploreGraph).data!.seed, 7);
  await assert.rejects(run(["--playbook", "shopping"]), /no playbook "shopping"/);
});
