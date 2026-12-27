import type { Page } from "playwright";

/**
 * File upload fields (Functional module), checked without sending anything.
 *
 * What it checks, read from each file input on the page:
 *  - An upload field for pictures, documents or attachments that has no `accept` list accepts any kind of file.
 *  - An `accept` list that allows every type ("*\/*") does the same.
 * Findings are rated low: they are rules the browser does not enforce itself, so the server is the only place that could
 * stop a wrong file (not tested here).
 *
 * What it does not do: it does not choose or send a file. Sending a file means a real upload to the site, which is a write
 * and needs the owner's approval for that site; that round trip (size limit, what is saved, that the download matches) is
 * not part of this check.
 */

export interface FileField { id: string; label: string; name: string; accept: string; multiple: boolean; hint: string }
export interface FileProblem { field: string; page: string; title: string; detail: string; severity: "low" }
export interface FilePageResult { page: string; fields: number; problems: FileProblem[]; note: string }

const PICTURE = /photo|image|picture|avatar|logo|banner|icon/;
const DOCUMENT = /pdf|resume|\bcv\b|document|attachment|upload|invoice|contract/;

/** The rule for one file field. Pure. */
export function judgeFileField(f: FileField, page: string): FileProblem | undefined {
  const label = f.label || f.name || "file field";
  const accept = f.accept.trim();
  const what = PICTURE.test(f.hint) ? "pictures" : DOCUMENT.test(f.hint) ? "documents" : "";
  if (!accept && what)
    return { field: label, page, severity: "low", title: `Upload field "${label}" accepts any kind of file`,
      detail: `Field: "${label}" on ${page} is for ${what}, but has no accept list, so the browser lets any file be chosen.\nExpected: only ${what} can be chosen (an accept list such as ${what === "pictures" ? "image/*" : ".pdf,.doc,.docx"})\nGot: no restriction in the page` };
  if (/(^|,)\s*\*\/\*\s*(,|$)/.test(accept))
    return { field: label, page, severity: "low", title: `Upload field "${label}" accepts every file type`,
      detail: `Field: "${label}" on ${page} has accept="${accept}", which allows every file type.\nExpected: a list of the types the field is for\nGot: every type is allowed by the page` };
  return undefined;
}

/** File inputs on the page, described (nothing is chosen or sent). Script kept as a string (see input-checks.ts). */
const FILES_SCRIPT = `() => {
  var out = [];
  var els = Array.from(document.querySelectorAll('input[type="file"]'));
  for (var i = 0; i < els.length && out.length < 25; i++) {
    var el = els[i];
    var labelEl = el.id ? document.querySelector('label[for="' + el.id.replace(/"/g, '\\\\"') + '"]') : null;
    var closest = el.closest("label");
    var label = el.getAttribute("aria-label") || (labelEl && labelEl.textContent ? labelEl.textContent.trim() : "") || (closest && closest.textContent ? closest.textContent.trim() : "") || el.getAttribute("name") || "";
    out.push({ id: String(i), label: label.slice(0, 80), name: el.getAttribute("name") || "", accept: el.getAttribute("accept") || "",
      multiple: !!el.multiple, hint: ((el.getAttribute("name") || "") + " " + label + " " + (el.getAttribute("id") || "")).toLowerCase() });
    el.setAttribute("data-qa-file", String(i));
  }
  return out;
}`;

export async function checkFiles(page: Page, o: { url: string }): Promise<FilePageResult> {
  const fields = (await page.evaluate(`(${FILES_SCRIPT})()`).catch(() => [])) as FileField[];
  const problems = fields.map((f) => judgeFileField(f, o.url)).filter((x): x is FileProblem => !!x);
  return { page: o.url, fields: fields.length, problems,
    note: fields.length ? `${fields.length} upload field(s); ${problems.length} accept any kind of file` : "no upload field on this page" };
}
