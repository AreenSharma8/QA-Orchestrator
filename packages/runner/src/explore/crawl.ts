import { exploreStepMs } from "@qa/core/scan-profile.ts";
import type { Page } from "playwright";
import { COD, decide, PLACE_ORDER } from "@qa/core/policy.ts";
import type { AiCall } from "@qa/ai/client.ts";
import { registerSecrets } from "@qa/core/redaction.ts";
import fs from "node:fs";
import path from "node:path";
import { gotoResilient, clickResilient, fillResilient } from "../resilient.ts";
import { annotatedScreenshot, findErrorUi } from "../annotate.ts";
import { lighthouseAudit, perfFindings, type PerfPage } from "./perf.ts";
import type { ElementHandle } from "playwright";
import { observePage } from "./observe.ts";
import { enumerate, locate, type Enumeration, type Interactable } from "./enumerate.ts";
import { fingerprint, normUrl, type Fingerprint } from "./fingerprint.ts";
import type { Budget, Edge, ElementRecord, ExploreGraph, Finding, Outcome, StateNode } from "./graph.ts";
import { BLOCKED_INTENTS, Classifier } from "./classify.ts";
import { checkLoginGate, loadSiteProfile, runJourney, siteDir, type JourneyResult, type SiteProfile } from "./journey.ts";
import { caseRunner, checkSignUp, formAnswered, loadCases, loginLost, startTrace, walkthrough, watchSockets, type PreviousPage, type WalkResult } from "./survey.ts";
import { controlKey, normalizeRoute, SiteCoverageGraph } from "@qa/core/coverage-graph.ts";
import { runAxe } from "./a11y.ts";
import { Manager, type ManagerStats } from "./manager.ts";
import { verifyFinding, type VerificationLabel } from "./verify.ts";
import { writeRegressionTests, type RegressionResult } from "./regress.ts";
import { laneAvailable } from "./lane.ts";
import type { RunSandbox } from "../isolation/run-browser.ts";
import { parsePlan, type PlanItem } from "./plan.ts";
import { TestData, kindOf } from "./data.ts";
import { capabilities, checksFor, detectPlaybooks, evaluate, listPlaybooks, loadPlaybooks, suggestPlaybooks, textPatterns, type AssertionResult, type Counter, type Playbook } from "./playbook.ts";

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
  /**
   * The session's coverage graph, shared with the other engines of the run (the AI agent reads it): a control one
   * engine tested is not tested again. The explorer makes its own when none is given.
   */
  coverage?: SiteCoverageGraph;
  /** Run axe-core once on each new state opened inside a page (a drawer, modal or tab the walk-through never saw). */
  auditNewStates?: boolean;
  /**
   * Look, do not send: controls that submit, save, send, confirm or book something are not pressed (a search is), and
   * controls with different names are tried first, so a small step budget is not spent on the same button 16 times.
   */
  lookOnly?: boolean;
  maxSteps?: number; maxDepth?: number; maxMinutes?: number; /** time limit of one step (core/scan-profile.ts exploreStepMs) */ stepMs?: number;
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
  /**
   * Sign in before exploring, so pages behind the login are reached. "signup": the run creates its own test account
   * (generated name, qa-<run>+account@ email, generated password), then logs in with it. "account": logs in with the
   * test account given (the password never appears in logs, reports or model prompts). The run logs out at the end.
   */
  /** signup: a new account the run creates. account: a given one; with signup "first" it is created first, with "if_missing" only when logging in fails. */
  signIn?: { mode: "signup" } | { mode: "account"; email: string; password: string; name?: string; signup?: "first" | "if_missing" };
  /** The site's profile (login gate, journey): default, playbooks/sites/<host>.yaml when it exists; false: none. */
  site?: SiteProfile | false;
  /** At most this many states of one page (filters, slides, opened panels) are explored as separate states (default 3). */
  maxVariantsPerPage?: number;
  /**
   * The walk-through before testing (survey.ts): sign-up watched in the network and console, every page opened and its
   * contents recorded (the site map), test cases written from it, then run. Off unless set; a site profile can turn it off.
   */
  survey?: boolean;
  /** Testing modules: accessibility (axe-core) and functional test cases in the walk-through (both on by default). */
  checks?: { a11y?: boolean; functional?: boolean };
  /**
   * WICE: a fresh browser context for parallel worker lanes and for verification, created by the caller with the same
   * scope blocking as the run's own (signed in when given the run's storage state). Without it the run uses one lane.
   */
  openContext?: (o: { storageState?: unknown }) => Promise<{ page: Page; close: () => Promise<void> }>;
  /** The sandbox the run's browser is in: browsers started by other tools (Lighthouse, Browser Use, the regression tests) open there too. */
  sandbox?: Pick<RunSandbox, "wsEndpoint" | "cdp">;
  /** Lighthouse audits of a few key pages before logging out (pages: how many; deadline: when to stop). */
  lighthouse?: { pages: number; deadline?: number; /** pick the pages and keep the signed-in state, but leave the audits to the caller (its Performance phase) */ defer?: boolean };
  /** Worker lanes (concurrent browsers), default 4 when openContext is given. */
  workers?: number;
  /** Pages recorded by earlier runs on this site (the knowledge store): unchanged ones are reused, not inspected again. */
  previousPages?: PreviousPage[];
  /** A test plan the user supplied (plan.ts parsePlan): its cases run first; unmatched ones are reported as blocked. */
  plan?: PlanItem[];
  /** The walk-through's page limit (default 40). */
  maxPages?: number;
  /** Time for verifying findings and writing regression tests, after the main budget (default 180 s). */
  verifyMs?: number;
  /** Where regression test files are written (default: next to the evidence folder). */
  regressionDir?: string;
  /** The manager's lanes and queue, as they change (the live agent view). */
  onAgents?: (s: ManagerStats) => void;
  /** Called with the run so far after every action and journey step (to write a partial report that survives a stop). */
  onProgress?: (g: ExploreGraph) => void;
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
const SENDS = /^(\W*)(submit|send|save|confirm|post|publish|subscribe|apply|request|create|update|finish|complete|register|join|donate|reserve|like|follow|vote|rate|enrol|enroll|upload|import)\b|\bconfirm\b/i, BOOKS = /\b(book|schedule|reserve|appointment)\b/i;
const SLIDES = /^(next|prev(ious)?|go to (page|slide)|slide|pause|play)\b/i;
/** A drop-down that only changes what is shown; any other (a bill's status in a table) may save its new value at once. */
const VIEW_SELECT = /^all\b|sort|filter|show|per page|language|currency|size|colou?r|categor/i;
/** Whether pressing it could send or save something: its form, what it says, or a "Book" button beside the booking's own fields. */
export const wouldSend = (r: ElementRecord, page: ElementRecord[]) => !r.href && !r.field && r.intent !== "search_submit" && !/^search$/i.test(r.name.trim())
  && (isSubmit(r) || (r.tag === "select" && !VIEW_SELECT.test(r.name.trim())) || SENDS.test(r.name.trim()) || (BOOKS.test(r.name) && page.filter((x) => x.field || x.tag === "select").length >= 2));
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
  // The session's coverage graph (shared with the run's other engines when given) and the new-state audits done.
  const cov = o.coverage ?? new SiteCoverageGraph(), siteHost = new URL(startUrl).hostname;
  let axeStates = 0;
  const budget: Budget = { maxSteps: o.maxSteps ?? 200, maxDepth: o.maxDepth ?? 6, maxMs: (o.maxMinutes ?? 15) * 60_000 };
  const host = new URL(startUrl).hostname.replace(/^www\./, "");
  const onSite = o.onSite ?? ((u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === host || h.endsWith(`.${host}`); } catch { return false; } });
  const log: string[] = [], say = (l: string) => { log.push(l); o.log?.(l); };
  const states = new Map<string, StateNode>(), edges: Edge[] = [], acted = new Map<string, string>(); // key -> state it was acted in
  let step = 0, here = "";

  watchSockets(page); // before the page is opened: some sites send their forms over a connection opened at once
  // Side effects of an action, collected while it runs.
  const ev = { http: [] as Outcome["httpErrors"], console: [] as string[], dialog: undefined as string | undefined, tab: undefined as string | undefined, download: undefined as string | undefined };
  page.on("response", (r) => { if (r.status() >= 400 && onSite(r.url())) ev.http.push({ url: r.url(), status: r.status(), type: r.request().resourceType() }); });
  page.on("console", (m) => { if (m.type() === "error") ev.console.push(m.text().slice(0, 300)); });
  page.on("pageerror", (e) => ev.console.push(`uncaught: ${String(e.message).slice(0, 300)}`));
  // The site's own scripts (its origin): a payment gateway's key (test or live) is looked for here, not in the gateway's SDK.
  const siteScripts: string[] = []; let scriptBytes = 0;
  // JSON answers (the site's API): the order's real payment state is read from them. The last 200, each up to 2 MB.
  const siteJson: { url: string; body: string }[] = [];
  page.on("response", (r) => { if (!/json/i.test(r.headers()["content-type"] ?? "")) return; void r.text().then((t) => { if (t.length > 2e6) return; siteJson.push({ url: r.url(), body: t }); if (siteJson.length > 200) siteJson.shift(); }, () => {}); });
  page.on("response", (r) => { try { if (r.request().resourceType() !== "script" || new URL(r.url()).origin !== new URL(startUrl).origin || scriptBytes > 8e6) return; void r.text().then((t) => { scriptBytes += t.length; siteScripts.push(t); }, () => {}); } catch { /* ignore */ } });
  page.on("dialog", (d) => { ev.dialog = `${d.type()}: ${d.message().slice(0, 120)}`; d.dismiss().catch(() => {}); });
  page.on("download", (d) => { ev.download = d.suggestedFilename(); d.cancel().catch(() => {}); });
  // New windows are noted and closed, except while a payment gateway needs its own (its test bank page).
  let keepPopups = false;
  const onPopup = (p: Page) => {
    if (p === page || keepPopups) return;
    const done = () => { ev.tab = p.url(); void p.close().catch(() => {}); };
    if (p.url() !== "about:blank") done(); else p.waitForLoadState("domcontentloaded", { timeout: 5000 }).then(done, done);
  };
  // Detached when the exploration ends: later steps of the run open their own tabs in this context.
  page.context().on("page", onPopup);
  const resetEv = () => { ev.http = []; ev.console = []; ev.dialog = ev.tab = ev.download = undefined; };

  const settle = async () => { await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {}); await page.mouse.move(0, 0).catch(() => {}); await page.waitForTimeout(200); };
  const capture = async (full: boolean): Promise<{ e: Enumeration; fp: Fingerprint }> => { await observePage(page).catch(() => {}); const e = await enumerate(page, { expand: full, scroll: "once" }); return { e, fp: fingerprint(e) }; };
  /** What shows without scrolling (no menus opened): enough to recognise a page seen before, at no scrolling cost. */
  const eagerOf = async (): Promise<Fingerprint> => { await observePage(page).catch(() => {}); return fingerprint(await enumerate(page, { expand: false, scroll: false })); };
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
  /** Labels a state's controls. A label can only add a block (an icon-only logout), never lift one. */
  const applyLabels = async (e: Enumeration, fp: Fingerprint, elements: ElementRecord[], noModel = false) => {
    if (!classifier) return;
    const labels = await classifier.classify(e.elements, { url: e.url, title: e.title, onSite, signal: o.signal, state: fp.id, noModel }, (x) => keyOf(x, e.url));
    for (const rec of elements) {
      const l = labels.get(rec.id); if (!l) continue;
      Object.assign(rec, { intent: l.intent, confidence: l.confidence, intentSource: l.source, intentReason: l.reason });
      if (!BLOCKED_INTENTS.has(l.intent) || rec.status === "blocked" || rec.status === "covered" || rec.order) continue;
      if (l.intent === "logout" && logoutAtEnd) { rec.status = "blocked"; rec.reason = LOGOUT_LATER; continue; }
      if ((l.intent === "place_order" || l.intent === "payment") && orders !== "off") { rec.order = true; continue; }
      rec.status = "blocked"; rec.reason = `classified as ${l.intent} (${l.source}: ${l.reason})`;
    }
  };
  // States read by the walk-through's lanes, labelled by rules only: the model labels them when the run first acts there.
  const labelsLater = new Map<string, { e: Enumeration; fp: Fingerprint }>();
  const register = async (e: Enumeration, fp: Fingerprint, depth: number, parent?: StateNode["parent"], eager?: string, deferLabels = false): Promise<{ node: StateNode; isNew: boolean }> => {
    let known = states.get(fp.id);
    if (known) cov.registerState(known.id, known.normUrl, []);
    // One more variant of a page that already has enough (a filter ticked, a slide moved): treated as that page.
    if (!known) { const same = [...states.values()].filter((s) => s.normUrl === fp.url); if (same.length >= (o.maxVariantsPerPage ?? 3)) { known = same[0]; say(`state ${fp.id}: another variant of ${new URL(e.url).pathname}, explored as ${known.id} (limit ${o.maxVariantsPerPage ?? 3} per page)`); } }
    if (known) {
      known.visits++;
      const later = labelsLater.get(known.id);
      if (later && !deferLabels) { labelsLater.delete(known.id); await applyLabels(later.e, later.fp, known.elements.filter((r) => r.intentSource !== "rule" && r.intentSource !== "human" && r.intentSource !== "verified")); }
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
    // Step 3: an intent for every element (rules and stored labels only for a walk-through page; the model comes later).
    await applyLabels(e, fp, elements, deferLabels);
    if (deferLabels && classifier) labelsLater.set(fp.id, { e, fp });
    // Order: controls that usually stay on the page first (a submit fills its own form), then fields left over, links last.
    const rank = (r: ElementRecord) => (r.href ? 2 : r.field ? 1 : 0);
    elements.sort((a, b) => rank(a) - rank(b));
    const node: StateNode = { id: fp.id, url: e.url, normUrl: fp.url, title: e.title, depth, parent, elements, firstSeenStep: step, visits: 1, ...(eager ? { eager } : {}) };
    states.set(fp.id, node);
    // The coverage graph: each control an edge, already VISITED when another engine (or another state) tested it.
    for (const r of elements) { const k = controlKey({ role: r.role, name: r.name, href: r.href, region: r.region }, e.url, siteHost); r.ckey = k.key; r.global = k.global; }
    cov.registerState(fp.id, fp.url, elements.map((r) => ({ key: r.ckey!, label: `${r.role}: ${r.name}`.slice(0, 80), global: !!r.global, ...(r.status === "blocked" ? { ignore: r.reason ?? "blocked" } : {}) })));
    // Audits once per state: a state opened inside a page (a drawer, modal or tab) gets its own axe-core pass.
    if (o.auditNewStates && parent && axeStates < 10 && fp.url === states.get(parent.state)?.normUrl && cov.claimAudit(fp.id, "axe", "state")) {
      axeStates++; node.audits = { ...node.audits, axe: "state" };
      const a = await runAxe(page).catch(() => undefined);
      const opener = states.get(parent.state)?.elements.find((x) => x.id === parent.element)?.name ?? parent.element;
      for (const v of a?.violations ?? []) {
        if (findings.some((f) => f.playbook === "a11y" && f.check === v.rule)) continue; // the rule is already reported for the site
        findings.push({ kind: "fail", playbook: "a11y", check: v.rule, description: v.help, expected: `no violation of ${v.rule}`, state: fp.id, elementName: v.nodes[0]?.target ?? opener,
          actual: `${v.nodes.length} element(s) break ${v.rule} (${v.impact}) in the state opened by "${opener.slice(0, 40)}" on ${new URL(e.url).pathname}`, url: e.url, oracle: "objective",
          verifyNote: "found in a state opened inside the page (a drawer, modal or tab): re-checking needs the steps that open it" });
      }
    }
    say(`state ${fp.id} ${e.url} (${elements.length} element(s), depth ${depth})`);
    return { node, isNew: true };
  };

  /** Gets the page into state `id`: its URL first; if that is a different state, the path that first led to it. */
  const reach = async (id: string, guard = 0): Promise<boolean> => {
    if (here === id) return true;
    const node = states.get(id)!;
    // The same page whose content changes on every load (new items, rotating offers) counts as this state when most of
    // its controls are the same, but only as a last resort: an in-page variant (a form switched on the same URL) must
    // be reached by replaying the path to it.
    let close = false;
    const similar = (e: Enumeration, fp: Fingerprint) => { if (fp.url !== node.normUrl) return false; const have = new Set(node.elements.map((x) => x.id)), now = e.elements.map((x) => x.id); return now.filter((x) => have.has(x)).length >= 0.6 * Math.max(have.size, now.length); };
    if (await open(node.url)) {
      const ea = await eagerOf();
      if (node.eager && ea.id === node.eager) { here = id; return true; }       // recognised without scrolling
      const q = await capture(false); here = q.fp.id; if (here === id) return true;
      close = similar(q.e, q.fp);
    }
    const lastResort = async () => { if (!close || !(await open(node.url))) return false; here = id; say(`state ${id}: the page has changed since it was first seen; continuing with it as it is now`); return true; };
    if (!node.parent || guard > 8 || !(await reach(node.parent.state, guard + 1))) return lastResort();
    const loc = await locate(page, node.parent.element); if (!loc) return lastResort();
    if (!(await clickResilient(loc, 6000)).ok) return lastResort();
    await settle();
    const q = await capture(false); here = q.fp.id;
    return here === id || lastResort();
  };

  const triedNames = new Set<string>(), nameOf = (r: ElementRecord) => `${r.role}|${r.name.toLowerCase().replace(/\d+/g, "#").trim()}`;
  const pick = (): { node: StateNode; rec: ElementRecord } | undefined => {
    const fresh = (n: StateNode, only?: (r: ElementRecord) => boolean) => { for (const r of n.elements) { if (r.status !== "untried") continue; if (o.lookOnly && wouldSend(r, n.elements)) { r.status = "blocked"; r.reason = "may send or save something: not pressed in this scan (a Standard scan tests it)"; continue; } if (only && !only(r)) continue; if (acted.has(r.key)) { r.status = "covered"; r.reason = `acted on in ${acted.get(r.key)}`; continue; }
      // Tested already in the coverage graph: the same destination (a link) or the same site-wide control, by any engine.
      // (Another engine only: the explorer's own finer identities, above, decide among its own actions.)
      const cs = r.ckey ? cov.statusOf(r.ckey) : "UNVISITED"; if ((cs === "VISITED" || cs === "FAILED") && cov.testedBy(r.ckey!) !== "explorer") { r.status = "covered"; r.reason = `${r.ckey!.startsWith("link:") ? "the same destination" : "the same control"} was tested by the ${cov.testedBy(r.ckey!)}`; continue; }
      return r; } return undefined; };
    if (o.lookOnly) { // different controls first, page by page; the same button again and slideshows last
      const pages = [...states.values()].sort((a, b) => (a.id === here ? -1 : b.id === here ? 1 : a.depth - b.depth || a.firstSeenStep - b.firstSeenStep));
      for (const only of [(r: ElementRecord) => !triedNames.has(nameOf(r)) && !SLIDES.test(r.name.trim()), (r: ElementRecord) => !triedNames.has(nameOf(r)), undefined])
        for (const n of pages) { const r = fresh(n, only); if (r) { triedNames.add(nameOf(r)); return { node: n, rec: r }; } }
      return undefined;
    }
    const cur = states.get(here); const r0 = cur && fresh(cur); if (cur && r0) return { node: cur, rec: r0 };
    for (const n of [...states.values()].sort((a, b) => a.depth - b.depth || a.firstSeenStep - b.firstSeenStep)) { const r = fresh(n); if (r) return { node: n, rec: r }; }
    return undefined;
  };

  // ---- start ----
  const site = o.site === false || o.replay ? undefined : o.site ?? loadSiteProfile(new URL(startUrl).hostname);
  if (site) say(`site profile: ${path.basename(site.file)}${site.requireSignIn ? ` (login gate: ${site.requireSignIn.length} page(s))` : ""}${site.journey.length ? `, journey of ${site.journey.length} step(s)` : ""}`);
  // The login gate: while still signed out, each listed page must send the visitor to sign in.
  let loginGate: JourneyResult[] = [];
  if (site?.requireSignIn?.length) { const g = await checkLoginGate(page, new URL(startUrl).origin, site.requireSignIn, { evidenceDir: o.evidenceDir, say }); loginGate = g.results; findings.push(...g.findings); }
  if (!(await open(startUrl))) throw new Error(`the start page did not open: ${startUrl}`);
  const firstEager = (await eagerOf()).id;
  const first = await capture(true);
  // The start page as the run first saw it: the evidence for "missing content" findings, which have no element to ring.
  let startShot: string | undefined;
  if (o.evidenceDir) { fs.mkdirSync(o.evidenceDir, { recursive: true }); const f = path.join(o.evidenceDir, "start-page.png"); await annotatedScreenshot(page, f, `Start page: ${startUrl}`).catch(() => {}); if (fs.existsSync(f)) startShot = f; }
  const start = (await register(first.e, first.fp, 0, undefined, firstEager)).node;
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
  /** The evidence of a failed check: the element acted on (if still on the page) and any error message on screen, ringed in red with an arrow. */
  const shoot = async (n: number, label: string, rec?: ElementRecord) => {
    if (!o.evidenceDir) return undefined;
    fs.mkdirSync(o.evidenceDir, { recursive: true });
    const f = path.join(o.evidenceDir, `step-${n}.png`);
    const targets: ElementHandle[] = [];
    const err = await findErrorUi(page).catch(() => undefined); if (err) targets.push(err.handle);
    if (rec) { const loc = await locate(page, rec.id).catch(() => null); const h = loc ? await loc.elementHandle({ timeout: 1500 }).catch(() => null) : null; if (h) targets.push(h); }
    await annotatedScreenshot(page, f, label, targets);
    return fs.existsSync(f) ? f : undefined;
  };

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
    // A message a check expects ("invalid password", "link sent") may show for only a second or two: watch the page
    // text from just before the action until the checks run. Text that was already there before does not count.
    const patterns = textPatterns(checks.map((c) => c.check));
    let watching = patterns.length > 0, seen = "";
    const baseline = watching ? await pageText() : "";
    const already = new Set(patterns.flatMap((pt) => [...baseline.matchAll(new RegExp(pt.source, "gi"))].map((m) => m[0].toLowerCase())));
    const watcher = watching ? (async () => {
      const end = Date.now() + 8000;
      while (watching && Date.now() < end) {
        const t = await pageText();
        for (const pt of patterns) for (const m of t.matchAll(new RegExp(pt.source, "gi"))) if (!already.has(m[0].toLowerCase()) && !seen.includes(m[0])) seen += ` | ${m[0]}`;
        if (patterns.every((pt) => pt.test(seen))) break;
        await page.waitForTimeout(250);
      }
    })() : undefined;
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
      // A page seen before is recognised from what shows without scrolling; only a new one is scrolled and listed fully.
      const ea = await eagerOf();
      const seenBefore = [...states.values()].find((s) => s.eager === ea.id);
      if (seenBefore) { seenBefore.visits++; to = seenBefore.id; here = to; }
      else {
        let q = await capture(false);
        if (!states.has(q.fp.id)) { q = await capture(true); }
        // The same control (a site-wide link, say) on a shallower state leads to the same place: count depth from there.
        let from = node;
        for (const st of states.values()) if (st.depth < from.depth && st.elements.some((e) => e.key === rec.key && e.id === rec.id)) from = st;
        const r = await register(q.e, q.fp, from.depth + 1, { state: from.id, element: rec.id }, ea.id);
        to = r.node.id; isNew = r.isNew; here = to;
      }
    }
    const outcome: Outcome = {
      urlBefore, urlAfter: page.url(), navigated: page.url().split("#")[0] !== urlBefore.split("#")[0], newState: isNew, sameState: to === node.id,
      newTab: ev.tab, dialog: ev.dialog, download: ev.download, httpErrors: [...ev.http], consoleErrors: [...ev.console], how, ms: Date.now() - ts,
    };
    // Checks: the core ones always, then the playbooks' for this intent. Decided by code only; a failure is a finding.
    const assertions: AssertionResult[] = [];
    // A form submitted with made-up data (an unknown login, a used email) is rightly refused with 4xx: only 5xx counts there.
    const submitted = SUBMIT_INTENTS.has(rec.intent ?? "") || isSubmit(rec) || !!x.plan;
    const broken = ev.http.filter((h) => h.status >= 500 || (h.type === "document" ? true : ["xhr", "fetch"].includes(h.type ?? "") && !submitted));
    assertions.push({ id: "no_http_error", playbook: "core", description: "No server error and no broken page or request", expected: submitted ? "no HTTP 5xx and no 4xx page (a 4xx answer to a form with made-up data is a refusal, not an error)" : "no HTTP 5xx, and no 4xx for a page or a data request", actual: broken.length ? broken.map((h) => `HTTP ${h.status} ${h.url}`).slice(0, 3).join("; ") : "none", pass: !broken.length });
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
      watching = false; await watcher;
      const ctx = { urlBefore, urlAfter: page.url(), textAfter: `${await pageText()}${seen ? `\n(seen after the action:${seen})` : ""}`, intentsAfter: after.map((e) => e.intent ?? "").filter(Boolean), countersBefore, countersAfter: checks.some((c) => c.check.expect.some((e) => "counter_increases" in e)) ? await counters() : [] };
      for (const c of checks) assertions.push(...evaluate(c.playbook, c.check, ctx));
    }
    watching = false; await watcher;
    const failed = assertions.filter((a) => !a.pass);
    if (failed.length) {
      const shot = await shoot(step, `${failed[0].playbook}/${failed[0].id}: ${failed[0].actual}`.slice(0, 150), rec);
      for (const a of failed) findings.push({ kind: "fail", playbook: a.playbook, check: a.id, description: a.description, step, state: node.id, element: rec.id, elementName: rec.name, expected: a.expected, actual: a.actual, url: page.url(), screenshot: shot });
      say(`step ${step}: ${failed.length} check(s) failed: ${failed.map((a) => `${a.playbook}/${a.id}`).join(", ")}`);
    }
    rec.visits = (rec.visits ?? 0) + 1; rec.leadsTo = to; rec.result = ok && !failed.length ? "ok" : "failed";
    if (rec.ckey) cov.markTested(rec.ckey, { by: "explorer", failed: rec.result === "failed", leadsTo: to, stateHash: node.id });
    const edge: Edge = { step, from: node.id, to, element: rec.id, elementName: rec.name, role: rec.role, action, intent: rec.intent, status: ok ? "ok" : "failed", error, outcome, ...(fills?.length ? { fills } : {}), ...(payment ? { payment } : {}), assertions };
    edges.push(edge); progress();
    say(`step ${step}: ${action} "${rec.name.slice(0, 40)}" (${rec.id}${rec.intent ? `, ${rec.intent}` : ""}) in ${node.id} -> ${to}${isNew ? " (new)" : to === node.id ? " (same state)" : ""}${error ? ` [${error}]` : ""}`);
    return edge;
  };

  let journey: JourneyResult[] = [];
  let surveyOut: ExploreGraph["survey"];
  /** The run so far, as a graph marked "running": for the partial report written after every step. */
  const progress = () => { if (!o.onProgress) return; try { o.onProgress({ start: [...states.keys()][0] ?? "", startUrl, states: [...states.values()], edges, stoppedBecause: "running", budget, steps: step, ms: Date.now() - t0, log, findings: [...findings],
    ...(site ? { site: { file: path.basename(site.file), loginGate, journey } } : {}), ...(surveyOut ? { survey: surveyOut } : {}), ...(data ? { data: { seed: data.seed, locale: data.locale } } : {}) }); } catch { /* a progress write must never stop the run */ } };

  // ---- signing in before exploring ----
  const doSurvey = !!o.survey && !o.replay && site?.survey !== false;
  let signUpChecks: JourneyResult[] = [];
  let signIn: ExploreGraph["signIn"];
  let journeyAccount: { name?: string; email?: string } | undefined;
  if (o.signIn && !o.replay) {
    const given = o.signIn.mode === "account" ? o.signIn : undefined;
    const gname = (given?.name?.trim() || (given?.signup ? data?.value("name") : "") || "").trim();
    const acct = given ? { name: gname, first: gname.split(/\s+/)[0] ?? "", last: gname.split(/\s+/).slice(1).join(" "), email: given.email, password: given.password } : (data ?? new TestData()).account();
    journeyAccount = { name: acct.name || undefined, email: acct.email };
    registerSecrets("explore-sign-in", [acct.password]);
    const steps: string[] = [], note = (s: string) => { steps.push(s); say(`sign-in: ${s}`); };
    const cur = () => states.get(here);
    const find = (intents: string[], extra?: (r: ElementRecord) => boolean) => cur()?.elements.find((r) => intents.includes(r.intent ?? "") && r.status !== "blocked" && (!extra || extra(r)));
    const valueFor = (r: ElementRecord) => {
      const k = kindOf({ intent: r.intent, type: r.type, name: r.name });
      return k === "email" ? acct.email : k === "password" ? acct.password : k === "name" ? acct.name || data?.value("name") || "QA Test" : k === "first_name" ? acct.first || "QA" : k === "last_name" ? acct.last || "Test" : data?.value(k) ?? "test";
    };
    /** Clicks a control and records the page it leads to. */
    const go = async (r: ElementRecord, why: string) => {
      const loc = await locate(page, r.id); if (!loc) return false;
      note(`${why}: "${r.name}"`);
      if (!(await clickResilient(loc, 6000)).ok) return false;
      acted.set(r.key, here); r.status = "acted"; r.reason = why;
      await settle(); const ea = await eagerOf(); const q = await capture(true); here = (await register(q.e, q.fp, (cur()?.depth ?? 0) + 1, undefined, ea.id)).node.id; return true;
    };
    /** Fills the form of a submit control with the account's values (consent boxes ticked) and submits it. */
    const submit = async (r: ElementRecord, why: string) => {
      const node = cur()!, mine = (x: ElementRecord) => (r.form ? x.form === r.form : !x.form && x.region === r.region);
      for (const f of node.elements.filter((x) => x !== r && mine(x) && x.status !== "blocked")) {
        const loc = await locate(page, f.id); if (!loc) continue;
        if (f.field) await fillResilient(loc, valueFor(f), { timeout: 5000 });
        else if (f.role === "checkbox" && (f.intent === "consent_checkbox" || CONSENT.test(f.name))) await loc.check({ timeout: 4000 }).catch(() => {});
        else continue;
        acted.set(f.key, node.id); if (f.status === "untried") { f.status = "acted"; f.reason = why; }
      }
      const tr = startTrace(page);
      await go(r, why);
      // The server's answer first: opening the next page too early would cancel the login or sign-up.
      await formAnswered(page, tr.live, acct.email);
      const ea = await eagerOf(); const q = await capture(true); here = (await register(q.e, q.fp, cur()?.depth ?? 0, undefined, ea.id)).node.id;
      return tr.stop();
    };
    const signedIn = () => { const e = cur()?.elements ?? []; return !e.some((x) => x.intent === "field_password" || x.type === "password") && (e.some((x) => ["logout", "account_link"].includes(x.intent ?? "") || /log ?out|sign ?out|my account|profile/i.test(x.name)) || !/log-?in|sign-?in|auth/i.test(page.url())); };
    const toLoginForm = async () => { if (find(["login_submit"])) return true; const l = find(["login_link"]) ?? find(["account_link"]); return l ? (await go(l, "opened the sign-in page")) && !!find(["login_submit"]) : false; };
    let formFound = false; // a sign-up or sign-in form was really submitted (a site without one is not "signed in")
    try {
      const signUp = async () => {
        // Sign-up page: from here, or through the sign-in page's "create account" link.
        let s = find(["signup_submit"]);
        if (!s) { const l = find(["signup_link"]); if (!l) await toLoginForm(); const l2 = find(["signup_link"]); if (l2 && (await go(l2, "opened the sign-up page"))) s = find(["signup_submit"]); }
        if (s) {
          formFound = true; const sent = await submit(s, "signed up with the run's test account"); note(`signed up as ${acct.email}`);
          if (doSurvey) { const c = checkSignUp(sent, acct, page.url()); signUpChecks = c.results;
            // The page right after signing up, as the evidence for any sign-up network or console finding.
            if (c.findings.length && o.evidenceDir) { const f = path.join(o.evidenceDir, "signup.png"); await annotatedScreenshot(page, f, `After signing up: ${c.findings.map((x) => x.description ?? x.check).join("; ")}`.slice(0, 150)).catch(() => {}); if (fs.existsSync(f)) for (const x of c.findings) x.screenshot ??= f; }
            findings.push(...c.findings); for (const r of c.results) say(`sign-up (network and console) · ${r.name}: ${r.result} (${r.details.join("; ").slice(0, 160)})`); }
        } else note("no sign-up form was found");
      };
      const logIn = async () => { if (await toLoginForm()) {
        formFound = true; const sent = await submit(find(["login_submit"])!, "logged in with the test account");
        if (!signedIn() && loginLost(sent, acct.email) && find(["login_submit"])) await submit(find(["login_submit"])!, "the login got no answer from the server: tried once more");
      } else note("no sign-in form was found"); };
      if (o.signIn.mode === "signup" || given?.signup === "first") await signUp();
      if (!signedIn()) await logIn();
      if (!signedIn() && given?.signup === "if_missing") { note("logging in did not work: creating the account, then logging in"); await signUp(); if (!signedIn()) await logIn(); }
      // Confirmed through a page that needs signing in (from the site profile): it must open, not send us to sign in.
      // Without a form, only a session that is already signed in counts (a log-out or account link on the page).
      const accountShown = () => (cur()?.elements ?? []).some((x) => ["logout", "account_link"].includes(x.intent ?? "") || /log ?out|sign ?out/i.test(x.name));
      let ok = (formFound || accountShown()) && signedIn();
      const gated = site?.requireSignIn?.find((p) => !/login|signin/i.test(p));
      if (gated && (await open(new URL(gated, startUrl).toString()))) ok = !/\/(login|signin|sign-in)\b/i.test(new URL(page.url()).pathname) && !(await page.locator("input[type=password]").filter({ visible: true }).count().catch(() => 0));
      note(ok ? `signed in as ${acct.email}` : !formFound && !accountShown() ? "the site has no sign-up or sign-in form: the run tests it signed out" : "the sign-in did not seem to work (a password field is still on the page)");
      signIn = { mode: o.signIn.mode, email: acct.email, ok, note: ok ? `signed in as ${acct.email}${o.signIn.mode === "signup" ? " (an account the run created)" : ""}` : !formFound && !accountShown() ? "no sign-up or sign-in form on this site: tested signed out" : "could not sign in; the run explored what is reachable without it", steps };
    } catch (e) { signIn = { mode: o.signIn.mode, email: acct.email, ok: false, note: `sign-in failed: ${(e as Error).message.slice(0, 160)}`, steps }; }
  }

  /** The start page as it is now (signed in, fully loaded): the base for exploring; pages seen while signed out are left. */
  const reanchor = async () => {
    if (!(await open(startUrl))) return;
    const ea = await eagerOf(), q = await capture(true);
    const r = await register(q.e, q.fp, 0, undefined, ea.id); here = r.node.id;
    for (const s of states.values()) if (s.id !== here && /\/(login|signin|sign-in)\b/i.test(new URL(s.url).pathname)) for (const e of s.elements) if (e.status === "untried") { e.status = "skipped"; e.reason = "the sign-in page is not shown once signed in"; }
  };
  if (signIn?.ok) await reanchor();

  // ---- the walk-through: the site map, then test cases written from it, then run (before the journey) ----
  let journeyNode: StateNode | undefined;
  /** A page opened by the walk-through or the journey (on any lane): a state of the graph, with its controls. */
  const recordPage = async (why: string, on: Page = page) => {
    try {
      let r: { node: StateNode; isNew: boolean };
      if (on === page) { const ea = await eagerOf(); const q = await capture(false); r = await register(q.e, q.fp, 1, undefined, ea.id, why.startsWith("the walk-through")); journeyNode = r.node; }
      else { const e = await enumerate(on, { expand: false, scroll: false }); r = await register(e, fingerprint(e), 1, undefined, undefined, true); }
      if (r.isNew) say(`graph: ${new URL(r.node.url).pathname} (${r.node.elements.length} control(s)) — ${why}`);
    } catch { /* the graph must never stop the run */ }
  };
  // Worker lanes: fresh contexts from the caller (same scope blocking), signed in with the run's own state.
  let laneState: unknown;
  const stateNow = async () => (laneState ??= await page.context().storageState().catch(() => undefined));
  const lanes = o.openContext ? Math.max(1, o.workers ?? 4) : 1;
  const openLane = o.openContext ? async () => o.openContext!({ storageState: await stateNow() }) : undefined;
  let walk: WalkResult | undefined, managerStats: ManagerStats | undefined;
  if (doSurvey && (!site?.requireSignIn?.length || signIn?.ok)) {
    const origin = new URL(startUrl).origin, host = new URL(startUrl).hostname;
    const tw = Date.now(), deadline = t0 + budget.maxMs * (site?.journey.length ? 0.55 : 0.85);
    say(`walk-through: ${lanes} lane(s); pages from the site profile, the sitemap and the links found, each inspected once; tests start as each page is read`);
    // A reviewed list of cases for this site (playbooks/sites/<host>.cases.json) is run as a supplied test plan.
    const reviewed = loadCases(host, siteDir(host));
    // A plan file kept with the site profile (playbooks/sites/<host>.plan.csv|json|yaml|md|txt) is followed by every run.
    const planFile = ["csv", "json", "yaml", "yml", "md", "txt"].map((e) => path.join(siteDir(host), `${host.replace(/^www\./, "")}.plan.${e}`)).find((f2) => fs.existsSync(f2));
    const sitePlan = planFile ? parsePlan(planFile) : [];
    if (planFile) say(`test plan: ${sitePlan.length} item(s) from ${path.basename(planFile)}`);
    const plan = [...(o.plan ?? []), ...sitePlan, ...(reviewed ?? []).map((c) => ({ title: c.title, page: c.page, steps: c.steps, expected: c.expected, type: c.type, target: c.target, priority: c.priority }))];
    const runner = caseRunner({ cdp: o.sandbox?.cdp, origin, data, account: journeyAccount, evidenceDir: o.evidenceDir, say, deadline, isStopped: o.isStopped, onStep: (res) => { if (surveyOut) surveyOut.results = res; progress(); } });
    surveyOut = { signUp: signUpChecks, cases: [], caseSource: reviewed ? `generated from the site map, plus ${host}.cases.json (reviewed)` : o.plan?.length ? "generated from the site map, plus the supplied test plan" : "generated from the site map", results: [] };
    const so = surveyOut;
    const mgr = new Manager({ main: page, lanes, deadline, openLane, say, isStopped: o.isStopped, maxTasks: 2000, onChange: (s) => { managerStats = s; o.onAgents?.(s); } });
    try {
      walk = await walkthrough({ origin, paths: site?.requireSignIn, maxPages: o.maxPages, say, deadline, manager: mgr, runner, signedIn: !!signIn?.ok, plan, laneAvailable: laneAvailable(), checks: o.checks,
        previous: o.previousPages ? new Map(o.previousPages.map((x) => [x.path, x])) : undefined, evidenceDir: o.evidenceDir, onPage: recordPage,
        onMap: (m, cases) => { so.siteMap = m; so.cases = cases; progress(); } });
    } finally { await mgr.close(); }
    so.siteMap = walk.map; so.cases = walk.cases; so.results = walk.results; so.blocked = walk.blocked; so.pagesToSave = walk.pagesToSave;
    so.agents = { ...mgr.stats(), laneCount: lanes, ms: Date.now() - tw };
    findings.push(...walk.findings);
    // The walk-through's link, card and social-link cases tested those destinations: the explorer does not click them again.
    for (const c of walk.cases) {
      if (!["link_works", "card_opens", "social_link"].includes(c.type) || !c.target?.href) continue;
      const r = walk.results.find((x) => x.name.startsWith(`${c.id} `)); if (!r || r.result === "skipped") continue;
      cov.markTested(controlKey({ name: c.title, href: c.target.href }, new URL(c.page, origin).toString(), siteHost).key, { by: "walk-through", failed: r.result === "fail" });
    }
    // Every page the walk-through opened is a tested destination: the explorer does not click links just to reach it
    // again; it acts on what changes a page (buttons, forms, menus) and is done once those are done.
    for (const p of walk.map.pages) cov.markTested(controlKey({ name: p.path, href: new URL(p.path, origin).toString() }, origin, siteHost).key, { by: "walk-through", failed: (p.status ?? 200) >= 400 });
    // Pages the walk-through audited with axe-core: their states count as audited (never audited twice in a run).
    for (const p of walk.map.pages) if (p.a11y && !p.a11y.error) cov.auditRoute(normalizeRoute(new URL(p.path, origin).toString()), "axe", "page");
    say(`walk-through done in ${Math.round((Date.now() - tw) / 1000)} s: ${walk.map.pages.length} page(s), ${walk.cases.length} test case(s), ${walk.results.filter((x) => x.result === "pass").length} pass, ${walk.results.filter((x) => x.result === "fail").length} fail${walk.blocked.length ? `, ${walk.blocked.length} plan item(s) blocked` : ""}`);
    here = "";
    if (signIn?.ok) await reanchor();
  } else if (signUpChecks.length) surveyOut = { signUp: signUpChecks, cases: [], caseSource: "", results: [] };
  if (o.survey && !doSurvey) say("walk-through: off for this site (survey: false in its profile)");

  // ---- the site's journey (after signing in, before exploring the rest) ----
  if (site?.journey.length) {
    say(`journey: ${site.journey.length} step(s) from ${path.basename(site.file)}`);
    const j = await runJourney(site, { page, origin: new URL(startUrl).origin, data, evidenceDir: o.evidenceDir, say, deadline: t0 + budget.maxMs, orders, siteScripts: () => siteScripts, siteJson: () => siteJson, state: {}, allowPopups: (on) => { keepPopups = on; }, signedIn: signIn ? signIn.ok : undefined, account: journeyAccount,
      // Every page the journey opens is a state of the graph (its controls listed); the controls it used are marked.
      onPage: recordPage,
      onUse: (name, why) => { const n = journeyNode; if (!n) return; const k = name.toLowerCase(); const rec = n.elements.find((e) => e.name.toLowerCase() === k) ?? n.elements.find((e) => k.length > 3 && e.name.toLowerCase().includes(k)); if (rec && (rec.status === "untried" || rec.status === "skipped")) { rec.status = "acted"; rec.reason = `used by the journey (${why})`; } },
      isStopped: o.isStopped, onStep: (results) => { journey = results; progress(); } });
    journey = j.results; findings.push(...j.findings);
    here = ""; // the journey moved around: the next action finds its page again
    if (signIn?.ok) await reanchor();
  }
  const exploreRest = !site || site.exploreRest;

  let stoppedBecause: ExploreGraph["stoppedBecause"] = "done";
  // Every step has a time limit: a page or control that never settles is recorded as timed out, the page is reset to
  // the start, and the explorer goes on (the time budget and a cancel are checked between steps, so neither waits).
  const stepMs = o.stepMs ?? exploreStepMs(), TIMED_OUT = Symbol("timed out");
  const stepWithin = async <T,>(fn: () => Promise<T>, what: string): Promise<T | typeof TIMED_OUT> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([fn().catch((e: Error) => { throw e; }), new Promise<typeof TIMED_OUT>((res) => { timer = setTimeout(() => res(TIMED_OUT), stepMs); })]).finally(() => clearTimeout(timer));
    if (r === TIMED_OUT) {
      say(`step timed out after ${Math.round(stepMs / 1000)} s on ${what}: the page is reset to the start and the explorer goes on`);
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
      here = ""; // unknown now: the next step reaches its state from the start page
    }
    return r;
  };
  const replaySteps: NonNullable<ExploreGraph["replay"]>["steps"] = [];
  const recorded = o.replay ? [...o.replay.edges] : undefined;
  for (;;) {
    if (!exploreRest && !recorded) break;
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
      const reached = await stepWithin(() => reach(n.node.id), `reaching ${n.node.id}`);
      if (reached === TIMED_OUT) { for (const r of n.node.elements) if (r.status === "untried") { r.status = "skipped"; r.reason = `reaching this state took longer than ${Math.round(stepMs / 1000)} s`; } continue; }
      if (!reached) {
        for (const r of n.node.elements) if (r.status === "untried") { r.status = "skipped"; r.reason = "this state could not be reached again"; }
        say(`state ${n.node.id} could not be reached again; its remaining elements are skipped`);
        continue;
      }
      next = n;
      if (n.rec.order) { const p = await orderPlan(n.node); if ("refused" in p) { n.rec.status = "blocked"; n.rec.reason = `order not placed: ${p.refused}`; say(`order not placed on "${n.rec.name}": ${p.refused}`); continue; } next.plan = p; }
    }
    const acted = await stepWithin(() => actOn(next!.node, next!.rec, { plan: next!.plan, logout: next!.logout }), `"${next.rec.name}"`);
    if (acted === TIMED_OUT) { next.rec.status = "skipped"; next.rec.reason = `timed out: the action did not finish within ${Math.round(stepMs / 1000)} s (timed out; the page was reset)`; continue; }
    const edge = acted;
    if (recorded && edge) {
      const was = o.replay!.edges.find((x) => x.element === edge.element && x.from === edge.from && !replaySteps.some((r) => r.recorded === x.step))!;
      const failsWas = (was.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.playbook}/${a.id}`).sort().join(","), failsNow = (edge.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.playbook}/${a.id}`).sort().join(",");
      replaySteps.push({ recorded: was.step, step: edge.step, result: edge.to !== was.to ? "other-state" : failsWas !== failsNow ? "other-checks" : "same",
        note: edge.to !== was.to ? `led to ${edge.to}, not ${was.to}` : failsWas !== failsNow ? `failed checks: ${failsNow || "none"} (recorded: ${failsWas || "none"})` : failsNow ? `reproduced: ${failsNow}` : undefined });
    }
  }

  // ---- WICE: independent verification of every finding, then regression tests for the confirmed ones ----
  // Before logging out: both re-use the run's signed-in session in fresh browser contexts.
  let verification: ExploreGraph["verification"], regression: RegressionResult[] = [];
  if (findings.length && !recorded) {
    const tv = Date.now(), vDeadline = Date.now() + (o.verifyMs ?? 180_000);
    const elementOf = (f: Finding) => (f.state ? states.get(f.state)?.elements.find((e) => e.id === f.element) : undefined);
    for (const f of findings) {
      if (f.oracle) continue; // test cases and accessibility findings carry their own
      if (f.kind === "absent") { f.oracle = "subjective"; f.verifyNote = "expected content for this kind of site: a judgment, not a measured fact"; continue; }
      if (f.playbook === "site" && f.check === "login_gate" && f.url) { f.oracle = "objective"; f.recheck = { kind: "gate", url: f.url }; continue; }
      if (f.playbook === "site" && f.check === "unpaid_order_placed") { f.oracle = "objective"; f.verifyNote = "the site's own order data says unpaid; re-running would place another order"; continue; }
      if (f.playbook === "survey") { f.oracle = "objective"; f.verifyNote = "re-running a sign-up would create another account"; continue; }
      if (f.playbook === "journey") { f.oracle = "objective"; f.verifyNote = f.check === "layout" ? "a layout check at one screen size: not re-run" : "a journey step: re-running needs the whole journey (sign-up, cart, checkout)"; continue; }
      if (f.playbook === "core" && /no_http_error|no_uncaught_error/.test(f.check)) {
        f.oracle = "objective"; const st = f.state ? states.get(f.state) : undefined, el = elementOf(f);
        if (st && el && f.element) f.recheck = { kind: "action", url: st.url, element: f.element, name: el.name, role: el.role, check: f.check === "no_http_error" ? "http" : "console" };
        else f.verifyNote = "the control that caused it is not known";
        continue;
      }
      f.oracle = "subjective"; f.verifyNote = "a check of what the page should show after an action: a judgment, not a measured fact";
    }
    const runner2 = caseRunner({ cdp: o.sandbox?.cdp, origin: new URL(startUrl).origin, data, account: journeyAccount, say: () => {}, deadline: vDeadline });
    const vx = {
      openContext: async (signedIn: boolean) => {
        if (o.openContext) return o.openContext({ storageState: signedIn ? await stateNow() : undefined });
        if (!signedIn) throw new Error("no signed-out browser context available");
        const pg = await page.context().newPage(); return { page: pg, close: () => pg.close() };
      },
      rerunCase: (pg: Page, c: import("./survey.ts").TestCase) => runner2.runOne(pg, c, true),
      timeLeft: () => vDeadline - Date.now() > 15_000,
    };
    const todo = findings.filter((f) => f.kind === "fail" || f.oracle);
    say(`verification: re-running ${todo.filter((f) => f.recheck).length} finding(s) in fresh browsers (${todo.filter((f) => !f.recheck).length} cannot be re-run)`);
    const vm = new Manager({ main: page, lanes: o.openContext ? lanes : 1, deadline: vDeadline, openLane, say, onChange: (s) => o.onAgents?.(s) });
    for (const [i, f] of todo.entries()) {
      if (!f.recheck) { f.verification = await verifyFinding(f, vx); continue; }
      vm.submit({ id: `verify:${i}`, kind: "verify", label: `verify ${f.description?.slice(0, 60) ?? f.check}`, priority: f.oracle === "objective" ? 60 : 30, run: async () => { f.verification = await verifyFinding(f, vx); } });
    }
    await vm.drain(); await vm.close();
    for (const f of todo) f.verification ??= { label: "unverified", note: "the verification time ran out before it was re-run", at: new Date().toISOString(), ms: 0 };
    const count = (l: VerificationLabel) => todo.filter((f) => f.verification?.label === l).length;
    verification = { confirmed: count("confirmed"), suspected: count("suspected"), not_reproduced: count("not_reproduced"), unverified: count("unverified"), ms: Date.now() - tv };
    say(`verification: ${verification.confirmed} confirmed, ${verification.suspected} suspected, ${verification.not_reproduced} not reproduced, ${verification.unverified} unverified (${Math.round(verification.ms / 1000)} s)`);
    // Regression tests: one standalone Playwright test per confirmed bug that has an objective re-run.
    const confirmed = todo.filter((f) => f.verification?.label === "confirmed" && f.recheck).slice(0, 15);
    if (confirmed.length && Date.now() < vDeadline + 120_000) {
      const tr = Date.now(), origin = new URL(startUrl).origin;
      const bugs = confirmed.map((f, i) => ({ id: f.recheck!.kind === "case" ? f.recheck!.case.id : `${f.playbook}-${f.check}-${i + 1}`.replace(/[^\w-]+/g, "_"), title: f.description ?? f.check, origin, signedIn: !!signIn?.ok && f.recheck!.kind !== "gate", recheck: f.recheck! }));
      regression = await writeRegressionTests(bugs, { outDir: o.regressionDir ?? path.join(path.dirname(o.evidenceDir ?? path.join(process.cwd(), "runs", "x")), "regression"), wsEndpoint: o.sandbox?.wsEndpoint, storageState: signIn?.ok ? await stateNow() : undefined });
      for (const [i, f] of confirmed.entries()) { const r = regression.find((x) => x.id === bugs[i].id); if (r) f.regression = { file: r.file, note: r.note }; }
      say(`regression tests: ${regression.filter((r) => r.kept).length} of ${bugs.length} written (each fails now, for its bug's reason) in ${Math.round((Date.now() - tr) / 1000)} s`);
    }
  }

  // ---- Lighthouse: page speed, SEO and best practices of a few key pages, signed in, before logging out ----
  let perf: PerfPage[] | undefined, perfPlan: { urls: string[]; storageState?: Awaited<ReturnType<typeof stateNow>> } | undefined;
  const perfUrls = () => {
    const origin = new URL(startUrl).origin, seen = new Set<string>(), urls: string[] = [];
    for (const p of [new URL(startUrl).pathname, ...(surveyOut?.siteMap?.pages ?? []).filter((x) => !x.light && (x.status ?? 200) < 400).map((x) => x.path)]) {
      if (urls.length >= (o.lighthouse?.pages ?? 0) || seen.has(p) || /\/(login|signin|sign-in|logout)\b/i.test(p)) continue; seen.add(p); urls.push(new URL(p, origin).toString());
    }
    return urls;
  };
  if (o.lighthouse?.defer && !recorded && o.evidenceDir) perfPlan = { urls: perfUrls(), storageState: signIn?.ok ? await stateNow() : undefined };
  if (o.lighthouse && !o.lighthouse.defer && !recorded && o.evidenceDir) {
    const urls = perfUrls();
    const tl = Date.now();
    perf = await lighthouseAudit(urls, { cdp: o.sandbox?.cdp, outDir: o.evidenceDir, storageState: signIn?.ok ? await stateNow() : undefined, deadline: o.lighthouse.deadline, say: (m) => say(m) });
    for (const { page: p, problems } of perfFindings(perf)) findings.push({ kind: "fail", playbook: "perf", check: "lighthouse", description: `Lighthouse (desktop) on ${p.path}: ${problems.join("; ")}`, expected: "performance, SEO and best practices at least 50; LCP under 4 s, CLS under 0.25, TBT under 600 ms",
      actual: problems.join("; "), url: p.url, elementName: p.path, ...(p.screenshot ? { screenshot: p.screenshot } : {}), oracle: "subjective",
      verification: { label: "suspected", note: `${p.runs && p.runs > 1 ? `median of ${p.runs} Lighthouse runs (performance scores ${p.spread} points apart)` : "measured once"}${p.benchmarkIndex ? `, host CPU benchmark ${p.benchmarkIndex}` : ""}: lab measurements vary with the network, the server and the machine's load`, at: new Date().toISOString(), ms: 0 } });
    if (verification) verification.suspected += perfFindings(perf).length;
    say(`Lighthouse: ${perf.filter((p) => !p.error).length} of ${urls.length} page(s) audited in ${Math.round((Date.now() - tl) / 1000)} s; ${perfFindings(perf).length} below the "poor" thresholds`);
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
  } else if (!recorded && !later.length && stoppedBecause !== "stopped") {
    // No log-out control was listed: it is often in a menu under the profile icon that opens on hover.
    await open(startUrl);
    const icon = page.locator('[aria-label*="profile" i], [aria-label*="account" i], img[alt*="profile" i], img[src*="profile" i], a[href*="profile" i]').first();
    let done = false;
    if (await icon.count().catch(() => 0)) {
      await icon.hover({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(400);
      let item = page.locator("a, button, p, span, li, div").filter({ hasText: /^\s*(log ?out|sign ?out)\s*$/i }).first();
      if (!(await item.isVisible().catch(() => false))) { await icon.click({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(400); item = page.locator("a, button, p, span, li, div").filter({ hasText: /^\s*(log ?out|sign ?out)\s*$/i }).first(); }
      if (await item.count().catch(() => 0)) {
        await item.click({ timeout: 5000 }).catch(() => {}); await settle();
        const gone = /\/(login|signin|sign-in)\b/i.test(new URL(page.url()).pathname) || (await page.locator("input[type=password]").count().catch(() => 0)) > 0;
        done = true;
        logout = { note: `logged out through the profile menu at the end${gone ? " (back on the sign-in page)" : "; the session did not seem to end"}` };
        if (!gone) findings.push({ kind: "fail", playbook: "core", check: "logout_works", description: "Logging out ends the session", expected: "the sign-in page after logging out", actual: `still on ${new URL(page.url()).pathname}`, url: page.url() });
      }
    }
    if (!done) logout = { note: "no log-out control was found (also not under the profile icon)" };
  } else if (!recorded) logout = { note: "the run was stopped before the end" };
  for (const s of states.values()) for (const r of s.elements) if (r.status === "blocked" && r.reason === LOGOUT_LATER) { r.status = "skipped"; r.reason = "logout: the run ended before logging out"; }

  // Whatever is still untried when the loop ends was cut off by the budget.
  for (const s of states.values()) for (const r of s.elements) if (r.status === "untried" || (r.status === "skipped" && r.reason?.startsWith("deeper than") && acted.has(r.key))) {
    if (acted.has(r.key)) { r.status = "covered"; r.reason = `acted on in ${acted.get(r.key)}`; } else { r.status = "skipped"; r.reason = `the ${stoppedBecause === "steps" ? "step" : stoppedBecause === "time" ? "time" : "run"} budget ran out`; }
  }
  // The coverage graph's final word: everything the explorer acted on is VISITED there, what a guardrail refused IGNORED;
  // the states carry the audits their pages had (Lighthouse pages).
  for (const s of states.values()) for (const r of s.elements) if (r.ckey) {
    if (r.status === "acted" && cov.statusOf(r.ckey) === "UNVISITED") cov.markTested(r.ckey, { by: "explorer", stateHash: s.id });
    else if (r.status === "blocked") cov.markIgnored(r.ckey, r.reason ?? "blocked by a guardrail");
  }
  for (const p of perf ?? []) if (!p.error) cov.auditRoute(normalizeRoute(new URL(p.path, startUrl).toString()), "lighthouse", "page");
  for (const s of states.values()) { const n = cov.nodes.get(s.id); if (n && Object.keys(n.audits).length) s.audits = { ...n.audits }; }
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
  // Missing content is reported only for playbooks the site clearly matches (at least half of their features found, and
  // at least two), and always as a judgment: verification labels it "suspected", never "confirmed". Its screenshot is the
  // start page (there is no element to ring for something that is not there).
  const sure = new Set(applied.filter((p) => { const r = caps.filter((c) => c.playbook === p.name), present = r.filter((c) => c.status === "present").length; return chosen || (present >= 2 && present * 2 >= r.length); }).map((p) => p.name));
  // Content suggestions are part of functional testing: none when that module is not selected.
  if (o.checks?.functional !== false) for (const c of caps.filter((x) => x.status === "absent" && sure.has(x.playbook))) findings.push({ kind: "absent", playbook: c.playbook, check: c.id, description: c.description, statesSearched: c.statesSearched.length, expected: c.description, actual: `not found on any of the ${c.statesSearched.length} state(s) reached`, ...(startShot ? { screenshot: startShot } : {}),
    oracle: "subjective", verification: { label: "suspected", note: "expected content for this kind of site: a judgment, not a measured fact", at: new Date().toISOString(), ms: 0 } });
  if (verification) verification.suspected += findings.filter((f) => f.kind === "absent").length;
  page.context().off("page", onPopup);
  return { start: start.id, startUrl, states: reached, edges, stoppedBecause, budget, steps: step, ms: Date.now() - t0, log, labels,
    playbooks: { names, source, ...(suggestion && !chosen ? { reason: suggestion.reason } : {}), checksFrom: checkPlaybooks.map((p) => p.name) }, capabilities: caps, findings, ...(data ? { data: { seed: data.seed, locale: data.locale } } : {}),
    ai: { ...aiCost([...aiLog, ...(classifier?.aiLog ?? [])]), ...(o.maxAiUsd !== undefined ? { budgetUsd: o.maxAiUsd, budgetSpent } : {}) },
    ...(logout ? { logout } : {}), ...(signIn ? { signIn } : {}), ...(site ? { site: { file: path.basename(site.file), loginGate, journey } } : {}), ...(surveyOut ? { survey: surveyOut } : {}), ...(o.replay ? { replay: { of: o.replay.startUrl, steps: replaySteps } } : {}),
    ...(verification ? { verification } : {}), ...(regression.length ? { regression } : {}), ...(perf ? { perf } : {}), ...(perfPlan ? { perfPlan } : {}), coverageGraph: cov.toJSON() };
}
