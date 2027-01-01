import crypto from "node:crypto";
import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import type { Page, Request } from "playwright";
import { gotoResilient, fillResilient, clickResilient } from "../resilient.ts";
import { allPassed, destinationAssertions, failedText, formFeedback, refusalAssertions, watchWrites, type Assertion } from "./assertions.ts";
import { measurePage, trackRequests } from "../latency.ts";
import type { PageTiming } from "@qa/core/latency-rules.ts";
import { annotatedScreenshot } from "../annotate.ts";
import { observePage } from "./observe.ts";
import { scrollOnce } from "./enumerate.ts";
import { kindOf, type TestData } from "./data.ts";
import type { Finding } from "./graph.ts";
import type { JourneyResult } from "./journey.ts";
import { normUrl } from "./fingerprint.ts";
import { runAxe, type A11yViolation } from "./a11y.ts";
import { FILE_EXT } from "@qa/core/triage.ts";
import type { Manager } from "./manager.ts";
import { decide, featureOf, oracleFor, priorityOf, mapPlan, readablePlan, type Decision, type Oracle, type OracleKind, type PlanItem } from "./plan.ts";
import type { Recheck } from "./verify.ts";
import { runGoal } from "./lane.ts";
import type { CdpBrowser } from "../isolation/run-browser.ts";

/**
 * The walk-through a manual tester does before testing, then the test cases it leads to:
 *
 * 1. Sign-up with the browser's Network and Console in view: the request that carries the form, the server's answer,
 *    the password kept out of the address, HTTPS, no console errors (startTrace / checkSignUp).
 * 2. A site map: every page opened once and scrolled, with what is on it: headings, groups of cards, forms and their
 *    fields (the profile's fields beyond the sign-up's, the checkout's fields and payment options), links by region
 *    (header, footer groups such as Quick Links), social and contact links, buttons, images (surveySite).
 * 3. Test cases written from that map (generateCases), saved with the run so a person can review them; a reviewed
 *    list in playbooks/sites/<host>.cases.json is used instead of generating one (loadCases).
 * 4. Each case run and reported pass / fail with its evidence (runCases).
 *
 * Code finds, records and checks; nothing here asks the model.
 */

// ---------------- 1. sign-up, with the Network and Console tabs open ----------------

export interface TraceRequest { method: string; url: string; type: string; status?: number; failed?: string; sent?: string[] }
interface Live { requests: (TraceRequest & { body?: string })[]; /** What the page sent over a live connection (WebSocket). */ sockets: { url: string; body: string }[]; console: string[]; pageErrors: string[] }

type SocketListener = (url: string, body: string) => void;
const socketListeners = new WeakMap<Page, Set<SocketListener>>();
/**
 * Follows the page's live connections (WebSocket). Called before the page is opened: some sites (Convex, Supabase
 * Realtime, Socket.IO) open one at once and send their forms over it, and a connection opened earlier cannot be read.
 */
export function watchSockets(page: Page) {
  if (socketListeners.has(page)) return;
  const all = new Set<SocketListener>(); socketListeners.set(page, all);
  page.on("websocket", (ws) => ws.on("framesent", (f) => { const body = String(f.payload); if (body.length < 200_000) for (const l of all) l(ws.url(), body); }));
}

const fieldNames = (body: string): string[] => {
  try { const j = JSON.parse(body) as unknown; if (j && typeof j === "object" && !Array.isArray(j)) return Object.keys(j as object).slice(0, 20); } catch { /* not JSON */ }
  try { return [...new URLSearchParams(body).keys()].slice(0, 20); } catch { return []; }
};

/** Records the page's requests (fetch, XHR, documents) with what they sent, their answers, and console errors. */
export function startTrace(page: Page) {
  const live: Live = { requests: [], sockets: [], console: [], pageErrors: [] }, byReq = new Map<Request, TraceRequest & { body?: string }>();
  const onReq = (r: Request) => {
    const type = r.resourceType(); if (!["xhr", "fetch", "document"].includes(type)) return;
    const body = r.postData() ?? undefined;
    const e = { method: r.method(), url: r.url(), type, ...(body ? { sent: fieldNames(body), body } : {}) };
    live.requests.push(e); byReq.set(r, e);
  };
  const onRes = (res: import("playwright").Response) => { const e = byReq.get(res.request()); if (e) e.status = res.status(); };
  const onFail = (r: Request) => { const e = byReq.get(r); if (e) e.failed = r.failure()?.errorText ?? "failed"; };
  const onConsole = (m: import("playwright").ConsoleMessage) => { if (m.type() === "error") live.console.push(m.text().slice(0, 200)); };
  const onPageError = (e: Error) => live.pageErrors.push(e.message.slice(0, 200));
  const onSocket: SocketListener = (url, body) => { live.sockets.push({ url, body }); if (live.sockets.length > 200) live.sockets.shift(); };
  page.on("request", onReq); page.on("response", onRes); page.on("requestfailed", onFail); page.on("console", onConsole); page.on("pageerror", onPageError);
  socketListeners.get(page)?.add(onSocket);
  return {
    live,
    stop(): Live {
      socketListeners.get(page)?.delete(onSocket);
      page.off("request", onReq); page.off("response", onRes); page.off("requestfailed", onFail); page.off("console", onConsole); page.off("pageerror", onPageError);
      return live;
    },
  };
}

const carries = (body: string | undefined, email: string) => !!body && (body.includes(email) || body.includes(encodeURIComponent(email)));
const writesOf = (t: Live) => t.requests.filter((r) => ["POST", "PUT", "PATCH"].includes(r.method));

/**
 * Waits for the server's answer to a login or sign-up just submitted, before anything else is opened: opening another
 * page cancels the request. Ends when the form is gone, or when the answer is in and the page has had time to show it.
 */
export async function formAnswered(page: Page, t: Live, email: string, maxMs = 20_000): Promise<void> {
  const t0 = Date.now(); let quietSince = 0;
  while (Date.now() - t0 < maxMs) {
    if (!(await page.locator("input[type=password]").filter({ visible: true }).count().catch(() => 1))) return;
    const waiting = writesOf(t).some((r) => r.status === undefined && !r.failed);
    // Over a live connection there is no answer to read: the page gets longer to react.
    const grace = t.sockets.some((m) => carries(m.body, email)) ? 8000 : 2000;
    if (waiting) quietSince = 0; else if (!quietSince) quietSince = Date.now(); else if (Date.now() - quietSince > grace) return;
    await page.waitForTimeout(250);
  }
}

/** The login request never got an answer (cancelled, dropped, or the server failed): worth one more try. A refusal is not. */
export const loginLost = (t: Live, email: string): boolean => {
  const mine = writesOf(t).filter((r) => carries(r.body, email));
  return mine.length > 0 && mine.every((r) => !!r.failed || r.status === undefined || r.status >= 500);
};

/**
 * What a tester checks in DevTools while signing up: the request carrying the form, the answer, the password kept out
 * of the address, HTTPS, no console errors. Values are never recorded: only the names of the fields sent.
 */
export function checkSignUp(trace: Live, acct: { email: string; password: string }, url: string): { results: JourneyResult[]; findings: Finding[] } {
  const results: JourneyResult[] = [], findings: Finding[] = [];
  const add = (name: string, ok: boolean, details: string[], expected: string, actual: string) => {
    results.push({ step: "signup_network", name, result: ok ? "pass" : "fail", details, url });
    if (!ok) findings.push({ kind: "fail", playbook: "survey", check: "signup_network", description: name, expected, actual, url, elementName: "Sign up" });
  };
  const pathOf = (u: string) => { try { const x = new URL(u); return `${x.host}${x.pathname}`; } catch { return u; } };
  const writes = writesOf(trace);
  const carrying = writes.filter((r) => carries(r.body, acct.email));
  const main = carrying.find((r) => r.status !== undefined) ?? carrying[0];
  const socket = main ? undefined : trace.sockets.find((m) => carries(m.body, acct.email));
  const said = (r: TraceRequest) => `${r.method} ${pathOf(r.url)} → ${r.failed ? `failed (${r.failed})` : r.status ?? "no answer"}${r.sent?.length ? `; fields sent: ${r.sent.join(", ")}` : ""}`;
  add("Sign-up sends the form's data", !!main || !!socket, main ? [said(main)] : socket ? [`sent over a live connection (WebSocket) to ${pathOf(socket.url)}`] : [`${writes.length} request(s) sent data: ${writes.map(said).join("; ").slice(0, 300) || "none"}`],
    "a request that carries the details typed in the form", main ? said(main) : "no request carried the email typed into the form");
  if (main) add("The server accepts the sign-up", !main.failed && !!main.status && main.status < 400, [said(main)], "an answer below 400", said(main));
  const inUrl = trace.requests.filter((r) => r.url.includes(acct.password) || r.url.includes(encodeURIComponent(acct.password)));
  add("The password stays out of the address", !inUrl.length, [inUrl.length ? `${inUrl.length} request(s) put it in the URL` : "not in any URL"], "the password only in the request body", inUrl.length ? `the password appears in ${inUrl.map((r) => pathOf(r.url)).join(", ")}` : "");
  if (main) { const secure = /^https:/.test(main.url) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(main.url); add("Sent over HTTPS", secure, [pathOf(main.url)], "https", main.url.split("?")[0]); }
  if (socket) add("Sent over HTTPS", /^wss:/.test(socket.url) || /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(socket.url), [pathOf(socket.url)], "an encrypted connection (wss)", socket.url.split("?")[0]);
  const errs = [...trace.console, ...trace.pageErrors];
  add("No console errors while signing up", !errs.length, errs.length ? errs.slice(0, 5) : ["the console stayed clean"], "no errors in the console", errs.slice(0, 3).join(" | "));
  return { results, findings };
}

// ---------------- 2. the site map ----------------

