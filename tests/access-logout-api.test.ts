import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { apiUrlsFor, checkApiBetweenAccounts, checkLogout, judgeApiAccess } from "@qa/runner/access-checks.ts";

/**
 * Gap 2, completion: a log-out that does NOT end the session, and an API that returns one account's data to another
 * (broken object-level authorization / IDOR). Both are the kinds of real bug the earlier checks could not yet catch.
 *
 * Site: two accounts; the "session" cookie is never revoked on /logout (bug). /api/me returns the caller's record;
 * /api/users/1 (A) and /api/users/2 (B) return a record by id WITHOUT checking who asks (bug). /fixed flips that off.
 */
let browser: Browser, server: http.Server, origin = "";
const A = { email: "alice@qa.test", password: "pw-a" }, B = { email: "bob@qa.test", password: "pw-b" };
const idOf: Record<string, string> = { a: "1", b: "2" };
const rec: Record<string, string> = { "1": JSON.stringify({ id: 1, email: A.email, note: "alice private" }), "2": JSON.stringify({ id: 2, email: B.email, note: "bob private" }) };
let enforce = false;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = ""; if (req.method === "POST") for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const who = /session=a/.test(req.headers.cookie ?? "") ? "a" : /session=b/.test(req.headers.cookie ?? "") ? "b" : "";
    const html = (b: string, status = 200, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html", ...headers }); res.end(`<!doctype html><html><body>${b}</body></html>`); };
    const json = (b: string, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(b); };
    if (u.pathname === "/toggle-fix") { enforce = true; return html("fixed"); }
    const login = `<form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button>Sign in</button></form>`;
    if (req.method === "POST" && u.pathname === "/login") {
      const ok = (f.get("email") === A.email && f.get("password") === A.password && "a") || (f.get("email") === B.email && f.get("password") === B.password && "b");
      if (ok) { res.writeHead(302, { location: "/account", "set-cookie": `session=${ok}; Path=/` }); return res.end(); }
      return html(login);
    }
    switch (u.pathname) {
      case "/login": return html(login);
      // BUG: logout clears nothing. The old cookie keeps working.
      case "/logout": return html("", 302, { location: "/" });
      case "/account": return who ? html(`<h1>Account</h1><p>${who === "a" ? A.email : B.email}</p><a href="/logout">Log out</a>`) : html("", 302, { location: "/login" });
      case "/api/me": return who ? json(rec[idOf[who]!]!) : json("{}", 401);
      case "/api/users/1": case "/api/users/2": {
        const id = u.pathname.endsWith("1") ? "1" : "2";
        if (!who) return json("{}", 401);
        if (enforce && idOf[who] !== id) return json('{"error":"forbidden"}', 403); // fixed: only your own id
        return json(rec[id]!); // BUG when not enforced: any signed-in user reads any record
      }
      default: res.writeHead(404); res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const links = () => ["/", "/account", "/logout", "/login"].map((p) => origin + p);

test("apiUrlsFor keeps the site's own API GETs and drops other hosts and non-GET", () => {
  const calls = [{ url: origin + "/api/users/1", method: "GET" }, { url: origin + "/api/users/1", method: "POST" }, { url: "https://cdn.other.test/api/x", method: "GET" }, { url: origin + "/style.css", method: "GET" }];
  const got = apiUrlsFor(calls, origin);
  assert.deepEqual(got, [origin + "/api/users/1"]);
});

test("judgeApiAccess: B getting A's data is high; a 403 to B is clean", () => {
  const base = { url: origin + "/api/users/1", path: "/api/users/1", statusA: 200, statusAnon: 401, anonHasA: false, hasId: true };
  assert.equal(judgeApiAccess({ ...base, statusB: 200, bHasA: true }, A.email)?.severity, "high");
  assert.equal(judgeApiAccess({ ...base, statusB: 403, bHasA: false }, A.email), undefined);
});

test("broken log-out: the old session still opens the account page, so it is reported", async () => {
  const r = await checkLogout(browser, origin, A, links());
  assert.equal(r.ran, true, r.note);
  assert.ok(r.problems.some((p) => p.kind === "session_after_logout"), r.note + " :: " + JSON.stringify(r.problems));
});

test("API IDOR: account B reads account A's record through the API; once fixed, it is refused", async () => {
  const apiUrls = [origin + "/api/me", origin + "/api/users/1"];
  const bug = await checkApiBetweenAccounts(browser, origin, apiUrls, A, B);
  assert.equal(bug.ran, true, bug.note);
  assert.ok(bug.problems.some((p) => p.path.includes("/api/users/1")), bug.note + " :: " + JSON.stringify(bug.problems));
  await fetch(origin + "/toggle-fix");
  const fixed = await checkApiBetweenAccounts(browser, origin, apiUrls, A, B);
  assert.equal(fixed.problems.length, 0, "a site that checks the id refuses B: no finding " + JSON.stringify(fixed.problems));
});
