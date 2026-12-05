import fs from "node:fs";
import path from "node:path";
import { chromium, type Page, type Request } from "playwright";
import type { Scope } from "@qa/core/types.ts";
import { assertInScope } from "@qa/core/scope.ts";
import { redact } from "@qa/core/redact.ts";
import { inspect } from "./inspect.ts";
import { gotoResilient } from "../resilient.ts";
import { classifyForm, fieldRole, normPath, pathPattern, purposeOf, slugOf, stateFingerprint, structureHash } from "@qa/core/catalog/inventory.ts";
import type { ApiCall, AuthInfo, ClickableInfo, FieldInfo, FlowEdge, FormInfo, Inventory, Observation, PageInfo, ShopFlow } from "@qa/core/catalog/types.ts";

/** Buttons the explorer must never press: orders, payments, purchases, account deletion. */
/** The action policy (packages/core/src/policy.ts) is the one place that decides what is irreversible. */
import { isIrreversible } from "@qa/core/policy.ts";
export { IRREVERSIBLE, isIrreversible } from "@qa/core/policy.ts";
// esbuild/tsx may wrap named functions with __name(); give the page a no-op so serialized helpers run.
export const NAME_SHIM = "window.__name = window.__name || function (f) { return f; };";

interface RawPage { title: string; h1: string; forms: { selector: string; fields: FieldInfo[]; submit?: ClickableInfo }[]; buttons: ClickableInfo[]; links: ClickableInfo[]; navLinks: ClickableInfo[]; revealers: ClickableInfo[]; backToLogin: ClickableInfo[]; selects: FieldInfo[]; checkboxes: FieldInfo[]; hasPassword: boolean; signature: string }

export interface DiscoverOptions {
  site: string; baseUrl: string; seeds: string[]; scope: Scope; outDir: string;
  maxPages: number; maxDepth: number; account?: string; explore: boolean; headed: boolean; allowHosts: string[];
  /** Exploration budget besides pages and depth: wall-clock seconds and browser actions (page loads, clicks, fills). */
  maxSeconds?: number; maxActions?: number;
  /** Login values resolved by the caller (e.g. from the vault). Used instead of the QA_SECRET_<ACCOUNT>_* test data. */
  credentials?: { email: string; password: string; source: string };
  ignore?: string[];   // path patterns not to visit (from clarifications.json)
  log?: (m: string) => void;
}

/** Thrown when the exploration budget runs out; the crawl stops and the inventory says which limit was hit. */
class BudgetSpent extends Error {}

