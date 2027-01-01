import type { Browser, Page } from "playwright";
import { fetchAsAccount, signInFor, candidatePaths } from "./access-checks.ts";
import { formIsSafe } from "./active-forms.ts";
import { validateSecurityScope, type SecurityScope } from "@qa/core/safety-policy.ts";

/**
 * Cross-account writes (gap 2): can account A change account B's details?
 *
 * This WRITES to the site, so it runs only with the owner's approval for this site origin (the plan's
 * crossAccountWrites), and only as follows:
 *  - the target is a page that shows account B's e-mail address (found while signed in as A);
 *  - one form on that page is used, and only its free-text fields (names, notes, bio, address, ...). E-mail, user name,
 *    password, role, status, payment, price and id fields are never changed;
 *  - the marker value is written as account A; then account B is signed in and its own page is read: if the marker is
 *    there, A changed B's details (a high-severity finding);
 *  - the original values are put back as account A afterwards, and the result of that is reported.
 */

export interface CrossWriteResult { ran: boolean; note: string; page?: string; field?: string; changed?: boolean; restored?: boolean; problems: { title: string; detail: string }[] }

/** Whether a field may be written by the check. Pure. */
export function writableField(f: { name: string; type: string; tag: string; hint: string }): boolean {
  if (!(f.tag === "textarea" || f.type === "text" || f.type === "" )) return false;
  if (/e-?mail|user|login|pass|role|admin|permission|status|plan|price|amount|balance|card|pay|owner|\bid\b|_id$|token|code/i.test(f.hint)) return false;
  return /name|bio|about|note|title|company|address|city|description|comment|message|headline/i.test(f.hint);
}

export async function crossAccountWrite(browser: Browser, origin: string, urls: string[], a: { email: string; password: string }, b: { email: string; password: string }, scope: SecurityScope | undefined, opts: { deadline?: number } = {}): Promise<CrossWriteResult> {
  if (!scope || scope.mode !== "active") return { ran: false, note: "not run: changing another account's data needs the owner's approval for this site", problems: [] };
  try { validateSecurityScope(scope, new URL(origin)); } catch (e) { return { ran: false, note: `not run: ${(e as Error).message}`, problems: [] }; }
  const sa = await signInFor(browser, origin, a), sb = await signInFor(browser, origin, b);
  if (!sa || !sb) return { ran: false, note: `not run: ${!sa ? "account A" : "account B"} could not sign in through the site's form`, problems: [] };
  // The page that shows B's address, as A sees it.
  const paths = candidatePaths(origin, urls).slice(0, 12);
  const asA = await fetchAsAccount(browser, origin, sa.storageState, paths, { ...opts, raw: true });
  const bPage = asA.find((p) => p.body.toLowerCase().includes(b.email.toLowerCase()));
  if (!bPage) return { ran: false, note: "not run: no page showed account B's address to account A", problems: [] };
  const ctx = await browser.newContext({ storageState: sa.storageState });
  const page: Page = await ctx.newPage();
  try {
    const url = new URL(bPage.path, origin).toString();
    if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) return { ran: false, note: "not run: the page did not open as account A", problems: [] };
    const forms = await page.$$eval("form", (fs) => fs.slice(0, 5).map((f) => ({
      action: f.getAttribute("action") || "", text: (f.textContent || "").slice(0, 300), hasPassword: !!f.querySelector('input[type="password"]'), hasFile: !!f.querySelector('input[type="file"]'),
      fieldNames: Array.from(f.querySelectorAll("input, textarea")).map((e) => (e.getAttribute("name") || "").toLowerCase()),
    })));
    const idx = forms.findIndex((f) => formIsSafe({ ...f, fieldNames: f.fieldNames }).safe && f.fieldNames.length > 0);
    if (idx < 0) return { ran: false, note: "not run: no form on that page is safe to change (only text fields are changed)", page: bPage.path, problems: [] };
    const form = page.locator("form").nth(idx);
    const fields = form.locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea');
    let target: { name: string; original: string; loc: ReturnType<typeof fields.nth> } | undefined;
    for (let i = 0; i < (await fields.count()); i++) {
      const el = fields.nth(i);
      const f = { name: (await el.getAttribute("name")) ?? "", type: (await el.getAttribute("type")) ?? "text", tag: (await el.evaluate((n) => n.tagName.toLowerCase())), hint: `${(await el.getAttribute("name")) ?? ""} ${(await el.getAttribute("aria-label")) ?? ""}`.toLowerCase() };
      if (writableField(f)) { target = { name: f.name, original: await el.inputValue().catch(() => ""), loc: el }; break; }
    }
    if (!target) return { ran: false, note: "not run: the form has no free-text field that is safe to change", page: bPage.path, problems: [] };
    const marker = `qa-cross-${Date.now()}`;
    const submit = async (value: string) => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      const fld = page.locator("form").nth(idx).locator(`[name="${target!.name.replace(/"/g, "")}"]`).first();
      await fld.fill(value, { timeout: 4_000 }).catch(() => {});
      const btn = page.locator("form").nth(idx).locator('button[type="submit"], input[type="submit"], button:not([type])').first();
      const [resp] = await Promise.all([page.waitForResponse((r) => r.request().method() !== "GET", { timeout: 10_000 }).catch(() => undefined), btn.click({ timeout: 4_000 }).catch(() => undefined)]);
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      return resp?.status();
    };
    await submit(marker);
    // Account B signs in and reads its own page.
    const ctxB = await browser.newContext({ storageState: sb.storageState });
    const pB = await ctxB.newPage();
    await pB.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
    const bHtml = (await pB.content().catch(() => "")).toLowerCase();
    await ctxB.close().catch(() => {});
    const changed = bHtml.includes(marker.toLowerCase());
    // Put the original value back as A.
    await submit(target.original);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
    const restored = !(await page.content().catch(() => "")).includes(marker);
    const problems = changed ? [{ title: `Account A changed account B's details on ${bPage.path}`, detail: `Signed in as account A, a form on ${bPage.path} (B's page) saved the field "${target.name}". Signed in as account B afterwards, the saved value shows on B's own page.\nExpected: account A cannot change B's details\nGot: the change was saved and B sees it\nCleanup: ${restored ? "the original value was put back" : "the original value could not be confirmed as restored"}` }] : [];
    return { ran: true, note: changed ? `account A changed account B's "${target.name}" on ${bPage.path}; ${restored ? "restored" : "NOT confirmed restored"}` : `account A's change to "${target.name}" on ${bPage.path} did not reach account B; ${restored ? "restored" : "restore not confirmed"}`,
      page: bPage.path, field: target.name, changed, restored, problems };
  } finally { await ctx.close().catch(() => {}); }
}
