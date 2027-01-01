import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ElementHandle, Locator, Page } from "playwright";
import { parse } from "yaml";
import { gotoResilient, clickResilient, fillResilient } from "../resilient.ts";
import { annotatedScreenshot } from "../annotate.ts";
import { observePage } from "./observe.ts";
import { enumerate, scrollOnce } from "./enumerate.ts";
import { kindOf, type TestData } from "./data.ts";
import type { Finding } from "./graph.ts";
import { isShareLink, refusesPrograms } from "./survey.ts";

/**
 * Site profiles and the guided journey. A site profile (playbooks/sites/<host>.yaml) says what one particular site
 * must do, as data, in two parts:
 *
 * - require_sign_in: pages a signed-out visitor must be sent to sign-in from. Each is opened before the run signs in;
 *   one that shows its content instead is a defect, with the screenshot.
 * - journey: the walk a person would take, step by step (visit pages and list their controls, open items of a section,
 *   try the filters and sorting, search, add to cart, check the cart, check out, pay, see and track the order, open
 *   the footer links, the profile pages). Each step type is generic code that finds what it needs from the page's
 *   structure and the names on it; nothing in the engine is about one site.
 *
 * Every failed step attaches a screenshot with the element involved ringed in red and pointed at by an arrow.
 */
export type JourneyStep =
  | { visit: string[] }
  | { open_items: { section: string; count?: number; path?: string } }
  | { filters: { path?: string; sizes?: ("phone" | "tablet" | "desktop")[] } }
  | { sort: { path?: string } }
  | { search: { open_result?: boolean; add_to_cart?: boolean } | null }
  | { add_to_cart: { from?: string; another?: boolean } | null }
  | { cart: { quantity?: boolean } | null }
  | { checkout: { payment?: string[]; orders_path?: string; phone?: string } | null }
  | { orders: Record<string, never> | null }
  | { footer: { path?: string } | null }
  | { profile: { links?: string[] } | null };
export interface SiteProfile { site: string; requireSignIn?: string[]; journey: JourneyStep[]; exploreRest: boolean; file: string; /** false: no walk-through for this site. */ survey?: boolean }
const STEP_KINDS = ["visit", "open_items", "filters", "sort", "search", "add_to_cart", "cart", "checkout", "orders", "footer", "profile"];

/**
 * Razorpay's TEST-MODE values (they work only with a test key, rzp_test_; nothing is charged). Used only when the
 * site's own code proves test mode; a live key is never given a card. Each can be overridden in .env.
 */
export const RAZORPAY_TEST = {
  /** The mobile number: the same one the delivery form got (QA_TEST_PHONE), else Razorpay's test number. */
  phone: (process.env.QA_RAZORPAY_TEST_PHONE ?? process.env.QA_TEST_PHONE ?? "9999999999").trim(),
  cards: [
    { network: "Visa", number: (process.env.QA_RAZORPAY_TEST_CARD ?? "4386 2894 0766 0153").replace(/\s/g, "") },
    { network: "Mastercard", number: (process.env.QA_RAZORPAY_TEST_CARD_2 ?? "5267 3181 8797 5449").replace(/\s/g, "") },
  ],
  cvv: process.env.QA_RAZORPAY_TEST_CVV ?? "123",
  /** Test mode sends no SMS and accepts any OTP: "Skip OTP" is used when offered, else this. */
  otp: process.env.QA_RAZORPAY_TEST_OTP ?? "123456",
  /** A month two years ahead of today, as MMYY (always in the future). */
  expiry: (now = new Date()) => (process.env.QA_RAZORPAY_TEST_EXPIRY?.replace(/\D/g, "") || `${String(now.getMonth() + 1).padStart(2, "0")}${String((now.getFullYear() + 2) % 100).padStart(2, "0")}`),
};

export const SITE_DIR = fileURLToPath(new URL("../../../../playbooks/sites/", import.meta.url));
/** Profiles, cases and plans of real sites, kept on this computer only (git-ignored); they win over the shipped ones. */
export const PRIVATE_SITE_DIR = fileURLToPath(new URL("../../../../targets-private/sites/", import.meta.url));
/** The folder that holds this host's files (<host>.yaml, .cases.json, .plan.*): the private one when it has any. */
export function siteDir(host: string, priv = PRIVATE_SITE_DIR): string {
  const h = `${host.replace(/^www\./, "")}.`;
  try { if (fs.readdirSync(priv).some((f) => f.startsWith(h) && /^(yaml|cases\.json|plan\.\w+)$/.test(f.slice(h.length)))) return priv; } catch { /* no private folder */ }
  return SITE_DIR;
}
/** The profile of this host, if there is one (<host>.yaml in siteDir). Mistakes are errors naming the file. */
export function loadSiteProfile(host: string, dir = siteDir(host)): SiteProfile | undefined {
  const file = path.join(dir, `${host.replace(/^www\./, "")}.yaml`);
  if (!fs.existsSync(file)) return undefined;
  const raw = parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>, where = path.basename(file);
  for (const k of Object.keys(raw ?? {})) if (!["site", "require_sign_in", "journey", "explore_rest", "survey"].includes(k)) throw new Error(`${where}: unknown key "${k}"`);
  const journey = (raw.journey ?? []) as JourneyStep[];
  if (!Array.isArray(journey)) throw new Error(`${where}: journey is a list of steps`);
  for (const [i, st] of journey.entries()) { const k = Object.keys(st ?? {}); if (k.length !== 1 || !STEP_KINDS.includes(k[0])) throw new Error(`${where} journey[${i}]: a step is one of ${STEP_KINDS.join(", ")}`); }
  const req = raw.require_sign_in as string[] | undefined;
  if (req !== undefined && (!Array.isArray(req) || req.some((x) => typeof x !== "string" || !x.startsWith("/")))) throw new Error(`${where}: require_sign_in is a list of paths starting with /`);
  return { site: String(raw.site ?? host), requireSignIn: req, journey, exploreRest: raw.explore_rest !== false, file, ...(raw.survey === false ? { survey: false } : {}) };
}

export interface JourneyResult { step: string; name: string; result: "pass" | "fail" | "skipped"; details: string[]; url?: string; screenshot?: string; /** The assertions that decided it (explore/assertions.ts). */ assertions?: { id: string; expected: string; actual: string; passed: boolean }[] }
export interface JourneyContext {
  page: Page; origin: string; data?: TestData; evidenceDir?: string; say: (l: string) => void; deadline: number;
  /** Orders this run may place: "off", Cash on Delivery, or a gateway in test mode (proved by the site's own scripts). */
  orders: "off" | "cod" | "test" | "auto";
  /** Script sources the site itself loaded (its own origin): where a test-mode payment key is looked for. */
  siteScripts: () => string[];
  /** JSON answers the site got from its servers, newest last (the order's real payment state is read from them). */
  siteJson: () => { url: string; body: string }[];
  /** The order placed by the journey (the item's name), for the orders and profile steps. */
  state: { item?: string; ordered?: boolean; productUrl?: string; cart?: { name: string; url: string }[] };
  /** false when signing in failed: the steps behind the login are skipped (not reported as the site's defects). */
  signedIn?: boolean;
  /** The account the run signed up or logged in with: its name and email are used in the delivery form and at the gateway. */
  account?: { name?: string; email?: string };
  /** Lets new windows stay open (a payment gateway's test bank page) while true. */
  allowPopups?: (on: boolean) => void;
  /** Stops between steps when true (a person stopped the run). */
  isStopped?: () => boolean;
  /** Called after every recorded step with the results so far (for the partial report). */
  onStep?: (results: JourneyResult[]) => void;
  /** The state graph: a page the journey opened (recorded with its controls), and a control it used there. */
  onPage?: (why: string) => Promise<void>;
  onUse?: (name: string, why: string) => void;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const settle = async (page: Page) => { await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {}); await page.waitForTimeout(400); };
const shim = (page: Page) => page.evaluate("window.__name = window.__name || function (x) { return x; }").catch(() => {});

/** The product cards on the page: links to a product page, with the name and the price shown on the card. */
async function productCards(page: Page): Promise<{ href: string; name: string; price?: number }[]> {
  await shim(page);
  return page.evaluate(() => {
    const out: { href: string; name: string; price?: number }[] = [], seen = new Set<string>();
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
      if (!/\/product(s)?\/|\/item\/|\/p\//i.test(a.pathname) || seen.has(a.href)) continue;
      const r = a.getBoundingClientRect(); if (r.width < 20 || r.height < 20) continue;
      seen.add(a.href);
      const text = (a.innerText || "").replace(/\s+/g, " ").trim();
      const price = /(?:₹|rs\.?|inr|\$|€|£)\s*([\d,]+(?:\.\d+)?)/i.exec(text)?.[1] ?? /\b(\d{2,7}(?:\.\d{1,2})?)\b(?!.*\d)/.exec(text)?.[1];
      const name = text.replace(/(?:₹|rs\.?|inr|\$|€|£)\s*[\d,]+(?:\.\d+)?/gi, "").trim();
      out.push({ href: a.href, name, price: price ? Number(price.replace(/,/g, "")) : undefined });
    }
    return out;
  }).catch(() => []);
}

