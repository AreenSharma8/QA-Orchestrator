import { test } from "node:test";
import assert from "node:assert/strict";
import { relatedRequest, rulesRca, serverRequestIds, consoleAround, type ConsoleMsg } from "../src/app/evidence.ts";
import { consoleHtml, networkHtml } from "../src/app/panels.ts";
import type { Defect, NetEntry } from "../src/app/bus.ts";

const at = "2026-11-29T18:21:53.907Z";
const net: NetEntry[] = [
  { id: 1, method: "GET", url: "https://shop.test/", status: 200, type: "document", ms: 300, startedAt: "2026-11-29T18:21:40.000Z" },
  { id: 2, method: "GET", url: "https://api.shop.test/api/product/list", status: 200, type: "fetch", ms: 12156, startedAt: "2026-11-29T18:21:41.000Z", initiator: "https://shop.test/assets/index-DVVFEclm.js:40",
    responseBody: '{"success":false,"message":"Operation `products.find()` buffering timed out after 10000ms"}', responseHeaders: { "x-vercel-id": "bom1::iad1::xyz", "set-cookie": "[redacted]", "content-type": "application/json" } },
];
const ui: Defect = { id: "D1", kind: "ui_error", title: 'Error shown on /login: "Operation `products.find()` buffering timed out after 10000ms"', detail: "Operation `products.find()` buffering timed out after 10000ms", url: "https://shop.test/login", at };

test("an on-page error is linked to the API response that carried its message; request IDs for the server log", () => {
  assert.equal(relatedRequest(ui, net)?.id, 2);
  assert.deepEqual(serverRequestIds(net[1]), ["x-vercel-id: bom1::iad1::xyz"]);
  assert.deepEqual(serverRequestIds(net[0]), []);
});

test("rules-based root cause: database timeout, failure reported with HTTP 200, caller file, verify test", () => {
  const r = rulesRca(ui, net[1], []);
  assert.equal(r.confidence, "Medium"); assert.equal(r.by, "rules");
  assert.match(r.cause, /could not reach its database/); assert.match(r.cause, /HTTP 200/);
  assert.match(r.sourceFile, /index-DVVFEclm\.js:40/);
  assert.match(r.fix, /IP access list/); assert.match(r.verifyTest, /GET \/api\/product\/list returns a 2xx status within 3 s/);
  const nullRead = rulesRca({ ...ui, kind: "page_error", detail: "TypeError: Cannot read properties of undefined (reading 'map')\n    at render (https://shop.test/assets/index-DVVFEclm.js:12:345)" }, undefined, []);
  assert.match(nullRead.cause, /missing \(undefined\/null\)/); assert.match(nullRead.sourceFile, /index-DVVFEclm\.js:12:345/);
});

test("console lines are limited to 30 s around the defect; panel views highlight the failing request and say how they were made", () => {
  const msgs: ConsoleMsg[] = [{ type: "error", text: "near", at: "2026-11-29T18:21:50.000Z" }, { type: "error", text: "far", at: "2026-11-29T17:00:00.000Z" }, { type: "log", text: "info", at }];
  assert.deepEqual(consoleAround(ui, msgs).map((m) => m.text), ["near"]);
  const c = consoleHtml(ui, msgs);
  assert.match(c, /near/); assert.ok(!c.includes(">far<")); assert.match(c, /not a screenshot of a DevTools window/);
  const n = networkHtml(ui, net)!;
  assert.match(n, /outline:3px solid #EF4444/); assert.match(n, /buffering timed out/); assert.match(n, /x-vercel-id/); assert.match(n, /12\.16 s/);
  assert.ok(!n.includes("set-cookie: [redacted]") || n.includes("[redacted]"), "secrets stay redacted");
  assert.match(consoleHtml(ui, []), /No console errors or warnings were logged within 30 seconds/);
});
