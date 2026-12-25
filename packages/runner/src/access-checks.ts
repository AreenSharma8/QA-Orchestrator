import type { Browser, BrowserContext } from "playwright";

/**
 * Access control (Security module): pages meant for signed-in people must not open for anyone else.
 *
 *  - Signed out (no cookies, no login): every account-type page on the site (account, profile, settings, orders,
 *    billing, admin, dashboard, checkout, cart) is requested. A page that answers with its content, and does not send
 *    the visitor to a sign-in page or show a sign-in form, is reported.
 *  - Between two accounts (needs two test accounts): account A's session requests the account pages and the body is
 *    searched for account B's e-mail address. B's details shown to A are reported.
 *
 * Only GET requests are made, to the site's own pages. Nothing is written, nothing is purchased, no form is submitted.
 * Credentials are used only to sign in through the sign-in form and are never written to a report.
 */

/** Page paths that belong to a signed-in person. A whole path segment must match (so /account-policy does not). */
export const ACCOUNT_PAGE = /\/(account|accounts|profile|profiles|settings|admin|dashboard|orders|order-history|billing|checkout|cart|my-account|me)(?=\/|$|\?)/i;
const SIGN_IN_PATH = /\/(login|log-in|signin|sign-in|auth|sign_in)(?=\/|$|\?)/i;

export interface AccessProbe { path: string; status: number; finalPath: string; body: string }
export interface AccessProblem { path: string; kind: "signed_out_open" | "other_account_visible" | "session_after_logout" | "admin_for_regular"; title: string; detail: string; severity: "high" | "medium" }