export interface Field { label: string; type: string; name?: string; required: boolean; kind: string; filled: boolean; hint: string }
export interface PageInventory {
  path: string; url: string; kind: string; title: string; status?: number; sentTo?: string; consoleErrors: string[];
  /** The latency engine's measurement of this page in this run (runner/latency.ts). */
  timing?: PageTiming;
  /** Hash of the page's ARIA snapshot (structure: roles and names, numbers removed), compared on the next run. */
  aria?: string;
  /** WICE: the page's id (PAGE_001…), its structural fingerprint, its template (pages that share one URL pattern), whether
   *  only a light check was made (a template already inspected twice), reuse of an unchanged page's last inventory. */
  pageId?: string; fingerprint?: string; template?: string; light?: boolean; reused?: { since: string; runId?: string };
  /** axe-core on this page: the rules broken (shared ones are reported once, on the first page they appear on). */
  a11y?: { violations: number; rules: string[]; ms: number; error?: string };
  /** Shared components on this page (ids in SiteMap.components). */
  components?: string[];
  headings: string[];
  cardGroups: { heading: string; count: number; examples: { name: string; href: string }[] }[];
  forms: { heading: string; fields: Field[]; submit: string[] }[];
  links: { region: string; group: string; text: string; href: string }[];
  social: { network: string; href: string }[];
  contact: { kind: "phone" | "email"; value: string; href: string }[];
  buttons: string[];
  images: { total: number; noAlt: number };
}
export interface SiteMap {
  origin: string; when: string; pages: PageInventory[];
  profile?: { path: string; fields: string[]; beyondSignUp: string[] };
  checkout?: { path: string; fields: string[]; payments: string[] };
  /** WICE: shared components (header, footer, a form reused across pages), stored once with the pages they appear on. */
  components?: { id: string; kind: string; label: string; fingerprint: string; pages: string[] }[];
  /** Relationships: page → page (NAVIGATES_TO), page → component (CONTAINS). */
  edges?: { from: string; rel: "NAVIGATES_TO" | "CONTAINS"; to: string }[];
  /** URL patterns with several pages (e.g. /product/:id): which were inspected in depth, how many got a light check. */
  templates?: { pattern: string; pages: number; inspected: string[]; light: number }[];
  /** Where the pages came from, and what could not be discovered or inspected. */
  sources?: { sitemap: number; links: number; profile: number; plan: number };
  gaps?: string[];
}

const shim = (page: Page) => page.evaluate("window.__name = window.__name || function (x) { return x; }").catch(() => {});

/** What is on the page, read from the DOM (only what is visible). */
async function inventory(page: Page): Promise<Omit<PageInventory, "path" | "url" | "kind" | "status" | "sentTo" | "consoleErrors">> {
  await shim(page);
  return page.evaluate(() => {
    const vis = (el: Element) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    const txt = (el: Element | null | undefined) => ((el as HTMLElement | null)?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
    const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const heads = Array.from(document.querySelectorAll("h1,h2,h3,h4")).filter(vis);
    const headingBefore = (el: Element, within: Element[] = heads) => { let h = ""; for (const x of within) if (before(x, el) && !x.contains(el)) h = txt(x); return h.slice(0, 60); };
    const title = document.title;
    const headings = Array.from(document.querySelectorAll("h1,h2,h3")).filter(vis).map((h) => txt(h)).filter(Boolean).slice(0, 30);
    // Groups of cards: three or more siblings that each hold a link and an image (products, posts, offers).
    const cands: Element[] = [];
    for (const c of Array.from(document.querySelectorAll("body *"))) {
      if (c.children.length < 3 || c.closest("footer, header, nav")) continue;
      const kids = Array.from(c.children).filter(vis); if (kids.length < 3) continue;
      const cards = kids.filter((k) => (k.matches("a[href]") || k.querySelector("a[href]")) && k.querySelector("img"));
      if (cards.length >= 3 && cards.length >= kids.length * 0.6) cands.push(c);
    }
    const groups = cands.filter((c) => !cands.some((o) => o !== c && c.contains(o)));
    const cardHrefs = new Set<string>();
    const cardGroups = groups.map((g) => {
      const cards = Array.from(g.children).filter((k) => vis(k) && (k.matches("a[href]") || k.querySelector("a[href]")) && k.querySelector("img"));
      const examples = cards.slice(0, 5).map((k) => { const a = (k.matches("a[href]") ? k : k.querySelector("a[href]")) as HTMLAnchorElement; return { name: (((k as HTMLElement).innerText || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] ?? "").slice(0, 60), href: a.href }; });
      for (const k of cards) { const a = (k.matches("a[href]") ? k : k.querySelector("a[href]")) as HTMLAnchorElement | null; if (a) cardHrefs.add(a.href); }
      // The group's own heading (inside it, above the first card), else the nearest heading above it.
      const own = Array.from(g.querySelectorAll("h1,h2,h3,h4")).filter(vis).find((h) => cards[0] && before(h, cards[0]));
      return { heading: own ? txt(own).slice(0, 60) : headingBefore(g), count: cards.length, examples };
    });
    // Forms: a <form>, or the fields that share a container with a button.
    const fieldEls = Array.from(document.querySelectorAll<HTMLInputElement>("input, select, textarea")).filter((el) => vis(el) && !["hidden", "submit", "button", "reset", "image"].includes(el.type));
    const containerOf = (el: Element): Element => { if ((el as HTMLInputElement).form) return (el as HTMLInputElement).form!; let p: Element | null = el.parentElement; for (let i = 0; i < 6 && p; i++, p = p.parentElement) if (p.querySelector("button, [type=submit], [role=button]")) return p; return el.parentElement ?? el; };
    const labelOf = (el: HTMLInputElement) => (el.labels?.[0] ? txt(el.labels[0]) : "") || el.getAttribute("aria-label") || el.placeholder || el.name || txt(el.closest("label")) || el.id || el.type;
    const byBox = new Map<Element, HTMLInputElement[]>();
    for (const el of fieldEls) { const c = containerOf(el); byBox.set(c, [...(byBox.get(c) ?? []), el]); }
    const forms = [...byBox.entries()].map(([box, els]) => ({
      heading: headingBefore(els[0]),
      fields: els.map((el) => ({ label: labelOf(el).slice(0, 50), type: el.tagName === "SELECT" ? "select" : el.tagName === "TEXTAREA" ? "textarea" : el.type, name: el.name || undefined, required: el.required || el.getAttribute("aria-required") === "true", filled: !!el.value && !["checkbox", "radio"].includes(el.type), hint: el.name ? `[name="${el.name}"]` : el.id ? `#${el.id}` : el.placeholder ? `[placeholder="${el.placeholder}"]` : "" })),
      submit: Array.from(box.querySelectorAll("button, [type=submit], [role=button]")).filter(vis).map((b) => txt(b) || (b as HTMLInputElement).value || b.getAttribute("aria-label") || "").filter(Boolean).slice(0, 4),
    }));
    // Links by region; footer links by the heading above them (Quick Links, Help & Support, Get in Touch).
    const footer = document.querySelector("footer, [role=contentinfo]");
    const footHeads = footer ? Array.from(footer.querySelectorAll("h1,h2,h3,h4,h5,h6,strong,b,p,span,div")).filter((h) => vis(h) && !h.querySelector("a") && txt(h).length > 2 && txt(h).length < 30 && h.children.length === 0) : [];
    const links: { region: string; group: string; text: string; href: string }[] = [], social: { network: string; href: string }[] = [], contact: { kind: "phone" | "email"; value: string; href: string }[] = [];
    const seen = new Set<string>();
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).filter(vis)) {
      const href = a.href, text = (txt(a) || a.getAttribute("aria-label") || a.querySelector("img")?.getAttribute("alt") || "").slice(0, 50);
      if (/^tel:/i.test(href)) { if (!seen.has(href)) contact.push({ kind: "phone", value: decodeURIComponent(href.slice(4)), href }); seen.add(href); continue; }
      if (/^mailto:/i.test(href)) { if (!seen.has(href)) contact.push({ kind: "email", value: href.slice(7).split("?")[0], href }); seen.add(href); continue; }
      const net = /(facebook|instagram|twitter|x\.com|linkedin|youtube|pinterest|whatsapp|wa\.me|t\.me|threads)/i.exec(new URL(href, location.href).hostname)?.[1];
      if (net) { if (!seen.has(href)) social.push({ network: net.replace(/\.com$/, "").replace(/^wa\.me$/, "whatsapp").replace(/^t\.me$/, "telegram").toLowerCase(), href }); seen.add(href); continue; }
      if (cardHrefs.has(href) || seen.has(`${href}|${text}`)) continue;
      seen.add(`${href}|${text}`);
      const region = a.closest("footer, [role=contentinfo]") ? "footer" : a.closest("header, nav, [role=banner], [role=navigation]") ? "header" : "main";
      links.push({ region, group: region === "footer" ? headingBefore(a, footHeads) : "", text, href });
    }
    const buttons = [...new Set(Array.from(document.querySelectorAll("button, [role=button]")).filter(vis).map((b) => txt(b) || b.getAttribute("aria-label") || "").filter((t) => t && t.length < 40))].slice(0, 40);
    const imgs = Array.from(document.querySelectorAll("img")).filter(vis);
    const noAlt = imgs.filter((i) => !i.getAttribute("alt")?.trim() && i.getAttribute("role") !== "presentation" && !i.getAttribute("aria-label")).length;
    return { title, headings, cardGroups, forms, links: links.slice(0, 150), social, contact, buttons, images: { total: imgs.length, noAlt } };
  }) as Promise<Omit<PageInventory, "path" | "url" | "kind" | "status" | "sentTo" | "consoleErrors">>;
}

const SKIP = /log ?out|sign ?out|delete|remove|deactivate/i;
/** The payment options a checkout offers: from its buttons, headings and the labels of its choices (radio options). */
const PAY = /razorpay|stripe|cash on delivery|\bcod\b|paypal|paytm|phonepe|net ?banking|pay later|upi|credit|debit|wallet/i;
const paymentsOf = (p: PageInventory) => [...new Set([...p.buttons, ...p.headings, ...p.forms.flatMap((f) => f.fields.filter((x) => ["radio", "checkbox"].includes(x.type) || PAY.test(x.label)).map((x) => x.label))]
  .map((t) => PAY.exec(t)?.[0]).filter((t): t is string => !!t).map((t) => t.replace(/^cod$/i, "Cash on Delivery").replace(/^\w/, (c) => c.toUpperCase())))];
