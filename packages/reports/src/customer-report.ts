/**
 * The customer-facing QA report (15 sections, after AI_QA_Orchestrator_Example_Report_Template.pdf): KPI cards,
 * charts drawn in HTML/CSS, the verified defect registry with evidence, history across runs, and methodology.
 * Built only from measured data; anything not measured says NOT TESTED / NOT AVAILABLE / REQUIRES ACCESS.
 */
export type Sev = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
export interface ReportDefect {
  /** Testing module (packages/core/src/modules.ts). */ module?: string;
  bug: string; title: string; severity: Sev; severityReason: string; status: string; statusReason: string; category: string; firstParty: boolean;
  confidence: string; pages: string[]; environments: string[]; firstSeen: string; lastSeen: string | null; timesSeen: number; seenThisRun: boolean; change?: string;
  expected?: string; actual?: string; steps?: string[]; url?: string; evidence?: { label: string; dataUrl: string }[]; evidenceIds?: string[];
}
export interface CustomerReportData {
  ids: { project: string; reportId: string; runId: string; websiteVersion: string; generatedAt: string };
  site: string; startedAt?: string; durationMs?: number; browser?: string; scanProfile: string; scanProfileSummary: string; model?: string;
  counts: { active: number; bySeverity: Record<Sev, number>; needsVerification: number; suspected: number; resolved: number; informational: number; thisRun: { new: number; persistent: number; reopened: number; resolved: number } };
  coverage?: { pagesDiscovered: number; pagesInspected: number; pagesNotReached: number; elementsDiscovered: number; untested: string[] };
  functional: { total: number; passed: number; failed: number; skipped: number; failedRows: { id: string; name: string; expected?: string; actual?: string; bug?: string }[]; journey: { name: string; result: string }[] };
  performance: { path: string; scores?: Record<string, number>; metrics?: { fcpMs: number; lcpMs: number; tbtMs: number; cls: number; speedIndexMs: number }; error?: string }[];
  api: { total: number; byClass: Record<string, number>; p50?: number; p95?: number; failures: { method: string; path: string; status: number; host: string; firstParty: boolean }[] } | null;
  security: { ran: boolean; note?: string; findings: { risk: string; title: string; where: string }[] };
  defects: ReportDefect[];
  history: { runId: string; at: string; seen: number; newCount: number; resolvedCount: number; profile?: string; current: boolean }[];
  consistency?: { ok: boolean; checks: number; failures: string[] };
  /** Testing modules of the run: selected or not, and what each did. */
  modules?: { id: string; label: string; support: string; selected: boolean; ran: boolean; status: string; active: number; unconfirmed: number; detail: string }[];
  seo?: { robots: { status: number; sitemaps: string[] }; sitemap: { url: string; status: number; urls: number }; pages: { path: string; title?: string; description?: string; canonical?: string; noindex: boolean; h1: number; error?: string }[] };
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

export function customerReportHtml(d: CustomerReportData): string {
  // Testing modules: the report covers the modules chosen for the run; the others say NOT SELECTED (never passed).
  const mods = d.modules, isSel = (id: string) => !mods || !!mods.find((m) => m.id === id)?.selected;
  const notSel = (label: string) => notTested(label, "NOT SELECTED for this run: choose this testing module when starting a run to include it.");
  const inScope = (x: ReportDefect) => !x.module || isSel(x.module);
  const active = d.defects.filter((x) => inScope(x) && ["OPEN", "REOPENED", "INTERMITTENT"].includes(x.status) && x.firstParty && x.severity !== "INFO" && !["content", "ai", "performance"].includes(x.category));
  // Headline counts for the selected modules, from the same registry snapshot (equal to the registry's when every module is selected).
  const scoped = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 } as Record<Sev, number>; for (const x of active) scoped[x.severity]++;
  const c = { ...d.counts, active: active.length, bySeverity: scoped }, outOfScope = d.counts.active - active.length;
  const passRate = d.functional.total ? Math.round((d.functional.passed / Math.max(1, d.functional.passed + d.functional.failed)) * 100) : undefined;
  const lh = d.performance.filter((p) => p.metrics);
  const verdict = c.bySeverity.CRITICAL ? "Not ready: at least one critical defect affects users or data." : c.bySeverity.HIGH ? "Needs attention before release: high-severity defects in core flows." : c.active ? "Acceptable with fixes: only medium or low-severity defects are open." : "No confirmed active defects in the tested scope.";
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
    `<div class="kpis">${kpi(c.active, "Confirmed active defects", "dark")}${kpi(c.bySeverity.CRITICAL, "Critical")}${kpi(c.bySeverity.HIGH, "High")}${kpi(passRate === undefined ? "—" : `${passRate}%`, `Functional pass rate${d.functional.skipped ? ` · ${d.functional.skipped} carried over` : ""}`)}</div>
     ${bars("Active defects by severity", "unique defects", `Only reproduced, first-party defects are counted; third-party errors, suggestions and measurements are listed separately.${outOfScope ? ` ${outOfScope} more active defect(s) of this site belong to modules not selected for this run (see the Defects page).` : ""}`, SEVS.map((s) => ({ label: s[0] + s.slice(1).toLowerCase(), value: c.bySeverity[s], cls: sevClass[s] })))}
     ${mods ? `<h3>Testing modules</h3>${tbl(["Module", "Status", "In this run"], mods.map((m) => [`<b>${esc(m.label)}</b>`, `<span class="ms ms-${esc(m.status.toLowerCase())}">${esc(m.status.replace("_", " "))}</span>`, esc(m.detail)]))}<p class="note">PASSED means the module ran and found no confirmed defect; NOT TESTED, NOT SELECTED and REQUIRES ACCESS are never counted as passed.</p>` : ""}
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
    ${d.functional.journey.length ? `<h3>Journey steps</h3>${tbl(["Step", "Result"], d.functional.journey.map((j) => [esc(j.name), `<span class="res r-${esc(j.result)}">${esc(j.result.toUpperCase())}</span>`]))}` : ""}`);

  const s4 = section(4, "Performance and page loading", "Lighthouse lab measurements (desktop, one load per page). Field metrics such as INP need real-user data.", !isSel("performance") ? notSel("Performance testing") : lh.length || d.performance.length ? `
    ${tbl(["Page", "Performance", "FCP", "LCP", "TBT", "CLS", "Speed Index"], d.performance.map((p) => p.metrics ? [esc(p.path), `${Math.round((p.scores?.performance ?? 0) * 100)}`, fmtMs(p.metrics.fcpMs), fmtMs(p.metrics.lcpMs), fmtMs(p.metrics.tbtMs), p.metrics.cls.toFixed(2), fmtMs(p.metrics.speedIndexMs)] : [esc(p.path), "NOT AVAILABLE", "", "", "", "", esc(p.error ?? "")]))}
    ${lh.length ? bars("Largest Contentful Paint by page", "milliseconds (lower is better; good ≤ 2,500 ms)", "One measurement per page; repeated loads give a more stable value.", lh.map((p) => ({ label: p.path, value: p.metrics!.lcpMs, display: fmtMs(p.metrics!.lcpMs), cls: p.metrics!.lcpMs > 4000 ? "s-high" : p.metrics!.lcpMs > 2500 ? "s-med" : "s-low" }))) : ""}
    ${notTested("TTFB, INP, resource waterfall", "NOT AVAILABLE in this report version (TTFB needs the HAR timing phases; INP needs field data).")}` : notTested("Performance", "Lighthouse did not run in this scan profile (quick scans skip it)."));

  const s5 = section(5, "Load, stress and scalability", "Run only with explicit authorization, agreed traffic limits and a safe test environment.", !isSel("load") ? notSel("Load & stress testing") : notTested("Load, stress and scalability", "NOT TESTED — requires the owner's written authorization and agreed limits (virtual users, duration, stop thresholds). Capacity cannot be inferred from functional browsing."));

  const a = d.api;
  const s6 = section(6, "API and backend", "The API calls the browser made during the run, by status class and response time. Schema and contract checks need an OpenAPI description.", !isSel("api") ? notSel("API & backend testing") : a ? `
    <div class="kpis">${kpi(a.total, "API calls observed")}${kpi(fmtMs(a.p50), "Median response")}${kpi(fmtMs(a.p95), "95th percentile")}${kpi(a.failures.filter((f) => f.firstParty).length, "First-party failures")}</div>
    ${bars("API responses by status class", "requests", "As observed by the browser during the run (not a load test).", Object.entries(a.byClass).map(([k, v]) => ({ label: k, value: v, cls: k.startsWith("5") ? "s-high" : k.startsWith("4") ? "s-med" : "s-low" })))}
    ${tbl(["Request", "Status", "Party"], a.failures.slice(0, 20).map((f) => [`<code>${esc(f.method)} ${esc(f.path)}</code>`, String(f.status), f.firstParty ? "first-party" : `third-party (${esc(f.host)})`]))}
    ${notTested("Response schemas, invalid payloads, authorization (IDOR)", "NOT TESTED in this version; planned with Schemathesis-style checks.")}` : notTested("API", "No API calls were recorded."));

  const s7 = section(7, "Infrastructure and architecture", "These need the owner's telemetry; a public URL alone cannot measure them.",
    !isSel("infrastructure") && !isSel("data") ? notSel("Infrastructure, database and data integrity") : tbl(["Area", "Status", "What is needed"], [["Load balancing, failover", "REQUIRES ACCESS", "Topology and health endpoints, or a staging environment"], ["Server CPU and memory", "REQUIRES ACCESS", "Prometheus / cloud metrics during a load test"], ["Database performance, connection pools", "REQUIRES ACCESS", "Database metrics or OpenTelemetry traces"], ["Caching, queues", "REQUIRES ACCESS", "Cache hit ratios and queue depth metrics"]].map((r) => r.map(esc))));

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

  const s10 = section(10, "Reliability and resilience", "Failure scenarios need controlled fault injection in a test environment.",
    !isSel("reliability") ? notSel("Reliability & resilience") : tbl(["Scenario", "Status"], [["Third-party service failure", "NOT TESTED"], ["Network interruption, retries", "NOT TESTED"], ["Database / queue interruption", "REQUIRES ACCESS"], ["Recovery after overload", "NOT TESTED (needs a load test)"]].map((r) => r.map(esc))) +
    `<p class="small">Observed during the run: temporary request failures are re-checked by the next run and resolved automatically when they do not recur.</p>`);

  const shown = d.defects.filter((x) => inScope(x) && (x.seenThisRun || ["OPEN", "REOPENED", "INTERMITTENT"].includes(x.status))).sort((x, y) => SEVS.indexOf(x.severity as never) - SEVS.indexOf(y.severity as never));
  const counted = (x: ReportDefect) => active.includes(x);
  const s11 = section(11, "Verified defect registry", "Each unique defect with its permanent ID. Counted defects are reproduced and first-party; the rest are listed with their status for transparency.",
    shown.map((x) => `<article class="defect ${counted(x) ? "" : "dim"}">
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

  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${esc(d.ids.reportId)} · ${esc(d.site)}</title><style>${CSS}</style><body>${cover}${s1}${s2}${s3}${s4}${s5}${s6}${s7}${s8}${s9}${s10}${s11}${s12}${s13}${s14}${s15}</body></html>`;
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
