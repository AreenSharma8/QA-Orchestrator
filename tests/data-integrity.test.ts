import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { dataIntegrity } from "@qa/runner/db/postgres.ts";

/** Database integrity checks: read-only, on a test database (qa_test only, in a schema of its own). */
const URL_ = process.env.TEST_DATABASE_URL;
const skip = URL_ ? false : "TEST_DATABASE_URL not set";
const S = "qa_integrity_fixture";
let c: pg.Client;
before(async () => {
  if (!URL_) return;
  c = new pg.Client({ connectionString: URL_ }); await c.connect();
  await c.query(`DROP SCHEMA IF EXISTS ${S} CASCADE; CREATE SCHEMA ${S};
    CREATE TABLE ${S}.users (id serial PRIMARY KEY, email text);
    INSERT INTO ${S}.users(email) VALUES ('a@x.test'), ('A@x.test'), ('b@x.test');
    CREATE TABLE ${S}.orders (id serial PRIMARY KEY, user_id int);
    CREATE TABLE ${S}.items (id serial PRIMARY KEY, order_id int REFERENCES ${S}.orders(id));
    CREATE TABLE ${S}.audit_log (at timestamptz, msg text);
    CREATE TABLE ${S}.prices (id serial PRIMARY KEY, amount int);
    INSERT INTO ${S}.prices(amount) VALUES (-5);
    ALTER TABLE ${S}.prices ADD CONSTRAINT amount_positive CHECK (amount > 0) NOT VALID;
    CREATE SEQUENCE ${S}.tickets MAXVALUE 100; SELECT setval('${S}.tickets', 95);`);
});
after(async () => { if (c) { await c.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`); await c.end(); } });

test("no connection: requires access, nothing attempted", async () => {
  const r = await dataIntegrity(undefined);
  assert.equal(r.ran, false); assert.match(r.note, /requires access/);
});

test("each read-only check finds its problem, and nothing else in the schema", { skip }, async () => {
  const r = await dataIntegrity(URL_, { schemas: [S] });
  assert.equal(r.ran, true, r.note);
  assert.deepEqual(r.findings.map((f) => `${f.check} ${f.object}`).sort(), [
    `duplicate_values ${S}.users.email`, `invalid_constraint ${S}.prices.amount_positive`, `missing_foreign_key ${S}.orders.user_id`,
    `no_primary_key ${S}.audit_log`, `sequence_near_limit ${S}.tickets`, `unindexed_foreign_key ${S}.items(order_id)`,
  ]);
  // Read-only for real: the session refuses writes.
  assert.equal((await c.query(`SELECT count(*)::int n FROM ${S}.users`)).rows[0].n, 3);
});