const kindFor = (p: string, inv: { cardGroups: { count: number }[]; forms: { fields: Field[] }[] }) =>
  p === "/" || /\/(home|index)$/i.test(p) ? "home" : /profile|account|my-?details/i.test(p) ? "profile" : /cart|bag|basket/i.test(p) ? "cart" : /checkout|place-?order|payment/i.test(p) ? "checkout"
    : /orders?\b/i.test(p) ? "orders" : /contact|support|help/i.test(p) ? "contact" : /product|item|\/p\//i.test(p) ? "item"
      : inv.cardGroups.some((g) => g.count >= 6) ? "listing" : "info";

/**
 * Opens each page once (scrolled once) and records what is on it. Pages: the start page, the header and footer links
 * found there, the pages the site profile names, and one item page; logout and delete links are never opened.
 */
export async function surveySite(page: Page, o: { origin: string; paths?: string[]; maxPages?: number; say: (l: string) => void; deadline: number; onPage?: (why: string) => Promise<void> }): Promise<SiteMap> {
  const map: SiteMap = { origin: o.origin, when: new Date().toISOString(), pages: [] };
  // Start with the pages the site profile names (the first is usually the home page), else the site's root.
  const queue: string[] = o.paths?.length ? [] : ["/"], done = new Set<string>(), max = o.maxPages ?? 20;
  const norm = (u: string) => { try { const x = new URL(u, o.origin); return x.origin === new URL(o.origin).origin ? x.pathname.replace(/\/+$/, "") || "/" : undefined; } catch { return undefined; } };
  const push = (u: string) => { const p = norm(u); if (p && !done.has(p) && !queue.includes(p) && !SKIP.test(p)) queue.push(p); };
  for (const p of o.paths ?? []) push(p);
  let itemTaken = false;
  if (!queue.length) queue.push("/");
  while (queue.length && map.pages.length < max && o.deadline - Date.now() > 60_000) {
    const p = queue.shift()!; if (done.has(p)) continue; done.add(p);
    const errs: string[] = []; const onC = (m: import("playwright").ConsoleMessage) => { if (m.type() === "error") errs.push(m.text().slice(0, 160)); };
    page.on("console", onC);
    let status: number | undefined;
    const onResp = (r: import("playwright").Response) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status(); };
    page.on("response", onResp);
    const g = await gotoResilient(page, new URL(p, o.origin).toString());
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
    await observePage(page).catch(() => {});
    await scrollOnce(page);
    page.off("response", onResp);
    const now = norm(page.url()) ?? page.url();
    const inv = await inventory(page).catch(() => undefined);
    page.off("console", onC);
    if (inv) for (const f of inv.forms) for (const x of f.fields) x.kind = kindOf({ type: x.type, name: x.label, attrs: { name: x.name ?? "", placeholder: x.label } });
    if (g.error || !inv) { map.pages.push({ path: p, url: page.url(), kind: "info", title: "", status, consoleErrors: errs, headings: [], cardGroups: [], forms: [], links: [], social: [], contact: [], buttons: [], images: { total: 0, noAlt: 0 }, ...(now !== p ? { sentTo: now } : {}) }); continue; }
    const kind = kindFor(now === p ? p : now, inv);
    const entry: PageInventory = { path: p, url: page.url(), kind, status, consoleErrors: [...new Set(errs)].slice(0, 8), ...(now !== p ? { sentTo: now } : {}), ...inv };
    map.pages.push(entry);
    await o.onPage?.(`the walk-through (${kind} page)`);
    o.say(`walk-through · ${p}${now !== p ? ` (sent to ${now})` : ""}: ${inv.headings.length} heading(s), ${inv.cardGroups.reduce((n, c) => n + c.count, 0)} card(s) in ${inv.cardGroups.length} group(s), ${inv.forms.length} form(s), ${inv.links.length} link(s), ${inv.social.length} social, ${inv.contact.length} contact`);
    if (now !== p) continue;
    // Next pages: the header and footer links, and the profile from any menu; one item page (the first card).
    for (const l of inv.links.filter((x) => x.region !== "main" || /profile|account|orders?|cart|checkout/i.test(x.href))) push(l.href);
    // An account hub (Your Orders, Login & Security…): its cards are the account's own pages, so each is opened.
    if (kind === "profile") for (const g2 of inv.cardGroups) for (const e of g2.examples) push(e.href);
    else if (!itemTaken) { const c = inv.cardGroups[0]?.examples[0]; if (c) { push(c.href); itemTaken = true; } }
  }
  const signUpKinds = new Set(["name", "first_name", "last_name", "email", "password"]);
  // The profile's fields: the profile page, or an account page under it that holds a form (e.g. /profile/security).
  const prof = map.pages.find((x) => x.kind === "profile" && !x.sentTo && x.forms.some((f) => f.fields.some((y) => !["search"].includes(y.kind))));
  if (prof) { const fields = prof.forms.flatMap((f) => f.fields); map.profile = { path: prof.path, fields: fields.map((f) => f.label), beyondSignUp: fields.filter((f) => !signUpKinds.has(f.kind) && f.type !== "password").map((f) => f.label) }; }
  const co = map.pages.find((x) => x.kind === "checkout" && !x.sentTo);
  if (co) {
    map.checkout = { path: co.path, fields: co.forms.flatMap((f) => f.fields.map((x) => x.label)), payments: paymentsOf(co) };
  }
  return map;
}

export function siteMapMarkdown(m: SiteMap): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  const out = [`# Site map: ${m.origin}`, "", `Walked through on ${m.when}. Each page was opened once and scrolled; this is what was on it.`, ""];
  if (m.profile) out.push(`**Profile** (${m.profile.path}) asks for: ${m.profile.fields.join(", ") || "nothing"}${m.profile.beyondSignUp.length ? `. Beyond the sign-up: **${m.profile.beyondSignUp.join(", ")}**` : ""}.`, "");
  if (m.checkout) out.push(`**Checkout** (${m.checkout.path}) asks for: ${m.checkout.fields.join(", ") || "nothing"}. Payment options seen: ${m.checkout.payments.join(", ") || "none"}.`, "");
  for (const p of m.pages) {
    out.push(`## ${p.path} (${p.kind})${p.sentTo ? ` → sent to ${p.sentTo}` : ""}`, "", `${p.title ? `"${esc(p.title)}". ` : ""}${p.status ? `HTTP ${p.status}. ` : ""}${p.consoleErrors.length ? `Console errors: ${p.consoleErrors.map(esc).join("; ")}.` : "No console errors."} Images: ${p.images.total}${p.images.noAlt ? ` (${p.images.noAlt} without alt text)` : ""}.`, "");
    if (p.headings.length) out.push(`- **Headings:** ${p.headings.map(esc).join(" · ")}`);
    for (const c of p.cardGroups) out.push(`- **Cards${c.heading ? ` under "${esc(c.heading)}"` : ""}:** ${c.count}, e.g. ${c.examples.map((e) => esc(e.name)).join(", ")}`);
    for (const f of p.forms) out.push(`- **Form${f.heading ? ` "${esc(f.heading)}"` : ""}:** ${f.fields.map((x) => `${esc(x.label)} (${x.type}${x.required ? ", required" : ""})`).join(", ")}${f.submit.length ? `; buttons: ${f.submit.map(esc).join(", ")}` : ""}`);
    const regions = ["header", "main", "footer"].map((r) => [r, p.links.filter((l) => l.region === r)] as const).filter(([, l]) => l.length);
    for (const [r, ls] of regions) {
      if (r === "footer") { const byGroup = new Map<string, string[]>(); for (const l of ls) byGroup.set(l.group || "footer", [...(byGroup.get(l.group || "footer") ?? []), l.text || l.href]); for (const [gname, t] of byGroup) out.push(`- **Footer · ${esc(gname)}:** ${t.map(esc).join(", ")}`); }
      else out.push(`- **${r === "header" ? "Header" : "Page"} links:** ${ls.slice(0, 25).map((l) => esc(l.text || l.href)).join(", ")}${ls.length > 25 ? ` (+${ls.length - 25})` : ""}`);
    }
    if (p.social.length) out.push(`- **Social:** ${p.social.map((s) => `${s.network} (${s.href})`).join(", ")}`);
    if (p.contact.length) out.push(`- **Contact:** ${p.contact.map((c) => `${c.kind} ${c.value}`).join(", ")}`);
    if (p.buttons.length) out.push(`- **Buttons:** ${p.buttons.slice(0, 20).map(esc).join(", ")}`);
    out.push("");
  }
  return out.join("\n");
}

// ---------------- 3. test cases from the map ----------------

/** Fields that always hold a value (a slider, a tick box, a list): a form of only these has nothing to refuse. */
const CANNOT_BE_EMPTY = /^(range|checkbox|radio|color|select(-one|-multiple)?|hidden)$/i;
export type CaseType = "page_opens" | "link_works" | "social_link" | "contact_link" | "card_opens" | "form_validation" | "email_validation" | "profile_shows_account" | "profile_saves" | "a11y" | "goal";
export interface TestCase {
  id: string; page: string; type: CaseType; title: string; steps: string[]; expected: string;
  target?: { href?: string; text?: string; field?: string; submit?: string; fields?: { hint: string; kind: string; label: string }[]; rule?: string };
  /** WICE planning: the page's id, the oracle that decides it, its risk priority, its feature, where it came from, and
   *  the decision taken about it (EXECUTE / SKIP / DEFER / REINSPECT / BLOCK / ESCALATE). */
  pageId?: string; oracle?: Oracle; priority?: number; feature?: string; source?: "generated" | "plan" | "suggested"; givenPriority?: number;
  impact?: "critical" | "serious" | "moderate" | "minor"; decision?: Decision;
}

