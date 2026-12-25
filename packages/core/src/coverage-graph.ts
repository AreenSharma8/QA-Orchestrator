import { pathPattern } from "./catalog/inventory.ts";

/**
 * The State & Navigation Coverage Graph of a test session: every distinct UI state (a page, or the same page with a
 * drawer, modal or tab open) is a node; every control on it is an edge that is UNVISITED, VISITED, FAILED or IGNORED.
 * One graph is shared by every engine of a run (the walk-through, the explorer and the AI agent), so a control tested
 * by one is not tested again by another, a site-wide header or footer control is tested once for the whole site, and
 * the AI is told which controls are already done.
 *
 * Two levels of deduplication:
 * 1. Routes: ids, numbers, uuids and hashes become `:id`, query VALUES are dropped (keys kept) and tracking parameters
 *    (utm_*, gclid, fbclid, ...) are dropped entirely: /product/101?utm_source=x and /product/205 are one route.
 * 2. States: the explorer's fingerprint (route + the page's controls by role and name, numbers masked): opening a
 *    modal changes it, so the modal is a new node and the control that opened it an edge to it.
 *
 * Control keys: a link is `link:<route of its target>` (the same destination is one edge wherever it appears);
 * a control in the header, nav or footer is `nav:<name>` (site-wide); any other is `<route>|<role>|<name>`.
 * Edges that only reach another site or that a guardrail refused are IGNORED and do not count against coverage.
 *
 * Within the explorer its own, finer identities still decide (two "Add to cart" buttons of two products, a link that
 * opens in a new tab): the graph stops an engine from repeating what ANOTHER engine already tested, and counts coverage.
 */
export type EdgeStatus = "UNVISITED" | "VISITED" | "FAILED" | "IGNORED";
export type AuditKind = "axe" | "lighthouse" | "responsive";
export interface CoverageEdge { key: string; label: string; global: boolean; status: EdgeStatus; visits: number; leadsTo?: string; by?: string; reason?: string }
export interface CoverageNode { stateHash: string; route: string; visits: number; edges: Map<string, CoverageEdge>; audits: Partial<Record<AuditKind, string>> }
export interface CoverageStats {
  uniqueStates: number; routes: number; elementsFound: number; elementsTested: number; failed: number; ignored: number; unvisited: number;
  /** Tested ÷ (found − ignored), over distinct controls; 0 when nothing can be tested. */
  percent: number; statesComplete: number; globalTestedOnce: number; byEngine: Record<string, number>;
}

// Only parameters that are unmistakably tracking: a plain `ref` can carry meaning (a referral code, a git ref), so it stays.
const TRACKING = /^(utm_[a-z]+|gclid|gbraid|wbraid|fbclid|msclkid|mc_cid|mc_eid|_ga|_gl|ref_src|igshid|yclid|dclid|twclid|ttclid|li_fat_id|srsltid)$/i;
/** A URL's route: origin + path pattern + the query's non-tracking keys (values dropped); the #fragment ignored. */
export function normalizeRoute(u: string, base?: string): string {
  try {
    const x = new URL(u, base);
    const keys = [...new Set([...x.searchParams.keys()])].filter((k) => !TRACKING.test(k)).sort();
    return `${x.origin}${pathPattern(x.pathname)}${keys.length ? `?${keys.join("&")}` : ""}`;
  } catch { return u; }
}
const routePath = (u: string, base?: string) => normalizeRoute(u, base).replace(/^[a-z]+:\/\/[^/]+/i, "") || "/";
export const maskName = (s: string) => s.toLowerCase().replace(/\d+([.,:/-]\d+)*/g, "#").replace(/\s+/g, " ").trim().slice(0, 60);
const CHROME = new Set(["header", "nav", "footer", "banner", "navigation", "contentinfo"]);

