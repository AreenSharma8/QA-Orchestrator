import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { crossAccountWrite, writableField } from "@qa/runner/cross-account-writes.ts";

/**
 * Cross-account writes (gap 2). The test site: /profile?id=2 shows account B's e-mail and bio, with an edit form.
 * Bug: the edit form saves for anyone (account A can change B). After /fix, the edit checks the session and refuses A.
 */
let browser: Browser, server: http.Server, origin = "";
const A = { email: "a@qa.test", password: "pw-a-test" }, B = { email: "b@qa.test", password: "pw-b-test" };
let bio = "Hello from B";
let fixed = false;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = ""; if (req.method === "POST") for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const cookie = req.headers.cookie ?? "";
    const who = /session=b/.test(cookie) ? "b" : /session=a/.test(cookie) ? "a" : "";
    const html = (b: string, status = 200, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(`<!doctype html><html><body>${b}</body></html>`); };
    const login = `<form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button>Sign in</button></form>`;
    if (u.pathname === "/fix") { fixed = true; return html("fixed"); }
    if (req.method === "POST" && u.pathname === "/login") {
      const ok = (f.get("email") === A.email && f.get("password") === A.password && (res.setHeader("set-cookie", "session=a; Path=/"), true)) || (f.get("email") === B.email && f.get("password") === B.password && (res.setHeader("set-cookie", "session=b; Path=/"), true));
      if (ok) { res.writeHead(302, { location: "/account" }); return res.end(); }
      return html(login);
    }
    if (u.pathname === "/login") return html(login);
    if (u.pathname === "/account") return who ? html(`<p>Signed in as ${who === "a" ? A.email : B.email}</p>`) : html("", 302, { location: "/login" });
    if (u.pathname === "/profile") {
      return html(`<h1>Profile</h1><p>${B.email}</p><p>Bio: ${bio}</p><form method="post" action="/profile-edit?id=2"><input name="bio" value="${bio}"><button type="submit">Save</button></form>`);
    }
    if (req.method === "POST" && u.pathname === "/profile-edit") {
      if (fixed && who !== "b") { res.writeHead(403); return res.end("forbidden"); }
      bio = f.get("bio") ?? bio;
      res.writeHead(302, { location: "/profile?id=2" }); return res.end();
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const scope = () => ({ origin, allowedHosts: [] as string[], mode: "active" as const, authorizationId: "auth-writes-1", expiresAt: new Date(Date.now() + 864e5).toISOString() });
const urls = () => [origin + "/account", origin + "/profile?id=2"];

test("only free-text details are writable; e-mail, password, role and payment fields never are", () => {
  assert.equal(writableField({ name: "bio", type: "text", tag: "input", hint: "bio" }), true);
  assert.equal(writableField({ name: "display_name", type: "text", tag: "input", hint: "display name" }), true);
  assert.equal(writableField({ name: "email", type: "text", tag: "input", hint: "email" }), false);
  assert.equal(writableField({ name: "password", type: "text", tag: "input", hint: "password" }), false);
  assert.equal(writableField({ name: "role", type: "text", tag: "input", hint: "name role" }), false);
  assert.equal(writableField({ name: "card_name", type: "text", tag: "input", hint: "card name" }), false);
});

test("without the owner's approval nothing is written", async () => {
  const r = await crossAccountWrite(browser, origin, urls(), A, B, undefined);
  assert.equal(r.ran, false);
});

test("account A changes B's bio; B sees the change; A puts it back", async () => {
  const r = await crossAccountWrite(browser, origin, urls(), A, B, scope());
  assert.equal(r.ran, true, r.note);
  assert.equal(r.changed, true, r.note);
  assert.equal(r.restored, true, r.note);
  assert.equal(r.problems.length, 1);
  assert.equal(bio, "Hello from B", "the original value is back");
});

test("once the site checks the session, A's change is refused and B's details stay as they were", async () => {
  await fetch(origin + "/fix");
  const r = await crossAccountWrite(browser, origin, urls(), A, B, scope());
  assert.equal(r.changed, false, r.note);
  assert.equal(r.problems.length, 0);
});