export async function runJourney(profile: SiteProfile, x: JourneyContext): Promise<{ results: JourneyResult[]; findings: Finding[] }> {
  const { page, origin } = x, results: JourneyResult[] = [], findings: Finding[] = [];
  let shots = 0;
  const shoot = async (label: string, targets: (ElementHandle | null | undefined)[] = []) => {
    if (!x.evidenceDir) return undefined;
    fs.mkdirSync(x.evidenceDir, { recursive: true });
    const f = path.join(x.evidenceDir, `journey-${++shots}.png`);
    await annotatedScreenshot(page, f, label, targets.filter((t): t is ElementHandle => !!t));
    return fs.existsSync(f) ? f : undefined;
  };
  /** Records a step; a failure becomes a finding with a ringed screenshot. */
  const record = async (step: string, name: string, result: JourneyResult["result"], details: string[], fail?: { expected: string; actual: string; targets?: (ElementHandle | null | undefined)[] }) => {
    const r: JourneyResult = { step, name, result, details, url: page.url() };
    if (result === "fail" && fail) {
      r.screenshot = await shoot(`${name}: ${fail.actual}`.slice(0, 150), fail.targets);
      findings.push({ kind: "fail", playbook: "journey", check: step, description: name, expected: fail.expected, actual: fail.actual, url: page.url(), screenshot: r.screenshot, elementName: name });
    }
    results.push(r); x.onStep?.(results);
    x.say(`journey · ${name}: ${result}${details.length ? ` (${details.join("; ").slice(0, 220)})` : ""}${fail ? ` — expected ${fail.expected}; got ${fail.actual}` : ""}`);
  };
  const open = async (p: string, why = "the journey opened it") => { const g = await gotoResilient(page, new URL(p, origin).toString()); await settle(page); await observePage(page).catch(() => {}); if (!g.error) await x.onPage?.(why); return !g.error; };
  /** A control the journey used on the current page (marked in the state graph). */
  const used = (name: string, why: string) => { if (name) x.onUse?.(norm(name).slice(0, 80), why); };
  /** The first VISIBLE control with this text: buttons and links first, then any other element (hidden copies are skipped). */
  const byText = (re: RegExp) => page.locator("button, a, [role=button], [role=link], [role=menuitem]").filter({ hasText: re, visible: true })
    .or(page.locator("[onclick], span, p, li, label, div").filter({ hasText: re, visible: true }).filter({ hasNot: page.locator("button, a, div div div") })).first();
  /** Ticks or unticks a checkbox once, waiting for the page to update it (no double clicks on slow re-renders). */
  const setBox = async (box: Locator, want: boolean) => {
    if ((await box.isChecked().catch(() => !want)) === want) return true;
    await box.click({ timeout: 4000 }).catch(() => box.evaluate((el) => (el as HTMLElement).click()).catch(() => {}));
    for (let i = 0; i < 10 && (await box.isChecked().catch(() => !want)) !== want; i++) await page.waitForTimeout(150);
    if ((await box.isChecked().catch(() => !want)) !== want) { await box.evaluate((el) => (el as HTMLInputElement).closest("label")?.click()).catch(() => {}); await page.waitForTimeout(600); }
    return (await box.isChecked().catch(() => !want)) === want;
  };
  const timeLeft = () => x.deadline - Date.now() > 20_000;
  const SIZES = /^\s*(XXS|XS|S|M|L|XL|XXL|XXXL|\d{1,2})\s*$/;
  const badge = async () => Number((await page.evaluate(() => { const a = Array.from(document.querySelectorAll<HTMLElement>('a[href*="cart" i], [aria-label*="cart" i], [class*="cart" i]')); for (const el of a) { const m = /\d+/.exec(el.innerText || ""); if (m) return m[0]; } return ""; }).catch(() => "")) || 0);
  /** Opens an item's page and adds it to the cart (choosing a size when asked); a pass needs the cart count to go up. */
  const addToCart = async (href: string, label: string) => {
    await open(href);
    const name = norm(await page.locator("h1").first().innerText().catch(() => "")) || new URL(href).pathname;
    const before = await badge();
    const sizes = page.locator("button").filter({ hasText: SIZES, visible: true });
    const chose = (await sizes.count().catch(() => 0)) ? norm(await sizes.first().innerText().catch(() => "")) : "";
    if (chose) { await sizes.first().click({ timeout: 4000 }).catch(() => {}); used(chose, "size for the cart"); }
    const add = page.getByRole("button", { name: /add to (cart|bag)/i }).filter({ visible: true }).first().or(byText(/add to (cart|bag)/i)).first();
    const addH = await add.elementHandle().catch(() => null);
    used(norm(await add.innerText().catch(() => "Add to cart")), label);
    const ok = (await clickResilient(add, 6000)).ok; await settle(page);
    const after = await badge(), toast = norm(await page.locator('[role=alert], [class*="toast" i]').first().innerText().catch(() => ""));
    const added = ok && (after > before || /added/i.test(toast));
    const what = `"${name}"${chose ? `, size ${chose}` : ""}: cart ${before} → ${after}${toast ? `; message "${toast.slice(0, 60)}"` : ""}`;
    if (added) { (x.state.cart ??= []).push({ name, url: href }); x.state.item ??= name; x.state.productUrl ??= href; await record("add_to_cart", label, "pass", [what]); }
    else await record("add_to_cart", label, "fail", [chose ? `size ${chose} chosen` : "no size choice found"], { expected: "the cart count goes up (or a message says it was added)", actual: what, targets: [addH] });
    return added;
  };
  /** The cart's total as shown (subtotal or total), if any. */
  const cartTotal = async () => { const t = norm(await page.locator("body").innerText().catch(() => "")); const m = /(?:sub ?total|total)[^₹$]{0,40}[₹$]\s*([\d,]+(?:\.\d+)?)/i.exec(t); return m ? Number(m[1].replace(/,/g, "")) : undefined; };
  /** The first cart row's + and − quantity buttons (marked for clicking) and the quantity between them. */
  const qtyInfo = async () => { await shim(page); return page.evaluate(() => {
    document.querySelectorAll("[data-qa-plus],[data-qa-minus]").forEach((el) => { el.removeAttribute("data-qa-plus"); el.removeAttribute("data-qa-minus"); });
    const label = (el: Element) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${(el as HTMLImageElement).alt ?? ""} ${(el as HTMLImageElement).src ?? ""}`;
    const isPlus = (el: Element) => /^\s*\+\s*$/.test(el.textContent || "") || /increase|increment|plus|add one/i.test(label(el));
    const isMinus = (el: Element) => /^\s*[-−–]\s*$/.test(el.textContent || "") || /decrease|decrement|minus|remove one/i.test(label(el));
    const shown = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4; };
    const all = Array.from(document.querySelectorAll<HTMLElement>("main *, body *")).filter((el) => el.children.length <= 1 && shown(el));
    const plus = all.find(isPlus); if (!plus) return null;
    let row: HTMLElement | null = plus.parentElement;
    for (let i = 0; i < 4 && row && !Array.from(row.querySelectorAll("*")).some((e) => e !== plus && isMinus(e)); i++) row = row.parentElement;
    const minus = row ? Array.from(row.querySelectorAll<HTMLElement>("*")).find((e) => shown(e) && isMinus(e)) : undefined;
    const input = row?.querySelector<HTMLInputElement>("input[type=number], input:not([type])");
    const between = minus && minus.nextElementSibling && minus.nextElementSibling !== plus ? minus.nextElementSibling : plus.previousElementSibling;
    const q = input?.value || (between && !isMinus(between) ? (between.textContent || "").trim() : "");
    plus.setAttribute("data-qa-plus", "1"); minus?.setAttribute("data-qa-minus", "1");
    return { qty: /^\d{1,3}$/.test(q) ? Number(q) : undefined, hasMinus: !!minus };
  }).catch(() => null); };

  for (const st of profile.journey) {
    if (x.isStopped?.()) { results.push({ step: Object.keys(st)[0], name: Object.keys(st)[0], result: "skipped", details: ["the run was stopped"] }); continue; }
    if (!timeLeft()) { results.push({ step: Object.keys(st)[0], name: Object.keys(st)[0], result: "skipped", details: ["the run's time ran out"] }); continue; }
    // Signing in failed on a site that needs it: every page sends us to sign in, which says nothing about the site.
    if (x.signedIn === false && profile.requireSignIn?.length) { results.push({ step: Object.keys(st)[0], name: Object.keys(st)[0], result: "skipped", details: ["not signed in (the sign-in did not work), and these pages need signing in"] }); x.onStep?.(results); continue; }
    try {
      // ---- visit pages: scroll each once, slowly, and list its controls; check its layout on a phone and a desktop ----
      if ("visit" in st) for (const p of st.visit) {
        if (!(await open(p))) { await record("visit", `Open ${p}`, "fail", [], { expected: "the page opens", actual: "it did not open" }); continue; }
        await scrollOnce(page);
        const e = await enumerate(page, { scroll: false });
        const count = (r: RegExp) => e.elements.filter((el) => r.test(el.role)).length;
        const details = [`${e.elements.length} control(s): ${count(/^link$/)} link(s), ${count(/button/)} button(s), ${count(/textbox|searchbox|combobox/)} field(s)${e.expanded.length ? `, ${e.expanded.length} menu(s)/panel(s) opened` : ""}`];
        if (/\/(login|signin|sign-in)\b/i.test(new URL(page.url()).pathname) && !/login|signin/.test(p)) { await record("visit", `Open ${p}`, "fail", details, { expected: `${p} opens for a signed-in user`, actual: `it sent the signed-in user to ${new URL(page.url()).pathname}` }); continue; }
        // Layout on a phone (390 px) and a desktop (1366 px): nothing wider than the screen, no controls on top of each other.
        const problems: string[] = [], offenders: ElementHandle[] = [];
        const view = page.viewportSize() ?? { width: 1366, height: 850 };
        for (const vp of [{ name: "phone", width: 390, height: 844 }, { name: "desktop", width: 1366, height: 850 }]) {
          await page.setViewportSize({ width: vp.width, height: vp.height }); await page.waitForTimeout(500);
          await shim(page);
          const lay = await page.evaluate(() => {
            const W = document.documentElement.clientWidth, wide: string[] = [], overlaps: string[] = [];
            // Really visible: not hidden by itself or an ancestor (a carousel's other slides are opacity 0 or off screen).
            const vis = (el: Element) => { const r = el.getBoundingClientRect(); if (r.width <= 2 || r.height <= 2 || r.bottom < 0 || r.right < 0 || r.left > innerWidth + 1) return false; const cv = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility; return cv ? cv.call(el, { checkOpacity: true, checkVisibilityCSS: true }) : getComputedStyle(el).visibility !== "hidden"; };
            /** On top at its centre: the element (or one inside it) is what a tap there hits. */
            const onTop = (el: Element) => { const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; if (y < 0 || y > innerHeight) return true; const hit = document.elementFromPoint(x, y); return !!hit && (el === hit || el.contains(hit) || hit.contains(el)); };
            const all = Array.from(document.querySelectorAll<HTMLElement>("body *")).filter((el) => el.children.length === 0 && vis(el) && (el.innerText || "").trim() && getComputedStyle(el).position !== "fixed");
            for (const el of all) { const r = el.getBoundingClientRect(); if (r.right > W + 2 && r.left < W) { el.setAttribute("data-qa-wide", "1"); wide.push((el.innerText || el.tagName).trim().slice(0, 40)); } }
            const ctrls = Array.from(document.querySelectorAll<HTMLElement>("a[href], button, input, select, [role=button]")).filter(vis).slice(0, 300);
            for (let i = 0; i < ctrls.length; i++) for (let j = i + 1; j < ctrls.length; j++) {
              const a = ctrls[i], b = ctrls[j]; if (a.contains(b) || b.contains(a)) continue;
              const r1 = a.getBoundingClientRect(), r2 = b.getBoundingClientRect();
              const w = Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left), h = Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top);
              // A real overlap: both controls visible, and one covers the other (a tap on the covered one hits the other).
              // Not slides of a carousel (stacked on purpose, one shown at a time; caught mid-change they look stacked).
              const inCarousel = (el: Element) => !!el.closest('[aria-roledescription="carousel"], [aria-roledescription="slide"], [class*="carousel" i], [class*="slider" i], [class*="swiper" i], [class*="slick" i], [class*="slide" i]');
              const stacked = Math.abs(r1.left - r2.left) < 3 && Math.abs(r1.top - r2.top) < 3 && Math.abs(r1.width - r2.width) < 3 && Math.abs(r1.height - r2.height) < 3;
              if (w > 4 && h > 4 && w * h > 0.3 * Math.min(r1.width * r1.height, r2.width * r2.height) && (!onTop(a) || !onTop(b)) && !stacked && !(inCarousel(a) && inCarousel(b))) { a.setAttribute("data-qa-overlap", "1"); b.setAttribute("data-qa-overlap", "1"); overlaps.push(`"${(a.innerText || a.getAttribute("aria-label") || a.tagName).trim().slice(0, 25)}" / "${(b.innerText || b.getAttribute("aria-label") || b.tagName).trim().slice(0, 25)}"`); }
            }
            return { scroll: document.documentElement.scrollWidth, W, wide: wide.slice(0, 5), overlaps: [...new Set(overlaps)].slice(0, 5) };
          }).catch(() => ({ scroll: 0, W: 0, wide: [] as string[], overlaps: [] as string[] }));
          if (lay.scroll > lay.W + 2 || lay.wide.length) problems.push(`${vp.name}: content wider than the screen (${lay.scroll}px > ${lay.W}px${lay.wide.length ? `: ${lay.wide.join(", ")}` : ""})`);
          if (lay.overlaps.length) problems.push(`${vp.name}: controls on top of each other (${lay.overlaps.join("; ")})`);
          if (problems.length && !offenders.length) { for (const h of await page.$$("[data-qa-wide], [data-qa-overlap]")) offenders.push(h); }
          if (problems.length && x.evidenceDir) { const f = await shoot(`Layout on a ${vp.name} at ${p}`, offenders.slice(0, 4)); if (f) findings.push({ kind: "fail", playbook: "journey", check: "layout", description: `Layout of ${p} on a ${vp.name}`, expected: "nothing wider than the screen; no controls on top of each other", actual: problems.filter((q) => q.startsWith(vp.name)).join("; "), url: page.url(), screenshot: f, elementName: p }); offenders.length = 0; }
          await page.evaluate(() => document.querySelectorAll("[data-qa-wide],[data-qa-overlap]").forEach((el) => { el.removeAttribute("data-qa-wide"); el.removeAttribute("data-qa-overlap"); })).catch(() => {});
        }
        await page.setViewportSize(view);
        results.push({ step: "visit", name: `Open ${p}`, result: problems.length ? "fail" : "pass", details: [...details, ...(problems.length ? problems : ["layout fine on a phone and a desktop"])], url: page.url() });
        x.say(`journey · Open ${p}: ${details[0]}${problems.length ? `; ${problems.join("; ")}` : "; layout fine on a phone and a desktop"}`);
      }

      // ---- open items of a section (Latest collection, Best sellers) ----
      else if ("open_items" in st) {
        const { section, count = 2, path: from = "/" } = st.open_items;
        if (!(await open(from))) continue;
        await scrollOnce(page);
        await shim(page);
        const links = await page.evaluate((src) => {
          const re = new RegExp(src, "i");
          const heads = Array.from(document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,p,span,div")).filter((h) => h.children.length <= 2 && re.test((h.innerText || "").replace(/\s+/g, " ")) && (h.innerText || "").length < 60);
          for (const h of heads) {
            let box: HTMLElement | null = h;
            for (let i = 0; i < 4 && box; i++) {
              box = box.parentElement;
              const ls = Array.from(box?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? []).filter((a) => /\/product(s)?\/|\/item\/|\/p\//i.test(a.pathname) && h.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
              if (ls.length >= 2) return [...new Set(ls.map((a) => a.href))];
            }
          }
          return [];
        }, section).catch(() => [] as string[]);
        if (!links.length) { await record("open_items", `Items of "${section}"`, "fail", [], { expected: `a "${section}" section with items`, actual: "no such section with item links on the home page" }); continue; }
        const opened: string[] = [];
        for (const href of links.slice(0, count)) {
          await open(href);
          const hasBuy = await byText(/add to (cart|bag)/i).count().catch(() => 0);
          const title = norm(await page.locator("h1").first().innerText().catch(() => "")) || new URL(href).pathname;
          if (!hasBuy) { await record("open_items", `Item "${title}" from "${section}"`, "fail", [], { expected: "the item's page, with Add to cart", actual: "no Add to cart on the page", targets: [await page.$("h1")] }); continue; }
          opened.push(title); x.state.productUrl ??= href; x.state.item ??= title;
        }
        if (opened.length) await record("open_items", `Items of "${section}"`, "pass", [`opened ${opened.length}: ${opened.join(", ")}`]);
      }

      // ---- filters on the listing: each category narrows the list; clearing it restores the list ----
      else if ("filters" in st) {
        const p = st.filters.path ?? "/collection";
        const view = page.viewportSize() ?? { width: 1366, height: 850 };
        const SIZE = { phone: { width: 390, height: 844 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1366, height: 850 } } as const;
        try { for (const sz of st.filters.sizes ?? ["phone", "tablet", "desktop"]) {
        if (!timeLeft()) break;
        await page.setViewportSize(SIZE[sz]);
        if (!(await open(p))) continue;
        if (sz === "desktop") await scrollOnce(page);
        const all = await productCards(page);
        const boxes = page.locator("input[type=checkbox]");
        // On small screens the filters are often folded behind a "Filters" button.
        if (!(await boxes.first().isVisible().catch(() => false))) { const t = byText(/^\s*filters?\b/i); if (await t.count().catch(() => 0)) { await t.click({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(600); } }
        const n = await boxes.count().catch(() => 0);
        const at = `${sz}, ${SIZE[sz].width}px`;
        if (!n) { await record("filters", `Filters (${at})`, "fail", [], { expected: "filter checkboxes on " + p, actual: "none found" }); continue; }
        const details: string[] = [`${all.length} item(s) without a filter`];
        let bad = false;
        for (let i = 0; i < Math.min(n, 8) && timeLeft(); i++) {
          const box = boxes.nth(i);
          const label = norm(await box.evaluate((el) => ((el as HTMLInputElement).closest("label")?.innerText || (el as HTMLInputElement).value || el.getAttribute("aria-label") || "").trim()).catch(() => "")) || `filter ${i + 1}`;
          if (!(await setBox(box, true))) { details.push(`"${label}": could not be ticked`); continue; }
          used(label, `filter (${at})`);
          await settle(page);
          const got = await productCards(page);
          const mention = got.filter((c) => new RegExp(`\\b${label.replace(/[^a-z]/gi, "").slice(0, 5)}`, "i").test(c.name)).length;
          details.push(`"${label}": ${got.length} item(s)${mention ? ` (${mention} named like it)` : ""}`);
          if (!got.length && all.length) { bad = true; await record("filters", `Filter "${label}" (${at})`, "fail", [], { expected: `items for "${label}" (or a "no items" message)`, actual: "the list became empty with no message", targets: [await box.elementHandle()] }); }
          else if (got.some((c) => !all.some((a) => a.href === c.href)) && all.length >= got.length) { bad = true; await record("filters", `Filter "${label}" (${at})`, "fail", [], { expected: "only items from the full list", actual: "items appeared that were not in the full list", targets: [await box.elementHandle()] }); }
          const cleared = await setBox(box, false);
          await settle(page);
          if (!cleared) { bad = true; await record("filters", `Clearing "${label}" (${at})`, "fail", [], { expected: `"${label}" can be unticked`, actual: "it stayed ticked", targets: [await box.elementHandle()] }); continue; }
          const back = await productCards(page);
          if (back.length !== all.length) { bad = true; await record("filters", `Clearing "${label}" (${at})`, "fail", [], { expected: `all ${all.length} item(s) again`, actual: `${back.length} item(s)`, targets: [await box.elementHandle()] }); }
        }
        if (!bad) await record("filters", `Filters (${at})`, "pass", details);
        } } finally { await page.setViewportSize(view); }
      }

      // ---- sorting: prices go up for low-to-high, down for high-to-low ----
      else if ("sort" in st) {
        const p = st.sort.path ?? "/collection";
        if (!(await open(p))) continue;
        const sel = page.locator("select").filter({ has: page.locator("option", { hasText: /low|high|price|sort/i }) }).first();
        if (!(await sel.count().catch(() => 0))) { await record("sort", "Sorting", "fail", [], { expected: "a sort control on " + p, actual: "none found" }); continue; }
        const opts = await sel.locator("option").allInnerTexts().catch(() => [] as string[]);
        const details: string[] = [];
        for (const [i, o] of opts.entries()) {
          const dir = /low.*high|ascending|lowest/i.test(o) ? 1 : /high.*low|descending|highest/i.test(o) ? -1 : 0; if (!dir) continue;
          await sel.selectOption({ index: i }).catch(() => {}); await settle(page); used(norm(await sel.getAttribute("aria-label").catch(() => "") ?? "") || "Sort by", "sorting");
          const prices = (await productCards(page)).map((c) => c.price).filter((v): v is number => v !== undefined);
          const sorted = prices.every((v, k) => k === 0 || (dir > 0 ? v >= prices[k - 1] : v <= prices[k - 1]));
          details.push(`"${norm(o)}": ${prices.length} price(s)${prices.length ? ` ${prices.slice(0, 5).join(", ")}${prices.length > 5 ? "…" : ""}` : ""}`);
          if (prices.length >= 2 && !sorted) await record("sort", `Sort "${norm(o)}"`, "fail", [], { expected: `prices ${dir > 0 ? "rising" : "falling"}`, actual: `prices in this order: ${prices.slice(0, 8).join(", ")}`, targets: [await sel.elementHandle()] });
        }
        if (details.length) await record("sort", "Sorting", "pass", details); else await record("sort", "Sorting", "skipped", ["no price-order option"]);
      }

      // ---- search for an item by what its page says ----
      else if ("search" in st) {
        const target = x.state.productUrl ?? (await (async () => { await open("/collection"); return (await productCards(page))[0]?.href; })());
        if (!target) { await record("search", "Search", "skipped", ["no item to search for"]); continue; }
        await open(target);
        const name = norm(await page.locator("h1").first().innerText().catch(() => ""));
        // The item's own description: the first paragraph after its heading (not some other text on the page).
        await shim(page);
        const desc = norm(await page.evaluate(() => { const h = document.querySelector("h1"); const ps = Array.from(document.querySelectorAll("p")).filter((p) => h && (h.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING) && (p.innerText || "").trim().length > 40); return (ps[0]?.innerText ?? "").trim(); }).catch(() => ""));
        const words = (desc || name).split(/[^A-Za-z]+/).filter((w) => w.length > 4 && !/^(about|their|which|there|these|those|with|from|that|this|perfect|style|wear)$/i.test(w));
        const query = name || words.slice(0, 2).join(" ");
        const icon = page.locator('header [aria-label*="search" i], header img[alt*="search" i], header img[src*="search" i], [aria-label*="search" i], img[alt*="search" i], img[src*="search" i], a[href*="search" i]').filter({ visible: true }).first();
        await icon.click({ timeout: 4000 }).catch(() => {}); await settle(page);
        const input = page.locator('input[type=search], input[placeholder*="search" i]').filter({ visible: true }).first();
        if (!(await input.count().catch(() => 0))) { await record("search", "Search", "fail", [`description read: "${desc.slice(0, 80)}…"`], { expected: "a search box after the search icon", actual: "no search box appeared", targets: [await icon.elementHandle().catch(() => null)] }); continue; }
        used("search", "search"); await fillResilient(input, query); await input.press("Enter").catch(() => {}); await settle(page); await x.onPage?.(`search results for "${query}"`);
        const hits = await productCards(page), match = hits.find((c) => c.name.toLowerCase().includes(name.toLowerCase().slice(0, 15)));
        if (!match) { await record("search", "Search", "fail", [`description read: "${desc.slice(0, 80)}…"`], { expected: `"${name}" among the results for "${query}"`, actual: `${hits.length} result(s)${hits.length ? `: ${hits.slice(0, 3).map((h) => h.name).join(", ")}` : ""}`, targets: [await input.elementHandle()] }); continue; }
        await record("search", "Search", "pass", [`searched "${query}" (read from the item's page): ${hits.length} result(s), the item among them`]);
        if (st.search?.open_result === false) continue;
        // Open the result from the search list, as a person would, and check its page.
        const res = page.locator(`a[href="${new URL(match.href).pathname}"], a[href="${match.href}"]`).filter({ visible: true }).first();
        const resH = await res.elementHandle().catch(() => null);
        if (await res.count().catch(() => 0)) { used(match.name, "search result"); await res.click({ timeout: 5000 }).catch(() => {}); await settle(page); await x.onPage?.("a search result"); } else await open(match.href);
        const title = norm(await page.locator("h1").first().innerText().catch(() => ""));
        const buy = await byText(/add to (cart|bag)/i).count().catch(() => 0);
        if (!title || !buy) { await record("search", `Search result "${match.name.slice(0, 40)}"`, "fail", [], { expected: "the item's page opens (with Add to cart)", actual: `now on ${new URL(page.url()).pathname}${title ? ` ("${title.slice(0, 40)}")` : ""}, no Add to cart`, targets: [resH] }); continue; }
        await record("search", `Search result "${title.slice(0, 40)}"`, "pass", [`opened ${new URL(page.url()).pathname}`]);
        if (st.search?.add_to_cart !== false && x.orders !== "off") await addToCart(page.url(), `Add to cart: "${title.slice(0, 40)}" (from the search)`);
      }

      // ---- add to cart (choosing a size when asked) ----
      else if ("add_to_cart" in st) {
        const o2 = st.add_to_cart ?? {};
        let target = o2.from || o2.another ? undefined : x.state.productUrl;
        if (!target) {
          // Another item from the listing: one not in the cart yet.
          await open(o2.from ?? "/collection");
          // Not one already in the cart: neither the same page nor an item of the same name (a shop may list one item twice).
          const have = new Set((x.state.cart ?? []).map((c) => new URL(c.url).pathname)), names = (x.state.cart ?? []).map((c) => c.name.toLowerCase().slice(0, 20));
          target = (await productCards(page)).find((c) => !have.has(new URL(c.href).pathname) && !names.some((n) => c.name.toLowerCase().includes(n)))?.href;
        }
        if (!target) { await record("add_to_cart", "Add to cart", "skipped", ["no item found"]); continue; }
        await addToCart(target, o2.another ? "Add another item to the cart (from the collection)" : "Add to cart");
      }

      // ---- the cart shows the item ----
      else if ("cart" in st) {
        const bag = page.locator('a[href*="cart" i]').first();
        if (await bag.count().catch(() => 0)) { await bag.click({ timeout: 5000 }).catch(() => {}); await settle(page); await x.onPage?.("the cart"); } else await open("/cart", "the cart");
        const text = norm(await page.locator("body").innerText().catch(() => "")).toLowerCase();
        const names = x.state.cart?.length ? x.state.cart.map((c) => c.name) : x.state.item ? [x.state.item] : [];
        const missing = names.filter((n) => !text.includes(n.toLowerCase().slice(0, 20)));
        const total = await cartTotal();
        if (names.length && !missing.length) await record("cart", "Cart", "pass", [`${names.length} item(s) in the cart: ${names.map((n) => `"${n}"`).join(", ")}`, ...(total !== undefined ? [`total ${total}`] : [])]);
        else await record("cart", "Cart", "fail", [], { expected: `${names.map((n) => `"${n}"`).join(", ") || "the item"} in the cart`, actual: names.length ? `missing: ${missing.join(", ")}` : "no item was added", targets: [await page.$("main, body")] });
        if (st.cart?.quantity === false) continue;
        // The quantity buttons: + adds one (and the total goes up), − takes one away (and the total goes down).
        const q0 = await qtyInfo();
        if (!q0) { await record("cart", "Quantity + and −", "skipped", ["no + / − quantity buttons in the cart"]); continue; }
        const t0 = await cartTotal(), plusH = await page.$("[data-qa-plus]");
        used("+", "quantity"); used("−", "quantity"); used("increase", "quantity"); used("decrease", "quantity");
        await page.locator("[data-qa-plus]").first().click({ timeout: 4000 }).catch(() => {}); await settle(page); await page.waitForTimeout(600);
        const q1 = await qtyInfo(), t1 = await cartTotal();
        const plusOk = (q0.qty !== undefined && q1?.qty !== undefined ? q1.qty === q0.qty + 1 : true) && (t0 === undefined || t1 === undefined || t1 > t0) && !(q0.qty === undefined && t0 === undefined);
        const qd = [`+: quantity ${q0.qty ?? "?"} → ${q1?.qty ?? "?"}, total ${t0 ?? "?"} → ${t1 ?? "?"}`];
        let minusOk = true, minusH: ElementHandle | null = null;
        if (q1?.hasMinus) {
          minusH = await page.$("[data-qa-minus]");
          await page.locator("[data-qa-minus]").first().click({ timeout: 4000 }).catch(() => {}); await settle(page); await page.waitForTimeout(600);
          const q2 = await qtyInfo(), t2 = await cartTotal();
          minusOk = (q1.qty !== undefined && q2?.qty !== undefined ? q2.qty === q1.qty - 1 : true) && (t1 === undefined || t2 === undefined || t2 < t1);
          qd.push(`−: quantity ${q1.qty ?? "?"} → ${q2?.qty ?? "?"}, total ${t1 ?? "?"} → ${t2 ?? "?"}`);
        } else qd.push("no − button");
        if (plusOk && minusOk) await record("cart", "Quantity + and −", "pass", qd);
        else await record("cart", "Quantity + and −", "fail", qd, { expected: "+ adds one and raises the total; − takes one away and lowers it", actual: qd.join("; "), targets: [plusOk ? minusH : plusH] });
      }

      // ---- checkout: delivery details from the test data, a payment, and the order's REAL state ----
      // A confirmation screen never counts. After paying, the order list is read: for a prepaid order (a gateway), a
      // pass needs the gateway's success AND the order recorded as paid. An order shown as placed while its payment did
      // not complete is a defect of the site. Methods are tried in the profile's order, each from a fresh checkout.
      else if ("checkout" in st) {
        if (x.orders === "off") { await record("checkout", "Checkout", "skipped", ["stopped before placing the order: orders are off for this run"]); continue; }
        // The payment key is looked for in the site's own script files and in the scripts inside its pages (checkout page included).
        const keys = async () => {
          const inline = await page.evaluate(() => Array.from(document.scripts).filter((sc) => !sc.src).map((sc) => sc.textContent ?? "").join("\n")).catch(() => "");
          const all = `${x.siteScripts().join("\n")}\n${inline}`;
          return { testKey: /\brzp_test_[A-Za-z0-9]+/.test(all), liveKey: /\brzp_live_[A-Za-z0-9]+/.test(all) };
        };
        const toCart = async () => { const bag = page.locator('a[href*="cart" i]').filter({ visible: true }).first(); if (await bag.count().catch(() => 0)) { await bag.click({ timeout: 5000 }).catch(() => {}); await settle(page); } else await open("/cart"); };
        /** Puts the item back in the cart (a site may empty the cart when an earlier, unpaid attempt created an order). */
        const refill = async () => {
          if (!x.state.productUrl) return false;
          await open(x.state.productUrl);
          const size = page.locator("button").filter({ hasText: SIZES, visible: true }).first();
          if (await size.count().catch(() => 0)) await size.click({ timeout: 4000 }).catch(() => {});
          await clickResilient(page.getByRole("button", { name: /add to (cart|bag)/i }).filter({ visible: true }).first().or(byText(/add to (cart|bag)/i)).first(), 6000);
          await settle(page); return true;
        };
        // Delivery details: the name and email the run signed up / logged in with, and the given phone number.
        const phoneNo = String(st.checkout?.phone ?? RAZORPAY_TEST.phone).replace(/\D/g, "");
        const acc = x.account ?? {};
        const [first, ...rest] = (acc.name ?? "").trim().split(/\s+/);
        const deliveryValue = (k: ReturnType<typeof kindOf>) => k === "email" && acc.email ? acc.email : k === "phone" ? phoneNo : k === "name" && acc.name ? acc.name : k === "first_name" && first ? first : k === "last_name" && rest.length ? rest.join(" ") : x.data?.value(k) ?? "test";
        const startCheckout = async () => {
          if (!/cart/i.test(new URL(page.url()).pathname)) await toCart();
          const hasItem = async () => !x.state.item || norm(await page.locator("body").innerText().catch(() => "")).toLowerCase().includes(x.state.item.toLowerCase().slice(0, 20));
          if (!(await hasItem()) && (await refill())) { await toCart(); x.say("journey · the cart was empty (the earlier attempt's order emptied it): the item was added again"); }
          const go = byText(/proceed to checkout|^\s*checkout\s*$/i);
          if (await go.count().catch(() => 0)) { used(norm(await go.innerText().catch(() => "Proceed to checkout")), "checkout"); await clickResilient(go, 6000); await settle(page); await x.onPage?.("checkout (delivery details)"); }
          const fields = page.locator("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea").filter({ visible: true });
          const n = await fields.count().catch(() => 0), filled: string[] = [];
          for (let i = 0; i < n; i++) {
            const f = fields.nth(i);
            const meta = await f.evaluate((el) => ({ name: (el as HTMLInputElement).name, type: (el as HTMLInputElement).type, placeholder: (el as HTMLInputElement).placeholder, value: (el as HTMLInputElement).value })).catch(() => undefined);
            if (!meta || meta.value || /card|cvv|cvc|upi|otp/i.test(`${meta.name} ${meta.placeholder}`)) continue;
            const k = kindOf({ type: meta.type, name: meta.placeholder || meta.name, attrs: { name: meta.name, placeholder: meta.placeholder } });
            if ((await fillResilient(f, deliveryValue(k), { timeout: 4000 })).ok) filled.push(meta.placeholder || meta.name);
          }
          return filled;
        };
        /** The order as the site recorded it: from its own order data (JSON answers), else from the order list's text. */
        const readOrder = async (): Promise<{ found: boolean; id?: string; status?: string; paid?: boolean; method?: string; source: string }> => {
          const before = x.siteJson().length;
          const link = byText(/^\s*(my )?orders\s*$/i);
          if (await link.count().catch(() => 0)) { await link.evaluate((el) => (el as HTMLElement).click()).catch(() => {}); await settle(page); }
          const ordersPath = ("checkout" in st && st.checkout?.orders_path) || "/orders";
          if (new URL(page.url()).pathname !== ordersPath && !/\/orders?\b/i.test(new URL(page.url()).pathname)) await open(ordersPath);
          await page.waitForTimeout(1500);
          const item = (x.state.item ?? "").toLowerCase().slice(0, 20);
          const objs: Record<string, unknown>[] = [];
          const walk = (v: unknown) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { const o = v as Record<string, unknown>; if (["payment", "paymentStatus", "isPaid", "paid", "payment_status"].some((k) => k in o) && ("status" in o || "orderStatus" in o || "items" in o)) objs.push(o); Object.values(o).forEach(walk); } };
          // The newest answers first: the order list loaded just now, then (only if it had nothing) earlier ones. An answer
          // from when the order was created says nothing about whether it was paid later.
          const all = x.siteJson(), fresh = all.slice(before), older = all.slice(Math.max(0, before - 40), before);
          for (const r of [...fresh].reverse()) { try { walk(JSON.parse(r.body)); } catch { /* not JSON */ } }
          if (!objs.length) for (const r of [...older].reverse()) { try { walk(JSON.parse(r.body)); } catch { /* not JSON */ } }
          // Of those, the most recent order for this item (a list holds earlier orders too).
          const when = (o: Record<string, unknown>) => { const d = o.date ?? o.createdAt ?? o.created_at; return typeof d === "number" ? d : Date.parse(String(d ?? "")) || 0; };
          const mine = objs.filter((o) => !item || JSON.stringify(o).toLowerCase().includes(item)).sort((a, b) => when(b) - when(a));
          const o = mine[0];
          if (o) {
            const pv = o.payment ?? o.isPaid ?? o.paid ?? o.paymentStatus ?? o.payment_status;
            const paid = typeof pv === "boolean" ? pv : /^(paid|success|captured|completed|true)$/i.test(String(pv)) ? true : /^(pending|unpaid|failed|false|created)$/i.test(String(pv)) ? false : undefined;
            return { found: true, id: String(o._id ?? o.id ?? o.orderId ?? ""), status: String(o.status ?? o.orderStatus ?? ""), paid, method: String(o.paymentMethod ?? o.method ?? ""), source: "the site's order data" };
          }
          const text = norm(await page.locator("body").innerText().catch(() => ""));
          if (!item || !text.toLowerCase().includes(item)) return { found: false, source: "the order list" };
          const pay = /payment\s*:?\s*(paid|pending|success|failed|unpaid|cod)/i.exec(text)?.[1];
          return { found: true, status: /order placed|packing|shipped|out for delivery|delivered/i.exec(text)?.[0], paid: pay ? /paid|success/i.test(pay) : undefined, method: /method\s*:?\s*(\w+)/i.exec(text)?.[1], source: "the order list's text" };
        };
        const prefer = (st.checkout?.payment ?? ["razorpay", "cod"]).map((s2) => s2.toLowerCase());
        let done = false;
        const seenOrders = new Set<string>(); // orders that existed before an attempt: only a new one counts for it
        // Razorpay is tried with each test card in turn (Visa, then Mastercard), each from a fresh checkout.
        const attempts = prefer.flatMap((m): { m: string; card?: (typeof RAZORPAY_TEST.cards)[number] }[] => (m === "razorpay" ? RAZORPAY_TEST.cards.map((c) => ({ m, card: c })) : [{ m }]));
        let noRazorpay = false;
        for (const { m, card: testCard } of attempts) {
          if (done || !timeLeft()) break;
          if (m === "razorpay" && noRazorpay) continue;
          if (m === "razorpay" && !(x.orders === "test" || x.orders === "auto")) continue;
          if (m === "cod" && !(x.orders === "cod" || x.orders === "auto")) continue;
          const filled = await startCheckout();
          if (m === "razorpay") {
            const { testKey, liveKey } = await keys();
            if (!(testKey && !liveKey)) { noRazorpay = true; await record("checkout", "Checkout with Razorpay", "skipped", [testKey ? "a live Razorpay key was also seen: a card is never entered" : "the site's own scripts have no Razorpay test key (rzp_test_)"]); continue; }
          }
          const opt = byText(m === "razorpay" ? /razorpay/i : /cash on delivery|\bcod\b/i);
          if (!(await opt.count().catch(() => 0))) { if (m === "razorpay") noRazorpay = true; await record("checkout", `Checkout with ${m === "cod" ? "Cash on Delivery" : "Razorpay"}`, "skipped", ["this payment option is not offered"]); continue; }
          await opt.click({ timeout: 4000 }).catch(() => {});
          const place = byText(/place order|confirm order|pay now|make payment/i), placeH = await place.elementHandle().catch(() => null);
          await clickResilient(place, 6000); await settle(page);
          let gatewayOk: boolean | undefined, gatewayError: string | undefined;
          const steps: string[] = [];
          if (m === "razorpay") {
            // Razorpay test mode (its window is a frame): the Cards tab with Razorpay's test card, Continue / Pay, then
            // "Success" on Razorpay's test bank page. The card is typed only here, only with a test key proved above.
            let rz: import("playwright").Frame | undefined;
            for (let i = 0; i < 24 && !rz; i++) {
              for (const f of page.frames().filter((fr) => /razorpay/.test(fr.url()))) if (await f.getByText(/^\s*cards?\s*$/i).filter({ visible: true }).count().catch(() => 0)) { rz = f; break; }
              if (!rz) await page.waitForTimeout(500);
            }
            if (rz) {
              // Razorpay shows its screens in an order that varies (contact details first, or not; a saved-card prompt; a review
              // step): each round looks at what is on screen and does that one thing, until the test bank page appears.
              // "Pay ₹628" / "Continue" / "Proceed", never a payment method such as "Pay Later".
              const cont = () => rz!.getByRole("button", { name: /^\s*(pay(?!\s*later)(?!\s*by)(?!\s*using)|continue|proceed)/i }).filter({ visible: true }).first();
              const vis = (sel: string) => rz!.locator(sel).filter({ visible: true }).first();
              // Types like a person, then checks the field kept it; falls back to fill() and to the keyboard (fields that re-render).
              const typeIn = async (sel: string, v: string) => {
                const el = vis(sel);
                const ok = async () => (await el.inputValue().catch(() => "")).replace(/\D/g, "").length > 0 || !!(await el.inputValue().catch(() => ""));
                await el.click({ timeout: 4000 }).catch(() => {}); await el.pressSequentially(v, { delay: 60, timeout: 10_000 }).catch(() => {});
                if (await ok()) return true;
                await el.fill(v, { timeout: 4000 }).catch(() => {}); if (await ok()) return true;
                await el.click({ timeout: 4000 }).catch(() => {}); await page.keyboard.type(v, { delay: 60 }).catch(() => {});
                return ok();
              };
              const EXP = 'input[name="card.expiry"], input[autocomplete="cc-exp"], input[placeholder*="MM" i]';
              const CVV = 'input[name="card.cvv"], input[autocomplete="cc-csc"], input[placeholder*="cvv" i]';
              const HOLDER = 'input[name="card.name"], input[autocomplete="cc-name"], input[placeholder*="holder" i], input[placeholder*="name on card" i]';
              const EMAIL = 'input[type="email"], input[name="email"], input[placeholder*="email" i]';
              /** Fills the field when it is shown and still empty; true when it was filled now. */
              const fillEmpty = async (sel: string, v: string) => { if (!v) return false; const el = vis(sel); if (!(await el.count().catch(() => 0)) || (await el.inputValue().catch(() => "x"))) return false; return typeIn(sel, v); };
              const CARD = 'input[name="card.number"], input[autocomplete="cc-number"], input[placeholder*="card number" i]';
              // Razorpay's card number box is also type="tel": the mobile number box is found by what it is for, never a card field.
              const PHONE = 'input[name="contact"], input[autocomplete="tel"], input[placeholder*="mobile" i], input[placeholder*="phone" i], input[type="tel"]:not([name*="card" i]):not([autocomplete^="cc-"]):not([placeholder*="card" i]):not([aria-label*="card" i])';
              const isCardBox = async (loc: Locator) => loc.evaluate((el) => /card|cc-|expiry|cvv/i.test(`${el.getAttribute("name")} ${el.getAttribute("autocomplete")} ${el.getAttribute("placeholder")} ${el.getAttribute("aria-label")} ${el.id}`)).catch(() => true);
              let cardTries = 0;
              const phone = phoneNo;
              // The card holder's name and the email: the account the run signed up / logged in with.
              const holder = acc.name ?? "", payEmail = acc.email ?? "";
              const OTP = 'input[autocomplete="one-time-code"], input[placeholder*="otp" i], input[name*="otp" i], input[aria-label*="otp" i], input[maxlength="1"]';
              x.allowPopups?.(true);
              let opened = false, bank: import("playwright").Page | undefined;
              const onPage = (pg: import("playwright").Page) => { opened = true; bank = pg; };
              page.context().on("page", onPage);
              const success = async (where: import("playwright").Page | import("playwright").Frame) => { const b = where.getByRole("button", { name: /^\s*success\s*$/i }).first(); if (await b.count().catch(() => 0)) { await b.click({ timeout: 8000 }).catch(() => {}); return true; } return false; };
              /** The OTP step: "Skip OTP" when Razorpay offers it, else the test OTP (test mode sends no SMS and accepts any OTP). */
              const handleOtp = async (where: import("playwright").Page | import("playwright").Frame): Promise<boolean> => {
                const skipO = where.getByText(/skip\s*(the\s*)?otp/i).filter({ visible: true }).first();
                if (await skipO.count().catch(() => 0)) { await skipO.click({ timeout: 5000 }).catch(() => {}); steps.push("Skip OTP"); await page.waitForTimeout(2000); return true; }
                const otpBoxes = where.locator(OTP).filter({ visible: true });
                const nOtp = await otpBoxes.count().catch(() => 0);
                if (!nOtp || (await otpBoxes.first().inputValue().catch(() => "x"))) return false;
                const otp = RAZORPAY_TEST.otp;
                if (nOtp > 1) for (let k = 0; k < nOtp; k++) await otpBoxes.nth(k).fill(otp[k] ?? "1", { timeout: 3000 }).catch(() => {});
                else await otpBoxes.first().pressSequentially(otp, { delay: 40, timeout: 8000 }).catch(() => {});
                steps.push("OTP (test value)");
                await where.getByRole("button", { name: /^(verify|submit|continue|pay|proceed)/i }).filter({ visible: true }).first().click({ timeout: 6000 }).catch(() => {});
                await page.waitForTimeout(2500); return true;
              };
              for (let round = 0; round < 10 && !opened && !gatewayOk; round++) {
                // Razorpay closes its window when the payment is done (after the OTP).
                if (rz.isDetached()) { steps.push("Razorpay's window closed"); break; }
                // Razorpay's own error ("Payment could not be completed. International cards are not supported."): recorded, and this attempt ends.
                const rzText = norm(await rz.locator("body").innerText().catch(() => ""));
                const rzErr = /(payment (could not be completed|failed)|declined|not supported|not allowed|invalid card)[^.]*\.?([^.]*\.)?/i.exec(rzText)?.[0];
                if (rzErr) { steps.push(`Razorpay said: "${rzErr.trim().slice(0, 140)}"`); gatewayError = rzErr; break; }
                if (await success(rz)) { gatewayOk = true; steps.push("Success"); break; }
                if (await handleOtp(rz)) continue;
                const ph = vis(PHONE);
                if ((await ph.count().catch(() => 0)) && !(await ph.inputValue().catch(() => "x")) && !(await isCardBox(ph))) { await typeIn(PHONE, phone); steps.push(`mobile number ${phone}`); await cont().click({ timeout: 6000 }).catch(() => {}); await page.waitForTimeout(1500); continue; }
                const card = vis(CARD);
                if (!(await card.count().catch(() => 0)) && !steps.includes("Cards")) { await rz.getByText(/^\s*cards?\s*$/i).filter({ visible: true }).first().click({ timeout: 6000 }).catch(() => {}); steps.push("Cards"); await page.waitForTimeout(800); continue; }
                // Razorpay may offer a card saved earlier for this mobile number: the run uses a new card (the test card it chose).
                const newCard = rz.getByText(/^\s*(\+\s*)?(add|use)( a)? (new|another|different) card\s*$/i).filter({ visible: true }).first();
                if (!(await card.count().catch(() => 0)) && (await newCard.count().catch(() => 0)) && !steps.includes("a new card")) { await newCard.click({ timeout: 5000 }).catch(() => {}); steps.push("a new card"); await page.waitForTimeout(800); continue; }
                const tc = testCard ?? RAZORPAY_TEST.cards[0];
                // The card number box must hold the chosen test card (anything else in it, such as a number typed by mistake, is cleared).
                const inCard = (await card.inputValue().catch(() => tc.number)).replace(/\D/g, "");
                if ((await card.count().catch(() => 0)) && inCard !== tc.number && cardTries < 3) {
                  cardTries++;
                  if (inCard) { await card.fill("", { timeout: 4000 }).catch(() => {}); steps.push(`card number box held "${inCard.slice(0, 4)}…": cleared`); }
                  await typeIn(CARD, tc.number);
                  const now = (await card.inputValue().catch(() => "")).replace(/\D/g, "");
                  if (now !== tc.number) { steps.push(`the card number box shows "${now.slice(0, 4)}…" instead of the test card`); continue; }
                  steps.push(`Razorpay's test ${tc.network} card`);
                  // Razorpay shows the card's network beside the number: it must match the card typed.
                  const shown = norm(await rz.locator("body").innerText().catch(() => ""));
                  const net = new RegExp(tc.network, "i").test(shown) || (await rz.locator(`[class*="${tc.network.toLowerCase()}" i], img[alt*="${tc.network}" i], [aria-label*="${tc.network}" i]`).count().catch(() => 0)) > 0;
                  steps.push(net ? `shown as ${tc.network}` : `${tc.network} not shown beside the number`);
                }
                // The rest of the card form, every round (a field re-rendered empty is filled again).
                if (await vis(CARD).count().catch(() => 0)) {
                  if (await fillEmpty(EXP, RAZORPAY_TEST.expiry())) steps.push(`expiry ${RAZORPAY_TEST.expiry().replace(/^(\d\d)(\d\d)$/, "$1/$2")}`);
                  if (await fillEmpty(CVV, RAZORPAY_TEST.cvv)) steps.push("CVV");
                  if (await fillEmpty(HOLDER, holder)) steps.push(`name on card "${holder}"`);
                  if (await fillEmpty(EMAIL, payEmail)) steps.push("email (the sign-up's)");
                  const empty: string[] = [];
                  for (const [n, sel] of [["expiry", EXP], ["CVV", CVV]] as const) if ((await vis(sel).count().catch(() => 0)) && !(await vis(sel).inputValue().catch(() => "x"))) empty.push(n);
                  if (empty.length) { steps.push(`${empty.join(" and ")} would not take a value`); await page.waitForTimeout(800); if (round >= 5) break; continue; }
                }
                const skip = rz.getByRole("button", { name: /maybe later|skip|pay without saving/i }).filter({ visible: true }).first();
                if (await skip.count().catch(() => 0)) { await skip.click({ timeout: 4000 }).catch(() => {}); steps.push(norm(await skip.innerText().catch(() => "skip"))); await page.waitForTimeout(1200); continue; }
                if (await cont().count().catch(() => 0)) { await cont().click({ timeout: 6000 }).catch(() => {}); steps.push(norm(await cont().innerText().catch(() => "Continue")) || "Continue"); }
                await page.waitForTimeout(2000);
              }
              if (!opened && !gatewayOk) await page.context().waitForEvent("page", { timeout: 8000 }).then(onPage, () => {});
              page.context().off("page", onPage);
              if (bank) {
                steps.push("Razorpay's bank page opened");
                await bank.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
                // The bank's page: an OTP (or "Skip OTP"), then Success; it closes itself when the payment is done.
                for (let i = 0; i < 8 && !gatewayOk && !bank.isClosed(); i++) {
                  const o3 = await handleOtp(bank);
                  gatewayOk = await success(bank);
                  if (!gatewayOk && !o3) await bank.waitForTimeout(1500).catch(() => {});
                }
                if (!gatewayOk && bank.isClosed()) steps.push("the bank page closed by itself");
                await bank.waitForEvent("close", { timeout: 15_000 }).catch(() => {});
              }
              else if (!gatewayOk && !gatewayError) for (const f of page.frames()) if (await success(f)) { gatewayOk = true; break; }
              x.allowPopups?.(false);
              // Whether it was paid is decided by the site's own order data below; this only says what the run saw.
              if (gatewayOk) steps.push(steps.some((s2) => /OTP/.test(s2)) ? "payment completed on Razorpay" : "Success on Razorpay's test bank page"); else steps.push("the run did not see Razorpay's success screen");
              await settle(page); await page.waitForTimeout(3000);
            } else steps.push("Razorpay's payment window did not appear");
            gatewayOk = !!gatewayOk;
          }
          // Evidence of the gateway's window when the payment did not complete (before anything else moves the page).
          let gatewayShot: string | undefined;
          if (m === "razorpay" && !gatewayOk) gatewayShot = await shoot(`Razorpay: ${steps.join(" → ")}`.slice(0, 150), []);
          const order = await readOrder();
          const isNew = !!order.found && (!order.id || !seenOrders.has(order.id));
          if (order.id) seenOrders.add(order.id);
          const what = `${order.found ? `order found (${order.source}): status "${order.status ?? "?"}", payment ${order.paid === undefined ? "not shown" : order.paid ? "paid" : "NOT paid"}${order.method ? `, method ${order.method}` : ""}` : "no order in the order list"}`;
          const name = `Checkout with ${m === "cod" ? "Cash on Delivery" : `Razorpay (test mode, ${testCard?.network ?? "card"})`}`;
          const details = [filled.length ? `delivery form filled (${filled.length} field(s))` : "delivery form already filled", ...(steps.length ? [`Razorpay: ${steps.join(" → ")}`] : []), what];
          // Paid according to the site although the run did not see Razorpay's success screen: the site's record decides.
          const paidPerSite = m !== "cod" && !gatewayOk && order.paid === true && isNew;
          if (paidPerSite) { details.push("the payment is confirmed by the site's own order data (paid)"); if (gatewayShot) fs.rmSync(gatewayShot, { force: true }); gatewayShot = undefined; }
          if (gatewayShot) details.push(`Razorpay's window: ${path.basename(gatewayShot)}`);
          if (m === "cod") {
            const cod = /cod|cash/i.test(order.method ?? "") || !order.method;
            if (isNew && cod) { x.state.ordered = true; done = true; await record("checkout", name, "pass", details); }
            else await record("checkout", name, "fail", details, { expected: "a new Cash on Delivery order in the order list", actual: !order.found ? what : !isNew ? `no new order (the newest is the earlier one): ${what}` : `the newest order is not Cash on Delivery: ${what}`, targets: [placeH] });
          } else {
            // A prepaid order passes only when the gateway succeeded AND the site recorded it as paid.
            if ((gatewayOk || order.paid === true) && isNew && order.paid !== false) { x.state.ordered = true; done = true; await record("checkout", name, "pass", details); }
            else {
              if (order.found && order.paid === false && /placed|confirmed|success/i.test(order.status ?? "")) {
                const orderShot = await shoot(`Order shown as "${order.status}" with payment not done`.slice(0, 150), []); // the order list as it is now
                findings.push({ kind: "fail", playbook: "site", check: "unpaid_order_placed", ...(orderShot ? { screenshot: orderShot } : {}), description: "An order shows as placed although its payment did not complete", expected: "an order is placed only after its payment succeeds (or shows as payment pending)", actual: `the order list shows "${order.status}" with payment NOT done (${order.method || "prepaid"}); ${gatewayOk ? "the gateway reported success" : "the payment was not completed"}`, url: page.url(), elementName: x.state.item ?? "order" });
                x.state.ordered = true; // it is in the list, so the later steps can check it
              }
              await record("checkout", name, "fail", details, { expected: "the payment completes and the order is recorded as paid", actual: gatewayOk ? what : `payment not completed${gatewayError ? ` (Razorpay: "${gatewayError.trim().slice(0, 100)}")` : ""}; ${what}`, targets: [placeH] });
            }
          }
        }
      }

      // ---- orders: the order is listed; track it; need help ----
      else if ("orders" in st) {
        const link = byText(/^\s*(my )?orders\s*$/i);
        if (await link.count().catch(() => 0)) { await link.click({ timeout: 5000 }).catch(() => {}); await settle(page); } else await open("/orders");
        const text = norm(await page.locator("body").innerText().catch(() => ""));
        const listed = !!x.state.item && text.toLowerCase().includes(x.state.item.toLowerCase().slice(0, 20));
        if (x.state.ordered) await record("orders", "Orders list", listed ? "pass" : "fail", listed ? [`"${x.state.item}" is listed`] : [], listed ? undefined : { expected: `"${x.state.item}" in the orders`, actual: "not listed", targets: [await page.$("main, body")] });
        const track = byText(/track order/i);
        if (await track.count().catch(() => 0)) {
          used(norm(await track.innerText().catch(() => "Track order")), "orders");
          const before = text; await track.click({ timeout: 5000 }).catch(() => {}); await settle(page);
          const after = norm(await page.locator("body").innerText().catch(() => ""));
          await record("orders", "Track order", "pass", [after !== before ? "the status was refreshed or shown" : "clicked; the page did not change"]);
        } else await record("orders", "Track order", "skipped", ["no Track order button"]);
        const help = byText(/^\s*need help\??\s*$/i);
        if (await help.count().catch(() => 0)) {
          const href = await help.evaluate((el) => (el as HTMLAnchorElement).href || el.closest("a")?.href || "").catch(() => "");
          if (href && /^(mailto|tel|https?:\/\/(wa\.me|api\.whatsapp))/i.test(href)) await record("orders", "Need help", "pass", [`opens ${href.split("?")[0]}`]);
          else {
            const helpH = await help.elementHandle().catch(() => null);
            used("Need help", "orders");
            await help.click({ timeout: 5000 }).catch(() => {}); await settle(page);
            const now = new URL(page.url()).pathname;
            if (/contact|help|support/i.test(now)) await record("orders", "Need help", "pass", [`opened ${now}`]);
            else await record("orders", "Need help", "fail", [], { expected: "the contact page", actual: `now on ${now}`, targets: [helpH] });
          }
        } else await record("orders", "Need help", "skipped", ["no Need help control"]);
      }

      // ---- footer: every link opens; phone and email links are well formed; social links reach the profile ----
      else if ("footer" in st) {
        await open(st.footer?.path ?? "/");
        const links = await page.locator("footer a[href]").evaluateAll((as) => as.map((a) => ({ href: (a as HTMLAnchorElement).href, text: ((a as HTMLAnchorElement).innerText || a.getAttribute("aria-label") || "").trim() }))).catch(() => [] as { href: string; text: string }[]);
        const details: string[] = [];
        let bad = 0;
        for (const l of links) {
          if (isShareLink(l.href)) { details.push(`${l.text || "share"}: a "share this page" button`); continue; }
          if (/^tel:/i.test(l.href)) { const ok = /^tel:\+?[\d\s-]{8,15}$/.test(decodeURIComponent(l.href)); details.push(`phone ${l.href.slice(4)}: ${ok ? "well formed" : "malformed"}`); if (!ok) bad++; continue; }
          if (/^mailto:/i.test(l.href)) { const ok = /^mailto:[^@\s]+@[^@\s]+\.[a-z]{2,}/i.test(l.href); details.push(`email ${l.href.slice(7).split("?")[0]}: ${ok ? "well formed; opening it hands over to the computer's mail app (Gmail, Outlook), which a browser test cannot open" : "malformed"}`); if (!ok) bad++; continue; }
          const u = new URL(l.href);
          if (u.origin !== origin) {
            const r = await fetch(l.href, { method: "GET", redirect: "follow" }).then((x2) => x2.status, () => 0);
            details.push(`${l.text || u.hostname} (${u.hostname}${u.pathname}): ${r ? `answers ${r}` : "could not be reached"}${u.pathname === "/" ? " — links to the site's home, not a profile" : ""}`);
            if (!r || (r >= 500 && !refusesPrograms(r)) || u.pathname === "/") bad++;
            continue;
          }
          await open(l.href);
          const h = norm(await page.locator("h1, h2").first().innerText().catch(() => "")), lost = /not found|404/i.test(h);
          details.push(`${l.text || u.pathname} → ${new URL(page.url()).pathname}${h ? ` ("${h.slice(0, 40)}")` : ""}${lost ? " — NOT FOUND" : ""}`);
          if (lost) { bad++; await record("footer", `Footer link "${l.text}"`, "fail", [], { expected: `${u.pathname} opens a page`, actual: `"${h}"`, targets: [await page.$("h1, h2")] }); }
        }
        await record("footer", "Footer links", bad ? "fail" : "pass", details, bad ? { expected: "every footer link works", actual: `${bad} problem(s): ${details.filter((d) => /malformed|NOT FOUND|could not|not a profile|answers 5\d\d/.test(d)).join("; ").slice(0, 200)}` } : undefined);
      }

      // ---- profile menu: My Profile, My Orders ----
      else if ("profile" in st) {
        await open("/");
        const icon = page.locator('[aria-label*="profile" i], [aria-label*="account" i], img[alt*="profile" i], img[src*="profile" i], a[href*="profile" i]').first();
        if (!(await icon.count().catch(() => 0))) { await record("profile", "Profile menu", "fail", [], { expected: "a profile icon in the header", actual: "none found" }); continue; }
        // Menu items by their whole text ("orders" must not match "Free delivery on orders of ₹1,500+").
        const wanted = (st.profile?.links ?? ["my profile", "orders"]).map((s) => ({ label: s, re: new RegExp(`^\\s*(?:${s})\\s*$`, "i") }));
        for (const { label, re } of wanted) {
          await icon.hover({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(400);
          let item = byText(re);
          if (!(await item.isVisible().catch(() => false))) { await icon.click({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(400); item = byText(re); }
          if (!(await item.isVisible().catch(() => false))) { await icon.hover({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(500); }
          if (!(await item.count().catch(() => 0))) { await record("profile", `Profile menu "${label}"`, "fail", [], { expected: `"${label}" in the profile menu`, actual: "not in the menu", targets: [await icon.elementHandle()] }); continue; }
          const was = page.url(), head = norm(await page.locator("h1, h2").first().innerText().catch(() => ""));
          // Clicked where it is (a menu that opens on hover closes when the pointer moves away), then by pointer if nothing happened.
          await item.evaluate((el) => (el as HTMLElement).click()).catch(() => {}); await settle(page);
          if (page.url() === was) { await icon.hover({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(300); await item.click({ timeout: 4000 }).catch(() => {}); await settle(page); }
          // An order list loads after the page: wait (up to 8 s) for the ordered item to appear.
          if (/order/i.test(label) && x.state.ordered && x.state.item) await page.getByText(x.state.item.slice(0, 20), { exact: false }).first().waitFor({ timeout: 8000 }).catch(() => {});
          const body = norm(await page.locator("body").innerText().catch(() => ""));
          if (page.url() === was && norm(await page.locator("h1, h2").first().innerText().catch(() => "")) === head) { await record("profile", `Profile menu "${label}"`, "fail", [], { expected: `"${label}" opens its page`, actual: `nothing happened (still on ${new URL(was).pathname})`, targets: [await item.elementHandle().catch(() => null)] }); await open("/"); continue; }
          const ordersOk = !/order/i.test(label) || !x.state.ordered || (!!x.state.item && body.toLowerCase().includes(x.state.item.toLowerCase().slice(0, 20)));
          await record("profile", `Profile menu "${label}"`, ordersOk ? "pass" : "fail", [`opened ${new URL(page.url()).pathname}`], ordersOk ? undefined : { expected: `the placed order ("${x.state.item}") listed`, actual: "not listed" });
          await open("/");
        }
      }
    } catch (e) { results.push({ step: Object.keys(st)[0], name: Object.keys(st)[0], result: "skipped", details: [`stopped: ${(e as Error).message.split("\n")[0].slice(0, 160)}`] }); }
  }
  return { results, findings };
}

/**
 * The login gate: each path is opened signed out; it must end on the sign-in page (or show a sign-in form instead of
 * its content). A page that opens without signing in is a defect, with its screenshot.
 */
export async function checkLoginGate(page: Page, origin: string, paths: string[], o: { evidenceDir?: string; say: (l: string) => void }): Promise<{ results: JourneyResult[]; findings: Finding[] }> {
  const results: JourneyResult[] = [], findings: Finding[] = [];
  for (const p of paths) {
    await gotoResilient(page, new URL(p, origin).toString(), { attempts: 2 }); await settle(page);
    const now = new URL(page.url()).pathname, onLogin = /\/(login|signin|sign-in|auth)\b/i.test(now);
    const pw = await page.locator("input[type=password]").count().catch(() => 0);
    const ok = onLogin || pw > 0;
    const r: JourneyResult = { step: "login_gate", name: `Signed out: ${p}`, result: ok ? "pass" : "fail", details: [ok ? `sent to ${now}${pw ? " (sign-in form)" : ""}` : `opened ${now} without signing in`], url: page.url() };
    if (!ok) {
      let shot: string | undefined;
      if (o.evidenceDir) { fs.mkdirSync(o.evidenceDir, { recursive: true }); shot = path.join(o.evidenceDir, `gate-${p.replace(/[^a-z0-9]+/gi, "_") || "root"}.png`); await annotatedScreenshot(page, shot, `${p} opens without signing in`, await page.$("main, h1, body")); }
      r.screenshot = shot;
      findings.push({ kind: "fail", playbook: "site", check: "login_gate", description: `${p} must require signing in`, expected: `a signed-out visitor is sent to sign in`, actual: `${p} opened (${now}) without signing in`, url: page.url(), screenshot: shot, elementName: p });
    }
    results.push(r); o.say(`login gate · ${p}: ${r.result} (${r.details[0]})`);
  }
  return { results, findings };
}
