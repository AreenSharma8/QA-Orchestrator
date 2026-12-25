import type { Locator, Page, Request } from "playwright";
import { NAME_SHIM } from "../discovery/discover.ts";

/**
 * The functional assertion engine (spec 3.2): a test case passes only when every one of its assertions holds, each with
 * an id, what was expected and what was observed. No case passes because the address did not change, or because
 * nothing happened.
 *
 * - Where a link or card leads: an HTTP status below 400, not a "not found" page (heading, title, or a short page's
 *   text), and some content.
 * - A form submitted empty (or with an invalid email): the site refuses it visibly (a field flagged by the browser or
 *   aria-invalid, an error message tied to the field or shown near the form, a disabled submit button, or a 4xx answer),
 *   nothing is saved (no write request answered 2xx), and no success message appears. For an email field, a valid
 *   address must then be accepted by the field (the positive control: a field that refuses everything is broken too).
 */
export interface Assertion { id: string; expected: string; actual: string; passed: boolean }
export const allPassed = (as: Assertion[]) => as.length > 0 && as.every((a) => a.passed);
export const failedText = (as: Assertion[]) => as.filter((a) => !a.passed).map((a) => `${a.actual} (expected: ${a.expected})`).join("; ");

const SOFT_404 = /\b(404|not found|page (does ?n.t|does not) exist|page (cannot|can.t|could not) be found|no longer (available|exists))\b/i;

/** Where a link or card led: status, soft 404, content. `status` is the main document's status (undefined: client-side). */
export async function destinationAssertions(page: Page, status: number | undefined): Promise<Assertion[]> {
  await page.evaluate(NAME_SHIM).catch(() => {});
  const i = await page.evaluate(() => {
    const text = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim();
    return { title: document.title ?? "", h: (document.querySelector("h1, h2")?.textContent ?? "").replace(/\s+/g, " ").trim(), text: text.slice(0, 400), len: text.length };
  }).catch(() => ({ title: "", h: "", text: "", len: 0 }));
  // A heading or the title says "not found", or a short page says so in its text (a long page may mention 404 in passing).
  const soft = SOFT_404.test(i.h) || SOFT_404.test(i.title) || (i.len < 400 && SOFT_404.test(i.text));
  return [
    { id: "status_ok", expected: "an HTTP status below 400", actual: status === undefined ? "no document load (opened inside the page)" : `HTTP ${status}`, passed: status === undefined || status < 400 },
    { id: "not_soft_404", expected: "a real page, not a 'not found' page", actual: soft ? `a 'not found' page ("${(SOFT_404.test(i.h) ? i.h : SOFT_404.test(i.title) ? i.title : i.text).slice(0, 70)}")` : "a real page", passed: !soft },
    { id: "has_content", expected: "the page shows content (at least 20 characters of text)", actual: `${i.len} characters of text`, passed: i.len >= 20 },
  ];
}

/** Write requests (POST, PUT, PATCH, DELETE) to the site while an action runs, with the status each got. */
export function watchWrites(page: Page, origin: string): { calls: () => { method: string; path: string; status?: number }[]; stop: () => void } {
  const site = new URL(origin).hostname.replace(/^www\./, ""), seen = new Map<Request, { method: string; path: string; status?: number }>();
  const own = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return false; } };
  const onReq = (r: Request) => { if (!/^(GET|HEAD|OPTIONS)$/i.test(r.method()) && own(r.url()) && !["ping", "beacon"].includes(r.resourceType())) seen.set(r, { method: r.method(), path: new URL(r.url()).pathname }); };
  const onFin = async (r: Request) => { const c = seen.get(r); if (c) c.status = (await r.response().catch(() => null))?.status(); };
  page.on("request", onReq); page.on("requestfinished", onFin); page.on("requestfailed", onFin);
  return { calls: () => [...seen.values()], stop: () => { page.off("request", onReq); page.off("requestfinished", onFin); page.off("requestfailed", onFin); } };
}