/** A reviewed list of cases for this site (playbooks/sites/<host>.cases.json) is used instead of generating one. */
export function loadCases(host: string, dir: string): TestCase[] | undefined {
  const f = path.join(dir, `${host.replace(/^www\./, "")}.cases.json`);
  if (!fs.existsSync(f)) return undefined;
  const list = JSON.parse(fs.readFileSync(f, "utf8")) as TestCase[];
  if (!Array.isArray(list)) throw new Error(`${path.basename(f)}: a list of test cases`);
  return list;
}

/**
 * A "share this page" link: it opens WhatsApp, an e-mail or a network with a text to send, and names no recipient or
 * profile on purpose. It is not a contact or profile link, so it is not tested as one. Pure.
 */
export function isShareLink(href: string): boolean {
  let u: URL; try { u = new URL(href); } catch { return false; }
  const h = u.hostname.replace(/^(www|m|web|api)\./, "").toLowerCase(), q = u.searchParams, p = u.pathname;
  if (u.protocol === "mailto:") return !p.includes("@") && (q.has("subject") || q.has("body")) && !q.get("to");
  if (h === "wa.me" || h === "whatsapp.com") return q.has("text") && !/\d{6,}/.test(p) && !q.get("phone");
  if (h === "facebook.com") return /^\/(sharer|share\.php|dialog\/(share|feed))/i.test(p);
  if (h === "twitter.com" || h === "x.com") return /^\/(intent|share)\b/i.test(p);
  if (h === "linkedin.com") return /^\/(sharing|shareArticle)/i.test(p);
  if (h === "t.me" || h === "telegram.me") return /^\/share/i.test(p);
  if (h === "pinterest.com") return /^\/pin\/create/i.test(p);
  return h === "threads.net" ? /^\/intent/i.test(p) : false;
}
/** Answers a network gives to programs, not to people (LinkedIn's 999, "sign in" and "too many requests"): they do not say the profile is missing. */
export const refusesPrograms = (status: number) => [401, 403, 429, 999].includes(status);
const RISKY = /pay|place ?order|buy|delete|remove|log ?out|sign ?out|checkout|confirm order/i;
const AUTH = /log ?in|sign ?in|sign ?up|register|create account|password/i;

/**
 * Writes test cases page by page (so a page's cases can run as soon as it is inspected), with one set of "already seen"
 * memories for the whole run: a link, social link, contact link or card group is tested once for the site.
 */
export class CaseFactory {
  private n = 0;
  private seenLink = new Set<string>(); private seenSocial = new Set<string>(); private seenContact = new Set<string>(); private seenCards = new Set<string>();
  private forms = 0; private profileDone = false;
  constructor(private origin: string, private signUpKinds = new Set(["name", "first_name", "last_name", "email", "password"])) {}
  nextId() { return `TC-${String(++this.n).padStart(3, "0")}`; }
  forPage(p: PageInventory, signedIn = true): TestCase[] {
    const cases: TestCase[] = [];
    const add = (c: Omit<TestCase, "id">) => cases.push({ id: this.nextId(), pageId: p.pageId, ...c });
    const pathOf = (h: string) => { try { return new URL(h).pathname; } catch { return h; } };
    // A page that answers 404 exists only because a link points to it: that link's own case reports it (not twice).
    if (p.status !== 404) add({ page: p.path, type: "page_opens", title: `${p.path} opens${signedIn ? " for a signed-in user" : ""}`, steps: [`Open ${p.path}`], expected: "the page opens (below HTTP 400), is not sent to sign-in, and logs no console errors" });
    if (p.light || p.sentTo) return cases; // a light check (a template page already inspected twice) or a page that sent us elsewhere
    for (const l of p.links) {
      if (this.seenLink.size >= 60) break;
      const lp = pathOf(l.href); let same = false; try { same = new URL(l.href).origin === new URL(this.origin).origin; } catch { /* not a URL */ }
      if (!same || SKIP.test(lp) || this.seenLink.has(lp)) continue; this.seenLink.add(lp);
      add({ page: p.path, type: "link_works", title: `"${l.text || lp}" (${l.region}${l.group ? ` · ${l.group}` : ""}) opens ${lp}`, steps: [`On ${p.path}, follow "${l.text || lp}"`], expected: "a page that opens and is not a 'not found' page", target: { href: l.href, ...(l.text ? { text: l.text } : {}) } });
    }
    for (const x of p.social) if (!isShareLink(x.href) && !this.seenSocial.has(x.href)) { this.seenSocial.add(x.href); add({ page: p.path, type: "social_link", title: `${x.network} link reaches the business's profile`, steps: [`Follow the ${x.network} icon`], expected: "the profile page (not the network's home page), answering below 400", target: { href: x.href } }); }
    for (const c of p.contact) if (!isShareLink(c.href) && !this.seenContact.has(c.href)) { this.seenContact.add(c.href); add({ page: p.path, type: "contact_link", title: `${c.kind === "phone" ? "Phone" : "Email"} link ${c.value} is well formed`, steps: [`Read the ${c.kind} link`], expected: c.kind === "phone" ? "tel: with a dialable number" : "mailto: with a valid address", target: { href: c.href } }); }
    for (const g of p.cardGroups) { const k = `${p.template ?? p.path}|${g.heading}`; const e = g.examples[0]; if (!e || this.seenCards.has(k) || this.seenCards.size >= 15) continue; this.seenCards.add(k); add({ page: p.path, type: "card_opens", title: `A card${g.heading ? ` in "${g.heading}"` : ""} on ${p.path} opens its page ("${e.name}")`, steps: [`On ${p.path}, click "${e.name}"`], expected: "its own page opens (not a 'not found' page)", target: { href: e.href } }); }
    if (p.kind !== "profile" && p.kind !== "checkout") for (const f of p.forms) {
      if (this.forms >= 15) break;
      const submit = f.submit[0], labels = f.fields.map((x) => x.label).join(" ");
      if (!submit || RISKY.test(submit) || AUTH.test(`${submit} ${labels}`) || f.fields.every((x) => /search/i.test(`${x.type} ${x.label}`)) || f.fields.some((x) => x.type === "password")) continue;
      if (f.fields.every((x) => CANNOT_BE_EMPTY.test(x.type))) continue;
      const first = f.fields.find((x) => x.hint); if (!first) continue;
      this.forms++;
      const tgt = { field: first.hint, submit, fields: f.fields.filter((x) => x.hint).map((x) => ({ hint: x.hint, kind: x.kind, label: x.label })) };
      add({ page: p.path, type: "form_validation", title: `"${f.heading || submit}" form on ${p.path} refuses an empty submit`, steps: [`Leave ${f.fields.map((x) => x.label).join(", ")} empty`, `Click "${submit}"`], expected: "a message or the browser asks for the missing fields; nothing is sent", target: tgt });
      const email = f.fields.find((x) => x.kind === "email" || x.type === "email");
      if (email) add({ page: p.path, type: "email_validation", title: `"${f.heading || submit}" form on ${p.path} refuses an invalid email`, steps: [`Type "not-an-email" in ${email.label}`, "Fill the other fields", `Click "${submit}"`], expected: "the email is refused (a message, or the browser marks it invalid)", target: { ...tgt, field: email.hint } });
    }
    // The profile: the first account page with fields (the profile itself or a page under it, e.g. /profile/security).
    if (p.kind === "profile" && !this.profileDone && p.forms.some((f) => f.fields.some((y) => y.kind !== "search"))) {
      this.profileDone = true;
      add({ page: p.path, type: "profile_shows_account", title: "The profile shows the account's name and email", steps: [`Open ${p.path}`], expected: "the name and email used at sign-up are shown" });
      const beyond = p.forms.flatMap((f) => f.fields).filter((f) => !this.signUpKinds.has(f.kind) && f.type !== "password").map((f) => f.label);
      const f = p.forms.find((x) => x.submit.some((y) => /save|update|submit|edit/i.test(y)));
      if (f && beyond.length) add({ page: p.path, type: "profile_saves", title: `The profile saves ${beyond.join(", ")}`, steps: [`Fill ${beyond.join(", ")}`, `Click "${f.submit.find((y) => /save|update|submit|edit/i.test(y))}"`, "Reload the page"], expected: "the values are still there after a reload", target: { submit: f.submit.find((y) => /save|update|submit|edit/i.test(y)), fields: f.fields.filter((x) => x.hint && !this.signUpKinds.has(x.kind)).map((x) => ({ hint: x.hint, kind: x.kind, label: x.label })) } });
    }
    return cases;
  }
}

/** All cases for a finished site map at once (the sequential form). */
export function generateCases(m: SiteMap): TestCase[] {
  const f = new CaseFactory(m.origin);
  return m.pages.flatMap((p) => f.forPage(p));
}

/** Same-origin page paths listed in robots.txt's sitemaps and /sitemap.xml (sitemap indexes followed, at most 5 files). */
export async function sitemapRoutes(origin: string, max = 500): Promise<string[]> {
  const o = new URL(origin).origin, out = new Set<string>(), seen = new Set<string>();
  const get = async (u: string) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { "user-agent": "qa-orchestrator/0.1" } }); return r.ok ? await r.text() : ""; } catch { return ""; } };
  const robots = await get(`${o}/robots.txt`);
  const queue = [...new Set([...[...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]), `${o}/sitemap.xml`])];
  while (queue.length && seen.size < 5 && out.size < max) {
    const u = queue.shift()!; if (seen.has(u)) continue; seen.add(u);
    const xml = await get(u); if (!/<(urlset|sitemapindex)\b/i.test(xml)) continue;
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      const loc = m[1].replace(/&amp;/g, "&");
      if (/<sitemapindex\b/i.test(xml)) { if (/\.xml(\.gz)?($|\?)/i.test(loc)) queue.push(loc); continue; }
      try { const x = new URL(loc); if (x.origin === o) out.add(x.pathname.replace(/\/+$/, "") || "/"); } catch { /* not a URL */ }
      if (out.size >= max) break;
    }
  }
  return [...out];
}

