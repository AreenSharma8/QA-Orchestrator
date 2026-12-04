import { test } from "node:test";
import assert from "node:assert/strict";
import { relatedRequest, rulesRca, serverRequestIds, consoleAround, pageName, plainTitle, type ConsoleMsg } from "../src/app/evidence.ts";
import { trafficChecks } from "../src/app/websec.ts";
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

test("plain defect titles: page name and what goes wrong, no error codes", () => {
  assert.equal(pageName("https://shop.test/"), "Home page"); assert.equal(pageName("https://shop.test/login"), "Login page");
  assert.equal(pageName("https://shop.test/place-order"), "Checkout page"); assert.equal(pageName("https://shop.test/collection"), "Collection page");
  const login: Defect = { id: "D2", kind: "check_failed", title: 'Login with the test account failed: "Invalid credentials"', detail: "", url: "https://shop.test/login", at };
  assert.equal(plainTitle(login), 'Login page: login does not work — the site shows "Invalid credentials"');
  const signup: Defect = { id: "D3", kind: "check_failed", title: 'Sign-up did not succeed: "Email already used"', detail: "", url: "https://shop.test/login", at };
  assert.equal(plainTitle(signup), 'Sign-up: the account cannot be created — the site shows "Email already used"');
  assert.match(plainTitle(ui), /^Login page: an error message is shown to users \("Operation/);
  assert.equal(plainTitle({ ...ui, kind: "http_5xx", title: "HTTP 503 on /api/product/list" }, { ...net[1], status: 503 }), "Login page: server error (HTTP 503) when loading /api/product/list");
});

test("security traffic checks: internal errors, HTTP 200 failures, secrets in URLs, token in localStorage", () => {
  const f = trafficChecks("https://shop.test/", [...net, { id: 3, method: "GET", url: "https://api.shop.test/api/reset?token=abc", status: 200, type: "fetch", ms: 20, startedAt: at }], { tokenKeys: ["token"] });
  const titles = f.map((x) => `${x.risk}: ${x.title}`);
  assert.ok(titles.includes("Medium: Internal error details exposed to users (database / stack messages)"), titles.join("\n"));
  assert.ok(titles.includes("Low: API reports failures with HTTP 200"));
  assert.ok(titles.includes("High: Secrets sent in the URL"));
  assert.ok(titles.includes("Low: Session token stored in localStorage"));
  assert.equal(trafficChecks("https://shop.test/", [net[0]], { tokenKeys: [] }).length, 0, "nothing on clean traffic");
});

test("form values typed in the chat: by order (commas, semicolons, new lines), as Label: value, or skip", async () => {
  const { parseInputAnswer } = await import("../src/app/intake.ts");
  const f = [{ key: "f1", label: "First name" }, { key: "f2", label: "Address" }, { key: "f3", label: "Phone" }];
  assert.deepEqual(parseInputAnswer("Areen, Pune, 98765", f), { f1: "Areen", f2: "Pune", f3: "98765" });
  assert.deepEqual(parseInputAnswer("Areen; 12 MG Road, Pune; 98765", f), { f1: "Areen", f2: "12 MG Road, Pune", f3: "98765" });
  assert.deepEqual(parseInputAnswer("Areen\n12 MG Road, Pune\n98765", f), { f1: "Areen", f2: "12 MG Road, Pune", f3: "98765" });
  assert.deepEqual(parseInputAnswer("phone: 98765, first name: Areen", f), { f3: "98765", f1: "Areen" });
  assert.deepEqual(parseInputAnswer("Areen, , 98765", f), { f1: "Areen", f3: "98765" }, "an empty value leaves that field empty");
  assert.deepEqual(parseInputAnswer("Areen", f), { f1: "Areen" });
  assert.equal(parseInputAnswer("skip", f), null);
  assert.deepEqual(parseInputAnswer("first name Areen, address 12 MG Road Pune, phone 98765", f), { f1: "Areen", f2: "12 MG Road Pune", f3: "98765" }, "label then value, no colon");
  assert.deepEqual(parseInputAnswer("phone is 98765", f), { f3: "98765" });
  assert.deepEqual(parseInputAnswer("First name Areen", [{ key: "a", label: "First name" }, { key: "b", label: "Last name" }]), { a: "Areen" }, "the label is not typed into the field");
});

test("chat commands: rerun / start / run it again are runs; questions about runs are not; 'place the order' asks for a COD order", async () => {
  const { rerunIntent, wantsOrder } = await import("../src/app/intake.ts");
  for (const t of ["rerun", "rerun the test", "Rerun the order placement workflow", "so rerun the order placement workflow", "please run it again", "run the test again", "start", "start the test", "test again", "restart"]) assert.equal(rerunIntent(t), true, t);
  for (const t of ["why did the run fail?", "what does rerun do", "check my orders", "the start page is slow", "I started it"]) assert.equal(rerunIntent(t), false, t);
  for (const t of ["rerun and place the order", "click the Place Order button", "rerun the order placement workflow", "pay with cash on delivery", "use COD"]) assert.equal(wantsOrder(t), true, t);
  for (const t of ["rerun", "check my orders", "open the order history"]) assert.equal(wantsOrder(t), false, t);
});
