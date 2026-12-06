import { coverage, toMermaid, type Edge, type ElementRecord, type ExploreGraph } from "./graph.ts";
import type { AssertionResult } from "./playbook.ts";

/**
 * Explore step 6: the run's report. report.json for tools, report.md for people, decisions.jsonl for replay and audit.
 *
 * Every element of every page gets one status:
 * - pass: acted on, and every check after the action passed (or it was filled for a submit that passed)
 * - fail: acted on, and a check failed (with the evidence: screenshot, URL, the failed checks)
 * - skipped: not acted on here, with the reason: blocked by a guardrail, covered (the same control was acted on in
 *   another state, with that result), budget or depth, needs data, unreachable
 * Capabilities a playbook expects and no reached state offers are "absent".
 */
export type ElementResult = "pass" | "fail" | "skipped";
export interface ReportElement { id: string; name: string; role: string; intent?: string; intentSource?: string; result: ElementResult; why?: string; step?: number; evidence?: { url?: string; screenshot?: string; failed?: Pick<AssertionResult, "playbook" | "id" | "expected" | "actual">[] } }
export interface ReportPage { state: string; url: string; title: string; depth: number; counts: Record<ElementResult, number>; elements: ReportElement[] }
export interface Report {
  run: { startUrl: string; ms: number; stoppedBecause: string; steps: number; playbooks?: ExploreGraph["playbooks"]; data?: ExploreGraph["data"]; logout?: ExploreGraph["logout"]; signIn?: ExploreGraph["signIn"] };
  summary: { pages: number; elements: Record<ElementResult, number>; failedChecks: number; absent: number; coverage: ReturnType<typeof coverage> };
  ai?: ExploreGraph["ai"]; labels?: ExploreGraph["labels"];
  findings: NonNullable<ExploreGraph["findings"]>;
  capabilities: NonNullable<ExploreGraph["capabilities"]>;
  pages: ReportPage[];
  graph: { mermaid: string };
  replay?: ExploreGraph["replay"];
  site?: ExploreGraph["site"];
  survey?: { signUp: import("./journey.ts").JourneyResult[]; caseSource: string; cases: number; results: import("./journey.ts").JourneyResult[]; pages: { path: string; kind: string; sentTo?: string; cards: number; forms: number; links: number }[]; profile?: { path: string; fields: string[]; beyondSignUp: string[] }; checkout?: { path: string; fields: string[]; payments: string[] } };
}

const failedOf = (e: Edge) => (e.assertions ?? []).filter((a) => !a.pass);
const edgeResult = (e: Edge): ElementResult => (e.status === "ok" && !failedOf(e).length ? "pass" : "fail");

