import type { Catalog, FlowEdge, Inventory, PageInfo } from "./types.ts";
import { pathPattern } from "./inventory.ts";

/**
 * The flow catalog: for every discovered page, the shortest way a user reaches it by clicking from the entry page
 * (links, redirects, the login form, shop buttons), built from the edges discovery recorded. Pages no click path
 * reaches (only typed URLs or seeds) are listed apart: they are often orphaned, or reached only through search.
 */
export interface Journey { state: PageInfo["state"]; page: string; purpose: string; steps: FlowEdge[]; fingerprint?: string; sameAs?: string }
export interface FlowCatalog { entry: string; journeys: Journey[]; unreachable: { state: PageInfo["state"]; page: string; purpose: string }[]; edges: number }

export function flowCatalog(inv: Inventory): FlowCatalog {
  const entry = "/", edges = inv.flows ?? [];
  const journeys: Journey[] = [], unreachable: FlowCatalog["unreachable"] = [];
  const key = (p: string) => pathPattern(p);
  for (const state of ["logged-out", "logged-in"] as const) {
    const pages = inv.pages.filter((p) => p.state === state);
    if (!pages.length) continue;
    // logged-in journeys start with the login form (a logged-out edge into the logged-in landing page)
    const login = state === "logged-in" ? edges.find((e) => e.via === "form" && e.state === "logged-out") : undefined;
    const start = login ? login.to : entry;
    const prev = new Map<string, FlowEdge | null>([[key(start), null]]);
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const e of edges.filter((x) => x.state === state && key(x.from) === key(cur))) if (!prev.has(key(e.to))) { prev.set(key(e.to), e); queue.push(e.to); }
    }
    const pathTo = (p: string): FlowEdge[] => { const out: FlowEdge[] = []; let e = prev.get(key(p)); while (e) { out.unshift(e); e = prev.get(key(e.from)); } return login ? [{ ...login, from: inv.auth.loginPath ?? login.from }, ...out] : out; };
    for (const p of pages) {
      if (prev.has(key(p.path))) journeys.push({ state, page: p.path, purpose: p.purpose, steps: pathTo(p.path), fingerprint: p.fingerprint, sameAs: p.sameAs });
      else if (!p.error) unreachable.push({ state, page: p.path, purpose: p.purpose });
    }
    // shop pages are not crawled pages, but they are steps of the flow
    const shopStep = (x: FlowEdge) => x.via === "button" || x.label === "a product";
    for (const e of edges.filter((x) => x.state === state && shopStep(x) && !pages.some((p) => key(p.path) === key(x.to)) && prev.has(key(x.to))))
      if (!journeys.some((j) => j.state === state && key(j.page) === key(e.to))) journeys.push({ state, page: e.to, purpose: e.via === "button" ? `reached with "${e.label ?? "a button"}"` : "product page", steps: pathTo(e.to) });
  }
  return { entry, journeys, unreachable, edges: edges.length };
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const stepText = (e: FlowEdge) => e.via === "redirect" ? `redirected to <code>${esc(e.to)}</code>` : e.via === "form" ? `submit "${esc(e.label ?? "the form")}" on <code>${esc(e.from)}</code> → <code>${esc(e.to)}</code>` : `click "${esc(e.label || (e.via === "button" ? "a button" : "a link"))}" → <code>${esc(e.to)}</code>`;

