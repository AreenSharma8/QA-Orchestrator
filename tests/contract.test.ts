import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkExchange, discoverSpec, evaluate, matchOperation, parseSpec, probeAuth } from "@qa/runner/api/contract.ts";
import { triage } from "@qa/core/triage.ts";
import { buildResults } from "../packages/data/src/results.ts";
import { rawFindings } from "../packages/data/src/registry.ts";

/** API contract testing (spec 3.8): the observed calls against the OpenAPI description. */
const YAML = `
openapi: 3.0.3
info: { title: Shop API, version: "1.2" }
servers: [{ url: "https://shop.test/api" }]
security: [{ bearer: [] }]
paths:
  /items:
    get:
      security: []
      responses:
        "200": { description: ok, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Item" } } } } }
    post:
      responses:
        "201": { description: created, content: { application/json: { schema: { $ref: "#/components/schemas/Item" } } } }
        "400": { description: bad }
  /items/{id}:
    get:
      responses:
        "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Item" } } } }
        "404": { description: missing }
  /items/featured:
    get:
      security: []
      responses: { "200": { description: ok, content: { application/json: { schema: { type: array } } } } }
  /orders:
    delete:
      responses: { "204": { description: gone } }
components:
  schemas:
    Item:
      type: object
      required: [id, name, price]
      properties:
        id: { type: integer }
        name: { type: string }
        price: { type: number }
        note: { type: string, nullable: true }
`;
const spec = parseSpec(YAML);
const json = "application/json; charset=utf-8";

test("the description: YAML, base path from servers, literal paths before templates, security per operation", () => {
  assert.equal(spec.title, "Shop API"); assert.equal(spec.operations.length, 5);
  assert.equal(matchOperation(spec, "GET", "/api/items/featured")?.path, "/api/items/featured", "a literal path wins over /items/{id}");
  assert.equal(matchOperation(spec, "GET", "/api/items/42")?.path, "/api/items/{id}");
  assert.equal(matchOperation(spec, "GET", "/api/items/42")?.secured, true, "the global security applies");
  assert.equal(matchOperation(spec, "GET", "/api/items")?.secured, false, "security: [] makes it public");
  assert.throws(() => parseSpec('{"hello": 1}'), /not an OpenAPI/);
});

test("a documented 201 that returns 500: status FAILED, schema NOT_EVALUATED; a changed field type fails the schema; nullable is allowed", () => {
  const post = matchOperation(spec, "POST", "/api/items")!;
  const a = checkExchange(spec, post, { method: "POST", url: "https://shop.test/api/items", status: 500, contentType: json, body: '{"error":"boom"}' });
  assert.equal(a.find((x) => x.id === "status_documented")!.status, "FAILED");
  assert.equal(a.find((x) => x.id === "schema")!.status, "NOT_EVALUATED");
  const get = matchOperation(spec, "GET", "/api/items/7")!;
  const ok = checkExchange(spec, get, { method: "GET", url: "", status: 200, contentType: json, body: '{"id":7,"name":"Mug","price":4.5,"note":null}' });
  assert.deepEqual(ok.map((x) => x.status), ["PASSED", "PASSED", "PASSED"]);
  const drift = checkExchange(spec, get, { method: "GET", url: "", status: 200, contentType: json, body: '{"id":"7","name":"Mug","price":4.5}' });
  assert.equal(drift.find((x) => x.id === "schema")!.status, "FAILED"); assert.match(drift.find((x) => x.id === "schema")!.actual, /\/id must be integer/);
  const html = checkExchange(spec, get, { method: "GET", url: "", status: 200, contentType: "text/html", body: "<html>" });
  assert.equal(html.find((x) => x.id === "content_type")!.status, "FAILED"); assert.equal(html.find((x) => x.id === "schema")!.status, "NOT_EVALUATED");
});