/** A page's structural fingerprint: title, headings, link targets, form fields and card groups (not their counts). */
export function pageFingerprint(inv: Pick<PageInventory, "title" | "headings" | "links" | "forms" | "cardGroups">): string {
  const pathOf = (h: string) => { try { return new URL(h).pathname; } catch { return h; } };
  const shape = { t: inv.title, h: inv.headings, l: [...new Set(inv.links.map((l) => `${l.region}:${pathOf(l.href)}`))].sort(), f: inv.forms.map((f) => f.fields.map((x) => `${x.type}:${x.label}`).join(",")), c: inv.cardGroups.map((g) => g.heading) };
  return crypto.createHash("sha1").update(JSON.stringify(shape)).digest("hex").slice(0, 16);
}

/** A previously recorded page (from the knowledge store): reused while its fingerprint is unchanged. */
export interface PreviousPage { path: string; pageId: string; fingerprint: string; inventory: PageInventory; results?: Record<string, string>; since: string; runId?: string }
export const caseKey = (c: Pick<TestCase, "type" | "page" | "target">) => `${c.type}|${c.page}|${c.target?.href ?? c.target?.field ?? c.target?.rule ?? ""}`;

export interface WalkResult { map: SiteMap; cases: TestCase[]; results: JourneyResult[]; findings: (Finding & { oracle?: OracleKind; recheck?: Recheck })[]; blocked: { item: PlanItem; reason: string }[]; pagesToSave: { path: string; pageId: string; fingerprint: string; inventory: PageInventory; results: Record<string, string> }[] }

/**
 * The walk-through as a pipeline on the manager's lanes (WICE sections 3, 6, 7, 8, 9, 10): pages from the sitemap, the
 * site profile and the links found, each inspected once (read-only; scrolled once only when it was not seen unchanged
 * before; axe-core run), its test cases written and queued at once, while discovery goes on. A URL pattern with many
 * pages (/product/:id) gets two inspected in depth and a light check for the rest. Unchanged pages reuse their last
 * inventory, and their cases that passed then are skipped unless critical. Plan items run first.
 */
