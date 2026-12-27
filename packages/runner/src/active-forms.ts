import type { Browser, Page } from "playwright";
import { removeTestRecords, type RemovalResult } from "./test-records.ts";
import { SQL_ERROR } from "./input-security.ts";
import { PolicyBlocked, validateSecurityScope, type SecurityScope } from "@qa/core/safety-policy.ts";

/**
 * Active checks on forms (gap 1, POST forms). A form is SUBMITTED: each probe is a real write on the site, so this runs
 * only with a separate written authorization for forms (the plan's activeForms), for the exact site origin, not expired.
 *
 * Per form, at most three submissions, each from a fresh load of the page:
 *  1. normal values (the baseline: what a normal answer looks like),
 *  2. a marker tag in every text field (x-qa-n): if the tag comes back as HTML on the answer page, the input is shown
 *     unescaped (cross-site scripting, CWE-79). A stored value may also show on other pages; those are not checked here,
 *  3. one quote in every text field: a database error that the baseline does not show is a sign of SQL injection (CWE-89).
 *
 * Forms that could cost money, change an account, or delete things are never submitted: anything with a password,
 * card, bank or amount field, or whose address or buttons say pay, order, checkout, delete, remove, cancel, logout, etc.
 */

export interface FormProbe { url: string; formIndex: number; action: string; fields: number }
export interface FormFinding { cwe: "79" | "89"; title: string; detail: string; page: string; risk: "High" }
export interface CleanupRecord { page: string; marker: string; restored: boolean; leftOn: string[] }
export interface ActiveFormsResult { ran: boolean; note: string; forms: number; skipped: number; submissions: number; findings: FormFinding[]; cleanup: CleanupRecord[]; removed: RemovalResult[] }

/** The current values of a form's fields, in field order (what a cleanup puts back). */
async function readValues(page: Page, url: string, index: number): Promise<string[]> {
  if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) return [];
  const fields = page.locator("form").nth(index).locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]), textarea');
  const out: string[] = [];
  for (let i = 0; i < (await fields.count()); i++) out.push(await fields.nth(i).inputValue().catch(() => ""));
  return out;
}

const UNSAFE_FIELD = /password|card|cvv|cvc|iban|bank|account|upi|amount|price|otp|ssn|pin\b/i;
// Whole words only (so "/guestbook" is not a booking): the word must start and end at a path or word boundary.
const UNSAFE_ACTION = /(^|[\/\s_\-])(pay|payment|order|checkout|cart|delete|remove|cancel|logout|log-out|sign-?out|unsubscribe|transfer|refund|book|booking|buy)(?=[\/\s_\-?.:]|$)/i;

/** Whether a form may be submitted at all. Pure. */
export function formIsSafe(f: { action: string; text: string; fieldNames: string[]; hasPassword: boolean; hasFile: boolean }): { safe: boolean; why: string } {
  if (f.hasPassword) return { safe: false, why: "has a password field" };
  if (f.hasFile) return { safe: false, why: "is an upload form" };
  if (f.fieldNames.some((n) => UNSAFE_FIELD.test(n))) return { safe: false, why: "has a payment, account or code field" };
  if (UNSAFE_ACTION.test(f.action) || UNSAFE_ACTION.test(f.text)) return { safe: false, why: "is a checkout, delete, log-out or similar action" };
  return { safe: true, why: "" };
}

/** Judges what the answers showed (pure): the marker shown unescaped, or a database error the baseline did not show. */
export function judgeFormAnswers(o: { page: string; marker: string; xssAnswer: string; sqlAnswer: string; baseline: string }): FormFinding[] {
  const out: FormFinding[] = [];
  if (o.xssAnswer.toLowerCase().includes(`<${o.marker.toLowerCase()}>`))
    out.push({ cwe: "79", risk: "High", page: o.page, title: `Form input shown back unescaped on ${o.page}`,
      detail: `A form on ${o.page} showed the test tag <${o.marker}> as HTML in its answer. A visitor's input there would run as script (cross-site scripting).\nExpected: the input is shown as text (escaped)\nGot: the tag is written into the page` });
  const err = SQL_ERROR.exec(o.sqlAnswer);
  if (err && !SQL_ERROR.test(o.baseline))
    out.push({ cwe: "89", risk: "High", page: o.page, title: `Database error after a quote in a form on ${o.page}`,
      detail: `A form on ${o.page} answered a database error (${err[0].slice(0, 80)}) to one quote in its fields; the normal answer has none.\nExpected: the form answers normally, or refuses the input with a message\nGot: a database error` });
  return out;
}

