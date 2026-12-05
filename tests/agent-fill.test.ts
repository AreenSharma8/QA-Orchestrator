import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveFill } from "@qa/runner/agent.ts";

const ctx = { credentials: { username: "qa@example.test", password: "Acct-Pass-1" },
  data: [{ name: "address.pincode", kind: "other" as const, value: "411001" }, { name: "promo.code", kind: "token" as const, value: "SAVE20" }, { name: "admin.password", kind: "password" as const, value: "Adm-Pass-9" }] };

test("saved test data is typed by name; the values come from the vault, not the model", () => {
  assert.deepEqual(resolveFill("{{address.pincode}}", "text", ctx), { value: "411001" });
  assert.deepEqual(resolveFill("{{promo.code}}", "text", ctx), { value: "SAVE20" });
  assert.deepEqual(resolveFill("{{username}}", "email", ctx), { value: "qa@example.test" });
  assert.deepEqual(resolveFill("{{password}}", "password", ctx), { value: "Acct-Pass-1" });
  assert.deepEqual(resolveFill("{{admin.password}}", "password", ctx), { value: "Adm-Pass-9" });
  assert.deepEqual(resolveFill("Pune", "text", ctx), { value: "Pune" });
});

test("fill rules: no unknown names, passwords only in password fields, no free text in password fields", () => {
  assert.match((resolveFill("{{card.number}}", "text", ctx) as { error: string }).error, /no saved test data named "card.number"/);
  assert.match((resolveFill("{{admin.password}}", "text", ctx) as { error: string }).error, /password fields only/);
  assert.match((resolveFill("{{password}}", "text", ctx) as { error: string }).error, /password fields only/);
  assert.match((resolveFill("hunter2", "password", ctx) as { error: string }).error, /password fields take/);
  assert.match((resolveFill("{{promo.code}}", "password", ctx) as { error: string }).error, /password fields take/);
  assert.ok(!("error" in resolveFill("code {{promo.code}}", "text", ctx)), "text around one placeholder: the placeholder is meant");
  assert.match((resolveFill("{{promo.code}} {{promo.code}}", "text", ctx) as { error: string }).error, /one placeholder per field/);
  assert.match((resolveFill("{{username}}", "text", { data: [] }) as { error: string }).error, /no test account/);
  assert.match((resolveFill("", "text", ctx) as { error: string }).error, /fill needs "value"/);
  assert.deepEqual(resolveFill("x".repeat(81), "text", ctx), { value: "x".repeat(80) }, "too long is shortened, not refused");
});