export async function walkthrough(o: {
  origin: string; paths?: string[]; maxPages?: number; say: (l: string) => void; deadline: number; manager: Manager;
  runner: ReturnType<typeof caseRunner>; signedIn: boolean; previous?: Map<string, PreviousPage>; plan?: PlanItem[]; laneAvailable?: boolean;
  evidenceDir?: string; onPage?: (why: string, page: Page) => Promise<void>; onMap?: (m: SiteMap, cases: TestCase[]) => void;
  /** Testing modules: axe-core on each page, and the functional test cases (both on unless set to false). */
  checks?: { a11y?: boolean; functional?: boolean };
}): Promise<WalkResult> {
  const map: SiteMap = { origin: o.origin, when: new Date().toISOString(), pages: [], components: [], edges: [], templates: [], sources: { sitemap: 0, links: 0, profile: 0, plan: 0 }, gaps: [] };
  const cases: TestCase[] = [], factory = new CaseFactory(o.origin), max = o.maxPages ?? 40, pageIds = new Map<string, string>();
  const known = new Set<string>(), byTemplate = new Map<string, { inspected: string[]; light: number; pages: number }>();
  // One finding per axe rule for the whole site: a rule broken by a shared theme or layout on every page is one issue,
  // listed with the pages it appears on (a tester files it once), not one bug per page.
  const a11yByRule = new Map<string, { first: string; pages: string[]; finding: Finding; caseId: string }>();
  const pagesToSave: WalkResult["pagesToSave"] = [];
  let shots = 0, idN = 0;
  const norm = (u: string) => { try { const x = new URL(u, o.origin); return x.origin === new URL(o.origin).origin ? x.pathname.replace(/\/+$/, "") || "/" : undefined; } catch { return undefined; } };
  const idOf = (p: string) => { if (!pageIds.has(p)) pageIds.set(p, `PAGE_${String(++idN).padStart(3, "0")}`); return pageIds.get(p)!; };
  const templateOf = (p: string) => { const n = normUrl(new URL(p, o.origin).toString()); const pat = new URL(n.replace(/:id/g, "__id__")).pathname.replace(/__id__/g, ":id"); return pat.includes(":id") ? pat : undefined; };
  const history = (path: string) => (o.previous?.get(path)?.results ? Object.values(o.previous.get(path)!.results!).filter((r) => r === "fail").length : 0);

  const queueCase = (c: TestCase, page?: PageInventory) => {
    if (o.checks?.functional === false && c.type !== "a11y") return; // functional testing not selected: no case, so none is reported as passed
    c.oracle ??= oracleFor(c.type); c.feature ??= featureOf(page, c.type); c.source ??= "generated";
    c.priority = priorityOf(c, page, history(c.page));
    const prev = page && o.previous?.get(page.path);
    c.decision = decide(c, { unchanged: page?.reused && prev?.results?.[caseKey(c)] ? { since: prev.since, passed: prev.results[caseKey(c)] === "pass" } : undefined, changed: !!prev && !page?.reused, laneAvailable: o.laneAvailable });
    cases.push(c);
    if (c.decision.outcome === "EXECUTE" || c.decision.outcome === "REINSPECT")
      o.manager.submit({ id: `test:${c.id}`, kind: c.type === "goal" ? "goal" : "test", label: `${c.id} ${c.title}`.slice(0, 80), priority: c.priority, run: async (pg) => { await o.runner.runOne(pg, c); } });
    else o.runner.record({ step: c.type, name: `${c.id} ${c.title}`, result: "skipped", details: [`${c.decision.outcome}: ${c.decision.reason}`] });
  };

  const inspect = async (page: Page, p: string, light: boolean) => {
    const errs: string[] = [], onC = (m: import("playwright").ConsoleMessage) => { if (m.type() === "error") errs.push(m.text().slice(0, 160)); };
    let status: number | undefined, ctype = ""; const onResp = (r: import("playwright").Response) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) { status = r.status(); ctype = r.headers()["content-type"] ?? ""; } };
    page.on("console", onC); page.on("response", onResp);
    const tracker = trackRequests(page, new URL(o.origin).hostname, { frames: true }); await tracker.ready;
    const g = await gotoResilient(page, new URL(p, o.origin).toString());
    // A URL that answers with something other than HTML (text, JSON, XML, a PDF) is a file: page checks do not apply to it.
    if (ctype && !/html/i.test(ctype)) { tracker.stop(); page.off("response", onResp); page.off("console", onC); map.gaps!.push(`${p}: a file (${ctype.split(";")[0].trim()}), not a web page (listed, not inspected)`); return; }
    // The latency engine: readiness (load + the site's own requests quiet) and the browser's timings, every time the
    // page is opened (also for a page that is otherwise reused: latency is always measured fresh).
    const timing = g.error ? (tracker.stop(), undefined) : await measurePage(page, tracker, { where: "walk-through", maxWaitMs: 6000, path: p }).catch(() => { tracker.stop(); return undefined; });
    await observePage(page).catch(() => {});
    const now = norm(page.url()) ?? page.url(), pageId = idOf(p);
    // First view (no scrolling): its fingerprint decides whether the page changed since it was last recorded.
    let inv = await inventory(page).catch(() => undefined);
    const fp = inv ? pageFingerprint(inv) : "";
    // The page's structure as Playwright's ARIA snapshot (roles and accessible names, numbers removed so prices and counts
    // do not count as a change): a stronger "unchanged" test than the fingerprint alone. Pages saved before it existed
    // are compared on the fingerprint only.
    const aria = inv ? await page.locator("body").ariaSnapshot({ timeout: 5000 }).then((t) => crypto.createHash("sha1").update(t.replace(/\d+([.,]\d+)*/g, "#")).digest("hex").slice(0, 16)).catch(() => undefined) : undefined;
    const prev = o.previous?.get(p), unchanged = !!prev && !!inv && prev.fingerprint === fp && now === p && (!prev.inventory.aria || !aria || prev.inventory.aria === aria);
    let a11y: { violations: A11yViolation[]; ms: number; error?: string } | undefined;
    const axeOn = o.checks?.a11y !== false;
    if (inv && !light && !unchanged) { await scrollOnce(page); inv = (await inventory(page).catch(() => undefined)) ?? inv; if (axeOn) a11y = await runAxe(page); }
    // An unchanged page is not scanned again, but the rules it broke last time are re-checked (a targeted axe pass):
    // a known issue stays reported until it is fixed, instead of disappearing because the page was reused.
    else if (axeOn && unchanged && prev?.inventory.a11y?.rules?.length) a11y = await runAxe(page, { rules: prev.inventory.a11y.rules });
    page.off("response", onResp); page.off("console", onC);
    if (inv) for (const f of inv.forms) for (const x of f.fields) x.kind = kindOf({ type: x.type, name: x.label, attrs: { name: x.name ?? "", placeholder: x.label } });
    if (g.error || !inv) { map.pages.push({ path: p, url: page.url(), kind: "info", title: "", status, consoleErrors: errs, headings: [], cardGroups: [], forms: [], links: [], social: [], contact: [], buttons: [], images: { total: 0, noAlt: 0 }, pageId, ...(now !== p ? { sentTo: now } : {}) }); map.gaps!.push(`${p}: could not be opened${g.error ? ` (${g.error})` : ""}`); return; }
    // A reused page starts from its saved record; its old axe-core result stays out of this run's record when axe-core
    // does not run now (the knowledge saved for the next run keeps it, below).
    const base = unchanged ? { ...prev!.inventory, ...(axeOn ? {} : { a11y: undefined }) } : inv;
    const kind = kindFor(now === p ? p : now, base);
    const entry: PageInventory = { ...base, path: p, url: page.url(), kind, status, consoleErrors: [...new Set(errs)].slice(0, 8), pageId, fingerprint: fp, ...(aria ? { aria } : {}), ...(now !== p ? { sentTo: now } : {}),
      ...(light ? { light: true } : {}), ...(templateOf(p) ? { template: templateOf(p) } : {}), ...(unchanged ? { reused: { since: prev!.since, runId: prev!.runId } } : {}) };
    // Shared components: the header and the footer, by their links; a form that appears on several pages.
    entry.components = [];
    const comp = (kindC: string, label: string, sig: string) => {
      if (!sig) return; const fpC = crypto.createHash("sha1").update(sig).digest("hex").slice(0, 12), id = `${kindC}:${fpC}`;
      let c = map.components!.find((x) => x.id === id); if (!c) { c = { id, kind: kindC, label, fingerprint: fpC, pages: [] }; map.components!.push(c); }
      if (!c.pages.includes(pageId)) c.pages.push(pageId); entry.components!.push(id); map.edges!.push({ from: pageId, rel: "CONTAINS", to: id });
    };
    comp("header", "Header / navigation", entry.links.filter((l) => l.region === "header").map((l) => l.text).sort().join("|"));
    comp("footer", "Footer", entry.links.filter((l) => l.region === "footer").map((l) => `${l.group}:${l.text}`).sort().join("|"));
    for (const f of entry.forms) if (f.fields.length) comp("form", `Form: ${f.heading || f.submit[0] || f.fields.map((x) => x.label).join(", ")}`.slice(0, 60), f.fields.map((x) => `${x.type}:${x.label}`).join("|") + `|${f.submit.join(",")}`);
    for (const l of entry.links) { const t = norm(l.href); if (t && t !== p) map.edges!.push({ from: pageId, rel: "NAVIGATES_TO", to: idOf(t) }); }
    if (timing) entry.timing = timing;
    if (a11y && !a11y.error) entry.a11y = { violations: a11y.violations.length, rules: a11y.violations.map((v) => v.rule), ms: a11y.ms };
    else if (a11y?.error) { entry.a11y = { violations: 0, rules: [], ms: a11y.ms, error: a11y.error }; map.gaps!.push(`${p}: axe-core could not run (${a11y.error})`); }
    // Carried over only when axe-core ran in this run: a page whose accessibility was not checked must not count as checked.
    else if (axeOn && unchanged && prev?.inventory.a11y) entry.a11y = prev.inventory.a11y;
    map.pages.push(entry);
    if (entry.template) { const t = byTemplate.get(entry.template) ?? { inspected: [], light: 0, pages: 0 }; t.pages++; if (light) t.light++; else t.inspected.push(p); byTemplate.set(entry.template, t); }
    await o.onPage?.(`the walk-through (${kind} page${light ? ", light check" : ""}${unchanged ? ", unchanged since the last run" : ""})`, page);
    o.say(`walk-through · ${pageId} ${p}${now !== p ? ` (sent to ${now})` : ""}${light ? " [light]" : ""}${unchanged ? " [unchanged: reused]" : ""}: ${entry.cardGroups.reduce((n, c) => n + c.count, 0)} card(s), ${entry.forms.length} form(s), ${entry.links.length} link(s)${entry.a11y ? `, ${entry.a11y.violations} accessibility rule(s) broken` : ""}`);
    o.onMap?.(map, cases);
    // Its test cases, queued now (testing starts while discovery goes on).
    for (const c of factory.forPage(entry, o.signedIn)) queueCase(c, entry);
    // Supplied plan items that name this page run first.
    if (o.plan?.length) { const named = o.plan.filter((it) => it.page && (norm(it.page) ?? it.page) === p); if (named.length) { const r = mapPlan(named, { ...map, pages: [entry] }, 9000 + cases.length); for (const c of r.cases) { c.id = factory.nextId(); queueCase(c, entry); } o.plan = o.plan.filter((it) => !named.includes(it)); map.sources!.plan += named.length; } }
    // Accessibility: one case per rule broken, decided now; a violation in a shared component is reported once.
    for (const v of a11y?.violations ?? []) {
      const seen = a11yByRule.get(v.rule);
      if (seen) {
        seen.pages.push(p);
        if (seen.finding) seen.finding.actual = `${seen.first}; the same rule is broken on ${seen.pages.length} more page(s): ${seen.pages.slice(0, 8).join(", ")}${seen.pages.length > 8 ? ", …" : ""}`;
        o.runner.record({ step: "a11y", name: `${seen.caseId} ${v.rule} also on ${p}`, result: "fail", details: [`${v.nodes.length} element(s): ${v.nodes.slice(0, 3).map((n) => n.target).join(", ")}`, `the same issue as ${seen.caseId}`], url: page.url() });
        continue;
      }
      const c: TestCase = { id: factory.nextId(), page: p, pageId, type: "a11y", title: `${v.rule} (${v.impact}) on ${p}: ${v.help}`, steps: [`Open ${p}`, "Run axe-core"], expected: `no violation of ${v.rule}`, target: { rule: v.rule }, impact: v.impact };
      c.oracle = oracleFor("a11y"); c.feature = "Accessibility"; c.source = "generated"; c.priority = priorityOf(c, entry); c.decision = { outcome: "EXECUTE", reason: "checked during the page's inspection" };
      cases.push(c);
      // Claimed for this rule now, before any await: two lanes finding the same rule at once report it once.
      const claim = { first: `${v.nodes.length} element(s) break ${v.rule} (${v.impact}) on ${p}`, pages: [] as string[], finding: undefined as unknown as Finding, caseId: c.id };
      a11yByRule.set(v.rule, claim);
      let shot: string | undefined;
      if (o.evidenceDir) { fs.mkdirSync(o.evidenceDir, { recursive: true }); shot = path.join(o.evidenceDir, `a11y-${++shots}.png`); const el = await page.$(v.nodes[0]?.target ?? "body").catch(() => null); await annotatedScreenshot(page, shot, `${v.rule} (${v.impact}): ${v.help}`.slice(0, 150), el).catch(() => {}); if (!fs.existsSync(shot)) shot = undefined; }
      o.runner.record({ step: "a11y", name: `${c.id} ${c.title}`, result: "fail", details: [`${v.nodes.length} element(s): ${v.nodes.slice(0, 3).map((n) => n.target).join(", ")}`, `WCAG ${v.wcag.join(", ") || "-"}`, v.helpUrl], url: page.url(), ...(shot ? { screenshot: shot } : {}) });
      const finding: Finding = { kind: "fail", playbook: "a11y", check: v.rule, description: `${c.id} ${v.help}`, expected: c.expected, actual: `${v.nodes.length} element(s) break ${v.rule} (${v.impact}) on ${p}`, url: page.url(), screenshot: shot, elementName: v.nodes[0]?.target ?? p,
        oracle: "objective", recheck: { kind: "a11y", url: page.url(), rule: v.rule } };
      claim.finding = finding;
      if (claim.pages.length) finding.actual = `${claim.first}; the same rule is broken on ${claim.pages.length} more page(s): ${claim.pages.slice(0, 8).join(", ")}${claim.pages.length > 8 ? ", …" : ""}`;
      o.runner.findings.push(finding);
    }
    // Accessibility not checked this run: the next run keeps the last known result for this page.
    pagesToSave.push({ path: p, pageId, fingerprint: fp, inventory: axeOn || !prev?.inventory.a11y ? entry : { ...entry, a11y: prev.inventory.a11y }, results: {} });
    if (now !== p || light) return;
    // Next pages: header and footer links, the profile from any menu, an account hub's own pages, one item page.
    for (const l of entry.links.filter((x) => x.region !== "main" || /profile|account|orders?|cart|checkout/i.test(x.href))) push(l.href, l.region === "header" ? 70 : 50, "links");
    if (kind === "profile") for (const g2 of entry.cardGroups) for (const e of g2.examples) push(e.href, 75, "profile");
    else { const c = entry.cardGroups[0]?.examples[0]; if (c) push(c.href, 55, "links"); }
  };

  const push = (u: string, priority: number, source: "sitemap" | "links" | "profile" | "plan") => {
    const p = norm(u); if (!p || known.has(p) || SKIP.test(p)) return;
    if (FILE_EXT.test(p)) { known.add(p); map.gaps!.push(`${p}: a file, not a web page (listed, not inspected)`); return; }
    if (known.size >= max) { map.gaps!.push(`${p}: not inspected (the page limit of ${max} was reached)`); return; }
    known.add(p); idOf(p); map.sources![source]++;
    // A URL pattern with many pages: the first two are inspected in depth, the rest get a light check.
    const tpl = templateOf(p), t = tpl ? (byTemplate.get(tpl) ?? { inspected: [], light: 0, pages: 0 }) : undefined;
    const queuedOfTpl = tpl ? [...known].filter((k) => templateOf(k) === tpl).length : 0;
    const light = !!tpl && queuedOfTpl > 2;
    if (t && tpl) byTemplate.set(tpl, t);
    o.manager.submit({ id: `inspect:${p}`, kind: light ? "light" : "inspect", label: `${light ? "light check" : "inspect"} ${p}`, priority: light ? Math.min(priority, 20) : priority, run: (pg) => inspect(pg, p, light) });
  };

  // Discovery sources: the site profile's pages (or the root), then the sitemap; links are added as pages are read.
  const start = o.paths?.length ? o.paths : ["/"];
  for (const [i, p] of start.entries()) push(p, 90 - Math.min(i, 10), "links");
  for (const p of await sitemapRoutes(o.origin)) push(p, 40, "sitemap");
  await o.manager.drain();
  // Plan items that named no page: matched by their words, then run; those that match nothing are reported as blocked.
  let blocked: WalkResult["blocked"] = [];
  if (o.plan?.length) {
    const r = mapPlan(o.plan, map, 0); blocked = r.blocked; map.sources!.plan += r.cases.length;
    for (const c of r.cases) { c.id = factory.nextId(); queueCase(c, map.pages.find((x) => x.path === c.page)); }
    await o.manager.drain();
  }
  // Whatever the time or task budget did not reach is reported as deferred (never as passed).
  for (const t of o.manager.deferred) {
    if (t.kind === "inspect" || t.kind === "light") { map.gaps!.push(`${t.label.replace(/^(inspect|light check) /, "")}: not inspected (the run's time ran out)`); continue; }
    const c = cases.find((x) => `test:${x.id}` === t.id); if (!c) continue;
    c.decision = { outcome: "DEFER", reason: "the run's time or task budget ended before it started" };
    o.runner.record({ step: c.type, name: `${c.id} ${c.title}`, result: "skipped", details: [`DEFER: ${c.decision.reason}`] });
  }
  map.templates = [...byTemplate.entries()].filter(([, t]) => t.pages > 1).map(([pattern, t]) => ({ pattern, pages: t.pages, inspected: t.inspected.slice(0, 2), light: t.light }));
  // Order pages by their ids; the profile and checkout summaries.
  map.pages.sort((a, b) => (a.pageId ?? "").localeCompare(b.pageId ?? ""));
  const signUpKinds = new Set(["name", "first_name", "last_name", "email", "password"]);
  const prof = map.pages.find((x) => x.kind === "profile" && !x.sentTo && x.forms.some((f) => f.fields.some((y) => y.kind !== "search")));
  if (prof) { const fields = prof.forms.flatMap((f) => f.fields); map.profile = { path: prof.path, fields: fields.map((f) => f.label), beyondSignUp: fields.filter((f) => !signUpKinds.has(f.kind) && f.type !== "password").map((f) => f.label) }; }
  const co = map.pages.find((x) => x.kind === "checkout" && !x.sentTo);
  if (co) map.checkout = { path: co.path, fields: co.forms.flatMap((f) => f.fields.map((x) => x.label)), payments: paymentsOf(co) };
  // What to remember for the next run: each page's fingerprint and inventory, and its cases' results.
  const byName = new Map(o.runner.results.map((r) => [r.name.split(" ")[0], r.result]));
  for (const ps of pagesToSave) for (const c of cases.filter((x) => x.page === ps.path)) { const r = byName.get(c.id); if (r === "pass" || r === "fail") ps.results[caseKey(c)] = r; }
  // An unchanged page keeps the results its skipped cases had before.
  for (const ps of pagesToSave) { const prev = o.previous?.get(ps.path); if (prev?.results && ps.inventory.reused) for (const [k, v] of Object.entries(prev.results)) ps.results[k] ??= v; }
  return { map, cases, results: o.runner.results, findings: o.runner.findings, blocked, pagesToSave };
}

