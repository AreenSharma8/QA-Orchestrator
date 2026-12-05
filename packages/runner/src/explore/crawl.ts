import type { Page } from "playwright";
import { decide } from "@qa/core/policy.ts";
import { gotoResilient, clickResilient } from "../resilient.ts";
import { observePage } from "./observe.ts";
import { enumerate, locate, type Enumeration, type Interactable } from "./enumerate.ts";
import { fingerprint, normUrl, type Fingerprint } from "./fingerprint.ts";
import type { Budget, Edge, ElementRecord, ExploreGraph, Outcome, StateNode } from "./graph.ts";
import { BLOCKED_INTENTS, Classifier } from "./classify.ts";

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
}

const TEXT_ROLES = new Set(["textbox", "searchbox", "spinbutton", "slider"]);
const CHROME = new Set(["header", "nav", "footer"]);

/** The control's identity for "tried once": site-wide (links, header/nav/footer controls) or per page pattern. */
const keyOf = (e: Interactable, url: string) => (e.href || (e.region && CHROME.has(e.region)) ? e.id : `${normUrl(url)}|${e.id}`);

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
  page.on("response", (r) => { if (r.status() >= 400 && onSite(r.url())) ev.http.push({ url: r.url(), status: r.status() }); });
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

  const statusFor = (e: Interactable, depth: number): Pick<ElementRecord, "status" | "reason"> => {
    if (e.disabled) return { status: "skipped", reason: "disabled" };
    if (e.href && /^(mailto|tel|sms):/i.test(e.href)) return { status: "blocked", reason: "opens an app outside the browser" };
    const desc = [e.name, e.attrs.ariaLabel, e.attrs.name, e.attrs.placeholder, e.attrs.id].filter(Boolean).join(" ");
    if (TEXT_ROLES.has(e.role) || (e.role === "combobox" && e.tag !== "select")) {
      const d = decide({ type: "fill", desc }, { onSite, approvals: [] });
      return d.allowed ? { status: "needs_data", reason: "text field: filled with generated data in a later step" } : { status: "blocked", reason: d.reason };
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
      const rec: ElementRecord = { id: x.id, role: x.role, name: x.name, href: x.href, landmark: x.landmark, region: x.region, revealedBy: x.revealedBy?.id, key, ...s };
      if ((rec.status === "untried" || rec.reason?.startsWith("deeper than")) && acted.has(key)) { rec.status = "covered"; rec.reason = `acted on in ${acted.get(key)}`; }
      return rec;
    });
    // Step 3: an intent for every element. A label can only add a block (an icon-only logout), never lift one.
    if (classifier) {
      const labels = await classifier.classify(e.elements, { url: e.url, title: e.title, onSite, signal: o.signal }, (x) => keyOf(x, e.url));
      for (const rec of elements) {
        const l = labels.get(rec.id); if (!l) continue;
        Object.assign(rec, { intent: l.intent, confidence: l.confidence, intentSource: l.source, intentReason: l.reason });
        if (BLOCKED_INTENTS.has(l.intent) && rec.status !== "blocked" && rec.status !== "covered") { rec.status = "blocked"; rec.reason = `classified as ${l.intent} (${l.source}: ${l.reason})`; }
      }
    }
    // Order: controls that usually stay on the page first, links last, so fewer trips back are needed.
    elements.sort((a, b) => Number(!!a.href) - Number(!!b.href));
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
    let action: Edge["action"] = "click", ok = false, how: string | undefined, error: string | undefined;
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
    if (tag === "select") {
      action = "select";
      const r = await loc.evaluate((el) => { const s = el as HTMLSelectElement; return { n: s.options.length, i: s.selectedIndex }; }).catch(() => ({ n: 0, i: 0 }));
      if (r.n > 1) ok = await loc.selectOption({ index: r.i === r.n - 1 ? 0 : r.i + 1 }, { timeout: 5000 }).then(() => true, () => false);
      if (!ok) error = r.n > 1 ? "the option could not be chosen" : "only one option";
    } else {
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
    edges.push({ step, from: node.id, to, element: rec.id, elementName: rec.name, role: rec.role, action, intent: rec.intent, status: ok ? "ok" : "failed", error, outcome });
    say(`step ${step}: ${action} "${rec.name.slice(0, 40)}" (${rec.id}${rec.intent ? `, ${rec.intent}` : ""}) in ${node.id} -> ${to}${isNew ? " (new)" : to === node.id ? " (same state)" : ""}${error ? ` [${error}]` : ""}`);
  }

  // Whatever is still untried when the loop ends was cut off by the budget.
  for (const s of states.values()) for (const r of s.elements) if (r.status === "untried" || (r.status === "skipped" && r.reason?.startsWith("deeper than") && acted.has(r.key))) {
    if (acted.has(r.key)) { r.status = "covered"; r.reason = `acted on in ${acted.get(r.key)}`; } else { r.status = "skipped"; r.reason = `the ${stoppedBecause === "steps" ? "step" : stoppedBecause === "time" ? "time" : "run"} budget ran out`; }
  }
  const labelled = [...states.values()].flatMap((s) => s.elements);
  const labels = classifier ? { rule: labelled.filter((x) => x.intentSource === "rule").length, model: labelled.filter((x) => x.intentSource === "model").length, unknown: labelled.filter((x) => x.intentSource === "none").length,
    calls: classifier.calls.length, failedCalls: classifier.calls.filter((c) => !c.ok).length, modelConfigured: classifier.modelConfigured } : undefined;
  return { start: start.id, startUrl, states: [...states.values()], edges, stoppedBecause, budget, steps: step, ms: Date.now() - t0, log, labels };
}