export interface FormFeedback { invalid: string[]; errors: string[]; submitDisabled: boolean }
/** What the form shows after a submit: fields the browser or ARIA marks invalid, error text tied to fields, a disabled submit. */
export async function formFeedback(page: Page, container: Locator): Promise<FormFeedback> {
  await page.evaluate(NAME_SHIM).catch(() => {});
  const read = (root: Element) => {
    const name = (el: Element) => (el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("placeholder") || el.id || el.tagName).slice(0, 40);
    const fields = Array.from(root.querySelectorAll("input:not([type=hidden]), select, textarea"));
    const invalid = fields.filter((el) => (el as HTMLInputElement).matches(":invalid") || el.getAttribute("aria-invalid") === "true").map(name);
    const errors: string[] = [];
    for (const el of fields) for (const attr of ["aria-describedby", "aria-errormessage"]) for (const id of (el.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean)) {
      const e = document.getElementById(id), t = (e?.textContent ?? "").replace(/\s+/g, " ").trim();
      if (e && t && (e as HTMLElement).offsetParent !== null && !errors.includes(t)) errors.push(t.slice(0, 80));
    }
    const submit = root.querySelector("button[type=submit], input[type=submit], button:not([type])") as HTMLButtonElement | null;
    return { invalid, errors, submitDisabled: !!submit?.disabled || submit?.getAttribute("aria-disabled") === "true" };
  };
  return (await container.evaluate(read).catch(() => undefined)) ?? (await page.evaluate(() => ({ invalid: [] as string[], errors: [] as string[], submitDisabled: false })).catch(() => ({ invalid: [], errors: [], submitDisabled: false })));
}

const REFUSAL = /required|valid|enter|please|missing|empty|must|cannot be blank|can.t be blank|incorrect|invalid/i;
const SUCCESS = /thank|success|subscribed|sent|saved|welcome|received|submitted/i;
/** The assertions of a submit that must be refused (an empty form, or an invalid email). */
export function refusalAssertions(o: { fb: FormFeedback; message: string; writes: { method: string; path: string; status?: number }[]; kind: "empty" | "email" }): Assertion[] {
  const { fb, message, writes } = o;
  const saved = writes.filter((w) => w.status !== undefined && w.status >= 200 && w.status < 300), refused4xx = writes.filter((w) => w.status !== undefined && w.status >= 400 && w.status < 500);
  const success = SUCCESS.test(message) && !/fail|error|invalid|required/i.test(message);
  const signals = [fb.invalid.length && `the browser or ARIA flags ${fb.invalid.slice(0, 3).join(", ")}`, fb.errors.length && `error text "${fb.errors[0]}"`, REFUSAL.test(message) && `message "${message.slice(0, 80)}"`,
    fb.submitDisabled && "the submit button is disabled", refused4xx.length && `the server refused it (${refused4xx.map((w) => `${w.method} ${w.path} → ${w.status}`).join(", ")})`].filter(Boolean) as string[];
  return [
    { id: o.kind === "email" ? "invalid_email_refused" : "empty_submit_refused", expected: o.kind === "email" ? "the invalid email is refused visibly (field flagged, error message, or a 4xx answer)" : "the empty required fields are refused visibly (field flagged, error message, disabled submit, or a 4xx answer)",
      actual: signals.length ? signals.join("; ") : "no field flagged, no error message, nothing refused: the form gave no feedback", passed: signals.length > 0 },
    { id: "nothing_saved", expected: "no write request to the site succeeds", actual: saved.length ? `saved: ${saved.map((w) => `${w.method} ${w.path} → ${w.status}`).join(", ")}` : writes.length ? `${writes.length} write request(s), none succeeded` : "no write request", passed: !saved.length },
    { id: "no_success_message", expected: "no success message", actual: success ? `"${message.slice(0, 80)}"` : "none", passed: !success },
  ];
}
