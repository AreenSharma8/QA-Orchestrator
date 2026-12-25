import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { concurrentEdit, judgeConcurrent, judgeLostUpdate } from "@qa/runner/concurrent.ts";

/**
 * Gap 10: multi-user conflicts. Fixture: /settings has a bio form for the signed-in account. Saving is silent
 * last-write-wins with no conflict warning (the lost-update bug). Concurrent saves store one value cleanly (no crash).
 */
let browser: Browser, server: http.Server, origin = "";
const A = { email: "a@qa.test", password: "pw-a" };
let bio = "Original bio";
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = ""; if (req.method === "POST") for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const signed = /session=a/.test(req.headers.cookie ?? "");
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const html = (b: string, status = 200, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(`<!doctype html><html lang="en"><body>${b}</body></html>`); };
    const login = `<form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button>Sign in</button></form>`;
    if (req.method === "POST" && u.pathname === "/login") {
      if (f.get("email") === A.email && f.get("password") === A.password) { res.writeHead(302, { location: "/settings", "set-cookie": "session=a; Path=/" }); return res.end(); }
      return html(login);
    }
    if (u.pathname === "/login") return html(login);
    if (u.pathname === "/settings") {
      if (!signed) return html("", 302, { location: "/login" });
      if (req.method === "POST") { bio = f.get("bio") ?? bio; return html(`<p>Saved.</p><form method="post" action="/settings"><input name="bio" value="${esc(bio)}"><button>Save</button></form>`); } // silent last-write-wins, no conflict check
      return html(`<h1>Settings</h1><form method="post" action="/settings"><input name="bio" value="${esc(bio)}"><button>Save</button></form>`);
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const scope = () => ({ origin, allowedHosts: [] as string[], mode: "active" as const, authorizationId: "auth-cc-1", expiresAt: new Date(Date.now() + 864e5).toISOString() });

test("judgeLostUpdate: a silent stale-save win is reported; a conflict warning clears it", () => {
  assert.ok(judgeLostUpdate({ page: "/s", field: "bio", finalValue: "x-A1", m1: "x-A1", m2: "x-B2", conflictShown: false }));
  assert.equal(judgeLostUpdate({ page: "/s", field: "bio", finalValue: "x-A1 (this record changed, reload)", m1: "x-A1", m2: "x-B2", conflictShown: true }), undefined);
  assert.equal(judgeLostUpdate({ page: "/s", field: "bio", finalValue: "x-B2", m1: "x-A1", m2: "x-B2", conflictShown: false }), undefined, "if the later save won, no lost update");
});

test("judgeConcurrent: a 500 or a value that is neither save is reported; one clean winner is fine", () => {
  assert.equal(judgeConcurrent({ page: "/s", field: "bio", status1: 500, status2: 200, finalValue: "m3", m3: "m3", m4: "m4" })?.kind, "concurrent_error");
  assert.equal(judgeConcurrent({ page: "/s", field: "bio", status1: 200, status2: 200, finalValue: "garbage", m3: "m3", m4: "m4" })?.kind, "concurrent_corruption");
  assert.equal(judgeConcurrent({ page: "/s", field: "bio", status1: 200, status2: 200, finalValue: "m4", m3: "m3", m4: "m4" }), undefined);
});

test("live: the lost update on the settings bio is caught, the concurrent save is clean, and the bio is restored", async () => {
  const r = await concurrentEdit(browser, origin, [origin + "/settings"], A, scope());
  assert.equal(r.ran, true, r.note);
  assert.ok(r.problems.some((p) => p.kind === "lost_update"), JSON.stringify(r.problems));
  assert.ok(!r.problems.some((p) => p.kind === "concurrent_error" || p.kind === "concurrent_corruption"), "no crash or corruption: " + JSON.stringify(r.problems));
  assert.equal(r.restored, true, "the original bio is restored");
  assert.equal(bio, "Original bio");
});

test("without the form authorization nothing is written", async () => {
  const r = await concurrentEdit(browser, origin, [origin + "/settings"], A, undefined);
  assert.equal(r.ran, false);
});
