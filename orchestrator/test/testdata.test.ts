import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { flattenTestData } from "../src/testdata.ts";
import type { QaConfig, Step } from "../src/types.ts";

const dir = fileURLToPath(new URL("../../targets/kana-by-kavya/", import.meta.url));

test("test data flattens to QA_SECRET_* names", () => {
  const f = flattenTestData({ accounts: { admin: { email: "a@b.c", password: "P@ss" } }, payment: { razorpay: { card_number: "4111" } } });
  assert.deepEqual(f, { QA_SECRET_ADMIN_EMAIL: "a@b.c", QA_SECRET_ADMIN_PASSWORD: "P@ss", QA_SECRET_PAYMENT_RAZORPAY_CARD_NUMBER: "4111" });
});

test("kana config: every fillEnv variable exists in the test data and uses the QA_SECRET_ prefix", () => {
  const cfg = JSON.parse(fs.readFileSync(dir + "qa.config.json", "utf8")) as QaConfig;
  const flat = flattenTestData(JSON.parse(fs.readFileSync(dir + "testdata.local.json", "utf8")));
  const names: string[] = [];
  const walk = (l: Step[]) => { for (const s of l) { if (s.action === "fillEnv") names.push(s.env); if (s.action === "ifUrlContains") walk(s.then); } };
  cfg.workflows.forEach((w) => walk(w.steps));
  assert.ok(names.length > 10);
  for (const n of names) { assert.match(n, /^QA_SECRET_[A-Z0-9_]+$/); assert.ok(n in flat, `${n} missing from testdata.local.json`); }
});

test("example test data has the same keys as the local file", () => {
  const keys = (o: unknown): string[] => Object.keys(flattenTestData(o as Record<string, unknown>)).sort();
  assert.deepEqual(keys(JSON.parse(fs.readFileSync(dir + "testdata.example.json", "utf8"))), keys(JSON.parse(fs.readFileSync(dir + "testdata.local.json", "utf8"))));
});
