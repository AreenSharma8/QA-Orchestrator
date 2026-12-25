import type { AssertionResult, CapabilityResult } from "./playbook.ts";
import type { JourneyResult } from "./journey.ts";

/**
 * The state graph of an exploration: nodes are page states (by fingerprint), edges are actions taken on elements.
 * Plain data, so it can be written as graph.json, rendered as Mermaid, and stored in the knowledge store later.
 */

/** What happened to one element of a state. */
export type ElementStatus =
  | "untried"        // not acted on yet
  | "acted"          // acted on here
  | "covered"        // the same control (site-wide navigation, same link) was acted on in another state
  | "blocked"        // a guardrail refused it (logout, irreversible, leaves the site, payment field)
  | "needs_data"     // a text field that was not filled (filling turned off for the run)
  | "skipped";       // could not be tried: budget, depth, the state could not be reached again, element gone

export interface ElementRecord {
  id: string; role: string; name: string; href?: string; landmark?: string; region?: string; revealedBy?: string;
  tag?: string; type?: string; form?: string;
  /** A field that takes typed text (filled with generated data, step 4). */
  field?: boolean;
  /** Places an order (step 6): acted on only when the run allows orders, with a test-mode payment or Cash on Delivery. */
  order?: boolean;
  status: ElementStatus; reason?: string;
  /** Step 3: what using it does, from the fixed vocabulary (classify.ts), with confidence and where the label came from. */
  intent?: string; confidence?: number; intentSource?: "rule" | "model" | "none" | "verified" | "human"; intentReason?: string;
  /** The key used to decide whether this control was already tried somewhere (site-wide controls share one). */
  key: string;
  /** Its edge in the session's coverage graph (core/coverage-graph.ts): links by destination route, header/footer by name. */
  ckey?: string; global?: boolean;
  /** How often it was used here, the state it led to, and whether the last use failed (the action or a check after it). */
  visits?: number; leadsTo?: string; result?: "ok" | "failed";
}

export interface StateNode {
  id: string;                    // fingerprint id
  url: string;                   // the URL it was seen at (actual, not normalised)
  normUrl: string;
  title: string;
  depth: number;                 // actions from the start state
  /** How the state was first reached: from which state, by acting on which element. Absent for the start state. */
  parent?: { state: string; element: string };
  elements: ElementRecord[];
  firstSeenStep: number;
  visits: number;
  /** The fingerprint of what shows without scrolling: reopening the page is recognised from it, without scrolling again. */
  eager?: string;
  /** Audits done for this state, once each (axe-core, Lighthouse, responsive): what ran, or "page" when its page was audited. */
  audits?: Partial<Record<"axe" | "lighthouse" | "responsive", string>>;
}

export interface Outcome {
  urlBefore: string; urlAfter: string;
  navigated: boolean;            // the document URL changed
  newState: boolean;             // the resulting state had not been seen before
  sameState: boolean;            // nothing structural changed
  newTab?: string;               // a new tab/window opened at this URL (closed again)
  dialog?: string;               // an alert/confirm/prompt appeared (dismissed)
  download?: string;             // a download started (cancelled)
  httpErrors: { url: string; status: number; type?: string }[];
  consoleErrors: string[];
  how?: string;                  // which click fallback worked
  ms: number;
}

export interface Edge {
  step: number;
  from: string; to: string;
  element: string; elementName: string; role: string;
  action: "click" | "select" | "fill" | "order";
  /** How an order was paid (step 6): Cash on Delivery, or a gateway in test mode with its published test card. */
  payment?: "cod" | "stripe-test" | "razorpay-test";
  intent?: string;               // from classification (step 3)
  /** Fields filled for this action (a submit fills its form first). Passwords are not written out: the run's seed recreates them. */
  fills?: { element: string; name: string; kind: string; value: string }[];
  /** Checks run after the action (step 4): the core ones and the playbooks'. */
  assertions?: AssertionResult[];
  status: "ok" | "failed";
  error?: string;
  outcome?: Outcome;
}

export interface Budget { maxSteps: number; maxDepth: number; maxMs: number }

