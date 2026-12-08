import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { PageInventory, SiteMap, TestCase, CaseType } from "./survey.ts";
import type { JourneyResult } from "./journey.ts";

/**
 * Test planning (WICE sections 10–12, 18): every case's oracle (the rule that decides pass or fail, objective or
 * subjective), its risk priority, the decision taken about it (EXECUTE / SKIP / DEFER / REINSPECT / BLOCK / ESCALATE,
 * each with a reason), the readable test plan (Arrange → Act → Assert, grouped by feature), and the intake of a test
 * plan the user already has (CSV, JSON, YAML, Markdown or plain text).
 *
 * All of this is code. The model may help map free-text plan items to pages (batched, reviewed), never the oracle.
 */
export type OracleKind = "objective" | "subjective";
export interface Oracle { kind: OracleKind; rule: string }
export type DecisionOutcome = "EXECUTE" | "SKIP" | "DEFER" | "REINSPECT" | "BLOCK" | "ESCALATE";
export interface Decision { outcome: DecisionOutcome; reason: string; evidence?: string }

/** The oracle of each case type: what decides pass or fail, and whether that is a measured fact or a judgment. */
export function oracleFor(t: CaseType): Oracle {
  switch (t) {
    case "page_opens": return { kind: "objective", rule: "the page answers below HTTP 400, is not sent to sign-in, and logs no console errors" };
    case "link_works": return { kind: "objective", rule: "the link's page answers below HTTP 400 and is not a 'not found' page" };
    case "social_link": return { kind: "objective", rule: "the link points to a profile (a path other than the network's home page) and answers below HTTP 500" };
    case "contact_link": return { kind: "objective", rule: "tel: with a dialable number, mailto: with a valid address" };
    case "card_opens": return { kind: "objective", rule: "clicking the card changes the address to a page that is not 'not found'" };
    case "form_validation": return { kind: "objective", rule: "the browser marks a required field invalid, or the form shows a message and stays; no success message" };
    case "email_validation": return { kind: "objective", rule: "the email field is marked invalid or a message refuses it; no success message" };
    case "profile_shows_account": return { kind: "objective", rule: "the sign-up's name and email appear on the profile" };
    case "profile_saves": return { kind: "objective", rule: "each value typed is still in its field after saving and reloading" };
    case "a11y": return { kind: "objective", rule: "axe-core finds no violation of this WCAG rule on the page" };
    case "goal": return { kind: "subjective", rule: "the goal's expected result, judged by the Browser Use agent (needs a person to confirm)" };
  }
}

/** Feature (product area) of a page, for grouping the readable plan. */
export function featureOf(p: Pick<PageInventory, "kind" | "path"> | undefined, t?: CaseType): string {
  if (t === "a11y") return "Accessibility";
  if (t === "social_link" || t === "contact_link") return "Contact and social links";
  switch (p?.kind) {
    case "home": return "Home";
    case "listing": case "item": return "Catalogue";
    case "profile": return "Account and profile";
    case "cart": case "checkout": return "Cart and checkout";
    case "orders": return "Orders";
    case "contact": return "Help and contact";
    default: return p ? `Pages: ${p.path.split("/").filter(Boolean)[0] ?? "home"}` : "Other";
  }
}

/**
 * Risk priority, 0–100 (WICE section 12): sign-in and the account first, then core flows, forms, payments, important
 * navigation, primary interactions, secondary ones, then visual checks. Plan cases keep at least their given priority.
 */
export function priorityOf(c: Pick<TestCase, "type" | "page" | "source" | "givenPriority" | "impact">, p?: Pick<PageInventory, "kind" | "path">, history = 0): number {
  const base: Record<CaseType, number> = {
    profile_shows_account: 90, profile_saves: 88, page_opens: 60, form_validation: 72, email_validation: 70, card_opens: 52,
    link_works: 45, social_link: 30, contact_link: 30, a11y: 40, goal: 75,
  };
  let s = base[c.type];
  if (c.type === "page_opens" && (p?.kind === "home" || /login|sign-?in|sign-?up|register/i.test(c.page))) s = 85;
  if (p?.kind === "checkout" || p?.kind === "cart") s += 8;
  if (c.type === "a11y") s = { critical: 68, serious: 58, moderate: 38, minor: 22 }[c.impact ?? "minor"];
  if (history) s += Math.min(15, history * 5); // pages with earlier defects come earlier
  if (c.source === "plan") s = Math.max(s + 15, c.givenPriority ?? 0);
  return Math.max(0, Math.min(100, s));
}

