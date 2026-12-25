import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { checkFiles, judgeFileField, type FileField } from "@qa/runner/file-checks.ts";

/**
 * Upload fields (Functional module): a field for pictures or documents with no accept list, or one that accepts every
 * type, is reported. Nothing is chosen or sent.
 */
const F = (over: Partial<FileField>): FileField => ({ id: "0", label: "", name: "", accept: "", multiple: false, hint: "", ...over });
let browser: Browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

test("judge: a picture field with no accept list is reported; one with an accept list is not", () => {
  assert.ok(judgeFileField(F({ label: "Profile photo", hint: "profile photo avatar" }), "/p"));
  assert.equal(judgeFileField(F({ label: "Profile photo", accept: "image/*", hint: "profile photo" }), "/p"), undefined);
});

test("judge: a document field with no accept list is reported; an accept list that allows everything is reported", () => {
  assert.ok(judgeFileField(F({ label: "CV", hint: "cv resume" }), "/p"));
  assert.ok(judgeFileField(F({ label: "Files", accept: "*/*", hint: "files" }), "/p"));
  assert.equal(judgeFileField(F({ label: "Files", accept: "image/png, image/jpeg", hint: "files" }), "/p"), undefined);
});

test("judge: a generic field with no accept list is not reported (nothing says what it is for)", () => {
  assert.equal(judgeFileField(F({ label: "Other", hint: "other" }), "/p"), undefined);
});

test("browser: the page's upload fields are read and only the unrestricted ones are reported; nothing is chosen", async () => {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html><body><form>
    <label>Profile photo <input type="file" name="avatar"></label>
    <label>Invoice PDF <input type="file" name="invoice" accept=".pdf"></label>
    <label for="x">Attachment</label><input id="x" type="file" name="att" accept="*/*">
    <label>Other <input type="file" name="other"></label>
    </form></body></html>`);
  const r = await checkFiles(page, { url: "/upload" });
  assert.equal(r.fields, 4);
  const titles = r.problems.map((p) => p.title).sort();
  assert.equal(r.problems.length, 2, titles.join(" | "));
  assert.ok(titles.some((t) => t.includes("Profile photo")), titles.join(" | "));
  assert.ok(titles.some((t) => t.includes("Attachment")), titles.join(" | "));
  assert.ok(r.problems.every((p) => p.severity === "low"));
  assert.equal(await page.locator('input[name="avatar"]').evaluate((el) => (el as HTMLInputElement).files!.length), 0, "no file was chosen");
  await page.close();
});
