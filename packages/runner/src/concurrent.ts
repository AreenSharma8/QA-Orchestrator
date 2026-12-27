import type { Browser, BrowserContext, Page } from "playwright";
import { signInFor } from "./access-checks.ts";
import { formIsSafe, formsOn } from "./active-forms.ts";
import { writableField } from "./cross-account-writes.ts";
import { validateSecurityScope, type SecurityScope } from "@qa/core/safety-policy.ts";

/**
 * Multi-user conflicts (gap 10). Two sessions of the SAME account act on one editable record of the account's own, to
 * find the bugs that only show when more than one person works at once:
 *
 *  - lost update: session 1 opens the form (value V0); session 2 changes it to M2 and saves; session 1 then saves its
 *    own change M1, which was based on the stale V0. If the site silently keeps M1 and never warns that the record
 *    changed underneath, session 2's save was lost with no sign — a lost update.
 *  - concurrent save: both sessions save at the same moment. A server error, or a final value that is neither save
 *    (a blank or mixed record), is a data-integrity bug under concurrency.
 *
 * It WRITES to the account's own free-text field, so it runs only with the form-submission authorization (activeForms),
 * for this origin, and it restores the original value afterwards. Payment, account, upload and action forms are skipped.
 */

export interface ConcurrentProblem { kind: "lost_update" | "concurrent_corruption" | "concurrent_error"; page: string; field: string; title: string; detail: string; severity: "high" | "medium" | "low" }
export interface ConcurrentResult { ran: boolean; note: string; page?: string; field?: string; restored?: boolean; problems: ConcurrentProblem[] }

const CONFLICT = /(changed|modified|updated|out of date|out-of-date|conflict|newer version|someone else|stale|refresh|reload|try again)/i;

/** Judges the lost-update trip. Pure. */
export function judgeLostUpdate(o: { page: string; field: string; finalValue: string; m1: string; m2: string; conflictShown: boolean }): ConcurrentProblem | undefined {
  // The stale save (M1) won and nothing warned that the record had changed: the other save (M2) was lost silently.
  if (o.finalValue.includes(o.m1) && !o.finalValue.includes(o.m2) && !o.conflictShown)
    return { kind: "lost_update", page: o.page, field: o.field, severity: "medium", title: `Lost update: one save silently overwrites another on ${o.page}`,
      detail: `Two sessions edited "${o.field}" on ${o.page}. Session 2 saved, then session 1 saved a change made from the old value. Session 1's save won and nothing warned that the record had changed, so session 2's save was lost with no sign.\nExpected: the second save is warned ("this record changed, reload") or merged\nGot: silent last-write-wins (a lost update)` };
  return undefined;
}

/** Judges the concurrent (simultaneous) save. Pure. */
export function judgeConcurrent(o: { page: string; field: string; status1: number | undefined; status2: number | undefined; finalValue: string; m3: string; m4: string }): ConcurrentProblem | undefined {
  if ((o.status1 !== undefined && o.status1 >= 500) || (o.status2 !== undefined && o.status2 >= 500))
    return { kind: "concurrent_error", page: o.page, field: o.field, severity: "high", title: `Saving the same record from two sessions at once causes a server error on ${o.page}`,
      detail: `Two sessions saved "${o.field}" on ${o.page} at the same moment; the server answered HTTP ${Math.max(o.status1 ?? 0, o.status2 ?? 0)}.\nExpected: both saves are handled (one wins, or a clear message)\nGot: a server error under concurrency` };
  // Neither value survived whole: the record is blank or holds a mix — corruption.
  if (!o.finalValue.includes(o.m3) && !o.finalValue.includes(o.m4))
    return { kind: "concurrent_corruption", page: o.page, field: o.field, severity: "high", title: `Concurrent saves corrupt the record on ${o.page}`,
      detail: `After two simultaneous saves of "${o.field}" on ${o.page}, the stored value is neither of the two submitted values.\nExpected: the record holds one of the two saves\nGot: a blank or mixed value` };
  return undefined;
}

/** Finds the account's own editable free-text form (profile / settings), reused by both sessions. */
async function findEditForm(page: Page, origin: string, paths: string[]): Promise<{ url: string; index: number; field: string; original: string } | undefined> {
  for (const p of paths) {
    const url = new URL(p, origin).toString();
    if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
    const forms = await formsOn(page).catch(() => []);
    for (const [i, d] of forms.entries()) {
      if (!formIsSafe(d).safe) continue;
      const fields = await page.locator("form").nth(i).locator("input, textarea").evaluateAll((els) => els
        .filter((e) => !["hidden", "submit", "button", "checkbox", "radio", "file", "password"].includes((e as HTMLInputElement).type) && (e as HTMLInputElement).name)
        .map((e) => ({ name: (e as HTMLInputElement).name, type: (e as HTMLInputElement).type || "text", tag: e.tagName.toLowerCase(), hint: `${(e as HTMLInputElement).name} ${(e as HTMLInputElement).getAttribute("aria-label") ?? ""}`.toLowerCase(), value: (e as HTMLInputElement).value })))
        .catch(() => [] as { name: string; type: string; tag: string; hint: string; value: string }[]);
      const target = fields.find((f) => writableField(f) && f.value.trim() !== "");
      if (target) return { url, index: i, field: target.name, original: target.value };
    }
  }
  return undefined;
}