/**
 * The decision about one case, before it runs. SKIP: the page is unchanged since a run in which this case passed, and
 * the case is not critical. REINSPECT: the page changed since the last run. BLOCK: it would do something unsafe.
 * ESCALATE: nothing can run it (a free-text plan item with no Browser Use lane). Otherwise EXECUTE.
 * DEFER is set later, when the run's time or task budget ends before the case starts.
 */
export function decide(c: TestCase, o: { unchanged?: { since: string; passed: boolean }; changed?: boolean; laneAvailable?: boolean }): Decision {
  if (/pay|place ?order|delete|log ?out/i.test(c.steps.join(" ")) && c.type !== "goal") return { outcome: "BLOCK", reason: "a step would pay, order, delete or log out" };
  if (c.type === "goal" && !o.laneAvailable) return { outcome: "ESCALATE", reason: "a free-text plan item: needs the Browser Use lane (not available) or a person" };
  if (o.unchanged?.passed && (c.priority ?? 0) < 70 && c.source !== "plan") return { outcome: "SKIP", reason: `the page is unchanged since ${o.unchanged.since.slice(0, 10)} and this case passed then`, evidence: "previous run" };
  if (o.changed) return { outcome: "REINSPECT", reason: "the page changed since the last run: inspected again and its cases run" };
  return { outcome: "EXECUTE", reason: c.source === "plan" ? "from the supplied test plan" : `priority ${c.priority ?? "?"}` };
}

// ---------------- the readable test plan ----------------

/** Arrange → Act → Assert in plain English, grouped by feature, with each case's priority, oracle and result. */
export function readablePlan(cases: TestCase[], results: JourneyResult[], o: { site: string; signedInAs?: string; source: string }): string {
  const res = new Map(results.map((r) => [r.name.split(" ")[0], r]));
  const by = new Map<string, TestCase[]>();
  for (const c of [...cases].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))) by.set(c.feature ?? "Other", [...(by.get(c.feature ?? "Other") ?? []), c]);
  const count = (r: string) => results.filter((x) => x.result === r).length;
  const out = [`# Test plan: ${o.site}`, "",
    `${cases.length} test case(s), ${o.source}. Results so far: ${count("pass")} pass, ${count("fail")} fail, ${count("skipped")} skipped or not run.`,
    "Each case: **Arrange** (where it starts), **Act** (what is done), **Assert** (the rule that decides pass or fail, and whether that rule is a measured fact or a judgment).", ""];
  for (const [feature, list] of [...by.entries()].sort((a, b) => Math.max(...b[1].map((c) => c.priority ?? 0)) - Math.max(...a[1].map((c) => c.priority ?? 0)))) {
    out.push(`## ${feature} (${list.length})`, "");
    for (const c of list) {
      const r = res.get(c.id), d = c.decision;
      out.push(`### ${c.id} · ${c.title}`,
        `- **Priority:** ${c.priority ?? "?"}${c.source && c.source !== "generated" ? ` · **from:** ${c.source === "plan" ? "the supplied test plan" : "suggested (not in your plan)"}` : ""}${c.pageId ? ` · **page:** ${c.pageId}` : ""}`,
        `- **Arrange:** ${o.signedInAs && c.type !== "contact_link" && c.type !== "social_link" ? `signed in as the run's test account; ` : ""}open ${c.page}`,
        `- **Act:** ${c.steps.join(", then ")}`,
        `- **Assert:** ${c.expected}${c.oracle ? ` — *${c.oracle.kind}*: ${c.oracle.rule}` : ""}`,
        `- **Decision:** ${d ? `${d.outcome} (${d.reason})` : "EXECUTE"}`,
        `- **Result:** ${r ? `**${r.result}**${r.details.length ? ` — ${r.details.join("; ").slice(0, 240)}` : ""}` : d && ["SKIP", "BLOCK", "ESCALATE", "DEFER"].includes(d.outcome) ? d.outcome.toLowerCase() : "not run"}`, "");
    }
  }
  return out.join("\n");
}

// ---------------- intake: a test plan the user already has ----------------

export interface PlanItem { title: string; page?: string; steps?: string[]; expected?: string; priority?: number; type?: CaseType; target?: TestCase["target"] }

