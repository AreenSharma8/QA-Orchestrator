import type { Page } from "playwright";
import { COD, decide, PLACE_ORDER } from "@qa/core/policy.ts";
import type { AiCall } from "@qa/ai/client.ts";
import fs from "node:fs";
import path from "node:path";
import { gotoResilient, clickResilient, fillResilient } from "../resilient.ts";
import { observePage } from "./observe.ts";
import { enumerate, locate, type Enumeration, type Interactable } from "./enumerate.ts";
import { fingerprint, normUrl, type Fingerprint } from "./fingerprint.ts";
import type { Budget, Edge, ElementRecord, ExploreGraph, Finding, Outcome, StateNode } from "./graph.ts";
import { BLOCKED_INTENTS, Classifier } from "./classify.ts";
import { TestData, kindOf } from "./data.ts";
import { capabilities, checksFor, detectPlaybooks, evaluate, listPlaybooks, loadPlaybooks, suggestPlaybooks, type AssertionResult, type Counter, type Playbook } from "./playbook.ts";

/**
 * Explore step 2: build the state graph by acting on every interactable once (no model involved).
 *
 * Starting from a URL, the page is observed (settled, overlays dismissed), enumerated, and fingerprinted into a state.
 * Then, until nothing is left or a budget runs out: pick an element nobody has tried, get back to its state if needed
 * (open the state's URL; if that gives a different state, replay the path that first led there), act on it, and record
 * the edge and the state it led to. Each control is tried once: a site-wide link or header/footer control once for
 * the whole site, any other control once per page (URL pattern), so the same "Add to cart" on fifty products or the
 * same menu in twenty states is not clicked again. Cycles end there too: a known state is never re-registered.
 *
 * Guardrails (core policy): logout, irreversible actions (pay, place order, delete account), links that leave the
 * site, mail/phone links and payment fields are never acted on; they are recorded as "blocked" with the reason. Text
 * fields are recorded as "needs_data" (they are filled with generated data in a later step); a <select> is acted on by
 * choosing another option. Dialogs are dismissed, new tabs closed and downloads cancelled, each noted on the edge.
 *
 * Step 3: each new state's elements are labelled with an intent (classify.ts) when they are registered; the intent is
 * kept on the element and on the edge of every action taken on it.
 *
 * Step 4: text fields are filled with seeded test data (data.ts; the model only says what kind of value a field takes).
 * A submit button fills its form first (and ticks its consent boxes); a field outside any submitted form is filled on
 * its own (a search box also gets Enter). After every action, checks run: the core ones (no server error or broken
 * page, no uncaught script error) and those of the playbooks whose `when` intent matches. A failed check is a finding
 * with a screenshot. At the end, each capability the chosen playbooks expect but no reached state offers is an
 * "absent" finding. Playbooks: chosen by a person (`playbooks`), else suggested by the model from the start page,
 * else detected from what was found.
 */
export interface ExploreOptions {
  maxSteps?: number; maxDepth?: number; maxMinutes?: number;
  /** Whether a URL belongs to the site under test. Default: same host or a subdomain of the start URL's host. */
  onSite?: (url: string) => boolean;
  isStopped?: () => boolean;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Labels each element with an intent (step 3). Default: a new Classifier (rules, plus the model when configured); false: none. */
  classifier?: Classifier | false;
  /** Step 4. Playbooks chosen by a person (names or .yaml paths); a human choice always wins over a suggestion. */
  playbooks?: string[];
  playbookDir?: string;
  /** Seeded test data for forms (default: a new random seed, locale en_IN); false: leave text fields empty. */
  data?: TestData | false;
  /** Where screenshots of failed checks are saved (none when unset). */
  evidenceDir?: string;
  /** Step 6. Log out once at the very end of the run (default true); before that, log-out controls are held back. */
  logoutAtEnd?: boolean;
  /**
   * Step 6. Placing orders (default "off"): "cod" with Cash on Delivery, "test" with a payment gateway in test mode only
   * (Stripe pk_test_ / Razorpay rzp_test_ on the page, their published test cards), "auto" a test-mode gateway if the
   * page has one, else Cash on Delivery. A page with live payment keys never gets a card. An order is a real order on
   * the site even with Cash on Delivery: turn this on only where that is wanted.
   */
  orders?: "off" | "cod" | "test" | "auto";
  /** Step 6. Stop asking the model once the run's AI cost reaches this (USD; prices from QA_LLM_PRICE_IN / _OUT per million tokens). */
  maxAiUsd?: number;
  /** Step 6. Replay an earlier run: the same actions on the same elements, in order (use the same data seed). */
  replay?: ExploreGraph;
}

const LOGOUT_LATER = "logout: kept for the end of the run (logging out ends the test account's session)";
/** What a run's model calls cost, from tokens and the configured prices (USD per million tokens; free tiers: 0). */
export function aiCost(log: AiCall[], env: NodeJS.ProcessEnv = process.env) {
  const pin = Number(env.QA_LLM_PRICE_IN) || 0, pout = Number(env.QA_LLM_PRICE_OUT) || 0;
  const tokensIn = log.reduce((a, c) => a + (c.tokensIn ?? 0), 0), tokensOut = log.reduce((a, c) => a + (c.tokensOut ?? 0), 0);
  return { calls: log.length, failed: log.filter((c) => !c.ok).length, tokensIn, tokensOut, usd: Math.round(((tokensIn * pin + tokensOut * pout) / 1e6) * 1e6) / 1e6 };
}

