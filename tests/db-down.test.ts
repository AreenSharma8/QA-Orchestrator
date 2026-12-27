import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { DB_DOWN_MESSAGE, errorHandler, isDbDown } from "../apps/api/src/http.ts";
import { waitForDatabase } from "../apps/api/src/server.ts";

/** A database that is down is reported as such (503 with what to start), and the API waits for it at startup. */
test("database connection failures are told apart from query errors", () => {
  assert.equal(isDbDown(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:15432"), { code: "ECONNREFUSED" })), true);
  assert.equal(isDbDown(new Error("Connection terminated unexpectedly")), true);
  assert.equal(isDbDown({ errors: [{ code: "ECONNREFUSED" }] }), true, "an AggregateError of refused connections");
  assert.equal(isDbDown(Object.assign(new Error('relation "x" does not exist'), { code: "42P01" })), false);
});

test("the API answers 503 with what to start, not a generic error", async () => {
  process.env.DATABASE_URL ??= "postgres://u:p@127.0.0.1:15432/qa";
  const app = Fastify(); app.setErrorHandler(errorHandler);
  app.get("/x", async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:15432"), { code: "ECONNREFUSED" }); });
  const r = await app.inject({ url: "/x" });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.json(), { error: DB_DOWN_MESSAGE(), code: "db_unavailable" });
  assert.match(r.json().error, /not reachable.*Docker Desktop/);
  await app.close();
});

test("startup waits for the database, then gives up with the reason", async () => {
  const logs: string[] = [];
  const t0 = Date.now();
  await assert.rejects(waitForDatabase("postgres://u:p@127.0.0.1:1/none", { maxMs: 1500, everyMs: 200, log: (m) => logs.push(m) }), /127\.0\.0\.1:1 did not answer/);
  assert.ok(Date.now() - t0 >= 1400, "it retried until the limit");
  assert.match(logs[0], /waiting for the database at 127\.0\.0\.1:1.*Docker Desktop/);
});
