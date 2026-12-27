import type { Browser, BrowserContext, Page } from "playwright";

/**
 * Other environments (gap 9), all read-only:
 *  - back / forward: open page A, go to B, press Back (expect A), press Forward (expect B). A broken history (an error
 *    page, a blank page, or the wrong URL) is a finding — a common single-page-app bug.
 *  - language and time zone: load the key pages again in a second browser set to another language (and time zone). A
 *    console or page error that the default language did not produce is a finding (a locale the site does not handle).
 *  - the <html lang> attribute: a page without it is flagged (WCAG 3.1.1), low severity.
 *
 * Nothing is submitted. Offline and dependency failures are the Reliability module's job and are not repeated here.
 */

export interface EnvProblem { kind: "back_forward" | "locale_error" | "missing_lang"; page: string; title: string; detail: string; severity: "medium" | "low" }
export interface EnvResult { ran: boolean; note: string; backForward: number; localePages: number; problems: EnvProblem[] }

/** Judges one back/forward trip. Pure. */
export function judgeBackForward(o: { from: string; to: string; afterBack: { url: string; ok: boolean }; afterForward: { url: string; ok: boolean } }): EnvProblem | undefined {
  const samePath = (a: string, b: string) => { try { return new URL(a).pathname + new URL(a).search === new URL(b).pathname + new URL(b).search; } catch { return a === b; } };
  if (!o.afterBack.ok || !samePath(o.afterBack.url, o.from))
    return { kind: "back_forward", page: path(o.from), severity: "medium", title: `Back button does not return to ${path(o.from)}`,
      detail: `From ${path(o.from)} to ${path(o.to)}, pressing Back ${o.afterBack.ok ? `went to ${path(o.afterBack.url)}` : "left the page in an error or blank state"}.\nExpected: Back returns to ${path(o.from)}\nGot: ${o.afterBack.ok ? path(o.afterBack.url) : "an error or blank page"}` };
  if (!o.afterForward.ok || !samePath(o.afterForward.url, o.to))
    return { kind: "back_forward", page: path(o.to), severity: "medium", title: `Forward button does not return to ${path(o.to)}`,
      detail: `After going Back, pressing Forward ${o.afterForward.ok ? `went to ${path(o.afterForward.url)}` : "left the page in an error or blank state"}.\nExpected: Forward returns to ${path(o.to)}\nGot: ${o.afterForward.ok ? path(o.afterForward.url) : "an error or blank page"}` };
  return undefined;
}

function path(u: string): string { try { return new URL(u).pathname + new URL(u).search; } catch { return u; } }

/** A page is "ok" when it loaded content and is not an obvious error page. Pure. */
export function pageLooksOk(status: number | undefined, title: string, bodyLen: number): boolean {
  if (status !== undefined && status >= 400) return false;
  if (bodyLen < 20) return false;
  return !/^(error|not found|404|500|something went wrong)\b/i.test(title.trim());
}

/** Back / forward integrity on a few page pairs from the run's own context (signed-in state kept). */
export async function checkBackForward(ctx: BrowserContext, origin: string, paths: string[], opts: { max?: number; deadline?: number } = {}): Promise<EnvProblem[]> {
  const problems: EnvProblem[] = [];
  const pairs: [string, string][] = [];
  const list = [...new Set(paths)].slice(0, (opts.max ?? 3) + 1);
  for (let i = 0; i + 1 < list.length && pairs.length < (opts.max ?? 3); i++) pairs.push([list[i]!, list[i + 1]!]);
  /** One trip in a tab of its own. Undefined: a page did not open, so nothing is known. */
  const trip = async (from: string, to: string): Promise<EnvProblem | "fine" | undefined> => {
    const page = await ctx.newPage();
    const go = (f: () => Promise<unknown>) => f().then(() => true, () => false), o = { waitUntil: "load" as const, timeout: 20_000 };
    try {
      if (!(await go(() => page.goto(from, o))) || !(await go(() => page.goto(to, o)))) return undefined;
      const look = async (ok: boolean) => ({ url: page.url(), ok: ok && pageLooksOk(undefined, await page.title().catch(() => ""), (await page.content().catch(() => "")).length) });
      const afterBack = await look(await go(() => page.goBack({ ...o, waitUntil: "domcontentloaded" })));
      const afterForward = await look(await go(() => page.goForward({ ...o, waitUntil: "domcontentloaded" })));
      return judgeBackForward({ from, to, afterBack, afterForward }) ?? "fine";
    } finally { await page.close().catch(() => {}); }
  };
  for (const [a, b] of pairs) {
    if (opts.deadline && Date.now() > opts.deadline) break;
    const from = new URL(a, origin).toString(), to = new URL(b, origin).toString();
    // A slow moment looks the same as a broken Back button: only a trip that fails three times out of three is a problem.
    let last: EnvProblem | "fine" | undefined;
    for (let i = 0; i < 3; i++) { last = await trip(from, to); if (!last || last === "fine") break; }
    if (last && last !== "fine") problems.push(last);
  }
  return problems;
}

