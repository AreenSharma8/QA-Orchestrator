import type { Locator, Page } from "playwright";
import { type AccountForms, LOGIN_NAME, SIGNUP_NAME } from "@qa/core/account-forms.ts";
import { clickResilient, gotoResilient } from "./resilient.ts";

/**
 * The first step of a run: does this site really have a login or sign-up page? Looked for in the browser, as a person
 * would: a password field on the page, or behind the page's own "Log in" / "Sign up" link or button. Nothing is typed
 * and nothing is submitted. A control that leads to another site (or to no password field) does not count.
 */
export interface FoundForms extends AccountForms { /** The page with the form. */ url?: string }

export async function lookForAccountForms(page: Page, target: string, onSite: (u: string) => boolean, o: { isStopped?: () => boolean } = {}): Promise<FoundForms> {
  const field = () => page.locator("input[type=password]").filter({ visible: true }).first();
  const control = (name: RegExp): Locator => page.getByRole("link", { name }).or(page.getByRole("button", { name })).filter({ visible: true }).first();
  const there = (l: Locator, ms: number) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);
  const nothing: FoundForms = { login: false, signup: false };
  /** The form in front of us: a sign-up control on its page means accounts can be created here too. */
  const read = async (): Promise<FoundForms> => {
    const signup = await control(SIGNUP_NAME).count() > 0, repeat = await page.locator("input[type=password]").filter({ visible: true }).count() > 1;
    const login = await control(LOGIN_NAME).count() > 0 || !(signup || repeat);
    return { login, signup: signup || repeat, url: page.url() };
  };
  // An app drawn by JavaScript shows its form, or its links, a moment after the page has loaded.
  if (await there(field().or(control(LOGIN_NAME)).or(control(SIGNUP_NAME)).first(), 5000) && await field().count()) return read();
  for (const name of [LOGIN_NAME, SIGNUP_NAME]) {
    if (o.isStopped?.()) break;
    const c = control(name); if (!(await c.count())) continue;
    const href = await c.getAttribute("href", { timeout: 2000 }).catch(() => null);
    if (href && !/^#|^javascript:/i.test(href)) {
      const to = (() => { try { return new URL(href, page.url()).toString(); } catch { return ""; } })();
      if (!to || !onSite(to) || (await gotoResilient(page, to, { attempts: 2, isStopped: o.isStopped })).error) continue;
    } else if (!(await clickResilient(c, 5000)).ok) continue;
    const found = onSite(page.url()) && await there(field(), 6000) ? await read() : nothing;
    if (found.login || found.signup) return found;
    await gotoResilient(page, target, { attempts: 2, isStopped: o.isStopped });
  }
  return nothing;
}
