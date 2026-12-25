import type { Browser, BrowserContext, Page } from "playwright";
import { removeTestRecords, type RemovalResult } from "./test-records.ts";
import { formIsSafe, formsOn } from "./active-forms.ts";
import { SQL_ERROR } from "./input-security.ts";
import { validateSecurityScope, type SecurityScope } from "@qa/core/safety-policy.ts";

/**
 * Server-side input checks (gap 3). Values are POSTed straight to each form's address, so what is judged is what the
 * SERVER does with them, not what the browser allowed.
 *
 * It WRITES (each probe is a submission), so it runs only with the owner's form authorization (activeForms). Forms with
 * payment, account, upload or action words are never posted (formIsSafe). Every probe value carries the run's tag, so a
 * record the server accepted can be found afterwards and removed (removeTestRecords), with the outcome reported.
 *
 * Probes, per field (at most 8):
 *  - invalid (the server must refuse): empty required, blank spaces, over the length limit, negative number, malformed e-mail
 *  - valid (the server must accept): exactly at the length limit, apostrophe and quotes, unicode (accents, emoji, Arabic),
 *    markup typed as text. A valid value is only a problem if the server errors on it.
 *
 * Judged:
 *  - accepted: an invalid value answered with a plain success (no refusal);
 *  - raw error: an internal error, stack trace or database message shown to the visitor;
 *  - message quality (for a refusal): the message must name the field, say what is expected, and not be generic.
 *    Rules follow WCAG 3.3.1 (the error is described in text) and 3.3.3 (the error suggests how to fix it), NN/g's error
 *    message guidelines (plain, constructive) and the US government design system's warning against generic messages;
 *  - duplicate: the same tagged value submitted twice is listed twice on any page of the site.
 */

export type ProbeKind = "empty_required" | "blank_spaces" | "too_long" | "negative_number" | "bad_email" | "at_limit" | "special_chars" | "unicode" | "markup_text";
export interface ServerProbe { field: string; kind: ProbeKind; value: string; expect: "refused" | "accepted" }
export interface ServerProblem { kind: "accepted" | "raw_error" | "duplicate" | "message_quality"; page: string; field?: string; title: string; detail: string; severity: "high" | "medium" | "low" }
export interface TestRecord { page: string; field: string; tag: string; probe: ProbeKind }
export interface ServerInputResult { ran: boolean; note: string; forms: number; skipped: number; submissions: number; problems: ServerProblem[]; records: TestRecord[]; removed: RemovalResult[] }

const REFUSAL = /(required|invalid|must|please|too long|maximum|cannot|can't|not (a )?valid|is not|error|incorrect|between|at least|at most|enter|choose|use )/i;
const RAW_ERROR = /Traceback|stack trace|\bat [A-Za-z_$][\w$.]* \([^)]*:\d+:\d+\)|PrismaClient|Sequelize|SQLSTATE|NullPointerException|TypeError: |ReferenceError: |Internal Server Error[^<]{0,40}exception/i;

