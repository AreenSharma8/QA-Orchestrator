import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { flattenTestData } from "@qa/core/testdata.ts";
import type { QaConfig, Step } from "@qa/core/types.ts";

const dir = fileURLToPath(new URL("../targets/kana-by-kavya/", import.meta.url));
const readJson = (f: string) => JSON.parse(fs.readFileSync(dir + f, "utf8"));
// testdata.local.json holds real test passwords, is git-ignored and does not exist in CI; the committed example has the same keys.
const hasLocal = fs.existsSync(dir + "testdata.local.json");

test("test data flattens to QA_SECRET_* names", () => {
  const f = flattenTestData({ accounts: { admin: { email: "a@b.c", password: "P@ss" } }, payment: { razorpay: { card_number: "4111" } } });
  assert.deepEqual(f, { QA_SECRET_ADMIN_EMAIL: "a@b.c", QA_SECRET_ADMIN_PASSWORD: "P@ss", QA_SECRET_PAYMENT_RAZORPAY_CARD_NUMBER: "4111" });
});

test("kana config: every fillEnv variable exists in the committed test-data template and uses the QA_SECRET_ prefix", () => {
  const cfg = readJson("qa.config.json") as QaConfig;
  const flat = flattenTestData(readJson("testdata.example.json"));
  const names: string[] = [];
  const walk = (l: Step[]) => { for (const s of l) { if (s.action === "fillEnv") names.push(s.env); if (s.action === "ifUrlContains") walk(s.then); } };
  cfg.workflows.forEach((w) => walk(w.steps));
  assert.ok(names.length > 10);
  for (const n of names) { assert.match(n, /^QA_SECRET_[A-Z0-9_]+$/); assert.ok(n in flat, `${n} missing from testdata.example.json`); }
});

test("example test data has the same keys as the local file (only when the local file exists)", { skip: !hasLocal && "testdata.local.json is git-ignored and absent in CI" }, () => {
  const keys = (o: unknown): string[] => Object.keys(flattenTestData(o as Record<string, unknown>)).sort();
  assert.deepEqual(keys(readJson("testdata.example.json")), keys(readJson("testdata.local.json")));
});

test("the committed test-data template holds only placeholders for sensitive fields", () => {
  const flat = flattenTestData(readJson("testdata.example.json"));
  for (const [k, v] of Object.entries(flat)) {
    if (/PASSWORD|CARD_NUMBER|CVV|EMAIL|UPI/.test(k)) assert.match(v, /^<.*>$/, `${k} must be a <placeholder> in the committed template`);
  }
});