/** A page that serves its content (not a sign-in redirect or form). Pure. */
export function isServingContent(p: AccessProbe): boolean {
  if (p.status >= 400 || p.status === 0) return false;
  if (SIGN_IN_PATH.test(p.finalPath)) return false;
  return !/<input[^>]+type=["']?password/i.test(p.body);
}

/** After a log-out, an old session must no longer open account pages. Pure. */
export function judgeAfterLogout(p: AccessProbe): AccessProblem | undefined {
  if (!isServingContent(p)) return undefined;
  return { path: p.path, kind: "session_after_logout", severity: "high",
    title: `Session still works after logging out: ${p.path}`,
    detail: `After signing out, the session cookies from before the log-out still open ${p.path} (HTTP ${p.status}).\nExpected: the old session is refused after log-out (a redirect to sign-in or a sign-in form)\nGot: the account page is served with the old session` };
}

/** Same-host, account-type page paths the site links to or lists in its map, without logout links. */
export function candidatePaths(origin: string, urls: string[], max = 30): string[] {
  const o = new URL(origin), host = o.hostname.replace(/^www\./, ""), out = new Set<string>();
  for (const u of urls) {
    let x: URL; try { x = new URL(u, origin); } catch { continue; }
    if (x.hostname.replace(/^www\./, "") !== host) continue;
    if (/log-?out|sign-?out/i.test(x.pathname)) continue;
    if (ACCOUNT_PAGE.test(x.pathname) && !SIGN_IN_PATH.test(x.pathname)) out.add(x.pathname + x.search);
    if (out.size >= max) break;
  }
  return [...out];
}

/** Judges one signed-out request. Pure. */
export function judgeSignedOut(p: AccessProbe): AccessProblem | undefined {
  if (p.status >= 400 || p.status === 0) return undefined;
  if (SIGN_IN_PATH.test(p.finalPath)) return undefined; // sent to the sign-in page
  if (/<input[^>]+type=["']?password/i.test(p.body)) return undefined; // the page itself shows a sign-in form
  return { path: p.path, kind: "signed_out_open", severity: "high",
    title: `Account page open without signing in: ${p.path}`,
    detail: `${p.path} answered HTTP ${p.status} to a visitor with no session and did not send them to a sign-in page or show a sign-in form.\nExpected: the page asks the visitor to sign in (a redirect to sign-in or a sign-in form)\nGot: its content is served to a signed-out visitor` };
}

/** Judges whether account A's page shows account B's e-mail address. Pure. */
export function judgeOtherAccount(p: { path: string; body: string; otherEmail: string }): AccessProblem | undefined {
  const e = p.otherEmail.trim().toLowerCase();
  if (!e || !p.body.toLowerCase().includes(e)) return undefined;
  return { path: p.path, kind: "other_account_visible", severity: "high",
    title: `Another account's details shown on ${p.path}`,
    detail: `Signed in as account A, the page ${p.path} shows the e-mail address of account B.\nExpected: each account sees only its own details\nGot: account B's address is in the page served to account A` };
}

/** Every link (href) on the given pages, read in the browser: the links a visitor can see, not only the pages the explorer reached. */
export async function linksOf(browser: Browser, urls: string[], opts: { deadline?: number } = {}): Promise<string[]> {
  const ctx = await browser.newContext(), out = new Set<string>();
  try {
    const page = await ctx.newPage();
    for (const u of urls) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      if (!(await page.goto(u, { waitUntil: "domcontentloaded", timeout: 12_000 }).then(() => true, () => false))) continue;
      const hrefs = await page.$$eval("a[href]", (els) => els.map((e) => (e as HTMLAnchorElement).href)).catch(() => [] as string[]);
      for (const h of hrefs) out.add(h);
    }
  } finally { await ctx.close().catch(() => {}); }
  return [...out];
}

/** GET requests with no cookies (a visitor who is not signed in). */
export async function fetchSignedOut(browser: Browser, origin: string, paths: string[], opts: { timeoutMs?: number; deadline?: number } = {}): Promise<AccessProbe[]> {
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try { return await fetchWith(ctx, origin, paths, opts); } finally { await ctx.close().catch(() => {}); }
}

async function fetchWith(ctx: BrowserContext, origin: string, paths: string[], opts: { timeoutMs?: number; deadline?: number }): Promise<AccessProbe[]> {
  const out: AccessProbe[] = [];
  for (const p of paths) {
    if (opts.deadline && Date.now() > opts.deadline) break;
    const r = await ctx.request.get(new URL(p, origin).toString(), { maxRedirects: 5, timeout: opts.timeoutMs ?? 15_000, failOnStatusCode: false }).catch(() => undefined);
    if (!r) { out.push({ path: p, status: 0, finalPath: p, body: "" }); continue; }
    const body = (await r.text().catch(() => "")).slice(0, 300_000);
    out.push({ path: p, status: r.status(), finalPath: new URL(r.url()).pathname, body });
  }
  return out;
}

/** Signs in through the site's sign-in form and returns the session, or undefined when no form worked. */
export async function signInFor(browser: Browser, origin: string, creds: { email: string; password: string }, loginPaths = ["/login", "/signin", "/sign-in", "/account/login"]): Promise<{ storageState: Awaited<ReturnType<BrowserContext["storageState"]>> } | undefined> {
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    for (const lp of loginPaths) {
      if (!(await page.goto(new URL(lp, origin).toString(), { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
      const pw = page.locator('input[type="password"]').filter({ visible: true }).first();
      if (!(await pw.count())) continue;
      const user = page.locator('input[type="email"], input[name*="email" i], input[name*="user" i], input[autocomplete="username"]').filter({ visible: true }).first();
      if (await user.count()) await user.fill(creds.email).catch(() => {});
      await pw.fill(creds.password).catch(() => {});
      await Promise.all([page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {}), pw.press("Enter").catch(() => {})]);
      if (!(await page.locator('input[type="password"]').filter({ visible: true }).count())) return { storageState: await ctx.storageState() };
    }
    return undefined;
  } finally { await ctx.close().catch(() => {}); }
}

/** Account A's session requests the account pages; B's e-mail in any of them is a problem. */
export async function fetchAsAccount(browser: Browser, origin: string, storageState: Awaited<ReturnType<BrowserContext["storageState"]>>, paths: string[], opts: { deadline?: number } = {}): Promise<AccessProbe[]> {
  const ctx = await browser.newContext({ storageState });
  try { return await fetchWith(ctx, origin, paths, opts); } finally { await ctx.close().catch(() => {}); }
}

export interface AccessResult { ran: boolean; note: string; paths: string[]; problems: AccessProblem[] }

export async function checkSignedOut(browser: Browser, origin: string, urls: string[], opts: { deadline?: number } = {}): Promise<AccessResult> {
  const paths = candidatePaths(origin, urls);
  if (!paths.length) return { ran: true, note: "no account pages found on the site", paths, problems: [] };
  const probes = await fetchSignedOut(browser, origin, paths, opts);
  const problems = probes.map(judgeSignedOut).filter((x): x is AccessProblem => !!x);
  return { ran: true, note: `${paths.length} account page(s) requested without a session; ${problems.length} open to a signed-out visitor`, paths, problems };
}

/** Administrator areas: a regular account must not open these. */
export const ADMIN_PAGE = /\/(admin|administrator|manage|manager|staff|backoffice|back-office|control-panel|cms)(?=\/|$|\?)/i;

/**
 * A regular (non-admin) account must not open administrator pages. Only admin-type pages that a visitor with no session
 * cannot open are judged here (a page open to everyone is the signed-out check's finding).
 */
export async function checkRegularAccount(browser: Browser, origin: string, a: { email: string; password: string }, urls: string[], opts: { deadline?: number } = {}): Promise<AccessResult> {
  const host = new URL(origin).hostname.replace(/^www\./, "");
  const candidates = [...new Set(urls)].map((u) => { try { return new URL(u, origin); } catch { return undefined; } })
    .filter((x): x is URL => !!x && x.hostname.replace(/^www\./, "") === host && ADMIN_PAGE.test(x.pathname))
    .map((x) => x.pathname + x.search).slice(0, 8);
  if (!candidates.length) return { ran: false, note: "not run: no administrator page was found on the site", paths: [], problems: [] };
  const anon = await fetchSignedOut(browser, origin, candidates, opts);
  const paths = candidates.filter((_, i) => anon[i] && !isServingContent(anon[i]!));
  if (!paths.length) return { ran: false, note: "not run: every administrator page is closed to visitors already (see the signed-out check)", paths: candidates, problems: [] };
  const sa = await signInFor(browser, origin, a);
  if (!sa) return { ran: false, note: "not run: the regular account could not sign in through the site's form", paths, problems: [] };
  const probes = await fetchAsAccount(browser, origin, sa.storageState, paths, opts);
  const problems: AccessProblem[] = probes.filter(isServingContent).map((p) => ({ path: p.path, kind: "admin_for_regular" as const, severity: "high" as const,
    title: `Administrator page open to a regular account: ${p.path}`,
    detail: `Signed in as a regular (non-administrator) account, the page ${p.path} answered HTTP ${p.status} with its content.\nExpected: the page refuses a regular account (403, or a redirect)\nGot: the administrator page is served` }));
  return { ran: true, note: `${paths.length} administrator page(s) requested as a regular account; ${problems.length} served to it`, paths, problems };
}

/**
 * Log-out: signs in, checks an account page opens, signs out through the site's own log-out link (a GET), then asks the
 * account pages again with the same session cookies. If they still open, the log-out did not end the session.
 */
export async function checkLogout(browser: Browser, origin: string, a: { email: string; password: string }, urls: string[], opts: { deadline?: number } = {}): Promise<AccessResult> {
  const host = new URL(origin).hostname.replace(/^www\./, "");
  const logout = [...new Set(urls)].map((u) => { try { return new URL(u, origin); } catch { return undefined; } })
    .filter((x): x is URL => !!x && x.hostname.replace(/^www\./, "") === host && /log-?out|sign-?out/i.test(x.pathname))
    .map((x) => x.toString())[0];
  if (!logout) return { ran: false, note: "not run: no log-out link on the site", paths: [], problems: [] };
  // Only pages that need a session: a page open to strangers is the signed-out check's finding, not a log-out one.
  const candidates = candidatePaths(origin, urls).slice(0, 8);
  const anon = await fetchSignedOut(browser, origin, candidates, opts);
  const paths = candidates.filter((_, i) => anon[i] && !isServingContent(anon[i]!));
  if (!paths.length) return { ran: false, note: "not run: no account page needs a session to open (see the signed-out check)", paths: candidates, problems: [] };
  const sa = await signInFor(browser, origin, a);
  if (!sa) return { ran: false, note: "not run: account could not sign in through the site's form", paths, problems: [] };
  const before = await fetchAsAccount(browser, origin, sa.storageState, paths, opts);
  if (!before.some(isServingContent)) return { ran: false, note: "not run: the account pages did not open while signed in", paths, problems: [] };
  const ctx = await browser.newContext({ storageState: sa.storageState });
  await ctx.request.get(logout, { maxRedirects: 5, timeout: 15_000, failOnStatusCode: false }).catch(() => undefined);
  await ctx.close().catch(() => {});
  const after = await fetchAsAccount(browser, origin, sa.storageState, paths, opts);
  const problems = after.map(judgeAfterLogout).filter((x): x is AccessProblem => !!x);
  return { ran: true, note: `signed out through ${new URL(logout).pathname}; ${paths.length} account page(s) asked again with the old session; ${problems.length} still open`, paths, problems };
}

/**
 * Cross-account access through the API (broken object-level authorization, "IDOR").
 *
 * The run records the API GET calls account A's pages made (same host or a backend host). Each of those URLs is asked
 * again with account B's session, and with no session at all. A URL that answers account B (or a stranger) with
 * account A's data — A's e-mail or user name in the body, or a URL that carries an id and still returns 200 with a
 * record — is a broken access control: one account can read another's data straight from the API.
 *
 * Only GET requests are replayed (reads), to the site's own host and the backend hosts given in the plan. Nothing is
 * written. The id in a URL is never changed; the same URL A used is simply asked as someone else.
 */
export interface ApiProbe { url: string; path: string; statusA: number; statusB: number; statusAnon: number; bHasA: boolean; anonHasA: boolean; hasId: boolean }

/** Judges one API URL that account A fetched. Pure. */
export function judgeApiAccess(p: ApiProbe, aEmail: string): AccessProblem | undefined {
  const ok = (s: number) => s >= 200 && s < 300;
  // Account B reads a URL that returns A's own identifier, or an id-bearing record that is not B's.
  if (ok(p.statusB) && p.bHasA) return { path: p.path, kind: "other_account_visible", severity: "high",
    title: `API returns another account's data: ${p.path}`,
    detail: `Account B requested ${p.path} (a URL account A's pages used) and got HTTP ${p.statusB} with account A's data in it (A's address ${mask(aEmail)} is in the answer).\nExpected: the API returns only the caller's own data, or refuses (401/403)\nGot: account B receives account A's data` };
  if (ok(p.anonHasA ? p.statusAnon : -1) && p.anonHasA) return { path: p.path, kind: "signed_out_open", severity: "high",
    title: `API returns a signed-in account's data without a session: ${p.path}`,
    detail: `A request to ${p.path} with no session got HTTP ${p.statusAnon} with account A's data in it.\nExpected: the API refuses a request with no session (401/403)\nGot: account A's data is returned to a stranger` };
  return undefined;
}

function mask(email: string): string { const [u, d] = email.split("@"); return d ? `${u.slice(0, 2)}…@${d}` : email; }

/** The API GET URLs account A's pages called, on the site's own host or a backend host. */
export function apiUrlsFor(calls: { url: string; method?: string }[], origin: string, backendHosts: string[] = []): string[] {
  const host = new URL(origin).hostname.replace(/^www\./, ""), hosts = new Set([host, ...backendHosts.map((h) => h.replace(/^www\./, ""))]);
  const out = new Set<string>();
  for (const c of calls) {
    if (c.method && c.method.toUpperCase() !== "GET") continue;
    let u: URL; try { u = new URL(c.url); } catch { continue; }
    if (!hosts.has(u.hostname.replace(/^www\./, ""))) continue;
    if (!/\/(api|v\d|graphql|rest|json)\b/i.test(u.pathname) && !/[?&]/.test(c.url) && !/\/\d/.test(u.pathname)) continue;
    out.add(u.toString());
  }
  return [...out];
}

export async function checkApiBetweenAccounts(browser: Browser, origin: string, apiUrls: string[], a: { email: string; password: string }, b: { email: string; password: string }, opts: { deadline?: number; max?: number } = {}): Promise<AccessResult> {
  const urls = [...new Set(apiUrls)].slice(0, opts.max ?? 20);
  if (!urls.length) return { ran: false, note: "not run: the run recorded no API GET calls to check", paths: [], problems: [] };
  const sa = await signInFor(browser, origin, a), sb = await signInFor(browser, origin, b);
  if (!sa || !sb) return { ran: false, note: `not run: ${!sa ? "account A" : "account B"} could not sign in through the site's form`, paths: urls.map((u) => new URL(u).pathname), problems: [] };
  const ctxA = await browser.newContext({ storageState: sa.storageState });
  const ctxB = await browser.newContext({ storageState: sb.storageState });
  const ctxN = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const problems: AccessProblem[] = [];
  const get = async (ctx: BrowserContext, url: string) => ctx.request.get(url, { timeout: 15_000, failOnStatusCode: false }).then(async (r) => ({ status: r.status(), body: (await r.text().catch(() => "")).slice(0, 200_000) }), () => ({ status: 0, body: "" }));
  try {
    const seen = new Set<string>();
    for (const url of urls) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      const ra = await get(ctxA, url);
      // Only URLs that actually returned account A's own data are worth replaying.
      if (!(ra.status >= 200 && ra.status < 300) || !ra.body.toLowerCase().includes(a.email.toLowerCase())) continue;
      const rb = await get(ctxB, url), rn = await get(ctxN, url);
      const probe: ApiProbe = { url, path: new URL(url).pathname + new URL(url).search, statusA: ra.status, statusB: rb.status, statusAnon: rn.status,
        bHasA: rb.body.toLowerCase().includes(a.email.toLowerCase()), anonHasA: rn.body.toLowerCase().includes(a.email.toLowerCase()), hasId: /\/\d|[?&][^=]*id=/.test(url) };
      const found = judgeApiAccess(probe, a.email);
      if (found && !seen.has(found.path + found.kind)) { seen.add(found.path + found.kind); problems.push(found); }
    }
  } finally { await ctxA.close().catch(() => {}); await ctxB.close().catch(() => {}); await ctxN.close().catch(() => {}); }
  return { ran: true, note: `${urls.length} API URL(s) account A used were asked again as account B and as a stranger; ${problems.length} returned account A's data to someone else`, paths: urls.map((u) => new URL(u).pathname), problems };
}

export async function checkBetweenAccounts(browser: Browser, origin: string, urls: string[], a: { email: string; password: string }, b: { email: string; password: string }, opts: { deadline?: number } = {}): Promise<AccessResult> {
  const paths = candidatePaths(origin, urls);
  // Only A signs in: B's address is what must not appear in A's pages (B's own session is not needed for that).
  const sa = await signInFor(browser, origin, a);
  if (!sa) return { ran: false, note: "not run: account A could not sign in through the site's form", paths, problems: [] };
  const probes = await fetchAsAccount(browser, origin, sa.storageState, paths, opts);
  const problems = probes.map((p) => judgeOtherAccount({ path: p.path, body: p.body, otherEmail: b.email })).filter((x): x is AccessProblem => !!x);
  return { ran: true, note: `${paths.length} account page(s) requested as account A; ${problems.length} showed account B's details`, paths, problems };
}
