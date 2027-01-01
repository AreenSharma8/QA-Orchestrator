import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph, type ExploreOptions } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import { evaluate, readPlaybook, type Check } from "@qa/runner/explore/playbook.ts";

/**
 * Signing in before exploring, "any of" expectations, and messages that show for only a moment. The fixture's gated
 * shop (/gate/*) works like a real one behind a login: every page sends you to sign in; "Create Account" switches the
 * form on the same URL; signing up takes you back to the sign-in form; a wrong password shows a message for 1.5 s.
 */
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-signin-"));
before(async () => { for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL"]) delete process.env[k]; site = await startExploreSite(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); site?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const run = async (o: ExploreOptions = {}) => {
  const p = await browser.newPage();
  try { return await exploreGraph(p, `${site.url}/gate/login`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 5 }), playbooks: ["auth", "ecommerce"], ...o }); } finally { await p.close(); }
};
const pages = (g: Awaited<ReturnType<typeof run>>) => [...new Set(g.states.map((s) => new URL(s.url).pathname))].sort();

test("'any' expectations: one is enough; nesting and single items are refused", () => {
  const c: Check = { id: "x", when: "signup_submit", expect: [{ any: [{ url_changes: true }, { element_appears: ["login_submit"] }, { text_appears: "welcome" }] }] };
  const ctx = { urlBefore: "https://s/login", urlAfter: "https://s/login", textAfter: "Login", intentsAfter: ["login_submit"], countersBefore: [], countersAfter: [] };
  const [r] = evaluate("auth", c, ctx);
  assert.equal(r.pass, true); assert.match(r.actual, /an element: login_submit: found login_submit/);
  const [no] = evaluate("auth", c, { ...ctx, intentsAfter: [] });
  assert.equal(no.pass, false); assert.match(no.expected, /^any of: the URL changes; or an element: login_submit; or the page says \/welcome\//);
  const f = (b: string) => { const p = path.join(tmp, `${Math.random()}.yaml`); fs.writeFileSync(p, b); return () => readPlaybook(p); };
  assert.throws(f("name: x\nchecks:\n  - id: c\n    when: signup_submit\n    expect:\n      - any: [{url_changes: true}]\n"), /"any" lists at least two/);
  assert.throws(f("name: x\nchecks:\n  - id: c\n    when: signup_submit\n    expect:\n      - any: [{url_changes: true}, {any: [{url_changes: true}, {url_changes: true}]}]\n"), /cannot contain another "any"/);
});

test("without signing in: only the sign-in page; a message shown for 1.5 s is caught; a refused login is not an HTTP error", async () => {
  const g = await run();
  assert.deepEqual(pages(g), ["/gate/login"]);
  const login = g.edges.find((e) => e.intent === "login_submit")!;
  const rejects = login.assertions!.find((a) => a.id === "login_rejects_unknown_user")!;
  assert.equal(rejects.pass, true, `the 1.5 s message was seen: ${rejects.actual}`);
  assert.equal(login.assertions!.find((a) => a.id === "no_http_error")!.pass, true, "HTTP 401 for an unknown account is a refusal, not a broken request");
  assert.ok(login.outcome!.httpErrors.some((h) => h.status === 401), "the 401 is still recorded on the action");
  const signup = g.edges.find((e) => e.intent === "signup_submit")!;
  assert.match(signup.assertions!.find((a) => a.id === "signup_completes")!.actual, /found login_submit/, "the same URL, but the sign-in form came back: sign-up completed");
});

test("sign in with a new account: the run signs up, logs in, explores the pages behind the login, and logs out at the end", async () => {
  const before = site.hits.get("SIGNED UP") ?? 0;
  const g = await run({ signIn: { mode: "signup" } });
  assert.equal(g.signIn!.ok, true, JSON.stringify(g.signIn));
  assert.match(g.signIn!.email, /^qa-[0-9a-z]{6}\+account@example\.com$/);
  assert.deepEqual(g.signIn!.steps.slice(0, 2).map((s) => s.split(":")[0]), ["opened the sign-up page", "signed up with the run's test account"]);
  assert.ok((site.hits.get("SIGNED UP") ?? 0) > before);
  assert.deepEqual(pages(g), ["/gate/cart", "/gate/checkout", "/gate/collection", "/gate/home", "/gate/login"]);
  assert.ok(g.edges.some((e) => e.assertions?.some((a) => a.id === "cart_count_goes_up" && a.pass)));
  assert.ok(g.edges.some((e) => e.assertions?.some((a) => a.id === "cart_opens" && a.pass)));
  assert.equal(g.edges[g.edges.length - 1].elementName, "Log out");
  assert.ok(!g.findings!.some((f) => ["add_to_cart", "cart", "search", "checkout"].includes(f.check)), JSON.stringify(g.findings!.map((f) => f.check)));
});

test("sign in with a given test account; a wrong password says so; the password never appears in the results", async () => {
  await fetch(`${site.url}/gate/api/signup`, { method: "POST", body: JSON.stringify({ name: "Tester", email: "tester@qa.test", password: "Gate-Secret-9431" }) });
  const ok = await run({ signIn: { mode: "account", email: "tester@qa.test", password: "Gate-Secret-9431" }, maxSteps: 4 });
  assert.equal(ok.signIn!.ok, true, JSON.stringify(ok.signIn));
  assert.ok(pages(ok).includes("/gate/home"));
  assert.ok(!JSON.stringify(ok).includes("Gate-Secret-9431"), "the password is in no part of the run's results");
  const bad = await run({ signIn: { mode: "account", email: "tester@qa.test", password: "wrong-password-1" }, maxSteps: 2 });
  assert.equal(bad.signIn!.ok, false);
  assert.match(bad.signIn!.note, /could not sign in; the run explored what is reachable without it/);
  assert.deepEqual(pages(bad), ["/gate/login"]);
});

test("qa explore --sign-in account: needs the email and an environment variable with the password", async () => {
  const cli = (args: string[], env: NodeJS.ProcessEnv = process.env) => promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "explore", `${site.url}/gate/login`, "--authorized-by", "t", "--allow-private", "--no-learn", ...args], { encoding: "utf8", env, timeout: 60_000 });
  await assert.rejects(cli(["--sign-in", "account"]), /needs --login-email <email> and --login-password-env/);
  await assert.rejects(cli(["--sign-in", "account", "--login-email", "a@b.test", "--login-password-env", "QA_TEST_PW_UNSET"]), /QA_TEST_PW_UNSET is not set/);
  await assert.rejects(cli(["--sign-in", "maybe"]), /--sign-in is signup or account/);
});

