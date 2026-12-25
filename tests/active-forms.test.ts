import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { activeFormChecks, formIsSafe, judgeFormAnswers } from "@qa/runner/active-forms.ts";

/**
 * Active forms (gap 1, POST forms). The test site has: a guest book that stores and shows text unescaped (stored XSS),
 * a lookup form that answers a database error to a quote, a form that escapes, and a checkout form that must never be
 * submitted. The server counts the POSTs to the checkout, to prove it was left alone.
 */
let browser: Browser, server: http.Server, origin = "";
const guest: string[] = [];
let bio = "Bio start";
const notes: string[] = [];
const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
let checkoutPosts = 0;
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = ""; if (req.method === "POST") for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const send = (html: string) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(page(html)); };
    if (u.pathname === "/guestbook") {
      if (req.method === "POST") guest.push(f.get("message") ?? "");
      return send(`<h1>Guest book</h1>${guest.map((g) => `<p>${g}</p>`).join("")}<form method="post" action="/guestbook"><input name="message"><button type="submit">Post</button></form>`); // bug: stored unescaped
    }
    if (u.pathname === "/lookup") {
      if (req.method === "POST") return (f.get("code") ?? "").includes("'") ? send("<p>You have an error in your SQL syntax near '''</p>") : send("<p>Found 3 orders</p>"); // bug
      return send(`<h1>Lookup</h1><form method="post" action="/lookup"><input name="code"><button type="submit">Find</button></form>`);
    }
    if (u.pathname === "/safe-form") {
      const v = (f.get("q") ?? "").replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
      return send(`<h1>Search</h1>${req.method === "POST" ? `<p>Results for ${v}</p>` : ""}<form method="post" action="/safe-form"><input name="q"><button type="submit">Search</button></form>`);
    }
    // A list with a Delete control per item: the run must remove the records it adds.
    if (u.pathname === "/notes") {
      if (req.method === "POST") notes.push(f.get("text") ?? "");
      return send(`<ul>${notes.map((n) => `<li>${n}<form method="post" action="/notes/delete"><input type="hidden" name="text" value="${esc(n)}"><button>Delete</button></form></li>`).join("")}</ul><form method="post" action="/notes"><input name="text"><button>Add</button></form>`);
    }
    if (u.pathname === "/notes/delete") { if (req.method === "POST") { const i = notes.indexOf(f.get("text") ?? ""); if (i >= 0) notes.splice(i, 1); } res.writeHead(302, { location: "/notes" }); return res.end(); }
    // An edit form: the saved value is shown back unescaped (XSS) and is put back by the cleanup.
    if (u.pathname === "/bio") {
      if (req.method === "POST") { bio = f.get("bio") ?? bio; return send(`<p>Saved: ${bio}</p><form method="post" action="/bio"><textarea name="bio">${bio}</textarea><button type="submit">Save</button></form>`); }
      return send(`<h1>Bio</h1><form method="post" action="/bio"><textarea name="bio">${bio}</textarea><button type="submit">Save</button></form>`);
    }
    if (u.pathname === "/checkout") {
      if (req.method === "POST") checkoutPosts++;
      return send(`<h1>Checkout</h1><form method="post" action="/checkout"><input name="card" autocomplete="cc-number"><input name="name"><button type="submit">Pay now</button></form>`);
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const scope = () => ({ origin, allowedHosts: [] as string[], mode: "active" as const, authorizationId: "auth-forms-1", expiresAt: new Date(Date.now() + 864e5).toISOString() });

test("a form is skipped when it takes a password, a card, an upload, or is a checkout or delete", () => {
  assert.equal(formIsSafe({ action: "/login", text: "", fieldNames: ["user"], hasPassword: true, hasFile: false }).safe, false);
  assert.equal(formIsSafe({ action: "/checkout", text: "Pay now", fieldNames: ["name"], hasPassword: false, hasFile: false }).safe, false);
  assert.equal(formIsSafe({ action: "/x", text: "", fieldNames: ["card"], hasPassword: false, hasFile: false }).safe, false);
  assert.equal(formIsSafe({ action: "/guestbook", text: "Post", fieldNames: ["message"], hasPassword: false, hasFile: false }).safe, true);
});

test("the answers are judged: the tag shown as HTML is XSS, a new database error is SQL injection, a baseline error is not", () => {
  const xss = judgeFormAnswers({ page: "/g", marker: "x-qa-1", xssAnswer: "<p><x-qa-1></p>", sqlAnswer: "", baseline: "" });
  assert.equal(xss[0]?.cwe, "79");
  const escaped = judgeFormAnswers({ page: "/g", marker: "x-qa-1", xssAnswer: "<p>&lt;x-qa-1&gt;</p>", sqlAnswer: "", baseline: "" });
  assert.equal(escaped.length, 0);
  const sql = judgeFormAnswers({ page: "/l", marker: "x", xssAnswer: "", sqlAnswer: "You have an error in your SQL syntax", baseline: "Found 3" });
  assert.equal(sql[0]?.cwe, "89");
  assert.equal(judgeFormAnswers({ page: "/l", marker: "x", xssAnswer: "", sqlAnswer: "error in your SQL syntax", baseline: "error in your SQL syntax" }).length, 0);
});

test("without the owner's form authorization nothing is submitted", async () => {
  const r = await activeFormChecks(browser, origin, [origin + "/guestbook"], undefined);
  assert.equal(r.ran, false);
  assert.equal(r.submissions, 0);
});

test("cleanup: an edit form gets its original value back; a message form that was empty is reported for removal", async () => {
  const r = await activeFormChecks(browser, origin, [origin + "/bio", origin + "/guestbook"], scope(), { maxForms: 2 });
  assert.equal(r.ran, true, r.note);
  assert.ok(r.findings.some((f) => f.cwe === "79" && f.page === "/bio"), "the edit form's echo is still found");
  const bioRec = r.cleanup.find((c) => c.page === "/bio");
  assert.equal(bioRec?.restored, true, JSON.stringify(r.cleanup));
  assert.equal(bio, "Bio start", "the saved value is back to what it was");
  const gb = r.cleanup.find((c) => c.page === "/guestbook");
  assert.equal(gb?.restored, false, "a message form cannot be undone by resubmitting: it is reported");
  assert.ok(gb && gb.leftOn.includes("/guestbook"));
  assert.match(r.note, /remove them by hand/);
});

test("records: the tagged values a form check writes are removed where a Delete control exists", async () => {
  const before = notes.length;
  const r = await activeFormChecks(browser, origin, [origin + "/notes"], scope(), { maxForms: 1 });
  assert.equal(r.ran, true, r.note);
  assert.equal(notes.length, before, "the notes list is back to what it was: " + JSON.stringify(notes));
  assert.ok(r.removed.some((x) => x.removed && !x.note.startsWith("not shown")), JSON.stringify(r.removed));
});

test("with authorization: stored XSS and the SQL error are found; the escaping form is clean; the checkout is never submitted", async () => {
  const before = checkoutPosts;
  const r = await activeFormChecks(browser, origin, [origin + "/guestbook", origin + "/lookup", origin + "/safe-form", origin + "/checkout"], scope(), { maxForms: 4 });
  assert.equal(r.ran, true, r.note);
  const byCwe = r.findings.map((f) => `${f.cwe}:${f.page}`).sort();
  assert.ok(byCwe.includes("79:/guestbook"), byCwe.join(" | "));
  assert.ok(byCwe.includes("89:/lookup"), byCwe.join(" | "));
  assert.ok(!r.findings.some((f) => f.page.includes("/safe-form")), "the escaping form is clean");
  assert.equal(checkoutPosts, before, "the checkout form was never submitted");
  assert.ok(r.skipped >= 1);
});