/** The control's key and whether it is site-wide. `pageUrl` is where it was seen; `site` decides what is off-site. */
export function controlKey(x: { role?: string; name: string; href?: string; region?: string }, pageUrl: string, site?: string): { key: string; global: boolean; offSite: boolean } {
  if (x.href && !/^(javascript:|mailto:|tel:|#)/i.test(x.href)) {
    let host = "", off = false;
    try { const h = new URL(x.href, pageUrl); host = h.hostname.replace(/^www\./, ""); const s = (site ?? new URL(pageUrl).hostname).replace(/^www\./, ""); off = host !== s && !host.endsWith(`.${s}`); } catch { /* relative */ }
    return { key: `link:${off ? host : ""}${routePath(x.href, pageUrl)}`, global: true, offSite: off };
  }
  if (x.region && CHROME.has(x.region)) return { key: `nav:${(x.role ?? "control").toLowerCase()}|${maskName(x.name)}`, global: true, offSite: false };
  return { key: `${routePath(pageUrl)}|${(x.role ?? "control").toLowerCase()}|${maskName(x.name)}`, global: false, offSite: false };
}

export class SiteCoverageGraph {
  readonly nodes = new Map<string, CoverageNode>();
  /** The result of each control key across the whole session (the first engine to test it wins; a failure is kept). */
  private tested = new Map<string, { status: "VISITED" | "FAILED"; by: string; leadsTo?: string }>();
  private ignored = new Map<string, string>();

  /** Registers (or revisits) a state with its controls. Controls already tested elsewhere start as VISITED. */
  registerState(stateHash: string, route: string, controls: { key: string; label: string; global: boolean; ignore?: string }[]): CoverageNode {
    let n = this.nodes.get(stateHash);
    if (n) { n.visits++; }
    else { n = { stateHash, route, visits: 1, edges: new Map(), audits: {} }; this.nodes.set(stateHash, n); }
    for (const c of controls) {
      if (n.edges.has(c.key)) continue;
      const t = this.tested.get(c.key);
      if (c.ignore) this.ignored.set(c.key, c.ignore);
      n.edges.set(c.key, { key: c.key, label: c.label, global: c.global, status: t ? t.status : c.ignore ? "IGNORED" : "UNVISITED", visits: t ? 1 : 0, ...(t ? { by: t.by, leadsTo: t.leadsTo } : {}), ...(c.ignore ? { reason: c.ignore } : {}) });
    }
    return n;
  }

  /** Records that a control was used (by an engine: "explorer", "walk-through", "agent"); updates it in every state. */
  markTested(key: string, o: { by: string; failed?: boolean; leadsTo?: string; stateHash?: string; label?: string; global?: boolean }): void {
    const prev = this.tested.get(key);
    const status = o.failed ? "FAILED" : prev?.status === "FAILED" ? "FAILED" : "VISITED";
    this.tested.set(key, { status, by: prev?.by ?? o.by, leadsTo: o.leadsTo ?? prev?.leadsTo });
    if (o.stateHash && this.nodes.has(o.stateHash) && !this.nodes.get(o.stateHash)!.edges.has(key))
      this.nodes.get(o.stateHash)!.edges.set(key, { key, label: o.label ?? key, global: !!o.global, status: "UNVISITED", visits: 0 });
    for (const n of this.nodes.values()) {
      const e = n.edges.get(key); if (!e || e.status === "IGNORED") continue;
      e.status = status; e.by ??= o.by; if (o.leadsTo) e.leadsTo = o.leadsTo;
      if (n.stateHash === o.stateHash || !o.stateHash) e.visits++;
      else if (!e.visits) e.visits = 1;
    }
  }
  markIgnored(key: string, reason: string): void {
    this.ignored.set(key, reason);
    for (const n of this.nodes.values()) { const e = n.edges.get(key); if (e && e.status === "UNVISITED") { e.status = "IGNORED"; e.reason = reason; } }
  }
  /** The status of a control key for the whole session (what the AI is told). */
  statusOf(key: string): EdgeStatus { const t = this.tested.get(key); return t ? t.status : this.ignored.has(key) ? "IGNORED" : "UNVISITED"; }
  testedBy(key: string): string | undefined { return this.tested.get(key)?.by; }

  /** Audits run once per state: true the first time (and records it), false after. */
  claimAudit(stateHash: string, kind: AuditKind, note = new Date().toISOString()): boolean {
    const n = this.nodes.get(stateHash); if (!n || n.audits[kind]) return false;
    n.audits[kind] = note; return true;
  }
  /** Marks an audit done for every state of a route (an engine that audits pages, not states). */
  auditRoute(route: string, kind: AuditKind, note = "done"): void { for (const n of this.nodes.values()) if (n.route === route) n.audits[kind] ??= note; }

  /** The next state with controls left to test (the one with the most first), or undefined when everything is done. */
  nextUnvisited(): CoverageNode | undefined {
    let best: CoverageNode | undefined, most = 0;
    for (const n of this.nodes.values()) { const k = [...n.edges.values()].filter((e) => e.status === "UNVISITED").length; if (k > most) { most = k; best = n; } }
    return best;
  }
  isComplete(stateHash: string): boolean { const n = this.nodes.get(stateHash); return !!n && ![...n.edges.values()].some((e) => e.status === "UNVISITED"); }

  stats(): CoverageStats {
    const all = new Map<string, CoverageEdge>();
    for (const n of this.nodes.values()) for (const e of n.edges.values()) { const a = all.get(e.key); if (!a || rank(e.status) > rank(a.status)) all.set(e.key, e); }
    const v = [...all.values()], n = (s: EdgeStatus) => v.filter((e) => e.status === s).length;
    const tested = n("VISITED") + n("FAILED"), ignored = n("IGNORED"), byEngine: Record<string, number> = {};
    for (const e of v) if (e.status === "VISITED" || e.status === "FAILED") byEngine[e.by ?? "?"] = (byEngine[e.by ?? "?"] ?? 0) + 1;
    return { uniqueStates: this.nodes.size, routes: new Set([...this.nodes.values()].map((x) => x.route)).size, elementsFound: v.length, elementsTested: tested, failed: n("FAILED"), ignored, unvisited: n("UNVISITED"),
      percent: v.length - ignored > 0 ? Math.round((tested / (v.length - ignored)) * 100) : 0, statesComplete: [...this.nodes.keys()].filter((k) => this.isComplete(k)).length,
      globalTestedOnce: v.filter((e) => e.global && (e.status === "VISITED" || e.status === "FAILED")).length, byEngine };
  }

  /** Plain data for graph.json and the report: nodes with their edges, and the stats. */
  toJSON() {
    return { stats: this.stats(), nodes: [...this.nodes.values()].map((n) => ({ stateHash: n.stateHash, route: n.route, visits: n.visits, audits: n.audits, edges: [...n.edges.values()] })) };
  }
}
const rank = (s: EdgeStatus) => ({ UNVISITED: 0, IGNORED: 1, VISITED: 2, FAILED: 3 })[s];

/** The tag the AI sees next to a control, so it does not repeat work: done, failed, refused, or still to test. */
export function promptTag(s: EdgeStatus | undefined, by?: string): string {
  return s === "VISITED" ? ` (ALREADY TESTED${by ? ` by the ${by}` : ""}: use only if the goal needs it)` : s === "FAILED" ? " (TESTED, FAILED: already reported)" : s === "IGNORED" ? " (NOT TO BE USED: refused by a guardrail or off-site)" : s === "UNVISITED" ? " (UNTESTED: priority)" : "";
}