test("a 'Sign up instead' button switches the form: the run creates its account and gets in", async () => {
  const http = await import("node:http");
  const html = `<!doctype html><title>HR</title><body><div id=a></div><script>
    let up=false, users=[];
    const draw=()=>{ if (sessionStorage.in){ document.getElementById('a').innerHTML='<h1>Dashboard</h1><button>Log out</button>'; return; }
      document.getElementById('a').innerHTML='<form><input type=email name=email placeholder=Email required><input type=password name=password placeholder=Password required><button type=submit>'+(up?'Sign up':'Sign in')+'</button></form><button id=t>'+(up?'Sign in instead':'Sign up instead')+'</button><p id=m></p>';
      document.getElementById('t').onclick=()=>{up=!up;draw()};
      document.querySelector('form').onsubmit=(e)=>{e.preventDefault(); if(up){sessionStorage.in=1;draw()} else document.getElementById('m').textContent='Invalid account'}; };
    draw();</script>`;
  const srv = http.createServer((_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(html); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const p = await browser.newPage();
  try {
    const g = await exploreGraph(p, `http://127.0.0.1:${(srv.address() as { port: number }).port}/`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 5 }), playbooks: ["auth"], signIn: { mode: "signup" }, maxSteps: 4 });
    assert.equal(g.signIn!.ok, true, JSON.stringify(g.signIn!.steps));
    assert.match(g.signIn!.steps[0], /^opened the sign-up page: "Sign up instead"/);
  } finally { await p.close(); srv.close(); }
});
