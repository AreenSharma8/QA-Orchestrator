import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { caseRunner, type TestCase } from "@qa/runner/explore/survey.ts";

/**
 * The functional assertion engine (spec 3.2): a case passes only when every assertion holds. A form that gives no
 * feedback fails, whether or not the address changed; a working form passes; a "not found" page that answers 200 fails.
 */
let browser: Browser, server: http.Server, origin = "";
const page = (body: string, title = "Shop") => `<!doctype html><html lang="en"><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x"), html = (b: string) => { res.writeHead(200, { "content-type": "text/html" }); res.end(b); };
    if (req.method === "POST" && u.pathname === "/api/subscribe") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); return; }
    switch (u.pathname) {
      // Native validation: the browser flags the empty required field.
      case "/good": return html(page(`<form><label for="n">Name</label><input id="n" name="name" required><button type="submit">Send</button></form>`));
      // The site's own validation: aria-invalid and an error element tied to the field.
      case "/aria": return html(page(`<form onsubmit="event.preventDefault(); const f=document.getElementById('e'); if(!f.value){f.setAttribute('aria-invalid','true'); document.getElementById('err').hidden=false;}">
        <input id="e" name="email" aria-describedby="err"><p id="err" hidden>Please enter your email</p><button type="submit">Join</button></form>`));
      // Nothing happens at all: no flag, no message, no request. Old rule: passed (the address did not change).
      case "/silent": return html(page(`<p>Enter your details below.</p><form onsubmit="event.preventDefault()"><input name="name"><button type="submit">Send</button></form>`));
      // Accepts the empty form and saves it.
      case "/saves": return html(page(`<form onsubmit="event.preventDefault(); fetch('/api/subscribe',{method:'POST',body:'{}'}).then(()=>{document.getElementById('m').textContent='Thank you, subscribed'})">
        <input name="email" type="text"><button type="submit">Subscribe</button><div class="message" id="m"></div></form>`));
      case "/email": return html(page(`<form><input type="email" name="email" required><input name="name" required><button type="submit">Go</button></form>`));
      case "/soft404": return html(page("<p>Sorry.</p>", "Page not found"));
      case "/real": return html(page("<p>Our story, our team and where to find us in town.</p>", "About us"));
      default: res.writeHead(404); res.end("no");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser?.close(); server?.close(); });

const run = async (c: Omit<TestCase, "id" | "steps" | "expected" | "title">) => {
  const p = await browser.newPage();
  try {
    const r = caseRunner({ origin, say: () => {}, deadline: Date.now() + 60_000, data: { value: (k: string) => (k === "email" ? "qa.check@example.com" : "Test") } as never });
    return (await r.runOne(p, { id: "TC-1", title: "t", steps: [], expected: "", ...c } as TestCase)).result;
  } finally { await p.close(); }
};
const form = (pg: string, field: string, submit: string, type: "form_validation" | "email_validation" = "form_validation", fields = [{ hint: field, kind: "name", label: "x" }]) =>
  run({ page: pg, type, target: { field, submit, fields } });

test("an empty submit: refused visibly passes; no feedback at all fails; saved fails", async () => {
  const good = await form("/good", '[name="name"]', "Send");
  assert.equal(good.result, "pass", JSON.stringify(good)); assert.ok(good.assertions?.every((a) => a.passed));
  const aria = await form("/aria", '[name="email"]', "Join", "form_validation", [{ hint: '[name="email"]', kind: "email", label: "Email" }]);
  assert.equal(aria.result, "pass", JSON.stringify(aria));
  const silent = await form("/silent", '[name="name"]', "Send");
  assert.equal(silent.result, "fail", "staying on the page with no feedback is not a refusal");
  assert.equal(silent.assertions?.find((a) => a.id === "empty_submit_refused")?.passed, false);
  assert.doesNotMatch(silent.assertions!.find((a) => a.id === "empty_submit_refused")!.actual, /Enter your details/, "text that was there before the submit is not an answer");
  const saves = await form("/saves", '[name="email"]', "Subscribe", "form_validation", [{ hint: '[name="email"]', kind: "email", label: "Email" }]);
  assert.equal(saves.result, "fail");
  assert.match(saves.assertions!.find((a) => a.id === "nothing_saved")!.actual, /POST \/api\/subscribe → 200/);
  assert.equal(saves.assertions!.find((a) => a.id === "no_success_message")!.passed, false);
});

test("an invalid email is refused, and a valid one is then accepted by the same field (the positive control)", async () => {
  const r = await form("/email", '[name="email"]', "Go", "email_validation", [{ hint: '[name="email"]', kind: "email", label: "Email" }, { hint: '[name="name"]', kind: "name", label: "Name" }]);
  assert.equal(r.result, "pass", JSON.stringify(r));
  assert.equal(r.assertions!.find((a) => a.id === "valid_email_accepted")?.passed, true);
});

test("a link's destination: a 'not found' page that answers 200 fails; a real page passes", async () => {
  const soft = await run({ page: "/", type: "link_works", target: { href: `${origin}/soft404` } });
  assert.equal(soft.result, "fail"); assert.equal(soft.assertions!.find((a) => a.id === "status_ok")!.passed, true);
  assert.equal(soft.assertions!.find((a) => a.id === "not_soft_404")!.passed, false);
  const real = await run({ page: "/", type: "link_works", target: { href: `${origin}/real` } });
  assert.equal(real.result, "pass", JSON.stringify(real));
  const missing = await run({ page: "/", type: "link_works", target: { href: `${origin}/gone` } });
  assert.equal(missing.result, "fail"); assert.match(missing.assertions!.find((a) => a.id === "status_ok")!.actual, /404/);
});