const TEXT_ROLES = new Set(["textbox", "searchbox", "spinbutton", "slider"]);
const SUBMIT_INTENTS = new Set(["login_submit", "signup_submit", "form_submit", "search_submit", "reset_password_submit", "apply_coupon"]);
const isFieldEl = (e: Pick<Interactable, "role" | "tag">) => TEXT_ROLES.has(e.role) || (e.role === "combobox" && e.tag !== "select");
/** A control that submits its form: a submit button (a <button> without a type is one), or a control labelled as a submit. */
const isSubmit = (r: ElementRecord) => !r.field && ((!!r.form && (r.type === "submit" || r.type === "image" || (r.tag === "button" && !r.type))) || SUBMIT_INTENTS.has(r.intent ?? ""));
const CONSENT = /terms|privacy|consent|agree|accept/i;

/** Numbers shown next to words (cart counts, totals, results): the before/after of a counter check. */
function readCounters(): { key: string; value: number }[] {
  const out = new Map<string, number>(), mask = (s: string) => s.toLowerCase().replace(/\d+([.,]\d+)*/g, "#").replace(/\s+/g, " ").trim();
  const label = (el: Element | null) => { const c = el?.closest("a,button,[aria-label]"); return c ? (c.getAttribute("aria-label") || (c as HTMLElement).innerText || "").replace(/\d+/g, "").replace(/\s+/g, " ").trim() : ""; };
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    if (el.children.length > 3 || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) continue;
    for (let s of [((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim(), el.getAttribute("aria-label") || ""]) {
      if (!s || s.length > 80 || !/\d/.test(s)) continue;
      if (!/[a-z]/i.test(s)) { const l = label(el); if (!l) continue; s = `${l} ${s}`; }   // a badge: "2" inside the cart link
      const k = mask(s); if (!out.has(k)) out.set(k, Number(s.match(/\d+/)![0]));
    }
  }
  return [...out].map(([key, value]) => ({ key, value })).slice(0, 400);
}
const CHROME = new Set(["header", "nav", "footer"]);

/**
 * The control's identity for "tried once" and for the knowledge store: site-wide (links, header/nav/footer controls)
 * is the element id; any other control is the page's path pattern plus the id. The host is left out (the store keeps
 * the site separately), so the key is the same across runs, ports and http/https.
 */
const keyOf = (e: Interactable, url: string) => (e.href || (e.region && CHROME.has(e.region)) ? e.id : `${normUrl(url).replace(/^[a-z]+:\/\/[^/]+/i, "")}|${e.id}`);

export async function exploreGraph(page: Page, startUrl: string, o: ExploreOptions = {}): Promise<ExploreGraph> {
  const t0 = Date.now();
  const budget: Budget = { maxSteps: o.maxSteps ?? 200, maxDepth: o.maxDepth ?? 6, maxMs: (o.maxMinutes ?? 15) * 60_000 };
  const host = new URL(startUrl).hostname.replace(/^www\./, "");
  const onSite = o.onSite ?? ((u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === host || h.endsWith(`.${host}`); } catch { return false; } });
  const log: string[] = [], say = (l: string) => { log.push(l); o.log?.(l); };
  const states = new Map<string, StateNode>(), edges: Edge[] = [], acted = new Map<string, string>(); // key -> state it was acted in
  let step = 0, here = "";

  // Side effects of an action, collected while it runs.
  const ev = { http: [] as Outcome["httpErrors"], console: [] as string[], dialog: undefined as string | undefined, tab: undefined as string | undefined, download: undefined as string | undefined };
  page.on("response", (r) => { if (r.status() >= 400 && onSite(r.url())) ev.http.push({ url: r.url(), status: r.status(), type: r.request().resourceType() }); });
  page.on("console", (m) => { if (m.type() === "error") ev.console.push(m.text().slice(0, 300)); });
  page.on("pageerror", (e) => ev.console.push(`uncaught: ${String(e.message).slice(0, 300)}`));
  page.on("dialog", (d) => { ev.dialog = `${d.type()}: ${d.message().slice(0, 120)}`; d.dismiss().catch(() => {}); });
  page.on("download", (d) => { ev.download = d.suggestedFilename(); d.cancel().catch(() => {}); });
  page.context().on("page", (p) => {
    if (p === page) return;
    const done = () => { ev.tab = p.url(); void p.close().catch(() => {}); };
    if (p.url() !== "about:blank") done(); else p.waitForLoadState("domcontentloaded", { timeout: 5000 }).then(done, done);
  });
  const resetEv = () => { ev.http = []; ev.console = []; ev.dialog = ev.tab = ev.download = undefined; };

  const settle = async () => { await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {}); await page.mouse.move(0, 0).catch(() => {}); await page.waitForTimeout(200); };
  const capture = async (full: boolean): Promise<{ e: Enumeration; fp: Fingerprint }> => { await observePage(page).catch(() => {}); const e = await enumerate(page, { expand: full }); return { e, fp: fingerprint(e) }; };
  const open = async (url: string) => { const g = await gotoResilient(page, url, { isStopped: o.isStopped }); if (!g.error) await settle(); return !g.error; };

  // Step 4: test data, playbooks, findings.
  const data = o.data === false ? undefined : o.data ?? new TestData();
  const logoutAtEnd = o.logoutAtEnd ?? !o.replay, orders = o.orders ?? "off";
  const allPlaybooks = listPlaybooks(o.playbookDir);
  const chosen = o.playbooks?.length ? loadPlaybooks(o.playbooks, o.playbookDir) : undefined;
  // Checks run from the chosen playbooks; with none chosen, from all of them (a check only fires on its own intent).
  const checkPlaybooks: Playbook[] = chosen ?? allPlaybooks;
  const findings: Finding[] = [];
  if (o.evidenceDir) fs.mkdirSync(o.evidenceDir, { recursive: true });

  const statusFor = (e: Interactable, depth: number): Pick<ElementRecord, "status" | "reason" | "order"> => {
    if (e.disabled) return { status: "skipped", reason: "disabled" };
    if (e.href && /^(mailto|tel|sms):/i.test(e.href)) return { status: "blocked", reason: "opens an app outside the browser" };
    const desc = [e.name, e.attrs.ariaLabel, e.attrs.name, e.attrs.placeholder, e.attrs.id].filter(Boolean).join(" ");
    if (isFieldEl(e)) {
      const d = decide({ type: "fill", desc }, { onSite, approvals: [] });
      if (!d.allowed) return { status: "blocked", reason: d.reason };
      if (!data) return { status: "needs_data", reason: "form filling is off for this run" };
      return depth >= budget.maxDepth ? { status: "skipped", reason: `deeper than the depth limit (${budget.maxDepth})` } : { status: "untried" };
    }
    const d = decide({ type: "click", desc, href: e.href }, { onSite, approvals: [] });
    if (!d.allowed && d.rule === "logout" && logoutAtEnd) return { status: "blocked", reason: LOGOUT_LATER };
    // An order button: allowed only when this run allows orders (and then only with a test-mode payment or Cash on Delivery).
    // Only a button or link, by what it says (not its form field name: a payment-method radio is often named "pay").
    const said = [e.name, e.attrs.ariaLabel].filter(Boolean).join(" "), pressable = !["radio", "checkbox", "option", "switch", "tab"].includes(e.role);
    const orderish = pressable && (PLACE_ORDER.test(said) || /\b(pay(\s*now)?|buy\s*now|complete\s*(purchase|payment)|confirm\s*payment)\b/i.test(said)) && !/delete|deactivate|close\s*account/i.test(said);
    if (!d.allowed && orderish && (d.rule.startsWith("order") || d.rule === "irreversible")) {
      if (orders === "off") return { status: "blocked", reason: "places an order: orders are off for this run (allow them with --orders cod|test|auto)" };
      return depth >= budget.maxDepth ? { status: "skipped", reason: `deeper than the depth limit (${budget.maxDepth})` } : { status: "untried", order: true };
    }
    if (!d.allowed) return { status: "blocked", reason: d.reason };
    if (depth >= budget.maxDepth) return { status: "skipped", reason: `deeper than the depth limit (${budget.maxDepth})` };
    return { status: "untried" };
  };

  const classifier = o.classifier === false ? undefined : o.classifier ?? new Classifier();
  // Step 6: every model call of the run, for its cost; past the AI budget the model is not asked again (rules and stored labels still apply).
  const aiLog: AiCall[] = [];
  let budgetSpent = false;
  const overBudget = () => { if (o.maxAiUsd === undefined) return undefined; const c = aiCost([...aiLog, ...(classifier?.aiLog ?? [])]); if (c.usd >= o.maxAiUsd) { budgetSpent = true; return `the AI budget of $${o.maxAiUsd} is spent ($${c.usd})`; } return undefined; };
  classifier?.gate(overBudget);
  const register = async (e: Enumeration, fp: Fingerprint, depth: number, parent?: StateNode["parent"]): Promise<{ node: StateNode; isNew: boolean }> => {
    const known = states.get(fp.id);
    if (known) {
      known.visits++;
      // A shorter way here: the state is that much shallower, and controls held back by the depth limit become available.
      if (depth < known.depth) {
        known.depth = depth; if (parent) known.parent = parent;
        for (const r of known.elements) if (r.status === "skipped" && r.reason?.startsWith("deeper than") && depth < budget.maxDepth) { r.status = "untried"; r.reason = undefined; }
      }
      return { node: known, isNew: false };
    }
    const elements: ElementRecord[] = e.elements.map((x) => {
      const key = keyOf(x, e.url), s = statusFor(x, depth);
      const rec: ElementRecord = { id: x.id, role: x.role, name: x.name, href: x.href, landmark: x.landmark, region: x.region, revealedBy: x.revealedBy?.id,
        tag: x.tag, type: x.type, form: x.form, ...(isFieldEl(x) ? { field: true } : {}), key, ...s };
      if ((rec.status === "untried" || rec.reason?.startsWith("deeper than")) && acted.has(key)) { rec.status = "covered"; rec.reason = `acted on in ${acted.get(key)}`; }
      return rec;
    });
    // Step 3: an intent for every element. A label can only add a block (an icon-only logout), never lift one.
    if (classifier) {
      const labels = await classifier.classify(e.elements, { url: e.url, title: e.title, onSite, signal: o.signal, state: fp.id }, (x) => keyOf(x, e.url));
      for (const rec of elements) {
        const l = labels.get(rec.id); if (!l) continue;
        Object.assign(rec, { intent: l.intent, confidence: l.confidence, intentSource: l.source, intentReason: l.reason });
        if (!BLOCKED_INTENTS.has(l.intent) || rec.status === "blocked" || rec.status === "covered" || rec.order) continue;
        if (l.intent === "logout" && logoutAtEnd) { rec.status = "blocked"; rec.reason = LOGOUT_LATER; continue; }
        if ((l.intent === "place_order" || l.intent === "payment") && orders !== "off") { rec.order = true; continue; }
        rec.status = "blocked"; rec.reason = `classified as ${l.intent} (${l.source}: ${l.reason})`;
      }
    }
    // Order: controls that usually stay on the page first (a submit fills its own form), then fields left over, links last.
    const rank = (r: ElementRecord) => (r.href ? 2 : r.field ? 1 : 0);
    elements.sort((a, b) => rank(a) - rank(b));
    const node: StateNode = { id: fp.id, url: e.url, normUrl: fp.url, title: e.title, depth, parent, elements, firstSeenStep: step, visits: 1 };
    states.set(fp.id, node);
    say(`state ${fp.id} ${e.url} (${elements.length} element(s), depth ${depth})`);
    return { node, isNew: true };
  };

  /** Gets the page into state `id`: its URL first; if that is a different state, the path that first led to it. */
  const reach = async (id: string, guard = 0): Promise<boolean> => {
    if (here === id) return true;
    const node = states.get(id)!;
    if (await open(node.url)) { const q = await capture(false); here = q.fp.id; if (here === id) return true; }
    if (!node.parent || guard > 8 || !(await reach(node.parent.state, guard + 1))) return false;
    const loc = await locate(page, node.parent.element); if (!loc) return false;
    if (!(await clickResilient(loc, 6000)).ok) return false;
    await settle();
    const q = await capture(false); here = q.fp.id;
    return here === id;
  };

  const pick = (): { node: StateNode; rec: ElementRecord } | undefined => {
    const fresh = (n: StateNode) => { for (const r of n.elements) { if (r.status !== "untried") continue; if (acted.has(r.key)) { r.status = "covered"; r.reason = `acted on in ${acted.get(r.key)}`; continue; } return r; } return undefined; };
    const cur = states.get(here); const r0 = cur && fresh(cur); if (cur && r0) return { node: cur, rec: r0 };
    for (const n of [...states.values()].sort((a, b) => a.depth - b.depth || a.firstSeenStep - b.firstSeenStep)) { const r = fresh(n); if (r) return { node: n, rec: r }; }
    return undefined;
  };

  // ---- start ----
  if (!(await open(startUrl))) throw new Error(`the start page did not open: ${startUrl}`);
  const first = await capture(true);
  const start = (await register(first.e, first.fp, 0)).node;
  here = start.id;
  const suggestion = chosen || o.replay || overBudget() ? undefined : await suggestPlaybooks(allPlaybooks, { url: start.url, title: start.title, elements: start.elements }, { signal: o.signal, log: aiLog });
  if (suggestion) say(`site type suggested by the model: ${suggestion.names.join(", ")} (${suggestion.reason})`);

  /** Fills the fields that belong with a submit control (its form; or, outside a form, the formless fields of its page region). */
  const fillFor = async (node: StateNode, submit: ElementRecord): Promise<NonNullable<Edge["fills"]>> => {
    const fills: NonNullable<Edge["fills"]> = [];
    if (!data) return fills;
    const mine = (r: ElementRecord) => (submit.form ? r.form === submit.form : !r.form && r.region === submit.region);
    for (const r of node.elements.filter((x) => x !== submit && mine(x) && x.status !== "blocked")) {
      const loc = await locate(page, r.id); if (!loc) continue;
      if (r.field) {
        const kind = kindOf({ intent: r.intent, type: r.type, name: r.name }), value = data.value(kind);
        if (!(await fillResilient(loc, value, { timeout: 5000 })).ok) continue;
        fills.push({ element: r.id, name: r.name, kind, value: kind === "password" ? "(generated from the run's seed)" : value });
      } else if (r.role === "checkbox" && (r.intent === "consent_checkbox" || CONSENT.test(r.name))) {
        if (!(await loc.check({ timeout: 4000 }).then(() => true, () => loc.evaluate((el) => { (el as HTMLInputElement).checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); }).then(() => true, () => false)))) continue;
        fills.push({ element: r.id, name: r.name, kind: "checkbox", value: "checked" });
      } else continue;
      if (r.status === "untried" || r.status === "needs_data") { r.status = "acted"; r.reason = `filled for "${submit.name.slice(0, 40)}"`; }
      acted.set(r.key, node.id);
    }
    return fills;
  };
  const pageText = () => page.evaluate(() => (document.body?.innerText ?? "").slice(0, 20_000)).catch(() => "");
  const counters = async (): Promise<Counter[]> => { await page.evaluate("window.__name = window.__name || function (x) { return x; }").catch(() => {}); return page.evaluate(readCounters).catch(() => []); };
  const shoot = async (n: number) => { if (!o.evidenceDir) return undefined; const f = path.join(o.evidenceDir, `step-${n}.png`); return (await page.screenshot({ path: f }).then(() => f, () => undefined)); };

  // ---- step 6: orders (test-mode payments or Cash on Delivery) ----
  /** How this page lets the run place an order, or why it may not. Card payment only when the page proves test mode. */
  const orderPlan = async (node: StateNode): Promise<{ pay: NonNullable<Edge["payment"]>; option?: ElementRecord } | { refused: string }> => {
    const html = await page.content().catch(() => "");
    const keys = [...new Set(html.match(/\b(?:pk|rzp)_(?:test|live)_[A-Za-z0-9]{6,}/g) ?? [])];
    const live = keys.some((k) => k.includes("_live_")), stripe = keys.some((k) => k.startsWith("pk_test_")), rzp = keys.some((k) => k.startsWith("rzp_test_"));
    const cod = node.elements.find((r) => !r.href && COD.test(r.name) && ["radio", "option", "checkbox", "button", "generic"].includes(r.role));
    const card = node.elements.find((r) => r.role === "radio" && /card|stripe|razorpay|online|credit|debit|upi|net ?banking|pay now/i.test(r.name) && !COD.test(r.name));
    if ((orders === "test" || orders === "auto") && (stripe || rzp) && !live) return { pay: stripe ? "stripe-test" : "razorpay-test", option: card };
    if ((orders === "cod" || orders === "auto") && cod) return { pay: "cod", option: cod };
    if (live && orders !== "cod") return { refused: `the page uses live payment keys (${keys.filter((k) => k.includes("_live_")).map((k) => `${k.slice(0, 8)}…`).join(", ")}): a card is never entered on a live gateway${orders === "auto" ? ", and there is no Cash on Delivery option" : ""}` };
    return { refused: orders === "cod" ? "no Cash on Delivery option on this page" : orders === "test" ? "no test-mode payment (Stripe pk_test_ / Razorpay rzp_test_) on this page" : "no test-mode payment and no Cash on Delivery option on this page" };
  };
  /** Types a gateway's published test card into its card fields (in their frames). Only called when the page proved test mode. */
  const fillTestCard = async (gateway: "stripe" | "razorpay"): Promise<number> => {
    const card = gateway === "stripe" ? { number: "4242 4242 4242 4242", exp: "12 / 34", cvc: "123", postal: "10001" } : { number: process.env.QA_RAZORPAY_TEST_CARD ?? "4111 1111 1111 1111", exp: "12 / 34", cvc: "123", postal: "" };
    let n = 0;
    for (const f of page.frames()) {
      for (const [sel, v] of [['input[name="cardnumber"], input[name="number"], input[name="card.number"], input[autocomplete="cc-number"]', card.number], ['input[name="exp-date"], input[name="expiry"], input[name="card.expiry"], input[autocomplete="cc-exp"]', card.exp],
        ['input[name="cvc"], input[name="cvv"], input[name="card.cvv"], input[autocomplete="cc-csc"]', card.cvc], ['input[name="postal"], input[name="postalCode"], input[autocomplete="postal-code"]', card.postal]] as const) {
        if (!v) continue;
        const loc = f.locator(sel).first();
        if (!(await loc.count().catch(() => 0))) continue;
        if ((await loc.fill(v, { timeout: 4000 }).then(() => true, () => false)) || (await loc.pressSequentially(v.replace(/\D/g, ""), { delay: 20, timeout: 8000 }).then(() => true, () => false))) n++;
      }
    }
    return n;
  };
  /** Razorpay opens its own window: fills the test card there, pays, and answers the bank simulator with "Success". */
  const finishRazorpay = async () => {
    await page.waitForTimeout(800);
    if (!page.frames().some((f) => /razorpay/.test(f.url()))) return;
    await fillTestCard("razorpay");
    const pay = page.frames().filter((f) => /razorpay/.test(f.url())).map((f) => f.getByRole("button", { name: /^pay\b/i }).first());
    for (const b of pay) if (await b.count().catch(() => 0)) { await b.click({ timeout: 5000 }).catch(() => {}); break; }
    const popup = await page.context().waitForEvent("page", { timeout: 8000 }).catch(() => undefined);
    if (popup) { await popup.getByRole("button", { name: /success/i }).first().click({ timeout: 8000 }).catch(() => {}); await popup.close().catch(() => {}); }
  };

  // ---- acting on one element: the same for exploring, logging out at the end, and replaying ----
  type Planned = { pay: NonNullable<Edge["payment"]>; option?: ElementRecord };
  const actOn = async (node: StateNode, rec: ElementRecord, x: { plan?: Planned; logout?: boolean; reason?: string } = {}): Promise<Edge | undefined> => {
    const loc = await locate(page, rec.id);
    if (!loc) { rec.status = "skipped"; rec.reason = "no longer on the page"; return undefined; }
    step++; resetEv();
    const ts = Date.now(), urlBefore = page.url();
    const checks = checksFor(checkPlaybooks, rec);
    const countersBefore = checks.some((c) => c.check.expect.some((e) => "counter_increases" in e)) ? await counters() : [];
    let action: Edge["action"] = "click", ok = false, how: string | undefined, error: string | undefined, fills: Edge["fills"], payment: Edge["payment"];
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
    if (rec.field && data) {
      action = "fill";
      const kind = kindOf({ intent: rec.intent, type: rec.type, name: rec.name }), value = data.value(kind);
      const f = await fillResilient(loc, value, { timeout: 5000 }); ok = f.ok; how = f.how;
      if (ok) { fills = [{ element: rec.id, name: rec.name, kind, value: kind === "password" ? "(generated from the run's seed)" : value }]; if (kind === "search") await loc.press("Enter").catch(() => {}); }
      else error = "the field could not be filled";
    } else if (tag === "select") {
      action = "select";
      const r = await loc.evaluate((el) => { const s = el as HTMLSelectElement; return { n: s.options.length, i: s.selectedIndex }; }).catch(() => ({ n: 0, i: 0 }));
      if (r.n > 1) ok = await loc.selectOption({ index: r.i === r.n - 1 ? 0 : r.i + 1 }, { timeout: 5000 }).then(() => true, () => false);
      if (!ok) error = r.n > 1 ? "the option could not be chosen" : "only one option";
    } else {
      if (isSubmit(rec) || x.plan) { fills = await fillFor(node, rec); if (fills.length) say(`step ${step}: filled ${fills.length} field(s) for "${rec.name.slice(0, 40)}"`); }
      if (x.plan) {
        action = "order"; payment = x.plan.pay;
        if (x.plan.option) { const o2 = await locate(page, x.plan.option.id); if (o2) await o2.check({ timeout: 4000 }).catch(() => o2.click({ timeout: 4000 }).catch(() => {})); x.plan.option.status = "acted"; x.plan.option.reason = `chosen to pay for "${rec.name}"`; acted.set(x.plan.option.key, node.id); }
        if (x.plan.pay === "stripe-test") { const n = await fillTestCard("stripe"); (fills ??= []).push({ element: "(gateway)", name: "Stripe test card", kind: "test_card", value: n ? "4242 4242 4242 4242 (Stripe's published test card)" : "no card fields found" }); }
        if (x.plan.pay === "razorpay-test") (fills ??= []).push({ element: "(gateway)", name: "Razorpay test card", kind: "test_card", value: "Razorpay's test card, in its own window" });
        say(`step ${step}: placing an order with ${x.plan.pay === "cod" ? "Cash on Delivery" : `${x.plan.pay.replace("-test", "")} in test mode`}`);
      }
      const c = await clickResilient(loc, 6000); ok = c.ok; how = c.how;
      if (!ok) error = "the click did not go through";
      if (ok && payment === "razorpay-test") await finishRazorpay();
    }
    await settle();
    rec.status = "acted"; if (error) rec.reason = error; else if (x.reason) rec.reason = x.reason;
    acted.set(rec.key, node.id);

    let to = node.id, isNew = false;
    if (!onSite(page.url())) {
      say(`step ${step}: "${rec.name}" left the site (${page.url()}); going back`);
      await page.goBack({ timeout: 10_000 }).catch(() => {}); await settle(); here = "";
    } else {
      let q = await capture(false);
      if (!states.has(q.fp.id)) { q = await capture(true); }
      // The same control (a site-wide link, say) on a shallower state leads to the same place: count depth from there.
      let from = node;
      for (const st of states.values()) if (st.depth < from.depth && st.elements.some((e) => e.key === rec.key && e.id === rec.id)) from = st;
      const r = await register(q.e, q.fp, from.depth + 1, { state: from.id, element: rec.id });
      to = r.node.id; isNew = r.isNew; here = to;
    }
    const outcome: Outcome = {
      urlBefore, urlAfter: page.url(), navigated: page.url().split("#")[0] !== urlBefore.split("#")[0], newState: isNew, sameState: to === node.id,
      newTab: ev.tab, dialog: ev.dialog, download: ev.download, httpErrors: [...ev.http], consoleErrors: [...ev.console], how, ms: Date.now() - ts,
    };
    // Checks: the core ones always, then the playbooks' for this intent. Decided by code only; a failure is a finding.
    const assertions: AssertionResult[] = [];
    const broken = ev.http.filter((h) => h.status >= 500 || ["document", "xhr", "fetch"].includes(h.type ?? ""));
    assertions.push({ id: "no_http_error", playbook: "core", description: "No server error and no broken page or request", expected: "no HTTP 5xx, and no 4xx for a page or a data request", actual: broken.length ? broken.map((h) => `HTTP ${h.status} ${h.url}`).slice(0, 3).join("; ") : "none", pass: !broken.length });
    const uncaught = ev.console.filter((m) => m.startsWith("uncaught:"));
    assertions.push({ id: "no_uncaught_error", playbook: "core", description: "No uncaught script error", expected: "no uncaught error", actual: uncaught.length ? uncaught.slice(0, 2).join("; ") : "none", pass: !uncaught.length });
    const after = states.get(to)?.elements ?? [];
    if (x.logout) {
      // Logged out for real: a way to sign in is offered again, or at least the log-out control is gone.
      const signIn = after.find((e) => ["login_link", "login_submit", "signup_link"].includes(e.intent ?? "") || /^(log ?in|sign ?in)$/i.test(e.name));
      const still = after.some((e) => e.key === rec.key);
      assertions.push({ id: "logout_works", playbook: "core", description: "Logging out ends the session", expected: "a way to sign in again, or the log-out control gone", actual: signIn ? `"${signIn.name}" offered` : still ? `"${rec.name}" is still there and nothing offers to sign in` : "the log-out control is gone", pass: !!signIn || !still });
    }
    if (checks.length && onSite(page.url())) {
      const ctx = { urlBefore, urlAfter: page.url(), textAfter: await pageText(), intentsAfter: after.map((e) => e.intent ?? "").filter(Boolean), countersBefore, countersAfter: checks.some((c) => c.check.expect.some((e) => "counter_increases" in e)) ? await counters() : [] };
      for (const c of checks) assertions.push(...evaluate(c.playbook, c.check, ctx));
    }
    const failed = assertions.filter((a) => !a.pass);
    if (failed.length) {
      const shot = await shoot(step);
      for (const a of failed) findings.push({ kind: "fail", playbook: a.playbook, check: a.id, description: a.description, step, state: node.id, element: rec.id, elementName: rec.name, expected: a.expected, actual: a.actual, url: page.url(), screenshot: shot });
      say(`step ${step}: ${failed.length} check(s) failed: ${failed.map((a) => `${a.playbook}/${a.id}`).join(", ")}`);
    }
    const edge: Edge = { step, from: node.id, to, element: rec.id, elementName: rec.name, role: rec.role, action, intent: rec.intent, status: ok ? "ok" : "failed", error, outcome, ...(fills?.length ? { fills } : {}), ...(payment ? { payment } : {}), assertions };
    edges.push(edge);
    say(`step ${step}: ${action} "${rec.name.slice(0, 40)}" (${rec.id}${rec.intent ? `, ${rec.intent}` : ""}) in ${node.id} -> ${to}${isNew ? " (new)" : to === node.id ? " (same state)" : ""}${error ? ` [${error}]` : ""}`);
    return edge;
  };

  let stoppedBecause: ExploreGraph["stoppedBecause"] = "done";
  const replaySteps: NonNullable<ExploreGraph["replay"]>["steps"] = [];
  const recorded = o.replay ? [...o.replay.edges] : undefined;
  for (;;) {
    if (o.isStopped?.()) { stoppedBecause = "stopped"; break; }
    if (step >= budget.maxSteps) { stoppedBecause = "steps"; break; }
    if (Date.now() - t0 > budget.maxMs) { stoppedBecause = "time"; break; }
    // Replay: the recorded actions, in order, on the same elements; otherwise the next control nobody has tried.
    let next: { node: StateNode; rec: ElementRecord; plan?: Planned; logout?: boolean } | undefined;
    if (recorded) {
      const e = recorded.shift(); if (!e) break;
      let node = states.get(e.from);
      if (!node) { const was = o.replay!.states.find((s) => s.id === e.from); if (was && (await open(was.url))) { const q = await capture(true); const r = await register(q.e, q.fp, was.depth); here = r.node.id; node = states.get(e.from); } }
      if (!node || !(await reach(node.id))) { replaySteps.push({ recorded: e.step, result: "diverged", note: `the page state of recorded step ${e.step} was not reached` }); continue; }
      const rec = node.elements.find((r) => r.id === e.element);
      if (!rec) { replaySteps.push({ recorded: e.step, result: "diverged", note: `"${e.elementName}" is no longer on that page` }); continue; }
      next = { node, rec, logout: e.assertions?.some((a) => a.id === "logout_works") };
      if (e.action === "order") { const p = await orderPlan(node); if ("refused" in p) { replaySteps.push({ recorded: e.step, result: "diverged", note: p.refused }); continue; } next.plan = p; }
    } else {
      const n = pick(); if (!n) break;
      if (!(await reach(n.node.id))) {
        for (const r of n.node.elements) if (r.status === "untried") { r.status = "skipped"; r.reason = "this state could not be reached again"; }
        say(`state ${n.node.id} could not be reached again; its remaining elements are skipped`);
        continue;
      }
      next = n;
      if (n.rec.order) { const p = await orderPlan(n.node); if ("refused" in p) { n.rec.status = "blocked"; n.rec.reason = `order not placed: ${p.refused}`; say(`order not placed on "${n.rec.name}": ${p.refused}`); continue; } next.plan = p; }
    }
    const edge = await actOn(next.node, next.rec, { plan: next.plan, logout: next.logout });
    if (recorded && edge) {
      const was = o.replay!.edges.find((x) => x.element === edge.element && x.from === edge.from && !replaySteps.some((r) => r.recorded === x.step))!;
      const failsWas = (was.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.playbook}/${a.id}`).sort().join(","), failsNow = (edge.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.playbook}/${a.id}`).sort().join(",");
      replaySteps.push({ recorded: was.step, step: edge.step, result: edge.to !== was.to ? "other-state" : failsWas !== failsNow ? "other-checks" : "same",
        note: edge.to !== was.to ? `led to ${edge.to}, not ${was.to}` : failsWas !== failsNow ? `failed checks: ${failsNow || "none"} (recorded: ${failsWas || "none"})` : failsNow ? `reproduced: ${failsNow}` : undefined });
    }
  }

  // ---- step 6: log out once, at the very end (logging out earlier would end the test account's session) ----
  let logout: ExploreGraph["logout"];
  const later = [...states.values()].flatMap((s) => s.elements.filter((r) => r.status === "blocked" && r.reason === LOGOUT_LATER).map((r) => ({ node: s, rec: r })));
  if (!recorded && later.length && stoppedBecause !== "stopped") {
    let done: Edge | undefined;
    for (const c of later.sort((a, b) => a.node.depth - b.node.depth)) {
      if (!(await reach(c.node.id))) continue;
      done = await actOn(c.node, c.rec, { logout: true, reason: "logged out at the end of the run" });
      if (done) break;
    }
    for (const c of later) if (c.rec.status === "blocked") { c.rec.status = done ? "covered" : "skipped"; c.rec.reason = done ? `the run logged out once, at the end (step ${done.step})` : "logout: its page could not be reached at the end of the run"; }
    logout = done ? { step: done.step, note: `logged out with "${done.elementName}" at the end (step ${done.step})${done.assertions?.find((a) => a.id === "logout_works")?.pass ? "" : "; the session did not seem to end"}` } : { note: "no log-out control could be reached at the end" };
  } else if (!recorded) logout = { note: later.length ? "the run was stopped before the end" : "no log-out control was found" };
  for (const s of states.values()) for (const r of s.elements) if (r.status === "blocked" && r.reason === LOGOUT_LATER) { r.status = "skipped"; r.reason = "logout: the run ended before logging out"; }

  // Whatever is still untried when the loop ends was cut off by the budget.
  for (const s of states.values()) for (const r of s.elements) if (r.status === "untried" || (r.status === "skipped" && r.reason?.startsWith("deeper than") && acted.has(r.key))) {
    if (acted.has(r.key)) { r.status = "covered"; r.reason = `acted on in ${acted.get(r.key)}`; } else { r.status = "skipped"; r.reason = `the ${stoppedBecause === "steps" ? "step" : stoppedBecause === "time" ? "time" : "run"} budget ran out`; }
  }
  const labelled = [...states.values()].flatMap((s) => s.elements);
  const labels = classifier ? { rule: labelled.filter((x) => x.intentSource === "rule").length, model: labelled.filter((x) => x.intentSource === "model").length, unknown: labelled.filter((x) => x.intentSource === "none").length,
    verified: labelled.filter((x) => x.intentSource === "verified").length, human: labelled.filter((x) => x.intentSource === "human").length, stale: classifier.reuse.stale,
    calls: classifier.calls.length, failedCalls: classifier.calls.filter((c) => !c.ok).length, modelConfigured: classifier.modelConfigured } : undefined;
  // Which playbooks apply: a person's choice, else the model's suggestion, else detection from what was found.
  const reached = [...states.values()];
  const names = chosen ? chosen.map((p) => p.name) : suggestion?.names ?? detectPlaybooks(allPlaybooks, reached);
  const source = chosen ? "set" : suggestion ? "model" : names.length ? "detected" : "none";
  const applied = chosen ?? allPlaybooks.filter((p) => names.includes(p.name));
  const caps = capabilities(applied, reached);
  for (const c of caps.filter((x) => x.status === "absent")) findings.push({ kind: "absent", playbook: c.playbook, check: c.id, description: c.description, statesSearched: c.statesSearched.length, expected: c.description, actual: `not found on any of the ${c.statesSearched.length} state(s) reached` });
  return { start: start.id, startUrl, states: reached, edges, stoppedBecause, budget, steps: step, ms: Date.now() - t0, log, labels,
    playbooks: { names, source, ...(suggestion && !chosen ? { reason: suggestion.reason } : {}), checksFrom: checkPlaybooks.map((p) => p.name) }, capabilities: caps, findings, ...(data ? { data: { seed: data.seed, locale: data.locale } } : {}),
    ai: { ...aiCost([...aiLog, ...(classifier?.aiLog ?? [])]), ...(o.maxAiUsd !== undefined ? { budgetUsd: o.maxAiUsd, budgetSpent } : {}) },
    ...(logout ? { logout } : {}), ...(o.replay ? { replay: { of: o.replay.startUrl, steps: replaySteps } } : {}) };
}
