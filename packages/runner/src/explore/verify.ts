import type { Page } from "playwright";
import { gotoResilient } from "../resilient.ts";
import { observePage } from "./observe.ts";
import { locate } from "./enumerate.ts";
import { runAxe } from "./a11y.ts";
import type { Finding } from "./graph.ts";
import type { TestCase } from "./survey.ts";
import type { OracleKind } from "./plan.ts";

/**
 * Independent bug verification (WICE section 15). A finding is not a bug until it is reproduced: each one is re-run in
 * a fresh browser context (new page, new JavaScript state, the same signed-in session and test data), with only the
 * minimal steps, and the same check is made again. Then:
 *   confirmed       reproduced, and the oracle is objective (an HTTP status, a console error, an axe rule, a value)
 *   suspected       the oracle is subjective (an AI verdict, expected content, the Browser Use agent's judgment)
 *   not_reproduced  it did not happen again (likely flaky): listed, not as a bug
 * When the re-run disagrees with the first sighting, a third try in another fresh browser decides: 2 of 3 is a bug.
 *   unverified      it cannot be re-run safely (a sign-up, an order) or the verification time ran out
 * No AI is used here.
 */
export type VerificationLabel = "confirmed" | "suspected" | "not_reproduced" | "unverified";
export type Recheck =
  | { kind: "case"; case: TestCase }
  | { kind: "a11y"; url: string; rule: string }
  | { kind: "link"; href: string }
  | { kind: "gate"; url: string }
  | { kind: "action"; url: string; element: string; name: string; role?: string; check: "http" | "console" };
export interface Verification { label: VerificationLabel; note: string; at: string; ms: number; reproduced?: boolean }

export interface VerifyContext {
  /** A fresh browser context: signed in (the run's state) or signed out. Closed after each verification. */
  openContext: (signedIn: boolean) => Promise<{ page: Page; close: () => Promise<void> }>;
  /** Re-runs one test case on a page (survey.ts runCase): true when it failed again. */
  rerunCase: (page: Page, c: TestCase) => Promise<{ failed: boolean; detail: string }>;
  /** False when the verification time is used up: then no third try is started. */
  timeLeft?: () => boolean;
}

const label = (oracle: OracleKind, reproduced: boolean | undefined): VerificationLabel =>
  reproduced === undefined ? (oracle === "subjective" ? "suspected" : "unverified") : !reproduced ? "not_reproduced" : oracle === "objective" ? "confirmed" : "suspected";

/** Re-runs one finding and labels it; once more when the re-run does not show the problem again. Never throws: an error makes it "unverified" with the reason. */
export async function verifyFinding(f: Finding & { oracle?: OracleKind; recheck?: Recheck }, x: VerifyContext): Promise<Verification> {
  const second = await tryAgain(f, x);
  if (second.reproduced !== false) return second;
  if (x.timeLeft && !x.timeLeft()) return { ...second, note: `${second.note}; no time was left for a third try` };
  const third = await tryAgain(f, x), ms = second.ms + third.ms;
  if (third.reproduced) return { ...third, ms, note: `failed in 2 of 3 tries, so it comes and goes. Second try worked (${second.note}); third try failed: ${third.note}` };
  return { ...second, ms, note: third.reproduced === false ? `${second.note}; a third try worked too` : `${second.note}; a third try could not be made (${third.note})` };
}

/** One try in a fresh browser. */
async function tryAgain(f: Finding & { oracle?: OracleKind; recheck?: Recheck }, x: VerifyContext): Promise<Verification> {
  const t0 = Date.now(), oracle = f.oracle ?? "subjective", r = f.recheck;
  const done = (reproduced: boolean | undefined, note: string): Verification => ({ label: label(oracle, reproduced), note, at: new Date().toISOString(), ms: Date.now() - t0, ...(reproduced === undefined ? {} : { reproduced }) });
  if (!r) return done(undefined, f.verifyNote ?? (oracle === "subjective" ? "a judgment, not a measured fact: needs a person to look" : "this check cannot be re-run automatically"));
  if (r.kind === "link") {
    // A link's target is read again from the network (no browser needed).
    const u = new URL(r.href), st = await fetch(u.toString(), { redirect: "follow", headers: { "user-agent": "Mozilla/5.0" } }).then((y) => y.status, () => 0);
    const again = u.pathname === "/" || u.pathname === "" || st === 0 || (st >= 500 && st !== 999); // 999: LinkedIn refuses programs
    return done(again, `fetched again: ${u.hostname}${u.pathname} answers ${st || "nothing"}`);
  }
  let ctx: { page: Page; close: () => Promise<void> } | undefined;
  try {
    ctx = await x.openContext(r.kind !== "gate");
    const page = ctx.page;
    if (r.kind === "case") { const y = await x.rerunCase(page, r.case); return done(y.failed, `re-ran ${r.case.id} in a fresh browser: ${y.detail}`); }
    if (r.kind === "a11y") {
      await gotoResilient(page, r.url); await observePage(page).catch(() => {});
      const a = await runAxe(page, { rules: [r.rule] });
      if (a.error) return done(undefined, `axe-core could not run again: ${a.error}`);
      return done(a.violations.length > 0, `axe-core again, rule ${r.rule}: ${a.violations.length ? `${a.violations[0].nodes.length} element(s)` : "no violation"}`);
    }
    if (r.kind === "gate") {
      await gotoResilient(page, r.url, { attempts: 2 });
      const now = new URL(page.url()).pathname, pw = await page.locator("input[type=password]").count().catch(() => 0);
      const opened = !/\/(login|signin|sign-in|auth)\b/i.test(now) && !pw;
      return done(opened, `signed out, in a fresh browser: ${opened ? `opened ${now}` : `sent to ${now}`}`);
    }
    // An action: open the page, find the same control (its stable id, else its role and name), act, watch the result.
    await gotoResilient(page, r.url); await observePage(page).catch(() => {});
    const bad: string[] = [], errs: string[] = [];
    page.on("response", (res) => { if (res.status() >= 400) bad.push(`${res.request().method()} ${new URL(res.url()).pathname} → ${res.status()}`); });
    page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 120)); });
    const el = (await locate(page, r.element).catch(() => undefined)) ?? (r.role ? page.getByRole(r.role as never, { name: r.name }).first() : page.getByText(r.name, { exact: true }).first());
    if (!(await el.count().catch(() => 0))) return done(undefined, `the control "${r.name}" is no longer on ${new URL(r.url).pathname}`);
    await el.click({ timeout: 5000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {}); await page.waitForTimeout(800);
    const again = r.check === "http" ? bad.length > 0 : errs.length > 0;
    return done(again, `clicked "${r.name}" again in a fresh browser: ${r.check === "http" ? (bad.length ? bad.slice(0, 3).join("; ") : "no HTTP error") : errs.length ? errs.slice(0, 2).join(" | ") : "no console error"}`);
  } catch (e) { return done(undefined, `could not be re-run: ${(e as Error).message.split("\n")[0].slice(0, 160)}`); }
  finally { await ctx?.close().catch(() => {}); }
}

export const VERIFICATION_TEXT: Record<VerificationLabel, string> = {
  confirmed: "Confirmed (reproduced in a fresh browser; the check is a measured fact)",
  suspected: "Suspected (a judgment, not a measured fact: needs a person to look)",
  not_reproduced: "Not reproduced (did not happen again: likely flaky)",
  unverified: "Unverified (could not be re-run automatically, or time ran out)",
};