const splitCsvLine = (line: string) => { const out: string[] = []; let cur = "", q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; } else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out.map((x) => x.trim()); };
const asItem = (o: Record<string, unknown>): PlanItem | undefined => {
  const title = String(o.title ?? o.name ?? o.case ?? o.test ?? o.summary ?? "").trim(); if (!title) return undefined;
  const steps = Array.isArray(o.steps) ? o.steps.map(String) : typeof o.steps === "string" ? String(o.steps).split(/\s*(?:→|->|;|\n)\s*/).filter(Boolean) : undefined;
  const pr = o.priority === undefined ? undefined : Number(String(o.priority).replace(/^p/i, ""));
  const type = typeof o.type === "string" && /^(page_opens|link_works|social_link|contact_link|card_opens|form_validation|email_validation|profile_shows_account|profile_saves|a11y|goal)$/.test(o.type) ? (o.type as CaseType) : undefined;
  return { title, page: (o.page ?? o.url ?? o.path) ? String(o.page ?? o.url ?? o.path) : undefined, steps, expected: o.expected === undefined ? undefined : String(o.expected), priority: Number.isFinite(pr) ? pr : undefined, type, target: o.target as TestCase["target"] };
};

/** Reads a test plan file: CSV (a header row), JSON or YAML (a list), Markdown or text (one case per list item). */
export function parsePlan(file: string): PlanItem[] {
  const text = fs.readFileSync(file, "utf8"), ext = path.extname(file).toLowerCase();
  if (ext === ".json" || ext === ".yaml" || ext === ".yml") {
    const data = ext === ".json" ? JSON.parse(text) : parseYaml(text);
    const list = Array.isArray(data) ? data : Array.isArray(data?.cases) ? data.cases : Array.isArray(data?.tests) ? data.tests : [];
    return list.map((x: unknown) => (x && typeof x === "object" ? asItem(x as Record<string, unknown>) : typeof x === "string" ? { title: x } : undefined)).filter((x: PlanItem | undefined): x is PlanItem => !!x);
  }
  if (ext === ".csv") {
    const lines = text.split(/\r?\n/).filter((l) => l.trim()); if (!lines.length) return [];
    const head = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
    return lines.slice(1).map((l) => { const v = splitCsvLine(l); return asItem(Object.fromEntries(head.map((h, i) => [h, v[i] ?? ""]))); }).filter((x): x is PlanItem => !!x);
  }
  // Markdown or plain text: list items or numbered lines are cases; a "/path" in the line names its page.
  return text.split(/\r?\n/).map((l) => /^\s*(?:[-*+]|\d+[.)]|TC[-_ ]?\d+[:.)-]?)\s+(.+)$/i.exec(l)?.[1]?.trim()).filter((t): t is string => !!t && t.length > 3)
    .map((t) => ({ title: t.replace(/\s*\(?(\/[\w\-/.:]*)\)?/, (m) => m).trim(), page: /(?:^|\s|\()(\/[\w\-/.]*)/.exec(t)?.[1] }));
}

/**
 * Maps plan items to the site map: by the page they name, else by the words they share with a page's title and
 * headings. Items with a known case type run as that type; the rest become Browser Use goals on their page. Items
 * that match no page are returned as blocked, with the reason (never dropped).
 */
export function mapPlan(items: PlanItem[], m: SiteMap, startId: number): { cases: TestCase[]; blocked: { item: PlanItem; reason: string }[] } {
  const cases: TestCase[] = [], blocked: { item: PlanItem; reason: string }[] = [];
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));
  let n = startId;
  for (const it of items) {
    let page = it.page ? m.pages.find((p) => p.path === (it.page!.startsWith("http") ? new URL(it.page!).pathname : it.page)) : undefined;
    // A page the item names but the site does not have: blocked (never matched to some other page by its words).
    if (!page && it.page) { blocked.push({ item: it, reason: `the page ${it.page} was not found on the site` }); continue; }
    if (!page) {
      const w = words(`${it.title} ${(it.steps ?? []).join(" ")}`);
      let best: { p: PageInventory; score: number } | undefined;
      for (const p of m.pages) { const pw = words(`${p.path.replace(/[/-]/g, " ")} ${p.title} ${p.headings.join(" ")}`); const score = [...w].filter((x) => pw.has(x)).length; if (score > (best?.score ?? 0)) best = { p, score }; }
      if (best && best.score >= 1) page = best.p;
    }
    if (!page && it.page) { blocked.push({ item: it, reason: `the page ${it.page} was not found on the site` }); continue; }
    if (!page) { blocked.push({ item: it, reason: "no page of the site matches this case" }); continue; }
    const type: CaseType = it.type ?? "goal";
    cases.push({ id: `TC-${String(++n).padStart(3, "0")}`, page: page.path, pageId: page.pageId, type, title: it.title, steps: it.steps?.length ? it.steps : [it.title], expected: it.expected ?? "the case's goal is reached without errors",
      target: it.target, source: "plan", givenPriority: it.priority });
  }
  return { cases, blocked };
}
