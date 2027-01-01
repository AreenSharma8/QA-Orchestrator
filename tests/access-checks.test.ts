import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { candidatePaths, checkBetweenAccounts, checkRegularAccount, checkSignedOut, judgeOtherAccount, judgeSignedOut } from "@qa/runner/access-checks.ts";

/**
 * Access control: account pages must not open for a signed-out visitor, and one account must not see another's details.
 * The test site has: a sign-in form; /account (correct, needs a session); /settings (correct, redirects to sign-in);
 * /admin (a bug: open to everyone); /profile?id=2 (a bug: shows account B's address to anyone).
 */
let browser: Browser, server: http.Server, origin = "";
const revoked = new Set<string>();
const A = { email: "a@qa.test", password: "pw-a-test" };
const B = { email: "b@qa.test", password: "pw-b-test" };

before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const cookie = req.headers.cookie ?? "", signedIn = /session=a/.test(cookie) && !revoked.has("a");
    const html = (b: string, status = 200, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html", ...headers }); res.end(`<!doctype html><html><body>${b}</body></html>`); };
    const login = `<h1>Sign in</h1><form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button type="submit">Sign in</button></form>`;
    if (req.method === "POST" && u.pathname === "/login") {
      let body = ""; for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      if (f.get("email") === A.email && f.get("password") === A.password) { revoked.delete("a"); res.writeHead(302, { location: "/account", "set-cookie": "session=a; Path=/" }); res.end(); } else html(login);
      return;
    }
    switch (u.pathname) {
      // Log-out ends the server-side session: the old cookie is refused from now on.
      case "/logout": revoked.add("a"); res.writeHead(302, { location: "/", "set-cookie": "session=; Path=/; Max-Age=0" }); res.end(); return;
      case "/login": return html(login);
      case "/account": return signedIn ? html(`<h1>My account</h1><p>Signed in as ${A.email}</p>`) : html("", 302, { location: "/login" });
      case "/settings": return signedIn ? html("<h1>Settings</h1>") : html("", 302, { location: "/login" });
      // Administrator area: refuses visitors, but serves any signed-in account (bug: no admin check).
      case "/manage": return signedIn ? html("<h1>Manage users</h1><p>all accounts</p>") : html("", 302, { location: "/login" });
      case "/admin": return html("<h1>Admin</h1><table><tr><td>all users</td></tr></table>"); // bug: no check
      case "/profile": return html(`<h1>Profile</h1><p>${u.searchParams.get("id") === "2" ? B.email : A.email}</p>`); // bug: shows B to anyone
      case "/": return html(`<a href="/account">Account</a><a href="/settings">Settings</a><a href="/admin">Admin</a><a href="/profile?id=2">Profile</a><a href="/logout">Log out</a><a href="/account-policy">Policy</a>`);
      default: res.writeHead(404); res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const links = () => ["/", "/account", "/settings", "/admin", "/manage", "/profile?id=2", "/logout", "/account-policy", "/login"].map((p) => new URL(p, origin).toString());

test("candidate pages are the account-type paths, without logout, sign-in or lookalikes", () => {
  const c = candidatePaths(origin, links());
  assert.deepEqual(c.sort(), ["/account", "/admin", "/profile?id=2", "/settings"].sort());
  assert.ok(!candidatePaths(origin, ["https://elsewhere.test/account"]).length, "other sites are never requested");
});

test("links are read from the pages: a link on the home page is found even if no page under it was visited", async () => {
  const { linksOf } = await import("@qa/runner/access-checks.ts");
  const hrefs = await linksOf(browser, [origin + "/"]);
  assert.ok(hrefs.includes(origin + "/profile?id=2"), hrefs.join(", "));
  assert.ok(hrefs.includes(origin + "/admin"));
});

test("judge: a sign-in redirect or form is fine; content served to a stranger is a problem", () => {
  assert.equal(judgeSignedOut({ path: "/account", status: 200, finalPath: "/login", body: "<h1>Sign in</h1>" }), undefined);
  assert.equal(judgeSignedOut({ path: "/account", status: 200, finalPath: "/account", body: `<input type="password">` }), undefined);
  assert.equal(judgeSignedOut({ path: "/account", status: 404, finalPath: "/account", body: "" }), undefined);
  assert.equal(judgeSignedOut({ path: "/admin", status: 200, finalPath: "/admin", body: "<h1>Admin</h1>" })?.severity, "high");
});

test("judge: another account's address in the page is a problem", () => {
  assert.ok(judgeOtherAccount({ path: "/profile", body: `<p>${B.email}</p>`, otherEmail: B.email }));
  assert.equal(judgeOtherAccount({ path: "/account", body: `<p>${A.email}</p>`, otherEmail: B.email }), undefined);
});

test("signed out: the open account pages are reported, the protected ones are not", async () => {
  const r = await checkSignedOut(browser, origin, links());
  const open = r.problems.map((p) => p.path).sort();
  assert.deepEqual(open, ["/admin", "/profile?id=2"]);
  assert.ok(!r.problems.some((p) => p.path === "/settings" || p.path === "/account"));
});

test("between accounts: account A's session sees B's address on /profile, and not on its own page", async () => {
  const r = await checkBetweenAccounts(browser, origin, links(), A, B);
  assert.equal(r.ran, true);
  assert.deepEqual(r.problems.map((p) => p.path), ["/profile?id=2"]);
});

test("log-out: the site's own log-out ends the session, so the old cookies are refused", async () => {
  const { checkLogout, judgeAfterLogout } = await import("@qa/runner/access-checks.ts");
  const r = await checkLogout(browser, origin, A, [...links(), origin + "/logout"]);
  assert.equal(r.ran, true, r.note);
  assert.equal(r.problems.length, 0, JSON.stringify(r.problems));
  assert.ok(judgeAfterLogout({ path: "/account", status: 200, finalPath: "/account", body: "<h1>My account</h1>" }), "a page served with the old session is reported");
  assert.equal(judgeAfterLogout({ path: "/account", status: 200, finalPath: "/login", body: "" }), undefined);
});

test("regular account: an administrator page served to it is reported; the pages open to visitors are left to the signed-out check", async () => {
  const { checkRegularAccount, ADMIN_PAGE } = await import("@qa/runner/access-checks.ts");
  assert.ok(ADMIN_PAGE.test("/manage") && ADMIN_PAGE.test("/admin/users") && !ADMIN_PAGE.test("/administrators-guide"));
  const r = await checkRegularAccount(browser, origin, A, links());
  assert.equal(r.ran, true, r.note);
  assert.deepEqual(r.problems.map((p) => p.path), ["/manage"], JSON.stringify(r.problems.map((p) => p.path)));
  assert.equal(r.paths.includes("/admin"), false, "the /admin page is open to visitors already: not judged here");
});

test("log-out: without a log-out link the check says it did not run", async () => {
  const { checkLogout } = await import("@qa/runner/access-checks.ts");
  const r = await checkLogout(browser, origin, A, links().filter((u) => !u.includes("logout")));
  assert.equal(r.ran, false);
});

test("between accounts: a wrong sign-in means the check says it did not run, and it never reports a leak", async () => {
  const r = await checkBetweenAccounts(browser, origin, links(), { email: A.email, password: "wrong" }, B);
  assert.equal(r.ran, false);
  assert.equal(r.problems.length, 0);
});

test("a site drawn by JavaScript: judged by what the visitor sees, not by the empty page the server sends to everyone", async () => {
  // Every address answers with the same page; its script decides. /admin is a real bug: it shows its records to anyone.
  const shell = `<!doctype html><title>Shop</title><div id="root"></div><script>
    const root = document.getElementById("root"), p = location.pathname, token = localStorage.token;
    const form = '<h1>Sign in</h1><form><input name=email type=email><input name=password type=password><button>Sign in</button></form>';
    const draw = (h) => { root.innerHTML = h; };
    if (p === "/login") { draw(form); document.querySelector("form").onsubmit = (e) => { e.preventDefault(); localStorage.token = "1"; draw("<h1>Welcome</h1>"); }; }
    else if (p === "/orders") { draw("Loading"); fetch("/api/me").then(() => { if (!token) { history.replaceState({}, "", "/login"); draw(form); } else draw("<h1>Orders</h1>"); }); }
    else if (p === "/profile") { if (!token) location.replace("/login"); else draw("<h1>Profile</h1><p>" + ${JSON.stringify(B.email.split("@"))}.join("@") + "</p>"); }
    else if (p === "/settings") { if (!token) location.replace("/"); else draw("<h1>Settings</h1>"); }
    else if (p === "/billing") draw(token ? "<h1>Billing</h1>" : "<p>Please sign in to see your bills</p>");
    else if (p === "/manage") draw(token ? "<h1>Access denied</h1>" : form);
    else if (p === "/staff") draw(token ? "<h1>Staff list</h1>" : form);
    else if (p === "/admin") setTimeout(() => draw("<h1>Admin</h1><p>all users</p>"), 300);
    else draw("<h1>Shop</h1>");
  </script>`;
  const srv = http.createServer((q, r) => { if (q.url === "/api/me") { setTimeout(() => { r.writeHead(401); r.end("{}"); }, 1500); return; } r.writeHead(200, { "content-type": "text/html" }); r.end(shell); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, urls = ["/orders", "/profile", "/settings", "/billing", "/admin", "/manage", "/staff"].map((p) => at + p);
  try {
    const [out, between, regular] = await Promise.all([checkSignedOut(browser, at, urls), checkBetweenAccounts(browser, at, urls, A, B), checkRegularAccount(browser, at, A, urls)]);
    assert.deepEqual(out.problems.map((p) => p.path), ["/admin"], JSON.stringify(out.problems));
    assert.deepEqual(between.problems.map((p) => p.path), ["/profile"], "another account's details drawn by the page's script are seen too");
    assert.deepEqual(regular.problems.map((p) => p.path), ["/staff"], "'Access denied' is a refusal, not an open page");
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("judge: sent to the home page, or told to sign in, is not an open page", () => {
  const p = { path: "/orders", status: 200, finalPath: "/orders", body: "<h1>Orders</h1>" };
  assert.ok(judgeSignedOut({ ...p, text: "Orders 1234" }));
  assert.ok(judgeSignedOut({ ...p, finalPath: "/account/orders" }), "moved within the account pages: still open");
  assert.equal(judgeSignedOut({ ...p, finalPath: "/" }), undefined);
  assert.equal(judgeSignedOut({ ...p, text: "You must be logged in" }), undefined);
  assert.equal(judgeSignedOut({ ...p, text: " " }), undefined);
});