export function casesMarkdown(cases: TestCase[], results: JourneyResult[] = [], source = "generated from the site map"): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  const res = new Map(results.map((r) => [r.name.split(" ")[0], r]));
  const out = [`# Test cases (${cases.length}, ${source})`, "", "To review: copy test-cases.json to playbooks/sites/<host>.cases.json, edit it (remove, add, reword), and the next runs use that list.", "", "| ID | Page | Test case | Steps | Expected | Result | Details |", "|---|---|---|---|---|---|---|"];
  for (const c of cases) { const r = res.get(c.id); out.push(`| ${c.id} | ${esc(c.page)} | ${esc(c.title)} | ${esc(c.steps.join(" → "))} | ${esc(c.expected)} | ${r ? `**${r.result}**` : "not run"} | ${r ? esc(r.details.join("; ")).slice(0, 300) : ""}${r?.screenshot ? ` [screenshot](evidence/${path.basename(r.screenshot)})` : ""} |`); }
  return out.join("\n") + "\n";
}

// ---------------- 4. running the cases ----------------

export interface CaseContext { /** starts a browser in the run's sandbox */ cdp?: () => Promise<CdpBrowser>; origin: string; data?: TestData; account?: { name?: string; email?: string }; evidenceDir?: string; say: (l: string) => void; deadline: number; isStopped?: () => boolean; onStep?: (r: JourneyResult[]) => void }
/**
 * Runs test cases one at a time on any page (each worker lane its own): results and findings are shared by all lanes.
 * `dry` re-runs a case without recording it (independent verification): it only says whether it failed again.
 */
