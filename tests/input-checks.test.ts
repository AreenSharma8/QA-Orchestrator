import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { checkInputs, judge, probesFor, type FieldSpec } from "@qa/runner/input-checks.ts";

/**
 * Input and form validation (Functional module): the values a person should not be allowed to enter are tried in each
 * field, the browser's own validation is read, and a field that accepts what it should refuse is reported. Nothing is
 * submitted, and every value is put back as it was.
 */
const f = (over: Partial<FieldSpec>): FieldSpec => ({ id: "0", tag: "input", type: "text", name: "", label: "", required: false, ...over });

test("a required text field gets an empty and a blank probe; a plain one gets none", () => {
  assert.deepEqual(probesFor(f({ required: true, name: "name" })).map((p) => p.kind), ["required_empty", "required_blank"]);
  assert.deepEqual(probesFor(f({ name: "note" })), []);
});

test("an e-mail address and an amount are recognised in a plain text box", () => {
  assert.ok(probesFor(f({ name: "contact", hint: "contact email address" })).some((p) => p.kind === "email_format"));
  assert.ok(probesFor(f({ name: "qty", hint: "qty quantity" })).some((p) => p.kind === "negative_amount"));
  assert.ok(!probesFor(f({ name: "note", hint: "note" })).some((p) => p.kind === "email_format"));
});

test("number limits and a pattern produce a probe just outside them", () => {
  const ps = probesFor(f({ type: "number", min: 1, max: 10 }));
  assert.deepEqual(ps.map((p) => p.value), ["11", "0"]);
  assert.ok(probesFor(f({ pattern: "[0-9]{5}" })).some((p) => p.kind === "pattern_mismatch"));
});

test("a typed length limit is probed by typing past it", () => {
  const p = probesFor(f({ maxLength: 5 })).find((x) => x.kind === "over_max_length");
  assert.ok(p && p.typed && p.expect === "capped" && p.value.length === 10);
});

test("judge: a rejected value that is accepted is a problem; a rejected value that is refused is not", () => {
  const field = f({ required: true, name: "name", label: "Name" });
  const p = probesFor(field)[0]!;
  assert.equal(judge({ field, probe: p, observed: { valid: false, length: 0, message: "Fill out" } }, "/x"), undefined);
  const bad = judge({ field, probe: p, observed: { valid: true, length: 0, message: "" } }, "/x");
  assert.ok(bad && bad.severity === "medium" && bad.page === "/x");
  const email = probesFor(f({ name: "email", hint: "email" }))[0]!;
  assert.equal(judge({ field: f({ name: "email" }), probe: email, observed: { valid: true, length: 13, message: "" } }, "/x")?.severity, "low");
});

test("judge: typed text longer than the limit is a problem", () => {
  const field = f({ maxLength: 5, name: "zip", label: "Zip" });
  const p = probesFor(field).find((x) => x.kind === "over_max_length")!;
  assert.equal(judge({ field, probe: p, observed: { valid: true, length: 5, message: "" } }, "/x"), undefined);
  assert.ok(judge({ field, probe: p, observed: { valid: true, length: 10, message: "" } }, "/x"));
});

let browser: Browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

test("the browser run finds what the browser accepts wrongly (a bad e-mail, a negative amount, spaces in a required field), and nothing else", async () => {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html><body><form id="f">
    <label>Email <input type="text" name="email"></label>
    <label>Quantity <input type="text" name="qty" aria-label="Quantity"></label>
    <input name="name" required aria-label="Name">
    <input name="user" type="email" required aria-label="Work email">
    <input type="password" name="pw" aria-label="Password">
    <input name="zip" maxlength="5" aria-label="Zip">
    <button>Send</button></form></body></html>`);
  await page.evaluate(() => { (window as unknown as { sub: number }).sub = 0; document.getElementById("f")!.addEventListener("submit", () => ((window as unknown as { sub: number }).sub = 1)); });
  await page.locator('input[name="email"]').fill("keep@me.test");
  const r = await checkInputs(page, { url: "/form" });
  const titles = r.problems.map((p) => p.title).sort();
  assert.equal(r.problems.length, 3, JSON.stringify(titles));
  assert.ok(titles.some((t) => t.includes("e-mail")), titles.join(" | "));
  assert.ok(titles.some((t) => t.includes("negative amount")), titles.join(" | "));
  assert.ok(titles.some((t) => t.includes("blank required value")), titles.join(" | "));
  assert.equal(r.problems.filter((p) => p.severity === "low").length, 2, "the e-mail and amount checks are rated low (browser-only)");
  assert.equal(await page.evaluate(() => (window as unknown as { sub: number }).sub), 0, "the form was never submitted");
  assert.equal(await page.locator('input[name="email"]').inputValue(), "keep@me.test", "the original value is put back");
  assert.equal(await page.locator('input[name="zip"]').inputValue(), "", "the typed probe was removed");
  assert.ok(r.fields >= 5 && !r.problems.some((p) => p.field === "Password"), "password fields are never probed");
  await page.close();
});