/** Fills and submits one form from a fresh page load. Returns the answer's HTML, or undefined when the form is not there. */
async function submitWith(page: Page, url: string, index: number, value: (name: string, i: number) => string): Promise<string | undefined> {
  if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) return undefined;
  await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
  const form = page.locator("form").nth(index);
  const fields = form.locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]), textarea');
  const n = await fields.count();
  for (let i = 0; i < n; i++) {
    const el = fields.nth(i);
    const name = (await el.getAttribute("name")) ?? `field${i}`;
    await el.fill(value(name, i), { timeout: 3_000 }).catch(() => {});
  }
  const submit = form.locator('button[type="submit"], input[type="submit"], button:not([type])').first();
  if (!(await submit.count())) return undefined;
  // Wait for the answer to the POST itself (not the page we are leaving), then for the page it leads to.
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() !== "GET", { timeout: 10_000 }).catch(() => undefined),
    submit.click({ timeout: 5_000 }).catch(() => undefined),
  ]);
  if (resp) await page.waitForLoadState("load", { timeout: 8_000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
  return page.content().catch(() => "");
}

/** Describes the forms on a page (no values set). */
export async function formsOn(page: Page): Promise<{ action: string; text: string; fieldNames: string[]; hasPassword: boolean; hasFile: boolean }[]> {
  return page.$$eval("form", (forms) => forms.slice(0, 10).map((f) => {
    const els = Array.from(f.querySelectorAll("input, textarea, select, button")) as HTMLInputElement[];
    return {
      action: f.getAttribute("action") || "",
      text: (f.textContent || "").slice(0, 300),
      fieldNames: els.filter((e) => e.tagName !== "BUTTON").map((e) => (e.getAttribute("name") || e.getAttribute("autocomplete") || e.type || "").toLowerCase()),
      hasPassword: els.some((e) => e.type === "password"),
      hasFile: els.some((e) => e.type === "file"),
    };
  }));
}

export async function activeFormChecks(browser: Browser, origin: string, urls: string[], scope: SecurityScope | undefined, o: { maxForms?: number; deadline?: number; storageState?: Parameters<Browser["newContext"]>[0] extends infer T ? (T extends { storageState?: infer S } ? S : never) : never; signedIn?: boolean } = {}): Promise<ActiveFormsResult> {
  if (!scope || scope.mode !== "active") return { ran: false, note: "not run: form submission needs the owner's authorization for forms", forms: 0, skipped: 0, submissions: 0, findings: [], cleanup: [], removed: [] };
  try { validateSecurityScope(scope, new URL(origin)); } catch (e) { return { ran: false, note: `not run: ${(e as PolicyBlocked).message}`, forms: 0, skipped: 0, submissions: 0, findings: [], cleanup: [], removed: [] }; }
  // Signed-in pass: the same forms as a logged-in person sees them (the session from the run's sign-in).
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...(o.storageState ? { storageState: o.storageState } : {}) });
  const findings: FormFinding[] = [], cleanup: CleanupRecord[] = [], written: string[] = [];
  const runTag = `qaaf${Date.now().toString(36)}`;
  let forms = 0, skipped = 0, submissions = 0;
  try {
    const page = await ctx.newPage();
    const list: { url: string; index: number; desc: Awaited<ReturnType<typeof formsOn>>[number] }[] = [];
    for (const u of urls) {
      if (list.length >= (o.maxForms ?? 4)) break;
      if (o.deadline && Date.now() > o.deadline) break;
      if (!(await page.goto(u, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
      const described = await formsOn(page).catch(() => []);
      for (const [i, d] of described.entries()) {
        const safe = formIsSafe(d);
        if (!safe.safe) { skipped++; continue; }
        if (list.length < (o.maxForms ?? 4)) list.push({ url: u, index: i, desc: d });
      }
    }
    for (const [n, f] of list.entries()) {
      if (o.deadline && Date.now() > o.deadline) break;
      forms++;
      const marker = `x-qa-${n + 1}`;
      // Every value carries this run's tag, so each record it leaves can be found and removed afterwards.
      const tag = `${runTag}-${n + 1}`;
      written.push(`${tag}-b`, `${tag}-x`, `${tag}-s`);
      // The values as they are before any test value is written: put back afterwards (cleanup).
      const originals = await readValues(page, f.url, f.index);
      const baseline = await submitWith(page, f.url, f.index, (name) => `${tag}-b ${name}`); submissions++;
      if (baseline === undefined) continue;
      const xss = await submitWith(page, f.url, f.index, () => `${tag}-x"'<${marker}>`); submissions++;
      const sql = await submitWith(page, f.url, f.index, () => `${tag}-s1'"`); submissions++;
      // Cleanup. An edit form (fields hold saved values) is put back to its original values with one more submit. A form
      // whose fields were empty before (a message or comment form) is NOT submitted again: a second empty submit would add
      // an empty record. Then the test value is only reported, for removal by hand.
      const restorable = originals.some((v) => v.trim() !== "");
      if (restorable) { await submitWith(page, f.url, f.index, (_name, i) => originals[i] ?? ""); submissions++; }
      const leftOn: string[] = [];
      for (const other of [f.url, ...urls.filter((x) => x !== f.url)].slice(0, 7)) {
        if (!(await page.goto(other, { waitUntil: "domcontentloaded", timeout: 12_000 }).then(() => true, () => false))) continue;
        if ((await page.content().catch(() => "")).toLowerCase().includes(`<${marker}>`)) leftOn.push(new URL(other).pathname);
      }
      cleanup.push({ page: new URL(f.url).pathname, marker, restored: leftOn.length === 0, leftOn: [...new Set(leftOn)] });
      findings.push(...judgeFormAnswers({ page: new URL(f.url).pathname, marker, xssAnswer: xss ?? "", sqlAnswer: sql ?? "", baseline }));
      // Stored: the marker was written, so look for it on the other pages of the site as HTML (a visitor would see it there).
      if (xss !== undefined) {
        for (const other of urls.filter((x) => x !== f.url).slice(0, 6)) {
          if (!(await page.goto(other, { waitUntil: "domcontentloaded", timeout: 12_000 }).then(() => true, () => false))) continue;
          const html = await page.content().catch(() => "");
          if (html.toLowerCase().includes(`<${marker}>`)) findings.push({ cwe: "79", risk: "High", page: new URL(other).pathname, title: `Stored input shown unescaped on ${new URL(other).pathname}`,
            detail: `A value entered in a form on ${new URL(f.url).pathname} was saved and is shown unescaped on ${new URL(other).pathname} (the test tag <${marker}> appears as HTML there). A visitor's input would run as script on that page (stored cross-site scripting).\nExpected: the saved input is shown as text\nGot: the tag is written into the page` });
        }
      }
    }
  } finally { await ctx.close().catch(() => {}); }
  // Remove the tagged records the checks left (a delete control in the same row, as the server-side check does).
  const removeCtx = await browser.newContext();
  const removed = written.length ? await removeTestRecords(removeCtx, [...new Set(urls)], [...new Set(written)]).catch(() => [] as RemovalResult[]) : [];
  await removeCtx.close().catch(() => {});
  const stillThere = removed.filter((r) => !r.removed);
  const left = cleanup.filter((c) => !c.restored);
  return { ran: true, note: `${forms} form(s) submitted with test values (${submissions} submission(s)); ${skipped} form(s) left alone (payment, account, upload or action forms); ${findings.length} finding(s); cleanup: ${cleanup.length - left.length} of ${cleanup.length} restored${left.length ? `, ${left.length} still hold a test value (${left.map((c) => `${c.page}: ${c.marker}`).join(", ")}; remove them by hand)` : ""}; records removed: ${removed.filter((r) => r.removed && !r.note.startsWith("not shown")).length}${stillThere.length ? `, ${stillThere.length} still on the site (${stillThere.map((r) => `${r.page || "?"}: ${r.note}`).join("; ")})` : ""}`, forms, skipped, submissions, findings, cleanup, removed };
}