test("the run's calls: one result per operation, one failing call fails it; not exercised and undocumented listed; secured GET re-requested without credentials", async () => {
  const calls = [
    { method: "GET", url: "https://shop.test/api/items/1", status: 200, contentType: json, body: '{"id":1,"name":"A","price":1}' },
    { method: "GET", url: "https://shop.test/api/items/2", status: 200, contentType: json, body: '{"id":2,"name":"B"}' },
    { method: "GET", url: "https://shop.test/api/items", status: 200, contentType: json, body: "[]" },
    { method: "GET", url: "https://shop.test/api/secret-stats", status: 200, contentType: json, body: "{}" },
    { method: "GET", url: "https://analytics.other.test/collect", status: 200 },
  ];
  const r = evaluate(spec, "https://shop.test/openapi.yaml", calls, "shop.test");
  const byId = r.results.find((x) => x.path === "/api/items/{id}")!;
  assert.equal(byId.calls, 2); assert.equal(byId.assertions.find((a) => a.id === "schema")!.status, "FAILED", "item 2 has no price");
  assert.deepEqual(r.undocumented, ["GET /api/secret-stats"]);
  assert.deepEqual(r.notExercised.map((n) => `${n.operation}:${n.safe}`).sort(), ["DELETE /api/orders:false", "GET /api/items/featured:true", "POST /api/items:false"]);
  // The active check: the secured GET answers 200 with data without credentials → FAILED; only GET, only secured, only this site.
  const asked: string[] = [];
  const fake = (async (u: string, init: RequestInit) => { asked.push(`${init.method} ${u} ${init.credentials}`); return new Response('{"id":1,"name":"A","price":1}', { status: 200 }); }) as unknown as typeof fetch;
  await probeAuth(r, calls, "shop.test", { spec, fetchImpl: fake });
  assert.deepEqual(asked, ["GET https://shop.test/api/items/1 omit"]);
  assert.equal(byId.assertions.find((a) => a.id === "auth_enforced")!.status, "FAILED");
});

test("discovery: the usual published places, the first that parses; a given URL is used as is", async () => {
  const seen: string[] = [];
  const fake = (async (u: string) => { seen.push(new URL(u).pathname); return new URL(u).pathname === "/v3/api-docs" ? new Response(JSON.stringify({ openapi: "3.0.0", info: { title: "T" }, paths: {} })) : new Response("<html>", { status: new URL(u).pathname === "/swagger.json" ? 200 : 404 }); }) as unknown as typeof fetch;
  const d = await discoverSpec("https://shop.test", { fetchImpl: fake });
  assert.equal(d.spec?.title, "T"); assert.equal(d.source, "https://shop.test/v3/api-docs"); assert.ok(seen.includes("/swagger.json"), "an HTML answer is not a description: keep looking");
  const none = await discoverSpec("https://shop.test", { fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch });
  assert.equal(none.spec, undefined); assert.match(none.note, /none was found/);
});

test("accounting and triage: operations are tests; unsafe not-exercised are BLOCKED; failures become API defects", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-ct-")); fs.mkdirSync(path.join(dir, "explore"));
  const r = evaluate(spec, "x", [{ method: "POST", url: "https://shop.test/api/items", status: 500, contentType: json, body: "{}" }], "shop.test");
  fs.writeFileSync(path.join(dir, "contract.json"), JSON.stringify({ ...r, given: false }));
  const res = buildResults(dir, "s", "shop.test", ["api"]).tests.filter((t) => t.ruleId === "contract");
  assert.equal(res.find((t) => t.target === "POST /api/items")!.status, "FAILED");
  assert.equal(res.find((t) => t.target === "POST /api/items")!.assertions.find((a) => a.id === "schema")!.notEvaluated, true);
  assert.equal(res.find((t) => t.target === "DELETE /api/orders")!.status, "BLOCKED");
  assert.equal(res.find((t) => t.target === "GET /api/items")!.status, "SKIPPED");
  const raw = rawFindings(dir, "shop.test").filter((d) => d.origin?.playbook === "api_contract");
  assert.equal(raw.length, 1);
  const t = triage(raw[0], { host: "shop.test" });
  assert.equal(t.category, "http"); assert.equal(t.check, "contract_status_documented"); assert.equal(t.severity, "MEDIUM"); assert.equal(t.route, "*");
  assert.deepEqual(t.request, { method: "POST", host: "shop.test", path: "/api/items" });
  // No description and none given: not applicable, no test.
  fs.writeFileSync(path.join(dir, "contract.json"), JSON.stringify({ ran: false, given: false, note: "none found" }));
  assert.equal(buildResults(dir, "s", "shop.test", ["api"]).tests.filter((x) => x.ruleId === "contract").length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