/** Submits the edit form in a given session, setting the target field to `value`; returns the POST status. */
async function save(ctx: BrowserContext, url: string, index: number, field: string, value: string): Promise<number | undefined> {
  const page = await ctx.newPage();
  try {
    if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) return undefined;
    const fld = page.locator("form").nth(index).locator(`[name="${field.replace(/"/g, "")}"]`).first();
    await fld.fill(value, { timeout: 4_000 }).catch(() => {});
    const btn = page.locator("form").nth(index).locator('button[type="submit"], input[type="submit"], button:not([type])').first();
    const [resp] = await Promise.all([page.waitForResponse((r) => r.request().method() !== "GET", { timeout: 10_000 }).catch(() => undefined), btn.click({ timeout: 4_000 }).catch(() => {})]);
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    return resp?.status();
  } finally { await page.close().catch(() => {}); }
}

async function readValue(ctx: BrowserContext, url: string, index: number, field: string): Promise<{ value: string; body: string }> {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
    const v = await page.locator("form").nth(index).locator(`[name="${field.replace(/"/g, "")}"]`).first().inputValue().catch(() => "");
    const body = await page.content().catch(() => "");
    return { value: v, body };
  } finally { await page.close().catch(() => {}); }
}

export async function concurrentEdit(browser: Browser, origin: string, urls: string[], account: { email: string; password: string }, scope: SecurityScope | undefined, opts: { deadline?: number } = {}): Promise<ConcurrentResult> {
  if (!scope || scope.mode !== "active") return { ran: false, note: "not run: editing the account's record needs the form-submission authorization", problems: [] };
  try { validateSecurityScope(scope, new URL(origin)); } catch (e) { return { ran: false, note: `not run: ${(e as Error).message}`, problems: [] }; }
  const s1 = await signInFor(browser, origin, account);
  if (!s1) return { ran: false, note: "not run: the account could not sign in through the site's form", problems: [] };
  const ctxA = await browser.newContext({ storageState: s1.storageState });
  const ctxB = await browser.newContext({ storageState: s1.storageState });
  try {
    const page = await ctxA.newPage();
    const accountPaths = [...new Set(urls)].filter((p) => /\/(account|profile|settings|me|users?)\b/i.test(p));
    const form = await findEditForm(page, origin, accountPaths.length ? accountPaths : urls.slice(0, 8)).catch(() => undefined).finally(() => page.close().catch(() => {}));
    if (!form) return { ran: false, note: "not run: no editable free-text form of the account's own was found", problems: [] };
    const tag = `qacc${Date.now().toString(36)}`;
    const problems: ConcurrentProblem[] = [];
    // Lost update: B saves M2, then A saves M1 (A opened before B's save, so A's save is from the stale value).
    const m1 = `${tag}-A1`, m2 = `${tag}-B2`;
    await save(ctxB, form.url, form.index, form.field, m2);
    await save(ctxA, form.url, form.index, form.field, m1);
    const after1 = await readValue(ctxA, form.url, form.index, form.field);
    const lu = judgeLostUpdate({ page: new URL(form.url).pathname, field: form.field, finalValue: after1.value || after1.body, m1, m2, conflictShown: CONFLICT.test(after1.body) });
    if (lu) problems.push(lu);
    // Concurrent save: both at once.
    const m3 = `${tag}-C3`, m4 = `${tag}-C4`;
    const [st3, st4] = await Promise.all([save(ctxA, form.url, form.index, form.field, m3), save(ctxB, form.url, form.index, form.field, m4)]);
    const after2 = await readValue(ctxA, form.url, form.index, form.field);
    const cc = judgeConcurrent({ page: new URL(form.url).pathname, field: form.field, status1: st3, status2: st4, finalValue: after2.value || after2.body, m3, m4 });
    if (cc) problems.push(cc);
    // Restore the original value.
    await save(ctxA, form.url, form.index, form.field, form.original);
    const restored = (await readValue(ctxA, form.url, form.index, form.field)).value === form.original;
    return { ran: true, page: new URL(form.url).pathname, field: form.field, restored, problems,
      note: `two sessions edited "${form.field}" on ${new URL(form.url).pathname}; ${problems.length} problem(s); original value ${restored ? "restored" : "NOT confirmed restored (restore by hand)"}` };
  } finally { await ctxA.close().catch(() => {}); await ctxB.close().catch(() => {}); }
}
