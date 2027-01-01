/**
 * Does this site have a login or sign-up page? Asked before a test is set up (from the HTML and, for an app drawn by
 * JavaScript, its scripts) and again in the browser before the run starts (runner/src/account-forms.ts), so the test
 * signs in where there is something to sign in to, and runs signed out where there is not.
 *
 * Only a real field or control counts. The words "sign in" in a page's text do not: documentation and demos use them.
 */
export interface AccountForms { login: boolean; signup: boolean }

export const LOGIN_NAME = /^(log ?-?in|sign ?-?in|members? log ?-?in|(log|sign) ?in (here|now|to (your )?account))$/i;
export const SIGNUP_NAME = /^(sign ?-?up|register|join( now)?|create (an |your |my )?(new )?account|(sign ?-?up|register) (here|now|instead|for free))$/i;
const LOGIN_PATH = /\/(log-?in|sign-?in)(\.\w+)?\/?([?#]|$)/i, SIGNUP_PATH = /\/(sign-?up|register|create-account)(\.\w+)?\/?([?#]|$)/i;
// A password field as scripts create it: type:"password", or a show/hide switch between "text" and "password".
const PASSWORD_IN_SCRIPT = /\btype["']?\s*:\s*["'`]password["'`]|\?\s*["'`](?:text["'`]\s*:\s*["'`]password|password["'`]\s*:\s*["'`]text)["'`]/;
const SIGNUP_IN_SCRIPT = /["'`>](?:Sign ?[Uu]p|Create (?:an |your )?[Aa]ccount|Register(?: [Nn]ow)?)["'`<]/;

export function accountFormsIn(html: string, scripts: string[] = []): AccountForms {
  const markup = html.replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ");
  const field = /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(markup);
  const controls = [...markup.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi)].map((m) => ({
    href: m[2].match(/\bhref\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? "",
    name: (m[3].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || m[2].match(/\baria-label\s*=\s*["']([^"']+)/i)?.[1] || "").trim(),
  }));
  const named = (name: RegExp, path: RegExp) => controls.some((c) => name.test(c.name) || path.test(c.href));
  const scripted = scripts.some((s) => PASSWORD_IN_SCRIPT.test(s));
  return {
    login: field || scripted || named(LOGIN_NAME, LOGIN_PATH),
    signup: named(SIGNUP_NAME, SIGNUP_PATH) || (scripted && scripts.some((s) => SIGNUP_IN_SCRIPT.test(s))),
  };
}

/**
 * The setup that fits what was found. With a login or sign-up page, its checks are on; with neither, the test runs
 * signed out (unless the tester gave an account: then they know of a login the check did not see).
 */
export function accountSetup(flows: string[], found: AccountForms, hasAccount: boolean): { flows: string[]; signup: "no" | "yes"; note: string } {
  const any = found.login || found.signup;
  const what = found.login && found.signup ? "a login and a sign-up page" : found.login ? "a login page" : "a sign-up page";
  return {
    flows: any ? [...new Set([...flows, "auth"])] : hasAccount ? flows : flows.filter((f) => f !== "auth"),
    signup: hasAccount && found.login && found.signup ? "yes" : "no",
    note: any
      ? `This site has ${what}: ${hasAccount ? "the test signs in with the saved test account" : found.signup ? "the test creates its own test account and signs in" : "its form is checked; add a test account to test the pages behind it"}.`
      : hasAccount ? "No login or sign-up page was found, but a test account was given: the test still looks for a login." : "This site has no login or sign-up page: it is tested without signing in.",
  };
}
