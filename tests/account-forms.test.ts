import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { accountFormsIn, accountSetup } from "@qa/core/account-forms.ts";
import { lookForAccountForms } from "@qa/runner/account-forms.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph, type ExploreOptions } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";

/**
 * Before a test: does the site have a login or sign-up page? And signing in: the server's answer is waited for, a
 * cancelled login is tried again, a refused one is not, and a sign-up sent over a live connection counts as sent.
 */
let browser: Browser;
before(async () => { for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL"]) delete process.env[k]; browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

const serve = async (on: http.RequestListener) => {
  const srv = http.createServer(on);
  srv.on("upgrade", (q, s) => {
    s.on("error", () => {});
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto.createHash("sha1").update(`${q.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")}\r\n\r\n`);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, close: () => { srv.closeAllConnections(); srv.close(); } };
};
const page = (body: string): string => `<!doctype html><title>t</title><body>${body}`;

test("setup: real fields and links count, in the HTML and in a JavaScript app's scripts; the words alone do not", () => {
  const shell = '<div id="root"></div>';
  assert.deepEqual(accountFormsIn(shell, ['jsx("input",{type:"password",name:"password"}),signUp?"Sign up":"Sign in"']), { login: true, signup: true });
  assert.deepEqual(accountFormsIn(shell, ['jsx("input",{type:show?"text":"password"})']), { login: true, signup: false });
  assert.deepEqual(accountFormsIn(shell, ['(e.type==="url"||e.type==="password")||getSafeProp(u,"password"),"Register"']), { login: false, signup: false }, "library code that names a password is not a form");
  assert.deepEqual(accountFormsIn('<a href="/account/login"><svg></svg></a>'), { login: true, signup: false });
  assert.deepEqual(accountFormsIn("<form><input type=email><input type=password></form><a href=/x>Create an account</a>"), { login: true, signup: true });
  assert.deepEqual(accountFormsIn("<p>A sign in form for your app. Register a component.</p><a href=/docs/accounts>Accounts</a>"), { login: false, signup: false });
});

test("setup: the parts to test follow from what was found", () => {
  const both = { login: true, signup: true }, none = { login: false, signup: false };
  assert.deepEqual(accountSetup(["public", "explore"], both, true), { flows: ["public", "explore", "auth"], signup: "yes", note: "This site has a login and a sign-up page: the test signs in with the saved test account." });
  assert.match(accountSetup(["public"], both, false).note, /creates its own test account/);
  assert.match(accountSetup(["public"], { login: true, signup: false }, false).note, /add a test account/);
  assert.deepEqual(accountSetup(["public", "auth"], none, false).flows, ["public"], "nothing to sign in to: tested signed out");
  assert.deepEqual(accountSetup(["public", "auth"], none, true).flows, ["public", "auth"], "an account was given: still looked for");
});

test("at the start of a run: the form on the page, behind a link, behind a button; none; another site's login", async () => {
  const form = "<form><input type=email><input type=password><button>Sign in</button></form>";
  const pages: Record<string, string> = {
    "/late": `<div id=a></div><script>setTimeout(()=>{a.innerHTML='${form}<button>Sign up instead</button>'},900)</script>`,
    "/link": "<a href=/login>Login</a>", "/login": `${form}<a href=/new>Create Account</a>`,
    "/button": `<button onclick="this.outerHTML='${form.replace(/'/g, "")}'">Log in</button>`,
    "/none": "<h1>Docs</h1><p>Sign in with one line of code</p><button>Sign in</button>",
    "/away": "<a href=https://accounts.example.com/login>Sign in</a>",
  };
  const s = await serve((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(page(pages[q.url!] ?? "")); });
  const p = await browser.newPage();
  const look = async (path: string) => { const u = new URL(path, s.url).toString(); await p.goto(u); const { url, ...f } = await lookForAccountForms(p, u, (x) => x.startsWith(s.url)); return { ...f, at: url && new URL(url).pathname }; };
  try {
    assert.deepEqual(await look("/late"), { login: true, signup: true, at: "/late" });
    assert.deepEqual(await look("/link"), { login: true, signup: true, at: "/login" });
    assert.deepEqual(await look("/button"), { login: true, signup: false, at: "/button" });
    assert.deepEqual(await look("/none"), { login: false, signup: false, at: undefined }, "a demo button that opens nothing is not a login");
    assert.deepEqual(await look("/away"), { login: false, signup: false, at: undefined });
  } finally { await p.close(); s.close(); }
});

const explore = async (url: string, o: ExploreOptions) => {
  const p = await browser.newPage();
  try { return await exploreGraph(p, url, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 5 }), playbooks: ["auth"], maxSteps: 1, ...o }); } finally { await p.close(); }
};
const loginApp = page(`<div id=a></div><p id=m></p><script>
  const draw=()=>{ a.innerHTML = localStorage.t ? '<h1>Home</h1><button>Log out</button>' : '<form><input type=email name=email placeholder=Email><input type=password name=password placeholder=Password><button type=submit>Sign In</button></form>';
    const f=document.querySelector('form'); if(f) f.onsubmit=async(e)=>{e.preventDefault(); try { const r=await fetch('/api/login',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(f)))}); if(r.ok){localStorage.t=1;draw()} else m.textContent='Invalid credentials' } catch { /* lost */ } } };
  draw()</script>`);
const account = { mode: "account" as const, email: "tester@qa.test", password: "Forms-Secret-5512" };

for (const [name, answer, ok, tries] of [
  ["a slow server is waited for", (n: number, r: http.ServerResponse) => setTimeout(() => r.end("{}"), 6000), true, 1],
  ["a login whose request was dropped is tried once more", (n: number, r: http.ServerResponse) => { if (n === 1) r.destroy(); else r.end("{}"); }, true, 2],
  ["a refused login is not repeated", (n: number, r: http.ServerResponse) => { r.writeHead(401); r.end("{}"); }, false, 1],
] as const) test(`signing in: ${name}`, async () => {
  let n = 0;
  const s = await serve((q, r) => { if (q.url === "/api/login") { q.resume(); n++; answer(n, r); return; } r.writeHead(200, { "content-type": "text/html" }); r.end(loginApp); });
  try {
    const g = await explore(s.url, { signIn: account });
    assert.equal(g.signIn!.ok, ok, JSON.stringify(g.signIn)); assert.equal(n, tries);
    assert.ok(!JSON.stringify(g).includes(account.password));
  } finally { s.close(); }
});

test("sign-up over a live connection (WebSocket) counts as sent; one that sends nothing is still a finding", async () => {
  const app = (send: boolean) => page(`<div id=a><form><input type=email name=email placeholder=Email><input type=password name=password placeholder=Password><button type=submit>Sign up</button></form></div><script>
    const ws=new WebSocket('ws://'+location.host+'/sync'); document.querySelector('form').onsubmit=(e)=>{e.preventDefault(); const d=Object.fromEntries(new FormData(e.target)); ${send ? "ws.send(JSON.stringify(d));" : ""} setTimeout(()=>{a.innerHTML='<h1>Dashboard</h1><button>Log out</button>'},700)}</script>`);
  for (const send of [true, false]) {
    const s = await serve((_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(app(send)); });
    try {
      const g = await explore(s.url, { signIn: { mode: "signup" }, survey: true });
      assert.equal(g.signIn!.ok, true, JSON.stringify(g.signIn));
      assert.equal(g.findings!.some((f) => f.check === "signup_network" && /sends the form's data/.test(f.description ?? "")), !send, JSON.stringify(g.findings));
    } finally { s.close(); }
  }
});