/** One page to review a discovery before approving its catalog: budget, the flow catalog, proposed cases and open questions. */
export function reviewHtml(inv: Inventory, cat?: Catalog, diff?: { against: string; text: string }): string {
  const fc = flowCatalog(inv), b = inv.budget;
  const journeyRows = fc.journeys.map((j) => `<tr><td>${esc(j.state)}</td><td><code>${esc(j.page)}</code></td><td>${esc(j.purpose)}</td><td>${j.steps.length ? `<ol>${j.steps.map((e) => `<li>${stepText(e)}</li>`).join("")}</ol>` : "<small>entry page: open it</small>"}</td><td><code>${esc(j.fingerprint ?? "")}</code>${j.sameAs ? `<br/><small>same state as <code>${esc(j.sameAs)}</code>; its links were not explored again</small>` : ""}</td></tr>`).join("");
  const cases = cat ? cat.cases.map((x) => `<tr><td><code>${esc(x.id)}</code> <small>v${x.version}</small></td><td>${esc(x.page)}</td><td>${esc(x.feature)}</td><td><ol>${x.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></td><td>${esc(x.expected)}</td><td>${esc(x.severity)} (${x.weight})</td><td>${x.mode === "credentialed" ? "needs login" : "public"}</td></tr>`).join("") : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Review: ${esc(inv.site)}</title><style>
body{font:14px/1.5 system-ui,sans-serif;max-width:1100px;margin:24px auto;padding:0 16px;color:#1b1f24}h2{border-bottom:1px solid #d0d7de;padding-bottom:4px;margin-top:28px}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #d0d7de;padding:4px 8px;text-align:left;vertical-align:top}ol{margin:0;padding-left:18px}code{font-size:12px}
.warn{background:#fff8c5;border:1px solid #d4a72c;padding:8px 12px;border-radius:6px}pre{background:#f6f8fa;padding:8px;overflow:auto}
</style></head><body>
<h1>Discovery review: ${esc(inv.site)}</h1>
<p>${esc(inv.baseUrl)} · discovered ${esc(inv.discoveredAt.replace("T", " ").slice(0, 19))} UTC · structure hash <code>${esc(inv.structureHash.slice(0, 16))}</code>${inv.credentialSource ? ` · logged in with ${esc(inv.credentialSource)}` : ""}</p>
${b ? `<p>Budget: ${b.used.pages} page(s) (limit ${b.limits.maxPages} per state, depth ${b.limits.maxDepth}), ${b.used.actions} of ${b.limits.maxActions} actions, ${b.used.seconds} of ${b.limits.maxSeconds} s.${b.skippedSameState ? ` ${b.skippedSameState} page(s) had the same state fingerprint as an earlier page, so their links were not explored again.` : ""}</p>${b.exhausted ? `<p class="warn"><b>Exploration stopped early:</b> the ${esc(b.exhausted)} ran out. Pages beyond it are missing from this review.</p>` : ""}` : ""}
<h2>Flow catalog (${fc.journeys.length} page(s), ${fc.edges} step(s) seen)</h2>
<p>How a user reaches each page from <code>${esc(fc.entry)}</code> by clicking: the shortest path discovery saw. Check that every page you expect is here and reached the way users reach it.</p>
<table><tr><th>State</th><th>Page</th><th>Purpose</th><th>How to get there</th><th>State fingerprint</th></tr>${journeyRows}</table>
${fc.unreachable.length ? `<h3>Not reachable by clicking (${fc.unreachable.length})</h3><p>Discovered only from a seed or a typed URL. Orphaned, linked from outside, or reached through search?</p><ul>${fc.unreachable.map((u) => `<li>${esc(u.state)} <code>${esc(u.page)}</code> ${esc(u.purpose)}</li>`).join("")}</ul>` : ""}
${inv.questions.length ? `<h2>Questions for you (${inv.questions.length})</h2><ol>${inv.questions.map((q) => `<li>${esc(q)}</li>`).join("")}</ol><p><small>Answer them in <code>catalog/clarifications.json</code> ({"extraSeeds": ["/page"], "ignorePaths": ["/page"]}) and run discover again.</small></p>` : ""}
${cat ? `<h2>${cat.status === "approved" ? "Approved" : "Proposed"} test cases: catalog v${cat.version} (${cat.cases.length})</h2>${diff ? `<p>Changes against ${esc(diff.against)}:</p><pre>${esc(diff.text)}</pre>` : ""}<table><tr><th>ID</th><th>Page</th><th>Feature</th><th>Steps</th><th>Expected</th><th>Severity (weight)</th><th>Mode</th></tr>${cases}</table>
${cat.status !== "approved" ? `<p><b>Approve</b> once reviewed: <code>qa catalog approve --site &lt;site&gt; --approved-by "&lt;name&gt;"</code>. Until then runs use the previous approved catalog.</p>` : ""}` : `<p class="warn">No catalog yet: run <code>qa catalog generate --site &lt;site&gt;</code> to propose test cases from this discovery.</p>`}
</body></html>`;
}