/** Visible text of an HTML answer (tags removed, spaces collapsed). Pure. */
export function visibleText(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

/** Whether a probe's answer is a plain success (the server took the value). Pure. */
export function acceptedWithoutRefusal(status: number, body: string): boolean {
  return status >= 200 && status < 400 && !REFUSAL.test(visibleText(body));
}

/**
 * The quality of a refusal message. Pure. The rules (from WCAG 3.3.1 and 3.3.3, NN/g's error-message guidelines and the US
 * government design system): name the field, say what is expected, and do not be generic or technical.
 */
export function messageQuality(text: string, field: string): { ok: boolean; reasons: string[] } {
  const t = text.trim(), reasons: string[] = [];
  if (/^(error|invalid( input| data| value)?|something went wrong|bad request|failed|oops)[.!]?$/i.test(t) || t.length < 8)
    reasons.push("too generic: it does not say what is wrong");
  const words = field.toLowerCase().split(/[\s_\-]+/).filter((w) => w.length > 2);
  if (words.length && !words.some((w) => t.toLowerCase().includes(w))) reasons.push(`does not name the field "${field}"`);
  if (!/(must|enter|use|choose|provide|between|at most|at least|valid|required|letters|numbers|format|example|e\.g\.|only|less than|more than|under|over)/i.test(t))
    reasons.push("does not say how to fix it (what is expected)");
  if (/exception|undefined|null|code \d{3}|stack|sql|server/i.test(t)) reasons.push("too technical for a visitor");
  return { ok: reasons.length === 0, reasons };
}

/** Judges one probe's answer. Pure. */
export function judgeServerAnswer(p: { page: string; probe: ServerProbe; status: number; body: string }): ServerProblem | undefined {
  const text = visibleText(p.body);
  if (RAW_ERROR.test(p.body) || SQL_ERROR.test(p.body)) return { kind: "raw_error", page: p.page, field: p.probe.field, severity: "medium",
    title: `Internal error shown for a ${p.probe.kind.replace(/_/g, " ")} value in "${p.probe.field}" on ${p.page}`,
    detail: `Sending a ${p.probe.kind.replace(/_/g, " ")} value to "${p.probe.field}" on ${p.page} made the server show an internal error (stack trace or database message).\nExpected: a plain message, or the value accepted\nGot: internal details shown to the visitor` };
  if (p.status >= 500) return { kind: "raw_error", page: p.page, field: p.probe.field, severity: "medium",
    title: `Server error for a ${p.probe.kind.replace(/_/g, " ")} value in "${p.probe.field}" on ${p.page}`,
    detail: `Sending a ${p.probe.kind.replace(/_/g, " ")} value to "${p.probe.field}" on ${p.page} answered HTTP ${p.status}.\nExpected: a refusal with a message (HTTP 4xx), or the value accepted\nGot: a server error` };
  if (p.probe.expect === "accepted") return undefined; // a valid value: only an error is a problem (above)
  if (acceptedWithoutRefusal(p.status, p.body)) return { kind: "accepted", page: p.page, field: p.probe.field, severity: p.probe.kind === "empty_required" ? "high" : "medium",
    title: `Server accepts a bad "${p.probe.field}" on ${p.page}`,
    detail: `The server accepted a ${p.probe.kind.replace(/_/g, " ")} value for "${p.probe.field}" on ${p.page} (HTTP ${p.status}) and showed no refusal message.\nExpected: the form refuses the value and says what is expected\nGot: a plain success answer` };
  const q = messageQuality(text.slice(0, 300), p.probe.field);
  if (!q.ok) return { kind: "message_quality", page: p.page, field: p.probe.field, severity: "low",
    title: `Refusal message for "${p.probe.field}" on ${p.page} does not help the visitor`,
    detail: `Refused "${p.probe.field}" with a ${p.probe.kind.replace(/_/g, " ")} value. The message shown: "${text.slice(0, 160)}".\nProblems: ${q.reasons.join("; ")}.\nExpected: the message names the field, says what is wrong and what is expected (WCAG 3.3.1, 3.3.3)\nGot: ${q.reasons.join("; ")}` };
  return undefined;
}

/** Judges a duplicate: the same tagged value submitted twice, counted across the site's pages. Pure. */
export function judgeDuplicate(o: { page: string; tag: string; count: number; pagesChecked: number }): ServerProblem | undefined {
  if (o.count < 2) return undefined;
  return { kind: "duplicate", page: o.page, severity: "medium", title: `Submitting twice creates two records on ${o.page}`,
    detail: `The same form was submitted twice with the same test value (${o.tag}); the value is listed ${o.count} times across ${o.pagesChecked} page(s) of the site.\nExpected: the second submit is ignored or refused\nGot: a duplicate record` };
}

/** Probe values. Pure. Each carries the tag so the record can be found and removed. */
export function probesFor(field: { name: string; type: string; required: boolean; maxLength?: number }, tag: string): ServerProbe[] {
  const n = field.name || "field", out: ServerProbe[] = [];
  const text = field.type === "text" || field.type === "" || field.type === "search" || field.type === "textarea";
  if (field.required) out.push({ field: n, kind: "empty_required", value: "", expect: "refused" });
  if (field.required && text) out.push({ field: n, kind: "blank_spaces", value: "   ", expect: "refused" });
  if (field.maxLength && field.maxLength > 0 && field.maxLength < 2000) {
    out.push({ field: n, kind: "too_long", value: `${tag}${"x".repeat(Math.max(0, field.maxLength * 3))}`, expect: "refused" });
    out.push({ field: n, kind: "at_limit", value: `${tag}${"y".repeat(Math.max(0, field.maxLength - tag.length))}`.slice(0, field.maxLength), expect: "accepted" });
  }
  if (field.type === "number") out.push({ field: n, kind: "negative_number", value: `-${tag.length}9999999999`, expect: "refused" });
  if (field.type === "email" || /e-?mail/i.test(n)) out.push({ field: n, kind: "bad_email", value: `${tag}-not-an-email@`, expect: "refused" });
  if (text) {
    out.push({ field: n, kind: "special_chars", value: `${tag} O'Brien "QA"`, expect: "accepted" });
    out.push({ field: n, kind: "unicode", value: `${tag} Zoë 👍 مرحبا`, expect: "accepted" });
    out.push({ field: n, kind: "markup_text", value: `${tag} <b>text</b>`, expect: "accepted" });
  }
  return out.slice(0, 8);
}

/** How many list items (li or table rows) a page shows: a record the run adds shows up as one more. */
export async function countItems(ctx: BrowserContext, url: string): Promise<number> {
  const h = await ctx.request.get(url, { failOnStatusCode: false, timeout: 12_000 }).then((x) => x.text()).catch(() => "");
  return (h.match(/<li[\s>]|<tr[\s>]/gi) ?? []).length;
}

/** Removes the newest list items the run added to a page (untagged records: an empty or blank value). Bounded. */
export async function removeNewestItems(ctx: BrowserContext, url: string, extra: number): Promise<RemovalResult> {
  const page: Page = await ctx.newPage();
  let removedCount = 0;
  try {
    for (let i = 0; i < extra && i < 6; i++) {
      if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 }).then(() => true, () => false))) break;
      const del = page.locator("li, tr").filter({ has: page.locator('button, input[type="submit"], a').filter({ hasText: /delete|remove|cancel/i }) }).last()
        .locator('button, input[type="submit"], a').filter({ hasText: /delete|remove|cancel/i }).first();
      if (!(await del.count())) break;
      await Promise.all([page.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => {}), del.click({ timeout: 4_000 }).catch(() => {})]);
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      removedCount++;
    }
  } finally { await page.close().catch(() => {}); }
  return { tag: "untagged item", page: new URL(url).pathname, removed: removedCount >= extra, note: removedCount >= extra ? `removed ${removedCount} item(s) the run added (no tag: found by position)` : `removed ${removedCount} of ${extra} item(s) the run added: remove by hand` };
}