export interface ExploreGraph {
  start: string; startUrl: string;
  states: StateNode[];
  edges: Edge[];
  stoppedBecause: "done" | "steps" | "time" | "stopped" | "running";
  budget: Budget;
  steps: number; ms: number;
  log: string[];
  /** How elements were labelled (step 3): by rule, by the model, or not at all. */
  labels?: { rule: number; model: number; unknown: number; calls: number; failedCalls: number; modelConfigured: boolean;
    /** Step 5: labels reused from the knowledge store (verified by an earlier run, or set by a person), and stored ones not reused because they were too old or for another state. */
    verified?: number; human?: number; stale?: number };
  /** Step 4: which playbooks applied and why, what they expected, and what failed or was absent. */
  playbooks?: { names: string[]; source: "set" | "model" | "detected" | "none"; reason?: string; checksFrom: string[] };
  capabilities?: CapabilityResult[];
  findings?: Finding[];
  /** The seed and locale of the generated form data: the same seed fills the same values again. */
  data?: { seed: number; locale: string };
  /** Step 6: model calls and their cost (QA_LLM_PRICE_IN / QA_LLM_PRICE_OUT, USD per million tokens; free tiers cost 0). */
  ai?: { calls: number; failed: number; tokensIn: number; tokensOut: number; usd: number; budgetUsd?: number; budgetSpent?: boolean };
  /** Step 6: the run logged out once at the end (the step), or why it did not. */
  logout?: { step?: number; note: string };
  /** The site profile used (playbooks/sites/<host>.yaml), its login-gate checks and its journey, step by step. */
  site?: { file: string; loginGate: JourneyResult[]; journey: JourneyResult[] };
  /** The walk-through (survey.ts): the sign-up watched in the network and console, the site map, the test cases and their results. */
  survey?: { siteMap?: import("./survey.ts").SiteMap; signUp: JourneyResult[]; cases: import("./survey.ts").TestCase[]; caseSource: string; results: JourneyResult[];
    /** WICE: supplied plan items that matched no page; what to remember for the next run; the manager's final stats. */
    blocked?: { item: import("./plan.ts").PlanItem; reason: string }[];
    pagesToSave?: import("./survey.ts").WalkResult["pagesToSave"];
    agents?: import("./manager.ts").ManagerStats & { laneCount: number; ms: number } };
  /** WICE: how the findings were verified (counts per label) and how long it took. */
  verification?: { confirmed: number; suspected: number; not_reproduced: number; unverified: number; ms: number };
  /** WICE: regression test files written for confirmed bugs. */
  regression?: import("./regress.ts").RegressionResult[];
  /** Lighthouse audits (page speed, SEO, best practices) of a few key pages. */
  perf?: import("./perf.ts").PerfPage[];
  /** With lighthouse.defer: the pages to audit and the signed-in state to audit them with (the caller runs Lighthouse later). */
  perfPlan?: { urls: string[]; storageState?: unknown };
  /** Signing in before exploring: how (a new account made by the run, or a test account), as whom, and whether it worked. */
  signIn?: { mode: "signup" | "account"; email: string; ok: boolean; note: string; steps: string[] };
  /** The session's State & Navigation Coverage Graph (core/coverage-graph.ts): states, controls, who tested what. */
  coverageGraph?: ReturnType<import("@qa/core/coverage-graph.ts").SiteCoverageGraph["toJSON"]>;
  /** Step 6: when this run replayed an earlier one, step by step what matched. */
  replay?: { of: string; steps: { recorded: number; step?: number; result: "same" | "other-state" | "other-checks" | "diverged"; note?: string }[] };
}

/** A problem the run found: a check that failed after an action, or a capability the playbook expects that is absent. */
export interface Finding {
  kind: "fail" | "absent";
  playbook: string;              // "core" for the built-in checks
  check: string;                 // check id, or capability id for "absent"
  description?: string;
  step?: number; state?: string; element?: string; elementName?: string;
  expected?: string; actual?: string;
  url?: string; screenshot?: string;
  statesSearched?: number;
  /** WICE: the kind of rule that produced it, how to re-run it in a fresh browser, and the result of that verification. */
  oracle?: import("./plan.ts").OracleKind;
  recheck?: import("./verify.ts").Recheck;
  /** Why it cannot be re-run, when it cannot. */
  verifyNote?: string;
  verification?: import("./verify.ts").Verification;
  /** The regression test file written for it (confirmed bugs only), or why there is none. */
  regression?: { file?: string; note: string };
}

export interface Coverage { controls: number; acted: number; blocked: number; needsData: number; skipped: number; untried: number; percent: number }

/**
 * Coverage over distinct controls (a site-wide link counts once, however many states show it): acted divided by the
 * controls that could be acted on (all of them minus those a guardrail blocked). Text fields waiting for form data
 * count as not acted.
 */
