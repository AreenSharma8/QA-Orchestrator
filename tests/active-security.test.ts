import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { inputReflection, sqlErrorCheck, SQL_ERROR } from "@qa/runner/input-security.ts";

/**
 * Active input checks (gap 1). Only with a current written authorization for the site; without one nothing is sent.
 * The test site has: /search echoing its query unescaped (a reflected XSS hole), /item that answers a database error
 * when a quote is in its id (SQL injection), and /safe that escapes and never errors.
 */
let origin = "", server: http.Server;
before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const q = u.searchParams.get("q") ?? "", id = u.searchParams.get("id") ?? "";
    const send = (body: string) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(`<!doctype html><html><body>${body}</body></html>`); };
    if (u.pathname === "/search") return send(`<h1>Results for ${q}</h1>`); // bug: unescaped
    if (u.pathname === "/item") return id.includes("'") ? send("<p>You have an error in your SQL syntax near '''</p>") : send(`<p>Item ${id}</p>`); // bug
    if (u.pathname === "/safe") return send(`<h1>Results for ${q.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`)}</h1><p>Item ${id.replace(/\D/g, "")}</p>`);
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const hrefs = () => ["/search?q=shoes", "/item?id=3", "/safe?id=1&q=shoes"].map((p) => origin + p);
const live = (over: Record<string, unknown> = {}) => ({ origin, allowedHosts: [] as string[], mode: "active" as const, authorizationId: "auth-test-1", expiresAt: new Date(Date.now() + 864e5).toISOString(), ...over });

test("SQL error pattern: database errors are recognised, normal pages are not", () => {
  assert.ok(SQL_ERROR.test("You have an error in your SQL syntax near"));
  assert.ok(SQL_ERROR.test("Unclosed quotation mark after the character string"));
  assert.ok(!SQL_ERROR.test("<p>Item 3</p>"));
});

test("without a written authorization nothing is sent and the report says why", async () => {
  const r = await inputReflection(origin, hrefs(), undefined);
  assert.equal(r.ran, false);
  assert.equal(r.findings.length, 0);
  assert.match(r.note, /authorization/i);
});

test("an expired authorization is refused", async () => {
  const r = await inputReflection(origin, hrefs(), live({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
  assert.equal(r.ran, false);
});

test("with a current authorization: reflected XSS and the SQL error are found on the bad pages, not on the safe one", async () => {
  const r = await inputReflection(origin, hrefs(), live());
  assert.equal(r.ran, true, r.note);
  const cwes = r.findings.map((f) => `${f.cwe}:${f.where[0]}`).sort();
  assert.ok(cwes.some((x) => x.startsWith("79:") && x.includes("/search")), cwes.join(" | "));
  assert.ok(cwes.some((x) => x.startsWith("89:") && x.includes("/item")), cwes.join(" | "));
  assert.ok(!r.findings.some((f) => f.where[0]?.includes("/safe")), "the escaping page is clean");
});

test("the SQL check on its own: a quote that causes no error is not a finding", async () => {
  const quiet = await sqlErrorCheck({ url: new URL(origin + "/safe?id=1"), param: "id" });
  assert.equal(quiet, undefined);
  const bad = await sqlErrorCheck({ url: new URL(origin + "/item?id=3"), param: "id" });
  assert.ok(bad && /SQL syntax/.test(bad));
});