export function buildReport(g: ExploreGraph): Report {
  const shots = new Map((g.findings ?? []).filter((f) => f.step && f.screenshot).map((f) => [f.step!, f.screenshot!]));
  const byKey = new Map<string, Edge>(), byElement = new Map<string, Edge>(), filledBy = new Map<string, Edge>();
  for (const e of g.edges) {
    const s = g.states.find((x) => x.id === e.from), r = s?.elements.find((x) => x.id === e.element);
    byElement.set(`${e.from}|${e.element}`, e); if (r && !byKey.has(r.key)) byKey.set(r.key, e);
    for (const f of e.fills ?? []) filledBy.set(`${e.from}|${f.element}`, e);
  }
  const evidence = (e: Edge) => ({ url: e.outcome?.urlAfter, screenshot: shots.get(e.step), ...(failedOf(e).length ? { failed: failedOf(e).map(({ playbook, id, expected, actual }) => ({ playbook, id, expected, actual })) } : {}) });
  const one = (state: string, r: ElementRecord): ReportElement => {
    const base = { id: r.id, name: r.name, role: r.role, intent: r.intent, intentSource: r.intentSource };
    const own = byElement.get(`${state}|${r.id}`);
    if (own) return { ...base, result: edgeResult(own), step: own.step, why: own.error ?? r.reason, evidence: evidence(own) };
    const filled = filledBy.get(`${state}|${r.id}`);
    if (filled) return { ...base, result: edgeResult(filled), step: filled.step, why: `filled for "${filled.elementName}"`, evidence: evidence(filled) };
    if (r.status === "covered") { const e = byKey.get(r.key); return e ? { ...base, result: edgeResult(e), step: e.step, why: `the same control was acted on in ${e.from} (step ${e.step})` } : { ...base, result: "skipped", why: r.reason }; }
    return { ...base, result: "skipped", why: `${r.status === "blocked" ? "blocked: " : r.status === "needs_data" ? "needs data: " : ""}${r.reason ?? r.status}` };
  };
  const pages: ReportPage[] = g.states.map((s) => {
    const elements = s.elements.map((r) => one(s.id, r));
    const counts = { pass: 0, fail: 0, skipped: 0 } as Record<ElementResult, number>; for (const e of elements) counts[e.result]++;
    return { state: s.id, url: s.url, title: s.title, depth: s.depth, counts, elements };
  });
  const all = pages.flatMap((p) => p.elements), total = { pass: 0, fail: 0, skipped: 0 } as Record<ElementResult, number>; for (const e of all) total[e.result]++;
  const findings = g.findings ?? [];
  return {
    run: { startUrl: g.startUrl, ms: g.ms, stoppedBecause: g.stoppedBecause, steps: g.steps, playbooks: g.playbooks, data: g.data, logout: g.logout, signIn: g.signIn },
    summary: { pages: pages.length, elements: total, failedChecks: findings.filter((f) => f.kind === "fail").length, absent: findings.filter((f) => f.kind === "absent").length, coverage: coverage(g) },
    ai: g.ai, labels: g.labels, findings, capabilities: g.capabilities ?? [], pages, graph: { mermaid: toMermaid(g) }, ...(g.replay ? { replay: g.replay } : {}), ...(g.site ? { site: g.site } : {}),
    ...(g.survey ? { survey: { signUp: g.survey.signUp, caseSource: g.survey.caseSource, cases: g.survey.cases.length, results: g.survey.results, pages: (g.survey.siteMap?.pages ?? []).map((p) => ({ path: p.path, kind: p.kind, ...(p.sentTo ? { sentTo: p.sentTo } : {}), cards: p.cardGroups.reduce((n, c) => n + c.count, 0), forms: p.forms.length, links: p.links.length })), ...(g.survey.siteMap?.profile ? { profile: g.survey.siteMap.profile } : {}), ...(g.survey.siteMap?.checkout ? { checkout: g.survey.siteMap.checkout } : {}) } } : {}),
  };
}

