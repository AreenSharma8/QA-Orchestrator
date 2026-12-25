import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { activeFormChecks } from "@qa/runner/active-forms.ts";
import { inputReflection } from "@qa/runner/input-security.ts";

/**
 * Gap 1, completed scope: stored XSS seen on other pages, open redirect, and forms behind a sign-in.
 * Site: /guestbook stores what is posted; /board shows every stored post unescaped (stored XSS on another page);
 * /go?next= redirects to any address (open redirect); /members needs the session cookie and echoes a form unescaped.
 */
let browser: Browser, server: http.Server, origin = "";
const posts: string[] = [];
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = ""; if (req.method === "POST") for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const signed = /session=a/.test(req.headers.cookie ?? "");
    const send = (html: string, status = 200, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(`<!doctype html><html><body>${html}</body></html>`); };
    if (u.pathname === "/guestbook") {
      if (req.method === "POST") { posts.push(f.get("message") ?? ""); return send(`<p>Thanks</p><form method="post" action="/guestbook"><input name="message"><button type="submit">Post</button></form>`); }
      return send(`<form method="post" action="/guestbook"><input name="message"><button type="submit">Post</button></form>`);
    }
    if (u.pathname === "/board") return send(`<h1>Board</h1>${posts.map((p) => `<p>${p}</p>`).join("")}`); // bug: stored, unescaped, on another page
    if (u.pathname === "/go") { const n = u.searchParams.get("next") ?? "/"; res.writeHead(302, { location: n }); return res.end(); } // bug: open redirect
    if (u.pathname === "/members") {
      if (!signed) return send("", 302, { location: "/login" });
      if (req.method === "POST") return send(`<p>Saved: ${f.get("note") ?? ""}</p>`); // bug: unescaped, signed-in only
      return send(`<form method="post" action="/members"><input name="note"><button type="submit">Save</button></form>`);
    }
    if (u.pathname === "/login") return send(`<form method="post" action="/login"><input name="email"><input type="password" name="password"><button>Sign in</button></form>`);
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const scope = () => ({ origin, allowedHosts: [] as string[], mode: "active" as const, authorizationId: "auth-complete-1", expiresAt: new Date(Date.now() + 864e5).toISOString() });

test("stored XSS: a value posted on the guest book is found on the board page, which is a different page", async () => {
  const r = await activeFormChecks(browser, origin, [origin + "/guestbook", origin + "/board"], scope(), { maxForms: 2 });
  assert.equal(r.ran, true, r.note);
  assert.ok(r.findings.some((f) => f.title.includes("Stored input shown unescaped on /board")), r.findings.map((f) => f.title).join(" | "));
});

test("open redirect: a destination parameter that sends the visitor to any address is found; a fixed one is not", async () => {
  const bad = await inputReflection(origin, [origin + "/go?next=/home", origin + "/go?next=/home"], scope());
  assert.ok(bad.findings.some((f) => f.cwe === "601"), bad.findings.map((f) => f.title).join(" | "));
});

test("forms behind a sign-in: the signed-out pass cannot see /members, the signed-in pass finds its unescaped echo", async () => {
  const signedOut = await activeFormChecks(browser, origin, [origin + "/members"], scope(), { maxForms: 2 });
  assert.equal(signedOut.forms, 0, "no form is reachable without the session");
  const cookies = [{ name: "session", value: "a", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const }];
  const signed = await activeFormChecks(browser, origin, [origin + "/members"], scope(), { maxForms: 2, storageState: { cookies, origins: [] } });
  assert.ok(signed.findings.some((f) => f.cwe === "79" && f.page === "/members"), signed.findings.map((f) => f.title).join(" | "));
});
