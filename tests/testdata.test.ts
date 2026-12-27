import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { flattenTestData } from "@qa/core/testdata.ts";
import type { QaConfig, Step } from "@qa/core/types.ts";

/** Test setups of real sites live in targets-private/<site>/ (git-ignored: absent in CI); each one there is checked. */
const root = fileURLToPath(new URL("../targets-private/", import.meta.url));
const setups = (fs.existsSync(root) ? fs.readdirSync(root) : []).map((n) => path.join(root, n)).filter((d) => fs.existsSync(path.join(d, "qa.config.json")) && fs.existsSync(path.join(d, "testdata.example.json")));
const readJson = (dir: string, f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
const skip = !setups.length && "no private test setups on this machine";

test("test data flattens to QA_SECRET_* names", () => {
  const f = flattenTestData({ accounts: { admin: { email: "a@b.c", password: "P@ss" } }, payment: { razorpay: { card_number: "4111" } } });
  assert.deepEqual(f, { QA_SECRET_ADMIN_EMAIL: "a@b.c", QA_SECRET_ADMIN_PASSWORD: "P@ss", QA_SECRET_PAYMENT_RAZORPAY_CARD_NUMBER: "4111" });
});

test("private setups: every fillEnv variable exists in the test-data template and uses the QA_SECRET_ prefix", { skip }, () => {
  for (const dir of setups) {
    const cfg = readJson(dir, "qa.config.json") as QaConfig, flat = flattenTestData(readJson(dir, "testdata.example.json")), names: string[] = [];
    const walk = (l: Step[]) => { for (const s of l) { if (s.action === "fillEnv") names.push(s.env); if (s.action === "ifUrlContains") walk(s.then); } };
    cfg.workflows.forEach((w) => walk(w.steps));
    for (const n of names) { assert.match(n, /^QA_SECRET_[A-Z0-9_]+$/); assert.ok(n in flat, `${n} missing from testdata.example.json`); }
  }
});

test("private setups: the template has the local file's keys and only placeholders for sensitive fields", { skip }, () => {
  const keys = (o: unknown): string[] => Object.keys(flattenTestData(o as Record<string, unknown>)).sort();
  for (const dir of setups) {
    const example = readJson(dir, "testdata.example.json");
    if (fs.existsSync(path.join(dir, "testdata.local.json"))) assert.deepEqual(keys(example), keys(readJson(dir, "testdata.local.json")));
    for (const [k, v] of Object.entries(flattenTestData(example))) if (/PASSWORD|CARD_NUMBER|CVV|EMAIL|UPI/.test(k)) assert.match(v, /^<.*>$/, `${k} must be a <placeholder>`);
  }
});
