import type { Page } from "playwright";

/**
 * Input and form validation (functional testing, part of the Functional module).
 *
 * A QA tester tries the values a user should not be allowed to enter: an empty required field, a blank string, an
 * e-mail or web address without its format, a number outside its range, a value that breaks the field's pattern, and a
 * text longer than the field allows. This module does the same to every visible field on the pages it is given:
 *
 *  - It only sets values in the page and reads the browser's own validation (checkValidity). It dispatches no events,
 *    never presses a button and never submits a form, so nothing is sent to the server and no record is created.
 *  - The one exception is the length probe, which types into the field the way a person would, because the browser
 *    only enforces a maximum length on typed input. The typed text is removed again afterwards.
 *  - Passwords, card, one-time-code and identity fields are skipped. Every field's original value is put back.
 *
 * What it cannot show: whether the server also rejects these values. A field the browser accepts may still be checked
 * on the server, so a "client accepts" finding is reported with lower severity and says so. Server-side validation
 * would need a submitted form (a write), which this check does not do.
 */

export interface FieldSpec {
  id: string; tag: "input" | "textarea" | "select"; type: string; name: string; label: string;
  required: boolean; maxLength?: number; pattern?: string; min?: number; max?: number;
  /** The field's name, label and autocomplete, lower case: used to recognise an e-mail or an amount in a plain text box. */
  hint?: string;
}

export type ProbeKind = "required_empty" | "required_blank" | "email_format" | "url_format" | "negative_amount" | "above_max" | "below_min" | "pattern_mismatch" | "over_max_length";

export interface Probe { kind: ProbeKind; value: string; expect: "rejected" | "capped"; typed: boolean; described: string }

export interface ProbeResult { field: FieldSpec; probe: Probe; observed: { valid: boolean; length: number; message: string } }

export interface Problem { field: string; kind: ProbeKind; title: string; detail: string; severity: "medium" | "low"; page: string }

export interface InputPageResult { page: string; fields: number; probes: number; skipped: number; problems: Problem[]; note: string }

const TEXTISH = new Set(["text", "search", "tel", "url", "email", "textarea", ""]);

/** The pattern attribute is applied to the whole value, as the browser does. */
function patternOf(p: string): RegExp | undefined {
  try { return new RegExp(`^(?:${p})$`, "u"); } catch { return undefined; }
}

/** The values to try for one field. Pure: the browser part below only applies them. */
export function probesFor(f: FieldSpec): Probe[] {
  const out: Probe[] = [], t = (f.type || "text").toLowerCase(), textish = TEXTISH.has(t) && f.tag !== "select";
  if (f.tag === "select") return out;
  if (f.required) {
    out.push({ kind: "required_empty", value: "", expect: "rejected", typed: false, described: "left empty" });
    if (textish) out.push({ kind: "required_blank", value: "   ", expect: "rejected", typed: false, described: "only spaces" });
  }
  if (t === "email" || (textish && /e-?mail/.test(f.hint ?? "")))
    out.push({ kind: "email_format", value: "not-an-email", expect: "rejected", typed: false, described: "an e-mail address without @ and a domain" });
  if (t === "url") out.push({ kind: "url_format", value: "not a web address", expect: "rejected", typed: false, described: "text that is not a web address" });
  if (t === "text" && /\b(quantity|qty|amount|price|age)\b/.test(f.hint ?? ""))
    out.push({ kind: "negative_amount", value: "-1", expect: "rejected", typed: false, described: "-1 (a negative amount)" });
  if (t === "number") {
    if (f.max !== undefined && Number.isFinite(f.max)) out.push({ kind: "above_max", value: String(f.max + 1), expect: "rejected", typed: false, described: `${f.max + 1} (above the maximum ${f.max})` });
    if (f.min !== undefined && Number.isFinite(f.min)) out.push({ kind: "below_min", value: String(f.min - 1), expect: "rejected", typed: false, described: `${f.min - 1} (below the minimum ${f.min})` });
  }
  if (textish && f.pattern) {
    const re = patternOf(f.pattern), v = "!!qa!!";
    if (re && !re.test(v)) out.push({ kind: "pattern_mismatch", value: v, expect: "rejected", typed: false, described: `"${v}", which does not match the field's pattern` });
  }
  if (textish && f.maxLength && f.maxLength > 0 && f.maxLength <= 300)
    out.push({ kind: "over_max_length", value: "x".repeat(f.maxLength + 5), expect: "capped", typed: true, described: `typed ${f.maxLength + 5} characters into a field that allows ${f.maxLength}` });
  return out;
}