export function coverage(g: Pick<ExploreGraph, "states">): Coverage {
  const best = new Map<string, ElementStatus>();
  const rank: Record<ElementStatus, number> = { acted: 5, covered: 5, blocked: 4, needs_data: 3, skipped: 2, untried: 1 };
  for (const s of g.states) for (const e of s.elements) { const b = best.get(e.key); if (!b || rank[e.status] > rank[b]) best.set(e.key, e.status); }
  const v = [...best.values()], n = (st: ElementStatus[]) => v.filter((x) => st.includes(x)).length;
  const acted = n(["acted", "covered"]), blocked = n(["blocked"]);
  return { controls: v.length, acted, blocked, needsData: n(["needs_data"]), skipped: n(["skipped"]), untried: n(["untried"]), percent: v.length - blocked ? Math.round((acted / (v.length - blocked)) * 1000) / 10 : 100 };
}

/** A state's label: its path and title; a state of the same page as the one it came from is named by what opened it. */
const label = (s: StateNode, g?: Pick<ExploreGraph, "states">) => {
  let p = s.url; try { const u = new URL(s.url); p = `${u.pathname}${u.search}`; } catch { /* keep */ }
  const parent = s.parent && g?.states.find((x) => x.id === s.parent!.state);
  if (parent && parent.normUrl === s.normUrl) { const el = parent.elements.find((e) => e.id === s.parent!.element); return `${p} after "${(el?.name ?? s.parent!.element).slice(0, 30)}"`; }
  return `${p}${s.title ? ` · ${s.title}` : ""}`.slice(0, 60);
};
const esc = (t: string) => t.replace(/["`<>{}|[\]]/g, " ").replace(/\s+/g, " ").trim();
/** Mermaid label text: quotes as entities, characters that break the syntax removed. */
const mm = (t: string) => t.replace(/"/g, "#quot;").replace(/[`<>{}|[\]]/g, " ").replace(/\s+/g, " ").trim();

/** A Mermaid flowchart: one node per state (green: everything tried, amber: some, grey: none), one arrow per distinct transition. */
export function toMermaid(g: ExploreGraph): string {
  const ids = new Map(g.states.map((s, i) => [s.id, `S${i}`]));
  const lines = ["flowchart LR"];
  for (const s of g.states) {
    const open = s.elements.filter((e) => e.status === "untried" || e.status === "skipped").length, done = s.elements.filter((e) => e.status === "acted" || e.status === "covered").length;
    const cls = open === 0 ? "full" : done > 0 ? "partial" : "none";
    lines.push(`  ${ids.get(s.id)}["${mm(label(s, g))}"]:::${cls}`);
  }
  const seen = new Set<string>();
  for (const e of g.edges) {
    if (e.status !== "ok" || e.from === e.to) continue;
    const k = `${e.from}>${e.to}>${e.elementName}`; if (seen.has(k)) continue; seen.add(k);
    lines.push(`  ${ids.get(e.from)} -->|"${mm(e.elementName || e.role).slice(0, 30) || "?"}"| ${ids.get(e.to)}`);
  }
  lines.push("  classDef full fill:#d9f2e3,stroke:#2f8f5b", "  classDef partial fill:#fff1cc,stroke:#b7860b", "  classDef none fill:#eeeeee,stroke:#888888");
  return lines.join("\n");
}

/** Findings and capabilities as Markdown: failed checks first, then absent capabilities, then what was present. */
function findingsMd(g: ExploreGraph): string[] {
  const out: string[] = [], f = g.findings ?? [];
  if (!g.findings && !g.capabilities) return out;
  const fails = f.filter((x) => x.kind === "fail"), absent = f.filter((x) => x.kind === "absent");
  out.push(`## Findings: ${fails.length} failed check(s), ${absent.length} absent capabilit${absent.length === 1 ? "y" : "ies"}`, "");
  if (fails.length) {
    out.push("| Step | Check | Element | Expected | Actual | Evidence |", "|---|---|---|---|---|---|");
    for (const x of fails) out.push(`| ${x.step} | ${x.playbook}/${x.check} | ${esc(x.elementName ?? "").slice(0, 40)} \`${x.element}\` | ${esc(x.expected ?? "")} | ${esc(x.actual ?? "").slice(0, 160)} | ${x.screenshot ? `[screenshot](${x.screenshot.split(/[\\/]/).pop()})` : "—"} |`);
    out.push("");
  }
  if (absent.length) { out.push("Absent:", ""); for (const x of absent) out.push(`- **${x.playbook}/${x.check}**: ${esc(x.description ?? "")}; ${esc(x.actual ?? "")}`); out.push(""); }
  const present = (g.capabilities ?? []).filter((c) => c.status === "present");
  if (present.length) { out.push("Present:", ""); for (const c of present) out.push(`- ${c.playbook}/${c.id}: ${c.found.map((x) => `"${esc(x.name).slice(0, 30)}"`).join(", ")}`); out.push(""); }
  return out;
}

/** A readable summary (Markdown) with the Mermaid graph, coverage and what was not tried and why. */
export function toMarkdown(g: ExploreGraph): string {
  const c = coverage(g);
  const out = [
    `# Exploration of ${g.startUrl}`, "",
    `${g.states.length} state(s), ${g.edges.length} action(s) in ${Math.round(g.ms / 1000)} s; stopped: ${g.stoppedBecause}.`, "",
    `**Coverage:** ${c.percent}% (${c.acted} of ${c.controls - c.blocked} controls acted on; ${c.blocked} blocked by guardrails, ${c.needsData} waiting for form data, ${c.skipped} skipped, ${c.untried} not reached).`, "",
    ...(g.labels ? [`**Labels:** ${g.labels.human ? `${g.labels.human} set by a person, ` : ""}${g.labels.verified ? `${g.labels.verified} verified on earlier runs, ` : ""}${g.labels.rule} by rule, ${g.labels.model} by the model, ${g.labels.unknown} unknown${g.labels.modelConfigured ? ` (${g.labels.calls} model call(s), ${g.labels.failedCalls} failed)` : " (no model configured)"}.`, ""] : []),
    ...(g.playbooks ? [`**Playbooks:** ${g.playbooks.names.join(", ") || "none"} (${{ set: "chosen for this run", model: "suggested by the model", detected: "detected from what was found", none: "none matched" }[g.playbooks.source]}${g.playbooks.reason ? `: ${esc(g.playbooks.reason)}` : ""}).${g.data ? ` Form data: seed ${g.data.seed}, locale ${g.data.locale}.` : ""}`, ""] : []),
    ...(g.coverageGraph ? [(() => { const c = g.coverageGraph.stats; return `**UI coverage (State & Navigation graph):** ${c.percent}% of ${c.elementsFound - c.ignored} distinct control(s) tested (${c.elementsTested}; ${c.failed} failed, ${c.unvisited} untested, ${c.ignored} not to be used) across ${c.uniqueStates} UI state(s) on ${c.routes} route(s); ${c.statesComplete} state(s) fully explored; ${c.globalTestedOnce} site-wide control(s) tested once for every page; by engine: ${Object.entries(c.byEngine).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`; })(), ""] : []),
    ...findingsMd(g),
    "```mermaid", toMermaid(g), "```", "", "## States", "",
  ];
  for (const s of g.states) {
    out.push(`### ${label(s, g)} \`${s.id}\``, "", `Depth ${s.depth}${s.parent ? `, reached from \`${s.parent.state}\` via \`${s.parent.element}\`` : " (start)"}.`, "");
    out.push("| Element | Role | Name | Intent | Status |", "|---|---|---|---|---|");
    for (const e of s.elements) out.push(`| \`${e.id}\` | ${e.role} | ${esc(e.name).slice(0, 50) || "—"} | ${e.intent ? `${e.intent}${e.intentSource && e.intentSource !== "none" ? ` (${e.intentSource}${e.intentSource === "model" ? ` ${Math.round((e.confidence ?? 0) * 100)}%` : ""})` : ""}` : "—"} | ${e.status}${e.reason ? `: ${esc(e.reason)}` : ""} |`);
    out.push("");
  }
  const bad = g.edges.filter((e) => e.status === "failed" || e.outcome?.httpErrors.length || e.outcome?.consoleErrors.length);
  if (bad.length) {
    out.push("## Problems seen while acting", "");
    for (const e of bad) out.push(`- step ${e.step}, \`${e.element}\` "${esc(e.elementName)}": ${e.error ?? ""}${e.outcome?.httpErrors.map((h) => ` HTTP ${h.status} ${h.url}`).join(";") ?? ""}${e.outcome?.consoleErrors.map((m) => ` console: ${esc(m).slice(0, 120)}`).join(";") ?? ""}`);
    out.push("");
  }
  return out.join("\n");
}
