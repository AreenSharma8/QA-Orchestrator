/**
 * The customer-facing QA report (15 sections, after AI_QA_Orchestrator_Example_Report_Template.pdf): KPI cards,
 * charts drawn in HTML/CSS, the verified defect registry with evidence, history across runs, and methodology.
 * Built only from measured data; anything not measured says NOT TESTED / NOT AVAILABLE / REQUIRES ACCESS.
 */
import { placeOf, BUG_DOC_CSS, bugDocsHtml, optionalHtml, toCheckHtml, type BugDoc } from "./bug-doc.ts";
import { COVERAGE_CSS, coverageRows, coverageTableHtml, type CoverageRow } from "./coverage-table.ts";
import type { ModuleResult } from "@qa/data/registry.ts";
import { formatMetric, rate, type LatencyMetric, type PageTiming } from "@qa/core/latency-rules.ts";
export type Sev = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
export interface ReportDefect { /** the registry's check id */ check?: string;
  /** Testing module (packages/core/src/modules.ts). */ module?: string;
  bug: string; title: string; severity: Sev; severityReason: string; status: string; statusReason: string; category: string; firstParty: boolean;
  confidence: string; pages: string[]; environments: string[]; firstSeen: string; lastSeen: string | null; timesSeen: number; seenThisRun: boolean; change?: string;
  expected?: string; actual?: string; steps?: string[]; url?: string; evidence?: { label: string; dataUrl: string }[]; evidenceIds?: string[];
}
export interface CustomerReportData {
  /** Section 11: one JIRA-style bug document per defect (bug-doc.ts). */ bugDocs?: BugDoc[];
  ids: { project: string; reportId: string; runId: string; websiteVersion: string; generatedAt: string };
  site: string; startedAt?: string; durationMs?: number; browser?: string; scanProfile: string; scanProfileSummary: string; model?: string;
  /** The launch decision (core/release.ts), the same one the app shows. */
  release?: { headline: string; detail: string };
  counts: { active: number; bySeverity: Record<Sev, number>; needsVerification: number; suspected: number; resolved: number; informational: number; thisRun: { new: number; persistent: number; reopened: number; resolved: number } };
  coverage?: { pagesDiscovered: number; pagesInspected: number; pagesNotReached: number; elementsDiscovered: number; untested: string[] };
  functional: { total: number; passed: number; failed: number; skipped: number; failedRows: { id: string; name: string; expected?: string; actual?: string; bug?: string }[]; journey: { name: string; result: string }[] };
  performance: { path: string; scores?: Record<string, number>; metrics?: { fcpMs: number; lcpMs: number; tbtMs: number; cls: number; speedIndexMs: number }; error?: string }[];
  /** Load (load.json), reliability (reliability.json), database (data.json), telemetry (telemetry.json). */
  load?: { ran: boolean; note: string; mode?: string; requests?: number; rps?: number; errorRatePct?: number; p50Ms?: number; p95Ms?: number; p99Ms?: number; stoppedBy?: string; approval?: { approvedBy: string; expiresAt: string } } | null;
  reliability?: { scenario: string; path: string; intercepted: number; error?: string; assertions: { id: string; actual: string; passed: boolean; advisory?: boolean }[] }[];
  data?: { ran: boolean; note: string; database?: string; tables?: number; findings?: { check: string; severity: string; object: string; detail: string }[] } | null;
  telemetry?: { ran: boolean; note: string; source?: string; series?: { id: string; ok: boolean; note?: string; min?: number; max?: number; avg?: number; points: number }[]; findings?: { id: string; severity: string; detail: string }[] } | null;
  /** The session's coverage graph statistics (coverage-graph.json, core/coverage-graph.ts). */
  coverageGraph?: import("@qa/core/coverage-graph.ts").CoverageStats;
  /** API contract testing (contract.json, runner/api/contract.ts). */
  contract?: { ran?: boolean; note?: string; source?: string; title?: string; version?: string; operations?: number; results?: { operation: string; assertions: { id: string; status: string; expected: string; actual: string }[] }[]; notExercised?: { operation: string; safe: boolean }[]; undocumented?: string[] } | null;
  /** The latency engine's page timings (core/latency-rules.ts). */
  latency?: PageTiming[];
  api: { total: number; byClass: Record<string, number>; p50?: number; p95?: number; failures: { method: string; path: string; status: number; host: string; firstParty: boolean }[] } | null;
  security: { ran: boolean; note?: string; findings: { risk: string; title: string; where: string }[] };
  defects: ReportDefect[];
  history: { runId: string; at: string; seen: number; newCount: number; resolvedCount: number; profile?: string; current: boolean }[];
  consistency?: { ok: boolean; checks: number; failures: string[] };
  /** Testing modules of the run: selected or not, and what each did. */
  /** Each testing module's result in the run (registry.json), the source of the coverage table. */ modules?: ModuleResult[];
  seo?: { robots: { status: number; sitemaps: string[] }; sitemap: { url: string; status: number; urls: number }; pages: { path: string; title?: string; description?: string; canonical?: string; noindex: boolean; h1: number; error?: string }[] };
  /** Requirements traceability (traceability.json): each requirement mapped to the tests that cover it (core/traceability.ts). */
  traceability?: { rows: { id: string; text: string; status: "covered" | "covered_failing" | "not_covered"; tests: string[]; defects: string[]; pages: string[] }[]; total: number; covered: number; failing: number; notCovered: number; percentCovered?: number };
  /** Exploratory testing notes (exploration.json): charters per area and a timeline (core/exploration.ts). */
  exploration?: { charters: { area: string; mission: string; pages: string[]; findings: number; coverage: string }[]; timeline: { at: string; kind: string; note: string }[]; areas: number; summary: string };
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const sevClass: Record<Sev, string> = { CRITICAL: "s-crit", HIGH: "s-high", MEDIUM: "s-med", LOW: "s-low", INFO: "s-info" };
const SEVS: Sev[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
const sev = (s: Sev) => `<span class="sev ${sevClass[s]}">${s === "INFO" ? "Info" : s[0] + s.slice(1).toLowerCase()}</span>`;
const fmtMs = (ms?: number) => (ms === undefined || !Number.isFinite(ms) ? "—" : ms >= 60000 ? `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const date = (s?: string | null) => (s ? new Date(s).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—");
const notTested = (what: string, why: string) => `<div class="nt"><b>${esc(what)}</b><span>${esc(why)}</span></div>`;
const kpi = (v: unknown, l: string, cls = "") => `<div class="kpi ${cls}"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`;
/** Horizontal bar chart: title, unit, explanation, rows. */
function bars(title: string, unit: string, note: string, rows: { label: string; value: number; display?: string; cls?: string }[], max?: number) {
  const m = max ?? Math.max(1, ...rows.map((r) => r.value));
  return `<figure class="chart"><figcaption><b>${esc(title)}</b><span>${esc(unit)}</span></figcaption>
    ${rows.map((r) => `<div class="bar"><span class="bl">${esc(r.label)}</span><span class="bt"><span class="bf ${r.cls ?? ""}" style="width:${Math.max(0, Math.min(100, (r.value / m) * 100))}%"></span></span><span class="bv">${esc(r.display ?? r.value)}</span></div>`).join("")}
    <p class="note">${esc(note)}</p></figure>`;
}
const REMEDY: Record<string, string> = {
  http: "Look at the server log for this endpoint at the time of the run; fix the handler so it validates input and answers 4xx for bad requests instead of failing with 5xx.",
  network: "Check the endpoint and hosting for timeouts or dropped connections; add retries with back-off on the client for idempotent requests.",
  security: "Enforce the access rule on the server (not only in the browser): unauthenticated requests to protected pages must redirect to sign-in or answer 401/403.",
  functional: "Reproduce with the steps and evidence below, fix the flow, then re-run: the registry marks the defect RESOLVED once the same check passes.",
  accessibility: "Fix the elements axe-core lists (labels, contrast, names); it is usually one shared component fixed once for every page listed.",
  console: "Find the script that logs the error (the console evidence names it) and handle the failure.",
  visual: "Check the layout at the listed browser and screen sizes; usually a CSS width or overflow rule.",
  performance: "Reduce render-blocking resources and long main-thread tasks; re-measure with several loads.",
};

/** Section 11 with bug documents: an index of the defects shown, then one JIRA-style bug report per defect, same order. */
function bugSection(shown: ReportDefect[], docs: BugDoc[], counted: (x: ReportDefect) => boolean, tbl: (head: string[], rows: string[][]) => string, cov?: CoverageRow[]) {
  const by = new Map(docs.map((b) => [b.bugId, b]));
  // A bug page for each confirmed defect; useful notes in one short list.
  const all = shown.map((x) => ({ x, b: by.get(x.bug) })).filter((y): y is { x: ReportDefect; b: BugDoc } => !!y.b);
  const ordered = all.filter((y) => counted(y.x)).map((y) => y.b), rest = all.filter((y) => !counted(y.x)).map((y) => y.b), optional = toCheckHtml(rest.filter((b) => b.toCheck)) + optionalHtml(rest.filter((b) => !b.toCheck));
  if (!ordered.length) return `<p class="muted">No defects.</p>${optional}`;
  return `${tbl(["ID", "Summary", "Priority", "Severity", "Status"], ordered.map((b) => [`<b style="white-space:nowrap">${esc(b.bugId)}</b>`, esc(b.summary), esc(b.priority), esc(b.severity), esc(b.status)]))}${bugDocsHtml(ordered, cov)}${optional}`;
}
export function customerReportHtml(d: CustomerReportData): string {
  // Testing modules: the report covers the modules chosen for the run; the others say NOT SELECTED (never passed).
  const mods = d.modules, isSel = (id: string) => !mods || !!mods.find((m) => m.id === id)?.selected;
  const notSel = (label: string) => notTested(label, "NOT SELECTED for this run: choose this testing module when starting a run to include it.");
  const inScope = (x: ReportDefect) => !x.module || isSel(x.module);
  const active = d.defects.filter((x) => inScope(x) && ["OPEN", "REOPENED", "INTERMITTENT"].includes(x.status) && x.firstParty && x.severity !== "INFO" && !["content", "ai", "performance"].includes(x.category));
  // Headline counts for the selected modules, from the same registry snapshot (equal to the registry's when every module is selected).
  const scoped = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 } as Record<Sev, number>; for (const x of active) scoped[x.severity]++;
  const c = { ...d.counts, active: active.length, bySeverity: scoped }, outOfScope = d.counts.active - active.length;
  // The functional module's own accounting when the run has it (the same numbers as the coverage table), else the test cases.
  const fnTests = mods?.find((m) => m.id === "functional")?.tests;
  const fn = fnTests ? { passed: fnTests.passed, failed: fnTests.failed, runNow: fnTests.executed, reused: fnTests.carriedOver }
    : { passed: d.functional.passed, failed: d.functional.failed, runNow: d.functional.passed + d.functional.failed, reused: d.functional.skipped };
  const passRate = fn.passed + fn.failed ? Math.round((fn.passed / (fn.passed + fn.failed)) * 100) : undefined;
  const lh = d.performance.filter((p) => p.metrics);
  const verdict = d.release ? `${d.release.headline}. ${d.release.detail}` : c.bySeverity.CRITICAL ? "Not ready: at least one critical defect affects users or data." : c.bySeverity.HIGH ? "Needs attention before release: high-severity defects in core flows." : c.active ? "Acceptable with fixes: only medium or low-severity defects are open." : "No confirmed active defects in the tested scope.";
  const section = (n: number, title: string, sub: string, body: string) => `<section class="sec"><h2><span>${n}.</span> ${esc(title)}</h2><p class="sub">${esc(sub)}</p>${body}</section>`;
  const tbl = (head: string[], rows: string[][]) => `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.length ? rows.map((r) => `<tr>${r.map((x) => `<td>${x}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${head.length}" class="muted">None.</td></tr>`}</tbody></table>`;

  const cover = `<section class="cover">
    <div class="brand">QA<span>/</span>ORCHESTRATOR</div>
    <div class="eyebrow">// website quality assessment & defect report</div>
    <h1>${esc(d.site)}</h1>
    <p class="lead">${esc(verdict)}</p>
    <table class="ids">${[["Project", d.ids.project], ["Report ID", d.ids.reportId], ["Run ID", d.ids.runId], ["Website version", d.ids.websiteVersion], ["Scan profile", `${d.scanProfile} — ${d.scanProfileSummary}`], ["Run started", date(d.startedAt)], ["Duration", fmtMs(d.durationMs)], ["Generated", date(d.ids.generatedAt)]].map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>
  </section>`;

  const s1 = section(1, "Executive summary", "A decision-oriented overview. Counts come from the defect registry: one row per unique defect, whatever the number of pages or runs it appeared on.",
    `<div class="kpis">${kpi(c.active, "Confirmed active defects", "dark")}${kpi(c.bySeverity.CRITICAL, "Critical")}${kpi(c.bySeverity.HIGH, "High")}${kpi(passRate === undefined ? "—" : `${passRate}%`, `Functional pass rate · ${fn.runNow} run now${fn.reused ? `, ${fn.reused} reused, not re-tested` : ""}`)}</div>
     ${bars("Active defects by severity", "unique defects", `Only reproduced, first-party defects are counted; third-party errors, suggestions and measurements are listed separately.${outOfScope ? ` ${outOfScope} more active defect(s) of this site belong to modules not selected for this run (see the Defects page).` : ""}`, SEVS.map((s) => ({ label: s[0] + s.slice(1).toLowerCase(), value: c.bySeverity[s], cls: sevClass[s] })))}
     ${mods ? `<h3>Test coverage</h3>${coverageTableHtml(coverageRows(mods))}` : ""}
     ${tbl(["Assessment area", "Outcome", "Interpretation"], [
       ["Functional testing", d.functional.total ? `${d.functional.passed} passed / ${d.functional.passed + d.functional.failed} executed` : "NOT TESTED", `${d.functional.failed ? `${d.functional.failed} failed; confirmed ones are in the defect registry (section 11).` : "No failed checks."}${d.functional.skipped ? ` ${d.functional.skipped} not re-run: their page was unchanged and they passed in the previous run.` : ""}`],
       ["Performance", lh.length ? `LCP ${lh.map((p) => fmtMs(p.metrics!.lcpMs)).join(" / ")}` : "NOT TESTED", lh.length ? `Lighthouse (desktop, one load per page) on ${lh.length} page(s).` : "Lighthouse did not run in this scan profile."],
       ["Load testing", "NOT TESTED", "Requires the owner's written authorization and agreed traffic limits."],
       // Status words come from the run's module results, so this table and the modules table cannot disagree.
       ["Security", d.security.ran ? `${d.security.findings.length} passive finding(s)` : !isSel("security") ? "NOT SELECTED" : "NOT TESTED", d.security.ran ? "Passive checks only (headers, cookies, OWASP ZAP baseline); no attacks." : mods?.find((m) => m.id === "security")?.detail ?? d.security.note ?? "Security checks were not selected."],
       ["Accessibility", !isSel("accessibility") ? "NOT SELECTED" : `${active.filter((x) => x.category === "accessibility").length} rule(s) broken`, "axe-core WCAG 2.0/2.1 A and AA; one confirmed defect per rule, listing every page (false positives and resolved rules not counted)."],
       ["Change since last run", `${c.thisRun.new} new · ${c.thisRun.resolved} resolved · ${c.thisRun.reopened} reopened`, `${c.thisRun.persistent} defect(s) still present.`],
     ])}
     <div class="callout"><b>Overall assessment:</b> ${esc(verdict)} ${c.needsVerification ? `${c.needsVerification} finding(s) were seen once and need verification; they are not counted as defects yet.` : ""}</div>`);

  const cov = d.coverage;
  const s2 = section(2, "Website discovery and page coverage", "What was discovered, what was inspected, and what remains untested.", cov ? `
    <div class="kpis">${kpi(cov.pagesDiscovered, "Pages discovered")}${kpi(cov.pagesInspected, "Pages inspected")}${kpi(cov.pagesNotReached, "Not reached")}${kpi(cov.elementsDiscovered || "—", "Controls found")}</div>
    ${bars("Page coverage", "pages", "Inspected pages were opened once each and checked for accessibility, links, forms and errors; pages of the same template are inspected through a sample.", [{ label: "Inspected", value: cov.pagesInspected, cls: "s-low" }, { label: "Discovered, not reached", value: cov.pagesNotReached, cls: "s-med" }], Math.max(1, cov.pagesDiscovered))}
    ${cov.untested.length ? `<p class="small"><b>Untested pages (${cov.untested.length}):</b> ${cov.untested.slice(0, 40).map(esc).join(", ")}${cov.untested.length > 40 ? ", …" : ""}</p>` : ""}` : notTested("Discovery", "The explore engine did not run in this session."));

  const s3 = section(3, "Functional testing", "Generated test cases and the site's journeys: expected versus observed.", !isSel("functional") ? notSel("Functional testing") : `
    <div class="kpis">${kpi(d.functional.total, "Test cases")}${kpi(d.functional.passed, "Passed")}${kpi(d.functional.failed, "Failed")}${kpi(d.functional.skipped, "Carried over (page unchanged)")}</div>
    ${tbl(["Test", "Expected", "Observed", "Defect"], d.functional.failedRows.slice(0, 30).map((r) => [`<b>${esc(r.id)}</b> ${esc(r.name)}`, esc(r.expected ?? ""), esc(r.actual ?? ""), r.bug ? `<b>${esc(r.bug)}</b>` : `<span class="muted">not confirmed</span>`]))}
    ${d.coverageGraph ? (() => { const c = d.coverageGraph; return `<h3>UI state coverage</h3><div class="kpis">${kpi(c.uniqueStates, "UI states")}${kpi(c.elementsFound - c.ignored, "Controls to test")}${kpi(`${c.percent}%`, "Tested")}${kpi(c.failed, "Failed")}</div>
    <p class="small">Every distinct screen state (a page, or the same page with a drawer, modal or tab open) and every control on it, tested once for the whole session: a link by its destination, a header or footer control once for every page. ${c.globalTestedOnce} site-wide control(s) were tested once instead of on each page; ${c.unvisited} were left untested by the run's time or step budget; ${c.ignored} were not to be used (guardrails, other sites). By engine: ${Object.entries(c.byEngine).map(([k, v]) => `${esc(k)} ${v}`).join(", ") || "none"}.</p>`; })() : ""}
    ${d.functional.journey.length ? `<h3>Journey steps</h3>${tbl(["Step", "Result"], d.functional.journey.map((j) => [esc(j.name), `<span class="res r-${esc(j.result)}">${esc(j.result.toUpperCase())}</span>`]))}` : ""}`);

  const tr = d.traceability;
  const trStatus = (s: string) => s === "covered" ? `<span class="sev s-low">Covered</span>` : s === "covered_failing" ? `<span class="sev s-high">Covered, failing</span>` : `<span class="sev s-crit">No test</span>`;
  const sTrace = !tr ? "" : `<section class="sec"><h2>Requirements traceability</h2><p class="sub">Each requirement you gave, matched to the tests, defects and pages about it. A requirement with no test is a coverage gap a reviewer should close.</p>
    <div class="kpis">${kpi(tr.total, "Requirements")}${kpi(tr.covered, "Covered")}${kpi(tr.failing, "Covered, failing", tr.failing ? "bad" : "")}${kpi(tr.notCovered, "No test", tr.notCovered ? "bad" : "")}${kpi(tr.percentCovered === undefined ? "—" : `${tr.percentCovered}%`, "Have a test")}</div>
    ${tbl(["Requirement", "Status", "Tests / evidence", "Related pages"], tr.rows.map((r) => [`<b>${esc(r.id)}</b> ${esc(r.text)}`, trStatus(r.status), esc([...r.tests, ...r.defects].slice(0, 4).join("; ") || "—"), esc(r.pages.slice(0, 4).join(", ") || "—")]))}</section>`;

  const ex = d.exploration;
  const sExplore = !ex ? "" : `<section class="sec"><h2>Exploratory testing notes</h2><p class="sub">The run's exploration recorded as a reviewer would: a charter (mission) per area of the site, and a timeline of the notable observations. ${esc(ex.summary)}</p>
    ${tbl(["Area", "Mission", "Pages", "Findings", "Coverage"], ex.charters.map((c) => [`<b>${esc(c.area)}</b>`, esc(c.mission), String(c.pages.length), c.findings ? `<b>${c.findings}</b>` : "0", esc(c.coverage)]))}
    ${ex.timeline.filter((t) => t.kind === "finding").length ? `<h3 class="msub">Notable observations</h3><ul class="notes">${ex.timeline.filter((t) => t.kind === "finding").slice(0, 30).map((t) => `<li>${esc(t.note)}</li>`).join("")}</ul>` : ""}</section>`;

  const s4 = section(4, "Performance and page loading", "Lighthouse lab measurements (desktop) and the latency engine's timing of every measured page (web.dev thresholds). Field metrics such as INP need real-user data.", !isSel("performance") ? notSel("Performance testing") : lh.length || d.performance.length ? `
    ${tbl(["Page", "Performance", "FCP", "LCP", "TBT", "CLS", "Speed Index"], d.performance.map((p) => p.metrics ? [esc(p.path), `${Math.round((p.scores?.performance ?? 0) * 100)}`, fmtMs(p.metrics.fcpMs), fmtMs(p.metrics.lcpMs), fmtMs(p.metrics.tbtMs), p.metrics.cls.toFixed(2), fmtMs(p.metrics.speedIndexMs)] : [esc(p.path), "NOT AVAILABLE", "", "", "", "", esc(p.error ?? "")]))}
    ${lh.length ? bars("Largest Contentful Paint by page", "milliseconds (lower is better; good ≤ 2,500 ms)", "One measurement per page; repeated loads give a more stable value.", lh.map((p) => ({ label: p.path, value: p.metrics!.lcpMs, display: fmtMs(p.metrics!.lcpMs), cls: p.metrics!.lcpMs > 4000 ? "s-high" : p.metrics!.lcpMs > 2500 ? "s-med" : "s-low" }))) : ""}
    ${latencyTable(d.latency)}
    ${notTested("INP", "NOT AVAILABLE: Interaction to Next Paint needs real interactions or field data.")}` : d.latency?.length ? latencyTable(d.latency) : notTested("Performance", "Lighthouse did not run in this scan profile and no page was measured."));

  const s5 = section(5, "Load, stress and scalability", "Run only with the owner's approval record: exact target, users, requests per second, duration, stop thresholds and an expiry.", !isSel("load") ? notSel("Load & stress testing") : loadSection(d.load));

  const a = d.api;
  const s6 = section(6, "API and backend", "The API calls the browser made during the run, by status class and response time, and checked against the site's API description (OpenAPI) when there is one.", !isSel("api") ? notSel("API & backend testing") : a ? `
    <div class="kpis">${kpi(a.total, "API calls observed")}${kpi(fmtMs(a.p50), "Median response")}${kpi(fmtMs(a.p95), "95th percentile")}${kpi(a.failures.filter((f) => f.firstParty).length, "First-party failures")}</div>
    ${bars("API responses by status class", "requests", "As observed by the browser during the run (not a load test).", Object.entries(a.byClass).map(([k, v]) => ({ label: k, value: v, cls: k.startsWith("5") ? "s-high" : k.startsWith("4") ? "s-med" : "s-low" })))}
    ${tbl(["Request", "Status", "Party"], a.failures.slice(0, 20).map((f) => [`<code>${esc(f.method)} ${esc(f.path)}</code>`, String(f.status), f.firstParty ? "first-party" : `third-party (${esc(f.host)})`]))}
    ${contractSection(d.contract)}
    ${notTested("Invalid payloads, authorization between accounts (IDOR), rate limits", "NOT TESTED: these send requests the site did not make and need an authorized test environment and a second test account.")}` : notTested("API", "No API calls were recorded."));

  const s7 = section(7, "Infrastructure and data integrity", "These need the owner's connections: telemetry (Prometheus) and a read-only test or replica database. A public URL alone cannot measure them.",
    !isSel("infrastructure") && !isSel("data") ? notSel("Infrastructure, database and data integrity") : `${isSel("infrastructure") ? telemetrySection(d.telemetry) : ""}${isSel("data") ? dataSection(d.data) : ""}`);

  const s8 = section(8, "Security assessment", "Authorized, non-destructive checks. A signal is not a confirmed vulnerability until verified.", !isSel("security") ? notSel("Security testing") : d.security.ran
    ? tbl(["Risk", "Finding", "Where"], d.security.findings.slice(0, 30).map((f) => [esc(f.risk), esc(f.title), `<span class="small">${esc(f.where)}</span>`])) + (d.defects.some((x) => x.category === "security") ? `<p class="small">Access-control defects are in the registry (section 11).</p>` : "")
    : notTested("Security", d.security.note ?? "Security checks were not selected for this run."));

  const vis = d.defects.filter((x) => inScope(x) && ["accessibility", "visual", "seo"].includes(x.category));
  const row9 = (x: ReportDefect) => [`<b>${esc(x.bug)}</b>`, sev(x.severity), esc(x.title), String(x.pages.length), esc(x.status.replace("_", " ").toLowerCase())];
  const seo = d.seo;
  const s9 = section(9, "Visual, accessibility and SEO", "axe-core WCAG 2.0/2.1 A/AA rules on every inspected page, layout checks in several browsers and screen sizes, and the SEO basics of every page.",
    (isSel("accessibility") || isSel("visual") || isSel("crossBrowser") ? tbl(["ID", "Severity", "Issue", "Pages", "Status"], vis.filter((x) => x.category !== "seo").map(row9)) : notSel("Visual, responsive, cross-browser and accessibility testing")) +
    `<h3>SEO & quality</h3>` + (!isSel("seo") ? notSel("SEO & quality testing") : !seo ? notTested("SEO & quality testing", "The SEO checks did not run in this session.") : `
      <div class="kpis">${kpi(seo.pages.length, "Pages read")}${kpi(seo.robots.status && seo.robots.status < 400 ? "present" : "missing", "robots.txt")}${kpi(seo.sitemap.urls || "missing", "Sitemap URLs")}${kpi(seo.pages.filter((p) => !p.error && p.title && p.description && p.canonical).length, "Pages with title, description and canonical")}</div>
      ${tbl(["ID", "Severity", "Issue", "Pages", "Status"], vis.filter((x) => x.category === "seo").map(row9))}`));

  const s10 = section(10, "Reliability and resilience", "Faults simulated inside the browser (nothing reaches the servers); server-side faults need the owner's staging tools.",
    !isSel("reliability") ? notSel("Reliability & resilience") : reliabilitySection(d.reliability));

  const shown = d.defects.filter((x) => inScope(x) && ["defect", "to_check", "optional"].includes(placeOf({ ...x, first_party: x.firstParty, check_id: x.check ?? "" })) && (x.seenThisRun || ["OPEN", "REOPENED", "INTERMITTENT"].includes(x.status))).sort((x, y) => SEVS.indexOf(x.severity as never) - SEVS.indexOf(y.severity as never));
  const counted = (x: ReportDefect) => active.includes(x);
  const s11 = section(11, "Verified defect registry", "Each unique defect with its permanent ID. Every defect here was reproduced and belongs to the site itself.",
    d.bugDocs ? bugSection(shown, d.bugDocs, counted, tbl, mods ? coverageRows(mods) : undefined) : shown.map((x) => `<article class="defect ${counted(x) ? "" : "dim"}">
      <header><b>${esc(x.bug)}</b>${sev(x.severity)}<span class="st">${esc(x.status.replace("_", " ").toLowerCase())}</span><span class="cat">${esc(x.category)}${x.firstParty ? "" : " · third-party"}</span></header>
      <h3>${esc(x.title)}</h3>
      <table class="kv">${[
        ["Why this severity", x.severityReason], ["Status", x.statusReason], ["Confidence", x.confidence], ["Pages", x.pages.slice(0, 8).join(", ") + (x.pages.length > 8 ? ` (+${x.pages.length - 8})` : "")],
        ...(x.environments.length ? [["Browsers / screens", x.environments.join(", ")]] : []), ...(x.expected ? [["Expected", x.expected]] : []), ...(x.actual ? [["Actual", x.actual]] : []),
        ...(x.steps?.length ? [["Reproduction", x.steps.join(" → ")]] : []), ["First / last seen", `${date(x.firstSeen)} → ${date(x.lastSeen)} (${x.timesSeen} run(s))`],
      ].map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>
      ${(x.evidence ?? []).map((e) => `<figure class="shot"><img src="${e.dataUrl}" alt="${esc(e.label)}"><figcaption>${esc(e.label)}</figcaption></figure>`).join("")}
    </article>`).join("") || `<p class="muted">No defects.</p>`);

  const h = d.history;
  const s12 = section(12, "Historical run comparison", "Every run of this site in the registry. Identity is stable: a defect keeps its ID across runs.", h.length > 1 ? `
    ${tbl(["Run", "Date", "Profile", "Unique defects seen", "New", "Resolved"], h.map((r) => [`<code>${esc(r.runId)}</code>${r.current ? " <b>(this run)</b>" : ""}`, date(r.at), esc(r.profile ?? "—"), String(r.seen), String(r.newCount), String(r.resolvedCount)]))}
    ${bars("Unique defects seen per run", "unique defects", "Runs are comparable only within the same scan profile.", h.map((r) => ({ label: `${date(r.at)}${r.current ? " ★" : ""}`, value: r.seen })))}` : notTested("History", "This is the first run of this site in the registry; later runs will be compared with it."));

  const recs = active.slice(0, 12).map((x) => [`<b>${esc(x.bug)}</b>`, sev(x.severity), esc(x.title), esc(REMEDY[x.category] ?? REMEDY.functional), "Re-run the same scan profile; the registry marks it RESOLVED when the check passes again."]);
  const s13 = section(13, "Recommendations and remediation", "Ordered by severity. Validation is a re-run: resolution is recorded only when the same check passes.", tbl(["ID", "Priority", "Defect", "Suggested remediation", "Validation"], recs));

  let ev = 0;
  const evRows = shown.flatMap((x) => (x.evidence ?? []).map((e) => [`EV-${String(++ev).padStart(3, "0")}`, `<b>${esc(x.bug)}</b>`, esc(e.label)]));
  const s14 = section(14, "Evidence and reproduction", "Every screenshot references its defect ID; full-size screenshots, HAR files and traces stay in the run folder.", tbl(["Evidence", "Defect", "Description"], evRows));

  const s15 = section(15, "Methodology and limitations", "How this assessment was produced, and what it does not show.", tbl(["Item", "Detail"], [
    ["Browser", d.browser ?? "Chromium (Playwright)"], ["Scan profile", `${d.scanProfile}: ${d.scanProfileSummary}`], ["Duration", fmtMs(d.durationMs)],
    ["Tools", "Playwright (browser automation), axe-core (accessibility), Lighthouse (page speed), OWASP ZAP baseline (when selected), rule-based checks"],
    ["AI", `${d.model ?? "model"} labels controls and plans extra checks; it never decides that something is a defect — every counted defect is reproduced by a deterministic check`],
    ["Defect identity", "Deterministic fingerprints (category, check, route template, element or rule); one defect across pages and runs"],
    ["Exclusions", "Real payments, destructive actions, load testing, active security attacks, infrastructure internals"],
    ["Consistency check", d.consistency ? (d.consistency.ok ? `Passed (${d.consistency.checks} checks): every finding belongs to exactly one defect; all counts in this report come from one registry snapshot` : `FAILED: ${d.consistency.failures.slice(0, 5).join("; ")}`) : "NOT AVAILABLE"],
    ["Limitations", "Lab performance (one load per page); time-boxed exploration (untested controls listed in section 2); third-party services out of scope"],
  ].map((r) => r.map(esc))));

  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${esc(d.ids.reportId)} · ${esc(d.site)}</title><style>${CSS}\n${BUG_DOC_CSS}\n${COVERAGE_CSS}</style><body>${cover}${s1}${s2}${s3}${sTrace}${sExplore}${s4}${s5}${s6}${s7}${s8}${s9}${s10}${s11}${s12}${s13}${s14}${s15}</body></html>`;
}

const CSS = `
@page { size: A4; margin: 14mm 12mm 16mm; }
* { box-sizing: border-box; }
body { font: 10.5px/1.5 "Segoe UI", system-ui, sans-serif; color: #2f3d33; margin: 0; }
h1, h2, h3 { color: #13231c; margin: 0; }
.cover { min-height: 250mm; padding: 18mm 4mm 0; page-break-after: always; background: linear-gradient(#f6f8f2, #fff); }
.brand { font: 900 16px "Arial Narrow", Arial, sans-serif; letter-spacing: .02em; color: #13231c; }
.brand span { color: #6a8419; }
.eyebrow { margin-top: 30mm; font: 600 10px ui-monospace, Consolas, monospace; letter-spacing: .16em; text-transform: uppercase; color: #4f6713; }
.cover h1 { font: 900 40px/1 "Arial Narrow", Arial, sans-serif; text-transform: uppercase; margin-top: 4mm; word-break: break-all; }
.lead { font-size: 14px; margin: 6mm 0 10mm; max-width: 150mm; }
table.ids { border-collapse: collapse; width: 100%; max-width: 170mm; }
table.ids th { text-align: left; width: 40mm; font: 600 9px ui-monospace, Consolas, monospace; text-transform: uppercase; letter-spacing: .1em; color: #5a6759; padding: 2.2mm 0; border-bottom: 1px solid #dfe5d6; }
table.ids td { padding: 2.2mm 0; border-bottom: 1px solid #dfe5d6; color: #13231c; }
.sec { page-break-before: always; }
.sec h2 { font: 900 22px "Arial Narrow", Arial, sans-serif; text-transform: uppercase; border-bottom: 2px solid #13231c; padding-bottom: 2mm; }
.sec h2 span { color: #6a8419; }
.sub { color: #5a6759; margin: 2mm 0 5mm; }
h3 { font-size: 12px; margin: 4mm 0 2mm; }
.kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; margin-bottom: 5mm; }
.kpi { border: 1px solid #dfe5d6; border-radius: 8px; padding: 4mm; background: #fff; }
.kpi .v { font: 600 22px ui-monospace, Consolas, monospace; color: #13231c; }
.kpi .l { font: 600 8.5px ui-monospace, Consolas, monospace; text-transform: uppercase; letter-spacing: .1em; color: #5a6759; margin-top: 1mm; }
.kpi.dark { background: #0e1a15; border-color: #0e1a15; } .kpi.dark .v { color: #d3f15d; } .kpi.dark .l { color: #b9c6b4; }
table { width: 100%; border-collapse: collapse; margin: 2mm 0 4mm; }
thead th { background: #13231c; color: #eef3ea; text-align: left; font-weight: 600; padding: 2mm 2.5mm; font-size: 9.5px; }
tbody td { border-bottom: 1px solid #dfe5d6; padding: 2mm 2.5mm; vertical-align: top; }
tbody tr:nth-child(even) td { background: #f8faf4; }
.muted { color: #5a6759; } .small { font-size: 9.5px; color: #4b574a; }
code { font: 9px ui-monospace, Consolas, monospace; }
.sev { display: inline-block; font: 700 8.5px ui-monospace, Consolas, monospace; text-transform: uppercase; padding: .4mm 1.6mm; border-radius: 3px; letter-spacing: .04em; margin: 0 1.5mm; }
.s-crit { background: #2b0c0c; color: #ffb4b4; } .s-high { background: #fde2e2; color: #8a1c1c; } .s-med { background: #fdf0cf; color: #8a5a00; } .s-low { background: #e8f3c4; color: #3e5110; } .s-info { background: #eef2e6; color: #4b574a; }
.chart { border: 1px solid #dfe5d6; border-radius: 8px; padding: 4mm; margin: 0 0 5mm; }
.chart figcaption { display: flex; justify-content: space-between; margin-bottom: 2.5mm; } .chart figcaption span { font: 9px ui-monospace, Consolas, monospace; color: #5a6759; }
.bar { display: grid; grid-template-columns: 45mm 1fr 22mm; gap: 3mm; align-items: center; margin: 1.4mm 0; }
.bl { font-size: 9.5px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; } .bt { height: 3.2mm; background: #eef2e6; border-radius: 2mm; overflow: hidden; } .bv { text-align: right; font: 600 9.5px ui-monospace, Consolas, monospace; color: #13231c; }
.bf { display: block; height: 100%; background: #a9c93a; } .bf.s-crit { background: #2b0c0c; } .bf.s-high { background: #d64545; } .bf.s-med { background: #e0a020; } .bf.s-low { background: #a9c93a; }
.note { font-size: 9px; color: #5a6759; margin: 2mm 0 0; }
.ms { font: 700 8.5px ui-monospace, Consolas, monospace; padding: .4mm 1.6mm; border-radius: 3px; white-space: nowrap; }
.ms-passed { background: #e8f3c4; color: #3e5110; } .ms-failed { background: #fde2e2; color: #8a1c1c; } .ms-warning { background: #fdf0cf; color: #8a5a00; }
.ms-not_tested, .ms-not_selected, .ms-requires_access { background: #eef2e6; color: #4b574a; }
.ms-partial { background: #fdf0cf; color: #6b4600; }
.lat-good { color: #1d6b3a; } .lat-needs_improvement { color: #8a5a00; } .lat-poor { color: #a3261b; font-weight: 600; }
.nt { border: 1px dashed #c4cdb8; border-radius: 8px; padding: 3mm 4mm; margin: 2mm 0 4mm; display: flex; flex-direction: column; gap: 1mm; background: #fbfcf8; }
.nt b { font: 700 9.5px ui-monospace, Consolas, monospace; text-transform: uppercase; letter-spacing: .08em; color: #13231c; }
.callout { border-left: 3px solid #a9c93a; background: #f4f9e4; padding: 3mm 4mm; margin-top: 3mm; }
.res { font: 700 8.5px ui-monospace, Consolas, monospace; } .r-pass { color: #3e5110; } .r-fail { color: #8a1c1c; } .r-skipped { color: #5a6759; }
.defect { border: 1px solid #dfe5d6; border-radius: 8px; padding: 4mm; margin: 0 0 5mm; page-break-inside: avoid; }
.defect.dim { opacity: .82; } .defect header { display: flex; align-items: center; gap: 1mm; font-size: 10px; } .defect header b { font: 700 11px ui-monospace, Consolas, monospace; color: #13231c; }
.st { font: 600 8.5px ui-monospace, Consolas, monospace; text-transform: uppercase; color: #4b574a; } .cat { margin-left: auto; font: 8.5px ui-monospace, Consolas, monospace; color: #5a6759; }
table.kv th { width: 34mm; text-align: left; font: 600 8.5px ui-monospace, Consolas, monospace; text-transform: uppercase; color: #5a6759; padding: 1.4mm 2mm 1.4mm 0; border-bottom: 1px solid #eef2e6; vertical-align: top; }
table.kv td { border-bottom: 1px solid #eef2e6; padding: 1.4mm 0; background: none !important; }
.shot { margin: 3mm 0 0; } .shot img { width: 100%; border: 1px solid #dfe5d6; border-radius: 4px; } .shot figcaption { font-size: 9px; color: #5a6759; margin-top: 1mm; }
`;

/** The latency engine's timing per page: each value with its web.dev rating (good / needs improvement / poor). */
function latencyTable(ts?: PageTiming[]): string {
  if (!ts?.length) return "";
  const esc = (x: string) => x.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
  const cell = (m: LatencyMetric, v?: number) => (v === undefined ? "—" : `<span class="lat-${rate(m, v)}">${formatMetric(m, v)}</span>`);
  const rows = ts.slice(0, 40).map((t) => `<tr><td>${esc(t.path)}</td><td>${cell("ttfbMs", t.ttfbMs)}</td><td>${cell("fcpMs", t.fcpMs)}</td><td>${cell("lcpMs", t.lcpMs)}</td><td>${cell("cls", t.cls)}</td><td>${t.readyTimeout ? `<span class="lat-poor">not ready in ${formatMetric("readyMs", t.maxWaitMs)}</span>` : cell("readyMs", t.readyMs)}</td><td>${t.where === "main" ? "main window" : "walk-through"}</td></tr>`).join("");
  return `<h3>Page timing (latency engine)</h3><table><thead><tr><th>Page</th><th>TTFB</th><th>FCP</th><th>LCP</th><th>CLS</th><th>Ready</th><th>Measured in</th></tr></thead><tbody>${rows}</tbody></table>
<p class="small">Ready: the load event fired and the site's own data requests were quiet for 0.5 s (analytics and other sites' requests do not count). Thresholds: web.dev (TTFB 0.8 / 1.8 s, FCP 1.8 / 3 s, LCP 2.5 / 4 s, CLS 0.1 / 0.25); green good, amber needs improvement, red poor; "—" not reported. Lab measurements vary between loads.${ts.length > 40 ? ` First 40 of ${ts.length} pages.` : ""}</p>`;
}

/** The API contract: operations exercised, the ones that break it (with the failed assertion), undocumented endpoints. */
function contractSection(c?: CustomerReportData["contract"]): string {
  const esc = (x: string) => x.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch]!));
  if (!c) return "";
  if (!c.ran) return `<h3>API contract</h3><p class="small"><b>NOT TESTED</b>: ${esc(c.note ?? "no API description")}.</p>`;
  const rows = (c.results ?? []).map((r) => { const f = r.assertions.filter((a) => a.status === "FAILED"); return [`<code>${esc(r.operation)}</code>`, f.length ? `<span class="lat-poor">FAILED</span>` : r.assertions.some((a) => a.status === "PASSED") ? `<span class="lat-good">PASSED</span>` : "INCONCLUSIVE", esc(f.map((a) => `${a.id}: ${a.actual}`).join("; ").slice(0, 200) || r.assertions.filter((a) => a.status === "NOT_EVALUATED").map((a) => `${a.id} not evaluated`).join(", "))]; });
  return `<h3>API contract (${esc(c.title ?? "API")}${c.version ? ` ${esc(c.version)}` : ""})</h3>
<p class="small">From ${esc(c.source ?? "")}: ${(c.results ?? []).length} of ${c.operations ?? 0} documented operation(s) were called during the run and checked (status, media type, response schema; secured GET endpoints called again without credentials). ${(c.notExercised ?? []).filter((n) => !n.safe).length} unsafe operation(s) are never sent by this check.</p>
${rows.length ? `<table><thead><tr><th>Operation</th><th>Result</th><th>Detail</th></tr></thead><tbody>${rows.map((r) => `<tr>${r.map((x) => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table>` : ""}
${c.undocumented?.length ? `<p class="small">Called but not documented: ${c.undocumented.slice(0, 12).map((u) => `<code>${esc(u)}</code>`).join(", ")}${c.undocumented.length > 12 ? ", …" : ""}</p>` : ""}`;
}

const escH = (x: string) => x.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch]!));
const rowsH = (head: string[], rows: string[][]) => `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
/** Load: the approved profile's numbers, or why it did not run. */
function loadSection(l?: CustomerReportData["load"]): string {
  if (!l) return `<p class="small"><b>NOT TESTED</b>: the load step did not run in this run.</p>`;
  if (!l.ran) return `<p class="small"><b>BLOCKED</b>: ${escH(l.note)}. Nothing was sent.</p>`;
  return `${rowsH(["Profile", "Requests", "Per second", "Errors", "p50", "p95", "p99", "Ended by"], [[escH(l.mode ?? ""), String(l.requests), String(l.rps), `${l.errorRatePct}%`, `${l.p50Ms ?? "—"} ms`, `${l.p95Ms ?? "—"} ms`, `${l.p99Ms ?? "—"} ms`, escH(l.stoppedBy === "duration" ? "its planned duration" : `the ${l.stoppedBy} stop threshold`)]])}
<p class="small">${escH(l.note)}. Approved by ${escH(l.approval?.approvedBy ?? "?")} until ${escH(l.approval?.expiresAt ?? "?")}. GET requests only.</p>`;
}
/** Reliability: each browser-side fault scenario and whether the page kept working. */
function reliabilitySection(rs?: CustomerReportData["reliability"]): string {
  if (!rs?.length) return `<p class="small"><b>NOT TESTED</b>: no fault scenario ran in this run.</p>`;
  return `${rowsH(["Scenario", "Page", "Result", "Detail"], rs.map((r) => { const hard = r.assertions.filter((a) => !a.advisory), ok = !r.error && hard.every((a) => a.passed);
    return [escH(r.scenario.replace(/_/g, " ")), escH(r.path), r.error ? "INCONCLUSIVE" : ok ? `<span class="lat-good">KEPT WORKING</span>` : `<span class="lat-poor">BROKE</span>`, escH(r.error ?? r.assertions.map((a) => `${a.id.replace(/_/g, " ")}: ${a.actual}`).join("; ").slice(0, 220))]; }))}
<p class="small">Faults were simulated inside the browser (the site's API answering 503 or never answering, every third party down): nothing reached the servers. Database, queue and server-side faults need the owner's staging tools.</p>`;
}
/** Database: the read-only integrity checks, or what access is needed. */
function dataSection(dj?: CustomerReportData["data"]): string {
  if (!dj) return `<h3>Database</h3><p class="small"><b>NOT TESTED</b>: the database step did not run.</p>`;
  if (!dj.ran) return `<h3>Database</h3><p class="small"><b>${/requires access/i.test(dj.note) ? "REQUIRES ACCESS" : "NOT TESTED"}</b>: ${escH(dj.note)}.</p>`;
  return `<h3>Database (${escH(dj.database ?? "")}, read-only)</h3>${dj.findings?.length ? rowsH(["Check", "Object", "Severity", "Detail"], dj.findings.map((f) => [escH(f.check.replace(/_/g, " ")), `<code>${escH(f.object)}</code>`, escH(f.severity), escH(f.detail)])) : `<p class="small">No problem found in ${dj.tables} table(s).</p>`}`;
}
/** Infrastructure: the owner's telemetry for the run's minutes. */
function telemetrySection(t?: CustomerReportData["telemetry"]): string {
  if (!t) return `<h3>Infrastructure</h3><p class="small"><b>NOT TESTED</b>: the telemetry step did not run.</p>`;
  if (!t.ran) return `<h3>Infrastructure</h3><p class="small"><b>${/requires access/i.test(t.note) ? "REQUIRES ACCESS" : "NOT TESTED"}</b>: ${escH(t.note)}.</p>`;
  return `<h3>Infrastructure (${escH(t.source ?? "")})</h3>${rowsH(["Metric", "Min", "Avg", "Max", "Note"], (t.series ?? []).map((x) => [escH(x.id.replace(/_/g, " ")), x.min?.toFixed(3) ?? "—", x.avg?.toFixed(3) ?? "—", x.max?.toFixed(3) ?? "—", escH(x.note ?? "")]))}
${t.findings?.length ? `<p class="small">${t.findings.map((f) => `<b>${escH(f.severity)}</b> ${escH(f.detail)}`).join("<br>")}</p>` : ""}<p class="small">Read for the minutes the run tested the site; a correlation with the run, never claimed as a cause.</p>`;
}