/** Turns one probe's observation into a problem, or nothing when the field behaved. Pure. */
export function judge(r: ProbeResult, page: string): Problem | undefined {
  const { field: f, probe: p, observed: o } = r;
  const label = f.label || f.name || `${f.tag} field`;
  if (p.expect === "rejected") {
    if (!o.valid) return undefined;
    // These are checks the browser does on its own; a site may still check them on the server (not tested here).
    const client = p.kind === "email_format" || p.kind === "url_format" || p.kind === "negative_amount";
    const what = p.kind === "required_empty" ? "an empty required value" : p.kind === "required_blank" ? "a blank required value (spaces only)" : p.kind === "email_format" ? "an invalid e-mail address" : p.kind === "negative_amount" ? "a negative amount" : "an invalid value";
    return { field: label, kind: p.kind, page, severity: client ? "low" : "medium",
      title: `Form accepts ${what} in "${label}"`,
      detail: `Field: "${label}" (${f.tag}, type ${f.type || "text"}) on ${page}\nTried: ${p.described}\nExpected: the browser marks the field invalid and does not let the form be sent\nGot: the field is valid${o.message ? "" : " (no message)"}${client ? "\nNote: this is checked in the browser only. The server must also reject it; server-side checks are not tested by this run." : ""}` };
  }
  if (o.length <= (f.maxLength ?? Infinity)) return undefined;
  return { field: label, kind: p.kind, page, severity: "medium", title: `Field "${label}" accepts more text than its limit`,
    detail: `Field: "${label}" on ${page}\nTried: ${p.described}\nExpected: the field keeps at most ${f.maxLength} characters\nGot: ${o.length} characters` };
}

/**
 * Field descriptions read from the page (no values are set here). The script is kept as a plain string: bundlers
 * rewrite named inner functions in a function passed to evaluate, and that breaks in the page.
 */
const FIELDS_SCRIPT = `(limit) => {
  var out = [];
  var els = Array.from(document.querySelectorAll("input, textarea, select"));
  var SKIP = ["hidden", "password", "file", "submit", "button", "reset", "image", "checkbox", "radio", "color", "range", "date", "datetime-local", "month", "week", "time"];
  var SENSITIVE = /cc-|card|one-time|otp|password|ssn|social|tax|bank|iban|account-number/i;
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    if (out.length >= limit) break;
    var type = el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase();
    var ac = el.getAttribute("autocomplete") || "";
    var visible = el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    if (!visible || el.disabled || el.readOnly) continue;
    var key = type + " " + ac + " " + (el.getAttribute("name") || "") + " " + (el.id || "");
    if (SKIP.indexOf(type) >= 0 || SENSITIVE.test(key)) continue;
    var id = String(out.length);
    el.setAttribute("data-qa-input", id);
    var labelEl = el.id ? document.querySelector('label[for="' + el.id.replace(/"/g, '\\\\"') + '"]') : null;
    var label = el.getAttribute("aria-label") || el.getAttribute("placeholder") || (labelEl && labelEl.textContent ? labelEl.textContent.trim() : "") || el.getAttribute("name") || "";
    var num = function (v) { return v !== null && v !== "" && isFinite(Number(v)) ? Number(v) : undefined; };
    out.push({
      id: id, tag: el.tagName.toLowerCase(), type: type, name: el.getAttribute("name") || "", label: label.slice(0, 80),
      hint: ((el.getAttribute("name") || "") + " " + label + " " + ac).toLowerCase(), required: !!el.required,
      maxLength: el.maxLength > 0 && el.maxLength < 1000000 ? el.maxLength : undefined,
      pattern: el.getAttribute("pattern") || undefined, min: num(el.getAttribute("min")), max: num(el.getAttribute("max"))
    });
  }
  return out;
}`;

export async function fieldsOf(page: Page, max: number): Promise<FieldSpec[]> {
  return page.evaluate(`(${FIELDS_SCRIPT})(${Number(max) || 25})`) as Promise<FieldSpec[]>;
}

/** Runs the probes on one page. Sets values in the page only; never submits, never dispatches events. */
export async function checkInputs(page: Page, o: { url: string; maxFields?: number; deadline?: number }): Promise<InputPageResult> {
  const fields = await fieldsOf(page, o.maxFields ?? 25).catch(() => [] as FieldSpec[]);
  const problems: Problem[] = [], seen = new Set<string>();
  let probes = 0, skipped = 0;
  for (const f of fields) {
    if (o.deadline && Date.now() > o.deadline) { skipped++; continue; }
    const loc = page.locator(`[data-qa-input="${f.id}"]`).first();
    const original = await loc.evaluate((el) => (el as HTMLInputElement).value).catch(() => undefined);
    if (original === undefined) continue;
    try {
      for (const p of probesFor(f)) {
        probes++;
        const observed = p.typed
          ? await (async () => {
              await loc.fill("", { timeout: 3000 }).catch(() => {});
              await loc.pressSequentially(p.value, { delay: 0, timeout: 8000 }).catch(() => {});
              return loc.evaluate((el) => ({ valid: (el as HTMLInputElement).checkValidity(), length: (el as HTMLInputElement).value.length, message: "" })).catch(() => undefined);
            })()
          : await loc.evaluate((el, v) => { const x = el as HTMLInputElement; x.value = v; return { valid: x.checkValidity(), length: x.value.length, message: x.validationMessage }; }, p.value).catch(() => undefined);
        if (!observed) continue;
        const problem = judge({ field: f, probe: p, observed }, o.url);
        if (problem && !seen.has(`${problem.page}|${problem.field}|${problem.kind}`)) { seen.add(`${problem.page}|${problem.field}|${problem.kind}`); problems.push(problem); }
      }
    } finally {
      await loc.evaluate((el, v) => { (el as HTMLInputElement).value = v as string; }, original).catch(() => {});
    }
  }
  return { page: o.url, fields: fields.length, probes, skipped, problems,
    note: fields.length ? `${fields.length} field(s), ${probes} value(s) tried in the browser${problems.length ? `, ${problems.length} accepted that should not be` : ""}` : "no visible form fields to test on this page" };
}
