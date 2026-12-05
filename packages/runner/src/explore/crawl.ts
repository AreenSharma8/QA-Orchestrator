import type { Page } from "playwright";
import { decide } from "@qa/core/policy.ts";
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
  const allPlaybooks = listPlaybooks(o.playbookDir);
  const chosen = o.playbooks?.length ? loadPlaybooks(o.playbooks, o.playbookDir) : undefined;
  // Checks run from the chosen playbooks; with none chosen, from all of them (a check only fires on its own intent).
  const checkPlaybooks: Playbook[] = chosen ?? allPlaybooks;
  const findings: Finding[] = [];
  if (o.evidenceDir) fs.mkdirSync(o.evidenceDir, { recursive: true });

  const statusFor = (e: Interactable, depth: number): Pick<ElementRecord, "status" | "reason"> => {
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
    if (!d.allowed) return { status: "blocked", reason: d.reason };
    if (depth >= budget.maxDepth) return { status: "skipped", reason: `deeper than the depth limit (${budget.maxDepth})` };
    return { status: "untried" };
  };

  const classifier = o.classifier === false ? undefined : o.classifier ?? new Classifier();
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
        if (BLOCKED_INTENTS.has(l.intent) && rec.status !== "blocked" && rec.status !== "covered") { rec.status = "blocked"; rec.reason = `classified as ${l.intent} (${l.source}: ${l.reason})`; }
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
  const suggestion = chosen ? undefined : await suggestPlaybooks(allPlaybooks, { url: start.url, title: start.title, elements: start.elements }, { signal: o.signal });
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

  let stoppedBecause: ExploreGraph["stoppedBecause"] = "done";
  for (;;) {
    if (o.isStopped?.()) { stoppedBecause = "stopped"; break; }
    if (step >= budget.maxSteps) { stoppedBecause = "steps"; break; }
    if (Date.now() - t0 > budget.maxMs) { stoppedBecause = "time"; break; }
    const next = pick(); if (!next) break;
    const { node, rec } = next;
    if (!(await reach(node.id))) {
      for (const r of node.elements) if (r.status === "untried") { r.status = "skipped"; r.reason = "this state could not be reached again"; }
      say(`state ${node.id} could not be reached again; its remaining elements are skipped`);
      continue;
    }
    const loc = await locate(page, rec.id);
    if (!loc) { rec.status = "skipped"; rec.reason = "no longer on the page"; continue; }

    step++; resetEv();
    const ts = Date.now(), urlBefore = page.url();
    const checks = checksFor(checkPlaybooks, rec);
    const countersBefore = checks.some((c) => c.check.expect.some((e) => "counter_increases" in e)) ? await counters() : [];
    let action: Edge["action"] = "click", ok = false, how: string | undefined, error: string | undefined, fills: Edge["fills"];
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
      if (isSubmit(rec)) { fills = await fillFor(node, rec); if (fills.length) say(`step ${step}: filled ${fills.length} field(s) for "${rec.name.slice(0, 40)}"`); }
      const c = await clickResilient(loc, 6000); ok = c.ok; how = c.how;
      if (!ok) error = "the click did not go through";
    }
    await settle();
    rec.status = "acted"; if (error) rec.reason = error;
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
    if (checks.length && onSite(page.url())) {
      const ctx = { urlBefore, urlAfter: page.url(), textAfter: await pageText(), intentsAfter: (states.get(to)?.elements ?? []).map((e) => e.intent ?? "").filter(Boolean), countersBefore, countersAfter: checks.some((c) => c.check.expect.some((e) => "counter_increases" in e)) ? await counters() : [] };
      for (const c of checks) assertions.push(...evaluate(c.playbook, c.check, ctx));
    }
    const failed = assertions.filter((a) => !a.pass);
    if (failed.length) {
      const shot = await shoot(step);
      for (const a of failed) findings.push({ kind: "fail", playbook: a.playbook, check: a.id, description: a.description, step, state: node.id, element: rec.id, elementName: rec.name, expected: a.expected, actual: a.actual, url: page.url(), screenshot: shot });
      say(`step ${step}: ${failed.length} check(s) failed: ${failed.map((a) => `${a.playbook}/${a.id}`).join(", ")}`);
    }
    edges.push({ step, from: node.id, to, element: rec.id, elementName: rec.name, role: rec.role, action, intent: rec.intent, status: ok ? "ok" : "failed", error, outcome, ...(fills?.length ? { fills } : {}), assertions });
    say(`step ${step}: ${action} "${rec.name.slice(0, 40)}" (${rec.id}${rec.intent ? `, ${rec.intent}` : ""}) in ${node.id} -> ${to}${isNew ? " (new)" : to === node.id ? " (same state)" : ""}${error ? ` [${error}]` : ""}`);
  }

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
    playbooks: { names, source, ...(suggestion && !chosen ? { reason: suggestion.reason } : {}), checksFrom: checkPlaybooks.map((p) => p.name) }, capabilities: caps, findings, ...(data ? { data: { seed: data.seed, locale: data.locale } } : {}) };
}