export async function discover(o: DiscoverOptions): Promise<Inventory> {
  const log = o.log ?? (() => {});
  fs.mkdirSync(o.outDir, { recursive: true });
  const origin = new URL(o.baseUrl).origin;
  const questions: string[] = [];
  const states: Inventory["states"] = [];
  // ---- exploration budget ----
  const t0 = Date.now(), maxSeconds = o.maxSeconds ?? 600, maxActions = o.maxActions ?? 1000;
  let actions = 0, exhausted: string | undefined, skippedSameState = 0;
  const spend = (n = 1) => {
    if (!exhausted && actions + n > maxActions) exhausted = `action budget (${maxActions} page loads, clicks and fills)`;
    else if (!exhausted && (Date.now() - t0) / 1000 > maxSeconds) exhausted = `time budget (${maxSeconds} s)`;
    if (exhausted) throw new BudgetSpent(exhausted);
    actions += n; // counted only when the action goes ahead
  };
  const flows: FlowEdge[] = [];
  const edge = (e: FlowEdge) => { if (e.from && e.to && e.from !== e.to && !flows.some((x) => x.state === e.state && pathPattern(x.from) === pathPattern(e.from) && pathPattern(x.to) === pathPattern(e.to) && x.via === e.via)) flows.push(e); };
  const ignored = new Set<string>();
  const shotState = async (name: string) => { const f = path.join(o.outDir, `state-${name}.png`); await page.screenshot({ path: f, fullPage: true, mask: [page.locator("input[type=password]")] }).catch(() => {}); return path.basename(f); };
  const blocked = new Set<string>();
  const browser = await chromium.launch(o.headed ? { channel: process.env.QA_BROWSER_CHANNEL ?? "chrome", headless: false, slowMo: 150, args: ["--window-size=1400,900"] } : { headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 850 }, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block", reducedMotion: "reduce" });
  await context.addInitScript({ content: NAME_SHIM });
  await context.route("**/*", (route) => { try { assertInScope(route.request().url(), o.scope); return route.continue(); } catch { try { blocked.add(new URL(route.request().url()).host); } catch {} return route.abort("blockedbyclient"); } });
  const page = await context.newPage();
  context.on("page", (p) => { if (p !== page) void p.close(); });

  // API calls made by the page (xhr/fetch), with JSON shape for GET responses
  let calls: ApiCall[] = [];
  const started = new WeakMap<Request, number>();
  let inflight = 0;
  const isApi = (r: Request) => ["xhr", "fetch"].includes(r.resourceType());
  page.on("request", (r) => { started.set(r, Date.now()); if (isApi(r)) inflight++; });
  page.on("requestfinished", (r) => { if (isApi(r)) inflight = Math.max(0, inflight - 1); });
  page.on("requestfailed", (r) => { if (isApi(r)) inflight = Math.max(0, inflight - 1); });
  page.on("response", async (r) => {
    const t = r.request().resourceType(); if (t !== "xhr" && t !== "fetch") return;
    const u = new URL(r.url()); const c: ApiCall = { method: r.request().method(), url: `${u.origin}${u.pathname}`, status: r.status(), ms: Date.now() - (started.get(r.request()) ?? Date.now()) };
    if (c.method === "GET" && /json/.test(r.headers()["content-type"] ?? "")) { try { const j = await r.json(); if (j && typeof j === "object" && !Array.isArray(j)) { c.jsonKeys = Object.keys(j).slice(0, 20); if ("success" in j) c.success = (j as { success: unknown }).success; } } catch {} }
    calls.push(c);
  });
  const ev = async <T>(kind: string) => (await page.evaluate(inspect, kind)) as T;
  // wait for the page AND its API calls (slow backends: up to 20 s), so their status and timing are recorded
  const settle = async () => { await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {}); for (let t = 0; inflight > 0 && t < 40; t++) await page.waitForTimeout(500); await page.waitForTimeout(800); };
  const safeClick = async (selector: string, text = "") => {
    const label = text || (await page.locator(selector).first().innerText({ timeout: 3000 }).catch(() => ""));
    if (isIrreversible(label)) throw new Error(`refused to click "${label}" (irreversible action)`);
    spend();
    await page.locator(selector).first().click({ timeout: 6000 });
  };
  /** Click and wait for any non-GET API call it triggers (slow backends included), then read validation/alerts. */
  const submitAndObserve = async (selector: string, stateName?: string): Promise<Observation> => {
    const pending: Promise<ApiCall | null>[] = [];
    const onReq = (r: Request) => { if (r.method() !== "GET" && ["xhr", "fetch"].includes(r.resourceType())) { const t0 = Date.now(); pending.push(r.response().then((x) => (x ? { method: r.method(), url: new URL(r.url()).pathname, status: x.status(), ms: Date.now() - t0 } : null)).catch(() => null)); } };
    page.on("request", onReq);
    const lines = async () => (await page.locator("body").innerText().catch(() => "")).split(/\r?\n/).map((x) => x.trim());
    const before = new Set(await lines());
    await safeClick(selector);
    await page.waitForTimeout(1500);
    const posts = pending.length ? ((await Promise.race([Promise.all(pending), new Promise<null[]>((r) => setTimeout(() => r([]), 35000))])) as (ApiCall | null)[]) : [];
    await page.waitForTimeout(1200);
    page.off("request", onReq);
    const newText = (await lines()).filter((x) => x && x.length <= 120 && !before.has(x)).slice(0, 5);
    const evidence = stateName ? await shotState(stateName) : undefined;
    return { posts: posts.filter(Boolean) as ApiCall[], validation: await ev("validation"), landedPath: normPath(new URL(page.url()).pathname), newText, evidence };
  };

  const pages: PageInfo[] = [];
  const toForms = (raw: RawPage, revealedBy?: string): FormInfo[] => raw.forms.map((f) => ({ kind: classifyForm(f.fields, f.submit?.text), selector: f.selector, fields: f.fields, submit: f.submit, revealedBy }));
  const internal = (href?: string) => { if (!href) return undefined; try { const u = new URL(href, origin); if (u.origin !== origin) return undefined; if (/\.(png|jpe?g|gif|svg|webp|pdf|zip|ico)$/i.test(u.pathname)) return undefined; return normPath(u.pathname); } catch { return undefined; } };

  const visit = async (p: string, state: PageInfo["state"], depth: number, from: string): Promise<{ info: PageInfo; raw?: RawPage }> => {
    calls = []; inflight = 0;
    const tag = `${state}-${slugOf(p)}`;
    const base: PageInfo = { state, path: p, pattern: pathPattern(p), landedPath: p, status: 0, title: "", h1: "", purpose: "", requiresAuth: false, forms: [], buttons: [], links: [], navLinks: [], selects: [], checkboxes: [], productLinks: [], dynamic: { detected: false, notes: [] }, apiCalls: [], linkedFrom: from ? [from] : [], depth, evidence: { screenshot: "", dom: "" } };
    let status = 0;
    spend(2); // the load and the reload that detects dynamic content
    // Retries refused connections, timeouts and waking hosts before calling a page unreachable.
    const g = await gotoResilient(page, new URL(p, origin).toString(), { attempts: 3, timeout: 30000, isStopped: () => !!exhausted });
    if (g.error) { base.error = redact(g.error); questions.push(`Page ${p} could not be opened after ${g.attempts} attempts (${base.error}). Is it reachable from this machine, or does it need extra access?`); return { info: base }; }
    status = g.response?.status() ?? 0;
    await page.waitForLoadState("load", { timeout: 15000 }).catch(() => {});
    await settle();
    const r1 = await ev<RawPage>("page");
    // dynamic content: reload and compare the structural signature
    await page.reload({ waitUntil: "load", timeout: 30000 }).catch(() => {}); await settle();
    const r2 = await ev<RawPage>("page");
    const dyn = r1.signature !== r2.signature;
    const shot = path.join(o.outDir, `${tag}.png`); await page.screenshot({ path: shot, fullPage: true, mask: [page.locator("input[type=password]")] }).catch(() => {});
    const dom = path.join(o.outDir, `${tag}.dom.json`); fs.writeFileSync(dom, JSON.stringify(r2, null, 1));
    const landed = normPath(new URL(page.url()).pathname);
    const productLinks = [...new Set(r2.links.map((l) => internal(l.href)).filter((x): x is string => !!x && pathPattern(x).includes(":id")))];
    const info: PageInfo = { ...base, status, landedPath: landed, title: r2.title, h1: r2.h1, forms: toForms(r2), buttons: r2.buttons, links: r2.links.map((l) => ({ ...l, href: internal(l.href) ?? l.href })), navLinks: r2.navLinks.map((l) => ({ ...l, href: internal(l.href) ?? l.href })), selects: r2.selects, checkboxes: r2.checkboxes, productLinks,
      requiresAuth: state === "logged-out" && landed !== p && r2.hasPassword,
      dynamic: { detected: dyn, notes: dyn ? ["headings, buttons or links differed between two loads of the same page"] : [] },
      apiCalls: calls.slice(0, 40), evidence: { screenshot: path.basename(shot), dom: path.basename(dom) } };
    info.purpose = purposeOf(info);
    info.fingerprint = stateFingerprint(info);
    if (status >= 400) questions.push(`Page ${p} returned HTTP ${status}. Is this page expected to exist?`);
    return { info, raw: r2 };
  };

  const crawl = async (state: PageInfo["state"], seeds: string[]) => {
    const seen = new Set<string>(pages.filter((x) => x.state === state).map((x) => x.pattern));
    const queue = seeds.map((s) => ({ p: normPath(s), depth: 0, from: "" }));
    while (queue.length && pages.length < o.maxPages * 2) {
      const { p, depth, from } = queue.shift()!;
      if ((o.ignore ?? []).some((x) => pathPattern(p) === pathPattern(x))) { ignored.add(p); continue; }
      if (seen.has(pathPattern(p))) { const ex = pages.find((x) => x.state === state && x.pattern === pathPattern(p)); if (ex && from && !ex.linkedFrom.includes(from)) ex.linkedFrom.push(from); continue; }
      if (pages.filter((x) => x.state === state).length >= o.maxPages) { questions.push(`Page limit (${o.maxPages}) reached in state ${state}; some pages were not discovered.`); break; }
      seen.add(pathPattern(p));
      log(`  [${state}] ${p}`);
      const { info } = await visit(p, state, depth, from);
      if (info.landedPath !== p) edge({ state, from: p, to: info.landedPath, via: "redirect" });
      const twin = info.fingerprint ? pages.find((x) => x.state === state && x.fingerprint === info.fingerprint && !x.error) : undefined;
      pages.push(info);
      if (info.requiresAuth) { if (!seen.has(pathPattern(info.landedPath))) queue.push({ p: info.landedPath, depth, from: p }); continue; }
      if (twin) { info.sameAs = twin.path; skippedSameState++; log(`    same page state as ${twin.path}: its links are not explored again`); continue; }
      // every in-site link is a flow step, also to pages already queued or seen (seeds, pages linked from several places)
      for (const l of [...info.navLinks, ...info.links]) if (l.href?.startsWith("/")) edge({ state, from: p, to: l.href, via: "link", label: l.text });
      if (depth >= o.maxDepth) continue;
      const next = [...info.navLinks, ...info.links].map((l) => l.href).filter((h): h is string => !!h && h.startsWith("/"));
      for (const n of next) if (!seen.has(pathPattern(n))) queue.push({ p: n, depth: depth + 1, from: p });
    }
  };

  const auth: AuthInfo = {};
  let credentialSource: string | undefined;
  let shop: ShopFlow | undefined;
  try {
    log("discovery: logged-out crawl");
    await crawl("logged-out", ["/", ...o.seeds]);
    // ---- login / sign-up forms ----
    // the real login page is the one that is NOT a redirect (redirecting pages only show the login page's forms)
    const loginPage = pages.find((p) => p.state === "logged-out" && !p.requiresAuth && p.forms.some((f) => f.kind === "login")) ?? pages.find((p) => p.state === "logged-out" && p.forms.some((f) => f.kind === "login"));
    if (loginPage) {
      auth.loginPath = loginPage.path;
      auth.login = loginPage.forms.find((f) => f.kind === "login");
      const lp = new URL(loginPage.path, origin).toString();
      const fresh = async () => { spend(); await page.goto(lp, { waitUntil: "load", timeout: 30000 }); await settle(); };
      if (auth.login?.submit) {
        log("discovery: login form validation states");
        await fresh(); auth.emptyLogin = await submitAndObserve(auth.login.submit.selector, "login-empty-submit");
        states.push({ page: loginPage.path, state: "validation-error", note: `login submitted empty: ${[...auth.emptyLogin.validation.invalid, ...auth.emptyLogin.validation.alerts, ...(auth.emptyLogin.newText ?? [])].join(" | ") || "no message"}`, evidence: auth.emptyLogin.evidence });
        if (auth.emptyLogin.posts[0]) auth.loginApi = auth.emptyLogin.posts[0].url;
        const email = auth.login.fields.find((f) => fieldRole(f) === "email");
        if (email) { await fresh(); await page.locator(email.selector).first().fill("not-an-email"); auth.badEmailLogin = await submitAndObserve(auth.login.submit.selector, "login-bad-email"); states.push({ page: loginPage.path, state: "validation-error", note: `malformed email: ${[...auth.badEmailLogin.validation.invalid, ...auth.badEmailLogin.validation.alerts, ...(auth.badEmailLogin.newText ?? [])].join(" | ") || "no message"}`, evidence: auth.badEmailLogin.evidence }); if (!auth.loginApi && auth.badEmailLogin.posts[0]) auth.loginApi = auth.badEmailLogin.posts[0].url; }
      }
      // sign-up form revealed on the same page ("Create Account")
      await fresh();
      const raw = await ev<RawPage>("page");
      const rev = raw.revealers[0];
      if (rev) {
        await safeClick(rev.selector, rev.text); await page.waitForTimeout(800);
        const after = await ev<RawPage>("page");
        const su = toForms(after, rev.selector).find((f) => f.kind === "signup");
        if (su) {
          auth.signup = su; loginPage.forms.push(su);
          if (su.submit) { log("discovery: sign-up form validation state"); auth.emptySignup = await submitAndObserve(su.submit.selector, "signup-empty-submit"); states.push({ page: loginPage.path, state: "validation-error", note: `sign-up submitted empty: ${[...auth.emptySignup.validation.invalid, ...auth.emptySignup.validation.alerts, ...(auth.emptySignup.newText ?? [])].join(" | ") || "no message"}`, evidence: auth.emptySignup.evidence }); if (auth.emptySignup.posts[0]) auth.signupApi = auth.emptySignup.posts[0].url; }
        } else questions.push(`"${rev.text}" on ${loginPage.path} did not reveal a sign-up form. Where is registration done?`);
      }
    } else questions.push("No login form was found. If the site has accounts, which page holds the login form?");
    const regPage = pages.find((p) => p.state === "logged-out" && p.forms.some((f) => f.kind === "signup") && !auth.signup);
    if (regPage) { auth.signup = regPage.forms.find((f) => f.kind === "signup"); }

    // ---- logged-in state (only with an account from the user's test data) ----
    if ((o.account || o.credentials) && auth.login?.submit && auth.loginPath) {
      const A = (o.account ?? "").toUpperCase();
      const em = o.credentials?.email ?? process.env[`QA_SECRET_${A}_EMAIL`], pw = o.credentials?.password ?? process.env[`QA_SECRET_${A}_PASSWORD`];
      credentialSource = o.credentials ? o.credentials.source : `test data (${o.account})`;
      if (!em || !pw) questions.push(`Account "${o.account}" has no QA_SECRET_${A}_EMAIL / _PASSWORD in the test data; logged-in pages were not discovered.`);
      else {
        log(`discovery: logging in with ${credentialSource}`);
        spend(3);
        await page.goto(new URL(auth.loginPath, origin).toString(), { waitUntil: "load", timeout: 30000 }); await settle();
        const ef = auth.login.fields.find((f) => fieldRole(f) === "email"), pf = auth.login.fields.find((f) => fieldRole(f) === "password");
        if (ef && pf) {
          await page.locator(ef.selector).first().fill(em); await page.locator(pf.selector).first().fill(pw);
          const ob = await submitAndObserve(auth.login.submit.selector, "logged-in-landing");
          if (ob.posts[0]) auth.loginApi = ob.posts[0].url;
          const ok = ob.landedPath !== auth.loginPath;
          if (ok) edge({ state: "logged-out", from: auth.loginPath, to: ob.landedPath, via: "form", label: auth.login.submit.text || "log in" });
          auth.loggedIn = { ok, landedPath: ob.landedPath, note: ok ? `login succeeded, landed on ${ob.landedPath}` : `login did not leave ${auth.loginPath}; API: ${ob.posts.map((x) => `${x.method} ${x.url} HTTP ${x.status} in ${x.ms} ms`).join("; ") || "no call"}; page said: ${[...ob.validation.alerts].join(" | ") || "nothing"}` };
          states.push({ page: ob.landedPath, state: ok ? "logged-in" : "login-failed", note: auth.loggedIn.note, evidence: ob.evidence });
          if (ok) {
            log("discovery: logged-in crawl");
            const targets = pages.filter((p) => p.state === "logged-out" && p.path !== auth.loginPath).map((p) => p.path);
            await crawl("logged-in", [ob.landedPath, "/", ...targets]);
          } else questions.push(`Login with ${credentialSource} failed (${auth.loggedIn.note}). Are the credentials valid, and is the backend up?`);
        }
      }
    } else if (pages.some((p) => p.requiresAuth)) questions.push("Some pages need login. Re-run discovery with --account <name> (values from testdata.local.json), or with --vault-email / --vault-password (names of vault secrets), to inventory them.");

    // ---- shop exploration: product -> variant -> cart -> checkout (never pays or orders) ----
    if (o.explore) shop = await exploreShop();
  } catch (e) {
    if (!(e instanceof BudgetSpent)) throw e;
    log(`discovery: stopped, the ${e.message} was used up`);
    questions.push(`Exploration stopped early: the ${e.message} ran out. Raise --max-seconds / --max-actions, or narrow the seeds, to discover the rest.`);
  } finally { await context.close(); await browser.close(); }

  async function exploreShop(): Promise<ShopFlow | undefined> {
    const state: PageInfo["state"] = pages.some((p) => p.state === "logged-in") ? "logged-in" : "logged-out";
    const listing = pages.filter((p) => p.state === state && p.productLinks.length > 0).sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))[0];
    if (!listing) { if (pages.length) questions.push("No product links were found, so the product/cart/checkout flow was not explored. Is this a shop, and where are products listed?"); return undefined; }
    const s: ShopFlow = { statePath: listing.path, state, notes: [] };
    s.productPath = listing.productLinks[0];
    s.productLinkPrefix = s.productPath.slice(0, s.productPath.lastIndexOf("/") + 1);
    log(`discovery: shop flow via ${s.productPath}`);
    await page.goto(new URL(s.productPath, origin).toString(), { waitUntil: "load", timeout: 30000 }); await settle();
    const raw = await ev<RawPage>("page");
    s.productName = raw.h1;
    const v = await ev<{ label: string; options: ClickableInfo[] } | null>("variants");
    if (v && v.options.length) s.variants = v; else s.notes.push("no size/colour selector found on the product page");
    edge({ state, from: listing.path, to: s.productPath, via: "link", label: "a product" });
    s.addToCart = raw.buttons.find((b) => /add\s+to\s+(cart|bag|basket)/i.test(b.text));
    const cc = await ev<{ selector: string; value: number; cartHref?: string } | null>("cartcount");
    if (cc) { s.cartPath = internal(cc.cartHref); if (cc.selector) s.cartCount = { selector: cc.selector, before: cc.value }; }
    if (!s.addToCart) { questions.push(`No "Add to cart" button was found on ${s.productPath}. How are products added to the cart?`); return s; }
    if (s.cartPath) { // cart state BEFORE adding (empty or already populated by earlier activity)
      await page.goto(new URL(s.cartPath, origin).toString(), { waitUntil: "load", timeout: 30000 }); await settle();
      const t = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
      states.push({ page: s.cartPath, state: (s.cartCount?.before ?? 0) === 0 ? "empty" : "populated", note: `cart before adding (count ${s.cartCount?.before ?? 0}): ${t}`, evidence: await shotState("cart-before") });
      await page.goto(new URL(s.productPath, origin).toString(), { waitUntil: "load", timeout: 30000 }); await settle();
    }
    // 1) add without choosing a variant: is it blocked?
    if (s.variants) {
      await safeClick(s.addToCart.selector, s.addToCart.text); await page.waitForTimeout(2000);
      const val = await ev<{ invalid: string[]; alerts: string[] }>("validation");
      const n = s.cartCount ? Number((await page.locator(s.cartCount.selector).first().innerText({ timeout: 3000 }).catch(() => "0")).replace(/\D/g, "") || 0) : undefined;
      if (s.cartCount) s.cartCount.afterNoVariant = n;
      s.noVariantBlocked = s.cartCount ? n === s.cartCount.before : undefined;
      s.noVariantMessage = val.alerts[0];
    }
    // 2) choose the first variant and add
    if (s.variants) { const opt = s.variants.options[0]; if (opt.selector.includes(">>option=")) { const [sel, label] = opt.selector.split(">>option="); await page.locator(sel).selectOption({ label }); } else await safeClick(opt.selector, opt.text); await page.waitForTimeout(500); }
    await safeClick(s.addToCart.selector, s.addToCart.text);
    await page.waitForTimeout(2500);
    if (s.cartCount) s.cartCount.after = Number((await page.locator(s.cartCount.selector).first().innerText({ timeout: 3000 }).catch(() => "0")).replace(/\D/g, "") || 0);
    s.notes.push("discovery added one item to the cart of the test account (approved by the user); the regression run removes it again if a remove control exists");
    // 3) cart
    if (!s.cartPath) { questions.push("No cart link was found in the header. Where is the cart page?"); return s; }
    await page.goto(new URL(s.cartPath, origin).toString(), { waitUntil: "load", timeout: 30000 }); await settle();
    const cartRaw = await ev<RawPage>("page");
    edge({ state, from: s.productPath!, to: s.cartPath, via: "button", label: s.addToCart.text });
    s.cartHasProduct = !!s.productName && (await page.locator("body").innerText()).includes(s.productName);
    states.push({ page: s.cartPath, state: "populated", note: `cart after adding one item (count ${s.cartCount?.after ?? "?"})${s.cartHasProduct ? `, shows "${s.productName}"` : ""}`, evidence: await shotState("cart-after") });
    s.totals = await ev<ShopFlow["totals"]>("totals");
    s.cartRemove = (await ev<ClickableInfo | null>("cartremove")) ?? undefined;
    s.checkout = cartRaw.buttons.find((b) => /checkout|proceed/i.test(b.text) && !isIrreversible(b.text));
    // 4) checkout (inspect only)
    if (s.checkout) {
      await safeClick(s.checkout.selector, s.checkout.text); await settle();
      s.checkoutPath = normPath(new URL(page.url()).pathname);
      edge({ state, from: s.cartPath, to: s.checkoutPath, via: "button", label: s.checkout.text });
      const co = await ev<RawPage>("page");
      const addr = toForms(co).find((f) => f.kind === "address") ?? toForms(co)[0];
      s.addressFields = addr?.fields ?? [];
      s.paymentOptions = await ev<ClickableInfo[]>("payment");
      s.placeOrder = co.buttons.find((b) => /place\s*(the\s*)?order/i.test(b.text)); // recorded only: discovery never presses it
      await page.screenshot({ path: path.join(o.outDir, `${state}-checkout.png`), fullPage: true }).catch(() => {});
      s.notes.push("checkout was inspected only: no order was placed and no payment was attempted");
    } else questions.push(`No checkout button was found on ${s.cartPath}.`);
    const orders = pages.find((p) => p.state === state && /order/i.test(p.path) && !/place|checkout/i.test(p.path));
    if (orders) { s.ordersPath = orders.path; s.trackOrder = orders.buttons.find((b) => /track/i.test(b.text)); if (!s.trackOrder) s.notes.push(`no "Track Order" button on ${orders.path} (the account may have no orders yet)`); }
    // leave the test account's cart as it was
    if (s.cartRemove) { await page.goto(new URL(s.cartPath, origin).toString(), { waitUntil: "load", timeout: 30000 }).catch(() => {}); await settle(); await page.locator(s.cartRemove.selector).first().click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1500); }
    return s;
  }

  const inv: Inventory = {
    site: o.site, baseUrl: o.baseUrl, discoveredAt: new Date().toISOString(), tool: "discovery-1", account: o.account,
    limits: { maxPages: o.maxPages, maxDepth: o.maxDepth }, allowHosts: [...o.allowHosts].sort(),
    pages: pages.sort((a, b) => `${a.state}${a.path}`.localeCompare(`${b.state}${b.path}`)),
    auth, shop, blockedHosts: [...blocked].sort(), states, ignored: [...ignored].sort(), questions: [...new Set(questions)],
    flows, credentialSource,
    budget: { limits: { maxPages: o.maxPages, maxDepth: o.maxDepth, maxSeconds, maxActions }, used: { pages: pages.length, actions, seconds: Math.round((Date.now() - t0) / 1000) }, exhausted, skippedSameState },
    structureHash: "", evidenceDir: path.relative(process.cwd(), o.outDir).split(path.sep).join("/"), // relative: no local user paths in committed files
  };
  if (inv.blockedHosts.length) inv.questions.push(`Requests to ${inv.blockedHosts.join(", ")} were blocked by scope. If the site needs them, add them with --allow-hosts.`);
  inv.structureHash = structureHash(inv);
  return inv;
}