export async function serverInputChecks(browser: Browser, origin: string, urls: string[], scope: SecurityScope | undefined, o: { maxForms?: number; deadline?: number } = {}): Promise<ServerInputResult> {
  const none = (note: string): ServerInputResult => ({ ran: false, note, forms: 0, skipped: 0, submissions: 0, problems: [], records: [], removed: [] });
  if (!scope || scope.mode !== "active") return none("not run: submitting forms needs the owner's form authorization");
  try { validateSecurityScope(scope, new URL(origin)); } catch (e) { return none(`not run: ${(e as Error).message}`); }
  const ctx: BrowserContext = await browser.newContext();
  const problems: ServerProblem[] = [], records: TestRecord[] = [], tags: string[] = [], untagged: { url: string; baseline: number; extra: number }[] = [];
  let forms = 0, skipped = 0, submissions = 0, pagesChecked = 0;
  const runTag = `qa${Date.now().toString(36)}`;
  try {
    const page = await ctx.newPage();
    type Target = { url: string; index: number; action: string; fields: { name: string; type: string; required: boolean; maxLength?: number; value: string; original: string }[] };
    const targets: Target[] = [];
    for (const u of urls) {
      if (o.deadline && Date.now() > o.deadline) break;
      if (!(await page.goto(u, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
      const described = await formsOn(page).catch(() => []);
      for (const [i, d] of described.entries()) {
        if (!formIsSafe(d).safe) { skipped++; continue; }
        const fields = await page.locator("form").nth(i).locator("input, textarea").evaluateAll((els) => els
          .filter((e) => !["hidden", "submit", "button", "checkbox", "radio", "file", "password"].includes((e as HTMLInputElement).type) && (e as HTMLInputElement).name)
          .map((e) => ({ name: (e as HTMLInputElement).name, type: (e as HTMLInputElement).type || "text", required: (e as HTMLInputElement).required, maxLength: (e as HTMLInputElement).maxLength > 0 ? (e as HTMLInputElement).maxLength : undefined, value: (e as HTMLInputElement).value || "qa value", original: (e as HTMLInputElement).value })))
          .catch(() => []);
        if (fields.length) targets.push({ url: u, index: i, action: new URL(d.action || u, u).toString(), fields });
      }
    }
    for (const [ti, t] of targets.entries()) {
      if (o.deadline && Date.now() > o.deadline) break;
      forms++;
      const pagePath = new URL(t.url).pathname;
      const base = Object.fromEntries(t.fields.map((f) => [f.name, f.value || "qa value"]));
      for (const f of t.fields) for (const probe of probesFor(f, `${runTag}-${ti}-${f.name.slice(0, 8)}`)) {
        const body = { ...base, [f.name]: probe.value };
        const before = await countItems(ctx, t.url);
        const r = await ctx.request.post(t.action, { form: body, maxRedirects: 3, failOnStatusCode: false, timeout: 15_000 }).catch(() => undefined);
        submissions++;
        if (!r) continue;
        // A new list item after the probe is a record the run created, even when it has no tag (an empty value).
        const after = await countItems(ctx, t.url);
        if (after > before) { untagged.push({ url: t.url, baseline: before, extra: after - before }); records.push({ page: pagePath, field: f.name, tag: "untagged item", probe: probe.kind }); }
        const text = await r.text().catch(() => "");
        const p = judgeServerAnswer({ page: pagePath, probe, status: r.status(), body: text });
        if (p) problems.push(p);
        // A value the server stored (accepted, or a valid one): recorded with its tag, to be removed.
        // Stored = the server took the value: a valid value with no error, or an invalid value it accepted without a refusal.
        const stored = (probe.expect === "accepted" && !p) || (probe.expect === "refused" && p?.kind === "accepted");
        // The key to find the record by: the tag before the first space (markup in the value is rendered, so the whole value is not searched).
        const key = probe.value.split(" ")[0] ?? "";
        if (key.includes(runTag) && stored) { records.push({ page: pagePath, field: f.name, tag: key, probe: probe.kind }); tags.push(key); }
      }
      // Duplicate: the same tagged value twice, counted across the site's pages (not only the form's page).
      const tag = `${runTag}-dup-${ti}`;
      const dupBody = { ...base, [t.fields[0]!.name]: tag };
      await ctx.request.post(t.action, { form: dupBody, maxRedirects: 3, failOnStatusCode: false, timeout: 15_000 }).catch(() => undefined);
      await ctx.request.post(t.action, { form: dupBody, maxRedirects: 3, failOnStatusCode: false, timeout: 15_000 }).catch(() => undefined);
      submissions += 2; tags.push(tag);
      records.push({ page: pagePath, field: t.fields[0]!.name, tag, probe: "empty_required" });
      let count = 0; pagesChecked = 0;
      for (const other of [...new Set([t.url, ...urls])].slice(0, 12)) {
        const h = await ctx.request.get(other, { failOnStatusCode: false, timeout: 12_000 }).then((x) => x.text()).catch(() => "");
        pagesChecked++;
        count += h.split(tag).length - 1;
      }
      const dup = judgeDuplicate({ page: pagePath, tag, count, pagesChecked });
      if (dup) problems.push(dup);
      // Cleanup for an edit form (its fields held saved values): put the originals back, so no test value stays in the page.
      if (t.fields.some((x) => x.original.trim() !== "")) {
        await ctx.request.post(t.action, { form: Object.fromEntries(t.fields.map((x) => [x.name, x.original])), maxRedirects: 3, failOnStatusCode: false, timeout: 15_000 }).catch(() => undefined);
        submissions++;
      }
    }
  } finally { await ctx.close().catch(() => {}); }
  // Remove what the run created (only the tags it wrote), then report what could not be removed.
  const removeCtx = await browser.newContext();
  const removed = tags.length ? await removeTestRecords(removeCtx, [...new Set(urls)], [...new Set(tags)]).catch(() => [] as RemovalResult[]) : [];
  // Untagged items: remove the newest ones on the page they were added to (down to the count before the probe).
  for (const u of untagged) {
    const now = await countItems(removeCtx, u.url);
    const extra = Math.max(0, now - u.baseline);
    if (extra) removed.push(await removeNewestItems(removeCtx, u.url, extra).catch(() => ({ tag: "untagged item", page: new URL(u.url).pathname, removed: false, note: "could not remove: remove by hand" })));
  }
  await removeCtx.close().catch(() => {});
  const left = removed.filter((r) => !r.removed), notVisible = removed.filter((r) => r.removed && r.note.startsWith("not shown")).length;
  const removedCount = removed.filter((r) => r.removed && !r.note.startsWith("not shown")).length;
  const note = `${forms} form(s) posted with valid and bad values (${submissions} submission(s)); ${skipped} form(s) left alone; ${problems.length} problem(s); ` +
    `test records shown on the site: ${removedCount} removed${notVisible ? `; ${notVisible} accepted value(s) not kept where the run can see` : ""}` +
    (left.length ? `; ${left.length} STILL ON THE SITE, remove by hand: ${left.map((l) => `${l.page || "?"} (${l.tag.slice(0, 24)}): ${l.note}`).join("; ")}` : "");
  return { ran: true, note, forms, skipped, submissions, problems, records, removed };
}
