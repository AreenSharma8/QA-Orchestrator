import { test } from "node:test";
import assert from "node:assert/strict";
import { exposureChecks } from "@qa/runner/websec.ts";
import { inputReflection, probeTargets } from "@qa/runner/input-security.ts";

/** Exposed files (passive, by content signature) and input reflection (active, only with a written authorization). */
const site = (files: Record<string, string>, html = "<html><body>Home</body></html>") => (async (u: string) => {
  const p = new URL(u).pathname;
  if (p in files) return new Response(files[p], { status: 200 });
  return new Response(html, { status: 200, headers: { "content-type": "text/html" } }); // answers every path with the home page
}) as unknown as typeof fetch;

test("exposed files: a home page answering every path is not a finding; a real .git and .env are, without their content", async () => {
  const none = await exposureChecks("https://shop.test/", site({ "/.well-known/security.txt": "Contact: mailto:sec@shop.test\nExpires: 2027-01-01T00:00:00Z" }));
  assert.deepEqual(none, [], "a 200 with the home page is not the file");
  const leak = (await exposureChecks("https://shop.test/", site({ "/.git/HEAD": "ref: refs/heads/main\n", "/.env": "DB_PASSWORD=hunter2\nAPI_KEY=abc\n" })))!;
  assert.deepEqual(leak.map((f) => `${f.risk} ${f.where[0]}`).sort(), ["High /.env", "High /.git/HEAD", "Info /.well-known/security.txt"]);
  assert.ok(!JSON.stringify(leak).includes("hunter2"), "the file's content is never stored");
});

test("input reflection: never without an authorization; with one, an unescaped marker is found and an escaped one is not", async () => {
  const hrefs = ["https://shop.test/search?q=mug&page=2", "https://shop.test/search?q=cup", "https://other.test/x?y=1"];
  assert.deepEqual(probeTargets("https://shop.test", hrefs).map((t) => `${t.url.pathname}?${t.param}`), ["/search?q", "/search?page"]);
  let calls = 0;
  const echo = (async (u: string) => { calls++; const q = new URL(u).searchParams; const v = q.get("q") ?? ""; const safe = (q.get("page") ?? "").replace(/</g, "&lt;");
    return new Response(`<html><body>Results for ${v} ${safe}</body></html>`, { headers: { "content-type": "text/html" } }); }) as unknown as typeof fetch;
  const off = await inputReflection("https://shop.test", hrefs, undefined, { fetchImpl: echo });
  assert.equal(off.ran, false); assert.match(off.note, /written authorization/); assert.equal(calls, 0);
  const now = Date.parse("2026-12-12T10:00:00Z");
  const expired = await inputReflection("https://shop.test", hrefs, { origin: "https://shop.test", allowedHosts: [], mode: "active", authorizationId: "A-1", expiresAt: "2026-12-01T00:00:00Z" }, { fetchImpl: echo, now });
  assert.equal(expired.ran, false); assert.equal(calls, 0);
  const r = await inputReflection("https://shop.test", hrefs, { origin: "https://shop.test", allowedHosts: [], mode: "active", authorizationId: "A-1", expiresAt: "2027-01-01T00:00:00Z" }, { fetchImpl: echo, now });
  assert.equal(r.ran, true); assert.equal(calls, 6, "for each of the 2 parameters: the marker, then a normal and a quoted value for the SQL check");
  assert.deepEqual(r.findings.map((f) => f.where[0]), ["/search?q="], "q is echoed raw; page is escaped");
  assert.equal(r.findings[0].cwe, "79");
});