const esc = (t: string) => String(t ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const usd = (n: number) => (n === 0 ? "$0" : `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`);

/** The report for people: what failed first, then what is absent, then each page. */
export function reportMarkdown(r: Report): string {
  const c = r.summary.coverage, s = r.summary, out: string[] = [];
  out.push(`# QA exploration report: ${r.run.startUrl}`, "");
  out.push(`**Result:** ${s.failedChecks ? `${s.failedChecks} failed check(s)` : "no failed checks"}, ${s.absent} absent capabilit${s.absent === 1 ? "y" : "ies"}. ${s.elements.pass} element(s) passed, ${s.elements.fail} failed, ${s.elements.skipped} skipped, on ${s.pages} page state(s).`, "");
  out.push(`**Coverage:** ${c.percent}% (${c.acted} of ${c.controls - c.blocked} controls acted on; ${c.blocked} blocked by guardrails).`, "");
  out.push(`**Run:** ${r.run.steps} action(s) in ${Math.round(r.run.ms / 1000)} s; stopped: ${r.run.stoppedBecause}.${r.run.playbooks ? ` Playbooks: ${r.run.playbooks.names.join(", ") || "none"} (${r.run.playbooks.source}).` : ""}${r.run.data ? ` Form data seed ${r.run.data.seed} (${r.run.data.locale}).` : ""}${r.run.signIn ? ` Sign-in: ${r.run.signIn.note}.` : ""}${r.run.logout ? ` Logout: ${r.run.logout.note}.` : ""}`, "");
  if (r.ai) out.push(`**AI:** ${r.ai.calls} model call(s)${r.ai.failed ? ` (${r.ai.failed} failed)` : ""}, ${r.ai.tokensIn} tokens in, ${r.ai.tokensOut} out, cost ${usd(r.ai.usd)}${r.ai.budgetUsd !== undefined ? ` of a ${usd(r.ai.budgetUsd)} budget${r.ai.budgetSpent ? " (spent: the model was not asked after that)" : ""}` : ""}.${r.labels ? ` Labels: ${r.labels.human ?? 0} by people, ${r.labels.verified ?? 0} verified earlier, ${r.labels.rule} by rule, ${r.labels.model} by the model, ${r.labels.unknown} unknown.` : ""}`, "");
  if (r.replay) { const n = (k: string) => r.replay!.steps.filter((x) => x.result === k).length; out.push(`**Replay:** ${r.replay.steps.length} recorded step(s): ${n("same")} the same, ${n("other-checks")} with other check results, ${n("other-state")} led elsewhere, ${n("diverged")} could not be replayed.`, ""); }
  const fails = r.findings.filter((f) => f.kind === "fail");
  out.push("## Failed checks", "");
  if (!fails.length) out.push("None.", "");
  else { out.push("| Step | Check | Element | Expected | Actual | Evidence |", "|---|---|---|---|---|---|"); for (const f of fails) out.push(`| ${f.step} | ${f.playbook}/${f.check} | ${esc(f.elementName ?? "")} | ${esc(f.expected ?? "")} | ${esc(f.actual ?? "").slice(0, 200)} | ${f.screenshot ? `[screenshot](evidence/${f.screenshot.split(/[\\/]/).pop()})` : "—"} ${f.url ? `<${f.url}>` : ""} |`); out.push(""); }
  if (r.survey) {
    const srow = (j: { name: string; result: string; details: string[]; screenshot?: string }) => `| ${esc(j.name)} | **${j.result}** | ${esc(j.details.join("; ")).slice(0, 400)} | ${j.screenshot ? `[screenshot](evidence/${j.screenshot.split(/[\\/]/).pop()})` : "—"} |`;
    if (r.survey.signUp.length) { out.push("## Sign-up, with the network and console watched", "", "| Check | Result | What happened | Evidence |", "|---|---|---|---|"); for (const j of r.survey.signUp) out.push(srow(j)); out.push(""); }
    if (r.survey.pages.length) {
      out.push("## Walk-through (site map)", "", `Every page opened once and scrolled; the full list of what is on each page is in [site-map.md](site-map.md).${r.survey.profile ? ` Profile (${r.survey.profile.path}) asks for: ${r.survey.profile.fields.join(", ")}${r.survey.profile.beyondSignUp.length ? `; beyond the sign-up: ${r.survey.profile.beyondSignUp.join(", ")}` : ""}.` : ""}${r.survey.checkout ? ` Checkout (${r.survey.checkout.path}) asks for: ${r.survey.checkout.fields.join(", ")}; payment options: ${r.survey.checkout.payments.join(", ") || "none seen"}.` : ""}`, "", "| Page | Kind | Cards | Forms | Links |", "|---|---|---|---|---|");
      for (const p of r.survey.pages) out.push(`| ${esc(p.path)}${p.sentTo ? ` → ${esc(p.sentTo)}` : ""} | ${p.kind} | ${p.cards} | ${p.forms} | ${p.links} |`);
      out.push("");
    }
    if (r.survey.cases) { const pass = r.survey.results.filter((x) => x.result === "pass").length, fail = r.survey.results.filter((x) => x.result === "fail").length; out.push(`## Test cases (${r.survey.cases}, ${r.survey.caseSource}): ${pass} pass, ${fail} fail`, "", "Steps and expectations for each case are in [test-cases.md](test-cases.md).", "", "| Test case | Result | Details | Evidence |", "|---|---|---|---|"); for (const j of r.survey.results) out.push(srow(j)); out.push(""); }
  }
  if (r.site) {
    const row = (j: { name: string; result: string; details: string[]; screenshot?: string }) => `| ${esc(j.name)} | **${j.result}** | ${esc(j.details.join("; ")).slice(0, 400)} | ${j.screenshot ? `[screenshot](evidence/${j.screenshot.split(/[\\/]/).pop()})` : "—"} |`;
    if (r.site.loginGate.length) { out.push(`## Login gate (${r.site.file})`, "", "Each page opened while signed out must send the visitor to sign in.", "", "| Page | Result | What happened | Evidence |", "|---|---|---|---|"); for (const j of r.site.loginGate) out.push(row(j)); out.push(""); }
    if (r.site.journey.length) { out.push(`## Journey (${r.site.file})`, "", "| Step | Result | Details | Evidence |", "|---|---|---|---|"); for (const j of r.site.journey) out.push(row(j)); out.push(""); }
  }
  const absent = r.findings.filter((f) => f.kind === "absent");
  out.push("## Absent", "");
  if (!absent.length) out.push("Nothing the playbooks expect is missing.", ""); else { for (const f of absent) out.push(`- **${f.playbook}/${f.check}**: ${esc(f.description ?? "")}; ${esc(f.actual ?? "")}`); out.push(""); }
  out.push("## Pages", "");
  for (const p of r.pages) {
    out.push(`### ${esc(p.title || p.url)} \`${p.state}\``, "", `<${p.url}>: ${p.counts.pass} pass, ${p.counts.fail} fail, ${p.counts.skipped} skipped.`, "");
    out.push("| Element | Intent | Result | Why / evidence |", "|---|---|---|---|");
    for (const e of p.elements) out.push(`| ${esc(e.name) || `\`${e.id}\``} (${e.role}) | ${e.intent ?? "—"} | **${e.result}**${e.step ? ` (step ${e.step})` : ""} | ${esc(e.why ?? "")}${e.evidence?.failed ? ` failed: ${e.evidence.failed.map((x) => `${x.playbook}/${x.id}`).join(", ")}` : ""} |`);
    out.push("");
  }
  out.push("## Graph", "", "```mermaid", r.graph.mermaid, "```", "");
  return out.join("\n");
}

/** Every decision of the run, one JSON object per line: what was done or not done to which element, and why. */
export function decisions(g: ExploreGraph): string {
  const lines: object[] = [];
  lines.push({ kind: "run", startUrl: g.startUrl, seed: g.data?.seed, locale: g.data?.locale, playbooks: g.playbooks?.names, playbookSource: g.playbooks?.source, reason: g.playbooks?.reason });
  for (const e of g.edges) {
    const s = g.states.find((x) => x.id === e.from), r = s?.elements.find((x) => x.id === e.element);
    lines.push({ kind: "act", step: e.step, state: e.from, to: e.to, element: e.element, name: e.elementName, intent: e.intent, intentSource: r?.intentSource, intentReason: r?.intentReason,
      action: e.action, payment: e.payment, values: (e.fills ?? []).map((f) => ({ element: f.element, kind: f.kind })), seed: g.data?.seed,
      result: e.status === "ok" && !failedOf(e).length ? "pass" : "fail", failed: failedOf(e).map((a) => `${a.playbook}/${a.id}`),
      reason: e.assertions?.some((a) => a.id === "logout_works") ? "log out once, at the end of the run" : e.action === "order" ? `orders allowed for this run; paid with ${e.payment}` : g.replay ? "replay of a recorded step" : "a control not tried before" });
  }
  for (const s of g.states) for (const r of s.elements) if (r.status === "blocked" || r.status === "skipped" || r.status === "needs_data")
    lines.push({ kind: r.status === "blocked" ? "block" : "skip", state: s.id, element: r.id, name: r.name, intent: r.intent, reason: r.reason });
  for (const f of (g.findings ?? []).filter((x) => x.kind === "absent")) lines.push({ kind: "absent", playbook: f.playbook, capability: f.check, reason: f.actual });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}