/** Console/page errors on a page, in a context of the given locale and time zone. */
async function errorsOn(ctx: BrowserContext, url: string): Promise<{ errors: string[]; lang: string | null; ok: boolean; html: boolean }> {
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`.slice(0, 200)));
  try {
    const r = await page.goto(url, { waitUntil: "networkidle", timeout: 20_000 }).catch(() => undefined);
    const lang = await page.evaluate(() => document.documentElement.getAttribute("lang")).catch(() => null);
    // A text, JSON or XML file is shown inside a page the browser makes up: that page's markup is not the site's.
    return { errors, lang, ok: !!r && r.ok(), html: /html/i.test(r?.headers()["content-type"] ?? "") };
  } finally { await page.close().catch(() => {}); }
}

/** Compares the key pages in the default language with a second language and time zone. New errors are a finding. */
export async function checkLocale(browser: Browser, origin: string, paths: string[], opts: { locale?: string; timezoneId?: string; max?: number; deadline?: number } = {}): Promise<EnvProblem[]> {
  const problems: EnvProblem[] = [];
  const base = await browser.newContext({ locale: "en-US", timezoneId: "UTC" });
  const other = await browser.newContext({ locale: opts.locale ?? "fr-FR", timezoneId: opts.timezoneId ?? "Asia/Kolkata" });
  try {
    for (const p of [...new Set(paths)].slice(0, opts.max ?? 5)) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      const url = new URL(p, origin).toString();
      const b = await errorsOn(base, url); if (b.ok && !b.html) continue;
      const o = await errorsOn(other, url);
      if (b.html && b.lang === null) problems.push({ kind: "missing_lang", page: path(url), severity: "low", title: `Page has no language set: ${path(url)}`, detail: `${path(url)} has no lang attribute on <html>.\nExpected: <html lang="…"> so screen readers and translators know the language (WCAG 3.1.1)\nGot: no lang` });
      let newErrors = o.errors.filter((e) => !b.errors.includes(e));
      // One hiccup is not a language problem: the error must come back in the second language and stay away in English.
      if (newErrors.length) { const o2 = await errorsOn(other, url), b2 = await errorsOn(base, url); newErrors = newErrors.filter((e) => o2.errors.includes(e) && !b2.errors.includes(e)); }
      if (newErrors.length) problems.push({ kind: "locale_error", page: path(url), severity: "medium", title: `Errors under ${opts.locale ?? "fr-FR"} that do not happen in English on ${path(url)}`, detail: `In a browser set to ${opts.locale ?? "fr-FR"} / ${opts.timezoneId ?? "Asia/Kolkata"}, ${path(url)} logged: ${newErrors.slice(0, 3).join(" | ").slice(0, 300)}.\nExpected: the page works in other languages and time zones\nGot: new error(s) not seen in English` });
    }
  } finally { await base.close().catch(() => {}); await other.close().catch(() => {}); }
  return problems;
}

export async function environmentChecks(browser: Browser, signedInCtx: BrowserContext | undefined, origin: string, paths: string[], opts: { deadline?: number } = {}): Promise<EnvResult> {
  const ctx = signedInCtx ?? await browser.newContext();
  const bf = await checkBackForward(ctx, origin, paths, { max: 3, deadline: opts.deadline }).catch(() => [] as EnvProblem[]);
  if (!signedInCtx) await ctx.close().catch(() => {});
  const loc = await checkLocale(browser, origin, paths, { max: 5, deadline: opts.deadline }).catch(() => [] as EnvProblem[]);
  const problems = [...bf, ...loc];
  return { ran: true, note: `back/forward on ${Math.min(3, Math.max(0, paths.length - 1))} page pair(s), ${Math.min(5, paths.length)} page(s) in a second language and time zone; ${problems.length} problem(s)`, backForward: bf.length, localePages: Math.min(5, paths.length), problems };
}