export function caseRunner(x: CaseContext) {
  const results: JourneyResult[] = [], findings: (Finding & { oracle?: OracleKind; recheck?: Recheck })[] = []; let shots = 0;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  async function runOne(page: Page, c: TestCase, dry = false): Promise<{ result: JourneyResult; failed: boolean; detail: string }> {
  let out: { result: JourneyResult; failed: boolean; detail: string } | undefined;
  const open = async (p: string) => { const g = await gotoResilient(page, new URL(p, x.origin).toString()); await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {}); await observePage(page).catch(() => {}); return !g.error; };
  const record = async (c: TestCase, ok: boolean | "skipped", details: string[], actual?: string, target?: import("playwright").ElementHandle | null, assertions?: Assertion[]) => {
    const r: JourneyResult = { step: c.type, name: `${c.id} ${c.title}`, result: ok === "skipped" ? "skipped" : ok ? "pass" : "fail", details, url: page.url(), ...(assertions?.length ? { assertions } : {}) };
    out = { result: r, failed: ok === false, detail: ok === false ? actual ?? details.join("; ") : details.join("; ") };
    if (dry) return;
    if (ok === false && x.evidenceDir) {
      fs.mkdirSync(x.evidenceDir, { recursive: true });
      const f = path.join(x.evidenceDir, `case-${++shots}.png`);
      await annotatedScreenshot(page, f, `${c.id}: ${actual ?? c.expected}`.slice(0, 150), target ?? null).catch(() => {});
      if (fs.existsSync(f)) r.screenshot = f;
    }
    if (ok === false) findings.push({ kind: "fail", playbook: "test_case", check: c.type, description: `${c.id} ${c.title}`, expected: c.expected, actual: actual ?? details.join("; "), url: page.url(), screenshot: r.screenshot, elementName: c.title,
      oracle: (c.oracle ?? oracleFor(c.type)).kind, ...(c.type === "goal" ? { verifyNote: "the Browser Use agent's judgment: needs a person to confirm" } : { recheck: c.type === "social_link" ? { kind: "link", href: c.target!.href! } : { kind: "case", case: c } }) });
    results.push(r); x.onStep?.(results);
    x.say(`test case · ${c.id} ${c.title}: ${r.result}${ok === false && actual ? ` — ${actual}` : ""}`);
  };
  const box = (hint: string) => page.locator(`input${hint}, select${hint}, textarea${hint}`).filter({ visible: true }).first();
  const value = (kind: string) => kind === "email" && x.account?.email ? x.account.email : kind === "name" && x.account?.name ? x.account.name : x.data?.value(kind as never) ?? "Test";
  const message = async () => norm(await page.locator('[role=alert], [aria-live], [class*="toast" i], [class*="error" i], [class*="invalid" i], [class*="message" i]').filter({ visible: true }).allInnerTexts().then((t) => t.join(" | ")).catch(() => ""));
  {
    try {
      if (c.type === "page_opens") {
        const errs: string[] = []; const onC = (m: import("playwright").ConsoleMessage) => { if (m.type() === "error") errs.push(m.text().slice(0, 140)); };
        let status: number | undefined; const onR = (r: import("playwright").Response) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status(); };
        page.on("console", onC); page.on("response", onR);
        const ok = await open(c.page); page.off("console", onC); page.off("response", onR);
        const now = new URL(page.url()).pathname, toLogin = /\/(login|signin|sign-in|auth)\b/i.test(now) && !/login|signin/i.test(c.page);
        const problems = [!ok && "it did not open", status && status >= 400 && `HTTP ${status}`, toLogin && `sent to ${now}`, errs.length && `console errors: ${[...new Set(errs)].slice(0, 3).join(" | ")}`].filter(Boolean) as string[];
        await record(c, !problems.length, [`HTTP ${status ?? "?"}; now on ${now}${errs.length ? `; ${errs.length} console error(s)` : "; console clean"}`], problems.join("; "));
      } else if (c.type === "link_works") {
        let status: number | undefined; const onR = (r: import("playwright").Response) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status(); };
        page.on("response", onR); const ok = await open(c.target!.href!); page.off("response", onR);
        if (!ok) { await record(c, false, ["it did not open"], "it did not open"); return out!; }
        const as = await destinationAssertions(page, status);
        await record(c, allPassed(as), [`HTTP ${status ?? "?"}; ${as.map((a) => `${a.id}: ${a.actual}`).join("; ")}`], failedText(as), await page.$("h1, h2"), as);
      } else if (c.type === "social_link") {
        const u = new URL(c.target!.href!);
        const st = await fetch(u.toString(), { redirect: "follow", headers: { "user-agent": "Mozilla/5.0" } }).then((r) => r.status, () => 0);
        const root = u.pathname === "/" || u.pathname === "";
        await record(c, root ? false : refusesPrograms(st) ? "skipped" : !!st && st < 500, [`${u.hostname}${u.pathname}: ${refusesPrograms(st) ? `${u.hostname} does not answer programs (${st}): open it by hand to check it` : st ? `answers ${st}` : "could not be reached"}`], root ? `links to ${u.hostname}'s home page, not the business's profile` : !st ? "could not be reached" : `answers ${st}`);
      } else if (c.type === "contact_link") {
        const h = c.target!.href!;
        const ok = /^tel:/i.test(h) ? /^tel:\+?[\d\s()-]{8,16}$/.test(decodeURIComponent(h)) : /^mailto:[^@\s]+@[^@\s]+\.[a-z]{2,}/i.test(h);
        await record(c, ok, [`${h.split("?")[0]}${/^mailto:/i.test(h) ? "; opening it hands over to the computer's mail app (Gmail, Outlook), which a browser test cannot open" : ""}`], `malformed: ${h}`);
      } else if (c.type === "card_opens") {
        await open(c.page);
        const href = c.target!.href!, rel = (() => { try { const u = new URL(href); return u.pathname + u.search; } catch { return href; } })();
        const link = page.locator(`a[href="${href}"], a[href="${rel}"]`).filter({ visible: true }).first(), lh = await link.elementHandle().catch(() => null);
        const was = page.url();
        let status: number | undefined; const onR = (r: import("playwright").Response) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status(); };
        page.on("response", onR);
        if (await link.count().catch(() => 0)) await link.click({ timeout: 5000 }).catch(() => {}); else await open(href);
        // An app that changes pages itself (no page load) can take seconds on a busy computer: wait for the address, not a fixed time.
        await page.waitForURL((u) => u.toString() !== was, { timeout: 10_000, waitUntil: "commit" }).catch(() => {});
        await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(800); page.off("response", onR);
        // Opened: the address changed, and where it leads passes the destination assertions (status, not 'not found', content).
        const moved: Assertion = { id: "opened_its_page", expected: "the card opens its own page", actual: page.url() === was ? "the address did not change" : `now on ${new URL(page.url()).pathname}`, passed: page.url() !== was };
        const as = [moved, ...(moved.passed ? await destinationAssertions(page, status) : [])];
        await record(c, allPassed(as), [as.map((a) => `${a.id}: ${a.actual}`).join("; ")], failedText(as), lh, as);
      } else if (c.type === "form_validation" || c.type === "email_validation") {
        await open(c.page);
        const t = c.target!, field = box(t.field!);
        if (!(await field.count().catch(() => 0))) { await record(c, "skipped", ["the form is not on the page any more"]); return out!; }
        const container = field.locator("xpath=ancestor-or-self::form[1]").or(field.locator("xpath=ancestor::*[.//button][1]")).first();
        for (const f of t.fields ?? []) { const b = box(f.hint); if (await b.count().catch(() => 0)) await b.fill("", { timeout: 3000 }).catch(() => {}); }
        if (c.type === "email_validation") {
          for (const f of t.fields ?? []) { if (f.hint === t.field) continue; const b = box(f.hint); if (await b.count().catch(() => 0)) await fillResilient(b, value(f.kind), { timeout: 3000 }); }
          await fillResilient(field, "not-an-email", { timeout: 3000 });
        }
        const btn = container.getByRole("button", { name: new RegExp(`^\\s*${(t.submit ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") }).first().or(page.getByRole("button", { name: t.submit ?? "" }).first()).first();
        const bh = await btn.elementHandle().catch(() => null), was = page.url();
        // Text that was already on the page ("Enter your email") is not the site's answer: only what appears after the submit.
        const before = new Set((await message()).split(" | "));
        const writes = watchWrites(page, x.origin);
        const clicked = await clickResilient(btn, 5000);
        if (!clicked.ok) { writes.stop(); await record(c, "skipped", ["the submit button could not be clicked"]); return out!; }
        await page.waitForTimeout(1500); writes.stop();
        const msg = (await message()).split(" | ").filter((m) => m && !before.has(m)).join(" | ");
        const fb = await formFeedback(page, page.url() === was ? container : page.locator("body"));
        const as = refusalAssertions({ fb, message: msg, writes: writes.calls(), kind: c.type === "email_validation" ? "email" : "empty" });
        // The positive control for an email field the browser refused: a valid address must be accepted by the same field.
        if (c.type === "email_validation" && page.url() === was && fb.invalid.length && (await field.count().catch(() => 0))) {
          await fillResilient(field, value("email").includes("@") ? value("email") : "qa.check@example.com", { timeout: 3000 });
          const ok = await field.evaluate((el) => (el as HTMLInputElement).checkValidity() && el.getAttribute("aria-invalid") !== "true").catch(() => true);
          as.push({ id: "valid_email_accepted", expected: "a valid address is accepted by the field", actual: ok ? "accepted" : "a valid address is refused too", passed: ok });
        }
        await record(c, allPassed(as), [as.map((a) => `${a.id}: ${a.actual}`).join("; ") + (page.url() !== was ? `; now on ${new URL(page.url()).pathname}` : "")], failedText(as), bh, as);
      } else if (c.type === "profile_shows_account") {
        await open(c.page);
        const shown = norm(`${await page.locator("body").innerText().catch(() => "")} ${(await page.locator("input").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)).catch(() => [] as string[])).join(" ")}`).toLowerCase();
        const missing = [x.account?.name && !shown.includes(x.account.name.toLowerCase()) && `the name "${x.account.name}"`, x.account?.email && !shown.includes(x.account.email.toLowerCase()) && `the email ${x.account.email}`].filter(Boolean) as string[];
        if (!x.account?.email) await record(c, "skipped", ["the run did not sign up or log in with a known account"]);
        else await record(c, !missing.length, [missing.length ? `not shown: ${missing.join(", ")}` : "the name and email are shown"], `not shown: ${missing.join(", ")}`, await page.$("main, form, body"));
      } else if (c.type === "profile_saves") {
        await open(c.page);
        const typed: { hint: string; v: string; label: string }[] = [];
        for (const f of c.target?.fields ?? []) { const b = box(f.hint); if (!(await b.count().catch(() => 0))) continue; const tag = await b.evaluate((e) => e.tagName).catch(() => ""); if (tag === "SELECT") continue; const v = value(f.kind); if ((await fillResilient(b, v, { timeout: 3000 })).ok) typed.push({ hint: f.hint, v, label: f.label }); }
        const btn = page.getByRole("button", { name: new RegExp(c.target?.submit ?? "save|update", "i") }).filter({ visible: true }).first(), bh = await btn.elementHandle().catch(() => null);
        await btn.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(2000);
        const msg = await message();
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(800);
        const lost: string[] = [];
        for (const t of typed) { const now = await box(t.hint).inputValue().catch(() => ""); if (now.replace(/\s/g, "") !== t.v.replace(/\s/g, "")) lost.push(`${t.label} ("${now || "empty"}")`); }
        if (!typed.length) await record(c, "skipped", ["none of the profile's extra fields could be filled"]);
        else await record(c, !lost.length, [`filled ${typed.map((t) => t.label).join(", ")}${msg ? `; message "${msg.slice(0, 100)}"` : ""}; after a reload: ${lost.length ? `lost ${lost.join(", ")}` : "all kept"}`], `after saving and reloading, these were lost: ${lost.join(", ")}`, bh);
      } else if (c.type === "goal") {
        // A free-text goal (a supplied plan item): the Browser Use lane carries it out in its own browser, on this site only.
        const host = new URL(x.origin).hostname;
        const g = await runGoal(`${c.title}${c.steps.length && c.steps[0] !== c.title ? `. Steps: ${c.steps.join("; ")}` : ""}. Expected: ${c.expected}`,
          { startUrl: new URL(c.page, x.origin).toString(), allowedDomains: [host, `*.${host.replace(/^www\./, "")}`], maxSteps: 15, cdp: x.cdp, timeoutS: Math.max(60, Math.min(300, (x.deadline - Date.now()) / 1000 - 30)), storageState: await page.context().storageState().catch(() => undefined) });
        if (!g.ok) await record(c, "skipped", [`the Browser Use lane did not run: ${g.error ?? "unknown"}`]);
        else await record(c, g.success === true, [`Browser Use: ${g.steps} step(s), ${g.seconds} s${g.result ? `; report: "${norm(g.result).slice(0, 200)}"` : ""}${g.errors.length ? `; errors: ${g.errors.slice(0, 2).join(" | ").slice(0, 160)}` : ""}`],
          `the Browser Use agent did not reach the goal${g.result ? `: "${norm(g.result).slice(0, 160)}"` : ""}`);
      } else if (c.type === "a11y") {
        // Accessibility cases are decided during the page's inspection (axe-core); here only when run again by themselves.
        await open(c.page);
        const a = await runAxe(page, { rules: [c.target?.rule ?? ""] });
        await record(c, !a.violations.length, [a.error ? `axe-core: ${a.error}` : `axe-core rule ${c.target?.rule}: ${a.violations.length ? `${a.violations[0].nodes.length} element(s)` : "no violation"}`], `axe-core rule ${c.target?.rule} is broken`);
      }
    } catch (e) { const r: JourneyResult = { step: c.type, name: `${c.id} ${c.title}`, result: "skipped", details: [`could not be run: ${(e as Error).message.split("\n")[0].slice(0, 140)}`] }; out = { result: r, failed: false, detail: r.details[0] }; if (!dry) { results.push(r); x.onStep?.(results); } }
  }
  return out ?? { result: { step: c.type, name: `${c.id} ${c.title}`, result: "skipped", details: ["not run"] }, failed: false, detail: "not run" };
  }
  return { runOne, results, findings, record: (r: JourneyResult) => { results.push(r); x.onStep?.(results); } };
}

/** Runs cases in order on one page (the sequential form, kept for callers without workers). */
export async function runCases(page: Page, cases: TestCase[], x: CaseContext): Promise<{ results: JourneyResult[]; findings: Finding[] }> {
  const r = caseRunner(x);
  for (const c of cases) {
    if (x.isStopped?.() || x.deadline - Date.now() < 30_000) { r.record({ step: c.type, name: `${c.id} ${c.title}`, result: "skipped", details: [x.isStopped?.() ? "the run was stopped" : "the run's time ran out"] }); continue; }
    await r.runOne(page, c);
  }
  return { results: r.results, findings: r.findings };
}

/** Writes site-map.md / .json and test-cases.md / .json next to the run's report (when the run did a walk-through). */
export function writeSurveyFiles(dir: string, s: import("./graph.ts").ExploreGraph["survey"]) {
  if (!s) return [];
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  if (s.siteMap) { writeSteady(path.join(dir, "site-map.json"), JSON.stringify(s.siteMap, null, 2)); writeSteady(path.join(dir, "site-map.md"), siteMapMarkdown(s.siteMap)); written.push("site-map.md", "site-map.json"); }
  if (s.cases.length) {
    writeSteady(path.join(dir, "test-cases.json"), JSON.stringify(s.cases, null, 2)); writeSteady(path.join(dir, "test-cases.md"), casesMarkdown(s.cases, s.results, s.caseSource));
    writeSteady(path.join(dir, "test-plan.md"), readablePlan(s.cases, s.results, { site: s.siteMap?.origin ?? "", signedInAs: s.signUp.length ? "the run's account" : undefined, source: s.caseSource }));
    written.push("test-plan.md", "test-cases.md", "test-cases.json");
  }
  if (s.blocked?.length) { writeSteady(path.join(dir, "plan-blocked.json"), JSON.stringify(s.blocked, null, 2)); written.push("plan-blocked.json"); }
  return written;
}
