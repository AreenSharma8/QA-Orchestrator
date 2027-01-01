import crypto from "node:crypto";
import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import type { Defect } from "@qa/core/events.ts";
import { httpFindingFor } from "@qa/core/http-rule.ts";
import { selectedModules, type ModuleId } from "@qa/core/modules.ts";
import { ACCOUNTING_VERSION, RESULT_SCHEMA_VERSION, type ResultsSnapshot, type TestCaseResult, type TestStatus } from "@qa/core/result-schema.ts";
import { summarize } from "@qa/core/coverage.ts";
import { scanProfile } from "@qa/core/scan-profile.ts";
import { SEO_RULES } from "@qa/core/seo-rules.ts";
import { formatMetric, latencyRules, PAGE_METRICS, percentile, rate, type LatencyMetric, type PageTiming } from "@qa/core/latency-rules.ts";
import { backendHosts, FILE_EXT, routeTemplate } from "@qa/core/triage.ts";
/** The site's backend hosts in a run: those it recorded (summary.json), and those recognised in its fetch/XHR calls (older runs). */
export function runBackendHosts(outDir: string, host: string): string[] {
  const sum = readJson<{ backendHosts?: string[] }>(path.join(outDir, "summary.json"), {});
  const net = readJson<{ url: string; type?: string }[]>(path.join(outDir, "network.json"), []);
  return [...new Set([...(sum.backendHosts ?? []), ...backendHosts(host, net)])].sort();
}

/**
 * Execution accounting (P0, blueprint §2 and §23): every planned test of every selected module, with exactly one terminal
 * state, built from the run's own files. A test that did not run is SKIPPED, BLOCKED or INCONCLUSIVE with its reason;
 * nothing is silently dropped and nothing that did not run is PASSED. Deterministic: the same files give the same
 * results. Written as `results.json` next to the run's other files; the registry, the consistency check and the reports
 * read it.
 */
const readJson = <T>(f: string, dflt: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
const id = (...parts: (string | undefined)[]) => crypto.createHash("sha256").update(parts.map((p) => p ?? "").join("␟")).digest("hex").slice(0, 16);
const caseId = (name: string) => /^(TC-\d+)\b/.exec(name)?.[1];

interface Survey { cases?: { id: string; type: string; title: string; page: string }[]; results?: { step: string; name: string; result: string; details?: string[]; assertions?: { id: string; expected: string; actual: string; passed: boolean }[] }[]; blocked?: { title: string; reason?: string }[]; signUp?: { name: string; result: string; details?: string[] }[] }
interface Graph { survey?: Survey; site?: { journey?: { name: string; result: string; details?: string[] }[]; loginGate?: { name: string; result: string; details?: string[] }[] } | null; findings?: { playbook: string; check: string; description?: string; verification?: { label: string } }[] }

/** Header and traffic rules of the passive security check (runner/websec.ts), matched by their finding titles. */
const SECURITY_RULES: [ruleId: string, title: RegExp, group: "header" | "traffic" | "file"][] = [
  ["csp", /Content Security Policy/i, "header"], ["clickjacking", /anti-clickjacking/i, "header"], ["nosniff", /X-Content-Type-Options/i, "header"],
  ["hsts", /Strict-Transport-Security/i, "header"], ["referrer_policy", /Referrer-Policy/i, "header"], ["server_disclosure", /Server technology or version/i, "header"],
  ["cookie_flags", /^Cookie "/i, "header"],
  ["error_disclosure", /Internal error details/i, "traffic"], ["failure_200", /failures with HTTP 200/i, "traffic"], ["cors_wildcard", /Wildcard CORS/i, "traffic"],
  ["mixed_content", /Mixed content/i, "traffic"], ["secrets_in_url", /Secrets sent in the URL/i, "traffic"], ["login_plain_http", /Login sent over plain HTTP/i, "traffic"],
  ["token_storage", /Session token stored/i, "traffic"],
  ["git_exposed", /Git repository exposed/i, "file"], ["env_exposed", /Environment file exposed/i, "file"], ["ds_store", /folder index exposed/i, "file"],
  ["server_status", /status page exposed/i, "file"], ["security_txt", /No security\.txt/i, "file"],
];
/** SEO page rules grouped as tests (outcomes such as noindex_private and title_js_only belong to their rule's test). */
const SEO_PAGE_TESTS: [ruleId: string, checks: string[]][] = [
  ["crawlable", ["page_blocked"]], ["indexable", ["noindex", "noindex_private"]], ["title", ["title_missing", "title_duplicate", "title_js_only", "title_length"]],
  ["description", ["description_missing", "description_duplicate", "description_js_only"]], ["canonical", ["canonical_invalid", "canonical_missing"]],
  ["viewport", ["viewport_missing"]], ["hreflang", ["hreflang_invalid"]], ["structured_data", ["structured_data_invalid"]], ["links", ["links_not_crawlable"]], ["heading", ["h1_missing"]],
  ["open_graph", ["og_missing"]], ["redirects", ["redirect_chain", "redirect_loop"]], ["duplicate_content", ["duplicate_content"]],
];
const SEO_SITE_TESTS: [ruleId: string, checks: string[]][] = [["robots", ["robots_5xx", "robots_disallow_all", "robots_invalid"]], ["sitemap", ["sitemap_missing", "sitemap_invalid", "sitemap_broken"]]];

export function buildResults(outDir: string, runId: string, host: string, modules?: string[]): ResultsSnapshot {
  const sel = selectedModules(modules ? { modules } : undefined), ex = path.join(outDir, "explore");
  const tests: TestCaseResult[] = [];
  const add = (t: Omit<TestCaseResult, "runId" | "testId" | "assertions" | "evidenceIds"> & Partial<Pick<TestCaseResult, "assertions" | "evidenceIds">>) =>
    tests.push({ runId, testId: id(t.moduleId, t.ruleId, t.routeTemplate, t.target), assertions: [], evidenceIds: [], ...t });
  const g = readJson<Graph | null>(path.join(ex, "graph.json"), null);
  const defects = readJson<Defect[]>(path.join(outDir, "defects.json"), []);

  // ---------------- functional: the walk-through's test cases, sign-up and the journey ----------------
  if (sel.has("functional") && g?.survey) {
    const byCase = new Map<string, NonNullable<Survey["results"]>>();
    for (const r of g.survey.results ?? []) { const c = caseId(r.name); if (c) byCase.set(c, [...(byCase.get(c) ?? []), r]); }
    const notReproduced = new Set((g.findings ?? []).filter((f) => f.verification?.label === "not_reproduced").map((f) => caseId(f.description ?? "")).filter(Boolean));
    for (const c of g.survey.cases ?? []) {
      if (c.type === "a11y") continue; // accounted per page under accessibility
      const rs = byCase.get(c.id) ?? [], fail = rs.find((r) => r.result === "fail"), pass = rs.find((r) => r.result === "pass"), skip = rs.find((r) => r.result === "skipped");
      const why = (skip?.details ?? []).join("; ");
      const status: TestStatus = fail ? (notReproduced.has(c.id) ? "FLAKY" : "FAILED") : pass ? "PASSED" : "SKIPPED";
      add({ moduleId: "functional", ruleId: `case:${c.type}`, routeTemplate: routeTemplate(c.page), target: c.title, title: `${c.id} ${c.title}`, status, source: "rule",
        carriedOver: status === "SKIPPED" && /unchanged/i.test(why) || undefined,
        reason: status === "SKIPPED" ? (why || "not executed: the run ended before this test") : status === "FLAKY" ? "failed, but a re-check in a fresh browser did not reproduce it" : undefined,
        // The case's own assertions when it recorded them (explore/assertions.ts); else its outcome as one assertion.
        assertions: (fail ?? pass)?.assertions?.map((a) => ({ id: a.id, expected: a.expected, actual: a.actual, passed: a.passed }))
          ?? (fail ? [{ id: "outcome", passed: false, message: (fail.details ?? []).join("; ").slice(0, 300) }] : pass ? [{ id: "outcome", passed: true }] : []) });
    }
    for (const b of g.survey.blocked ?? []) add({ moduleId: "functional", ruleId: "plan_item", target: b.title, title: b.title, status: "BLOCKED", reason: b.reason ?? "no matching page or control on the site", source: "plan" });
    for (const s of g.survey.signUp ?? []) add({ moduleId: "functional", ruleId: "signup", target: s.name, title: `Sign-up · ${s.name}`, status: s.result === "pass" ? "PASSED" : s.result === "fail" ? "FAILED" : "SKIPPED", reason: s.result === "skipped" ? (s.details ?? []).join("; ") || "skipped" : undefined, source: "rule" });
    for (const j of g.site?.journey ?? []) add({ moduleId: "functional", ruleId: "journey", target: j.name, title: `Journey · ${j.name}`, status: j.result === "pass" ? "PASSED" : j.result === "fail" ? "FAILED" : "SKIPPED", reason: j.result === "skipped" ? (j.details ?? []).join("; ") || "skipped" : undefined, source: "rule" });
  }

  // ---------------- functional: off-site links (runner/external-links.ts), one test per unique target ----------------
  if (sel.has("functional")) {
    const lk = readJson<{ ran?: boolean; results?: { url: string; text: string; pages: string[]; result: string; note: string }[] } | null>(path.join(outDir, "links.json"), null);
    for (const r of lk?.results ?? []) {
      const status: TestStatus = r.result === "ok" || r.result === "restricted" ? "PASSED" : r.result === "broken" ? "FAILED" : r.result === "inconclusive" ? "INCONCLUSIVE" : "SKIPPED";
      add({ moduleId: "functional", ruleId: "link:offsite", routeTemplate: routeTemplate(r.pages[0] ?? "/"), target: r.url, title: `Off-site link · ${r.text || r.url}`, status, source: "rule",
        reason: status === "SKIPPED" || status === "INCONCLUSIVE" ? r.note : undefined, assertions: [{ id: "link_opens", expected: "an answer below 400", actual: r.note, passed: status === "PASSED" }] });
    }
  }

  // ---------------- functional: pages opened again as a refresh does (runner/refresh-check.ts) ----------------
  if (sel.has("functional")) {
    const rf = readJson<{ checked?: string[]; broken?: string[] } | null>(path.join(outDir, "refresh.json"), null);
    for (const p of rf?.checked ?? []) {
      const ok = !rf!.broken?.includes(p);
      add({ moduleId: "functional", ruleId: "routing:refresh_404", routeTemplate: routeTemplate(p), target: p, title: `${p} opens again after a refresh`, status: ok ? "PASSED" : "FAILED", source: "rule",
        assertions: [{ id: "opens_after_refresh", expected: "the same page", actual: ok ? "the page opened" : "HTTP 404", passed: ok }] });
    }
  }

  // ---------------- functional: the AI's quests for this site (agent.ts planQuests; run in the fixed loop) ----------------
  if (sel.has("functional")) {
    const qs = readJson<{ agent?: { quests?: { id: string; goal: string; kind: string; startPath: string; successCriteria: string; outcome: string; reason: string; bugs: string[] }[] } }>(path.join(outDir, "summary.json"), {}).agent?.quests ?? [];
    for (const q of qs) {
      const st: TestStatus = q.outcome === "pass" || q.outcome === "done" ? "PASSED" : q.outcome === "fail" ? "FAILED" : q.outcome === "blocked" ? "BLOCKED" : q.outcome === "planned" || q.outcome === "replaced" ? "SKIPPED" : "INCONCLUSIVE";
      add({ moduleId: "functional", ruleId: `quest:${q.kind}`, routeTemplate: routeTemplate(q.startPath), target: q.goal, title: `Quest ${q.id} · ${q.goal}`, source: "ai-plan", status: st,
        advisory: st === "FAILED" || undefined, // an AI verdict: reported for review, never a confirmed defect on its own
        reason: st === "PASSED" || st === "FAILED" ? undefined : q.outcome === "planned" ? "the run ended before this quest" : q.reason || q.outcome,
        assertions: [{ id: "success_criteria", expected: q.successCriteria, actual: q.reason, passed: st === "PASSED" }, ...(q.bugs.length ? [{ id: "no_errors_while_running", expected: "no server or script error while the quest ran", actual: q.bugs.slice(0, 5), passed: false }] : [])] });
    }
  }

  // ---------------- accessibility: axe-core on each inspected page ----------------
  const map = readJson<{ pages?: { path: string; light?: boolean; a11y?: { violations: number; rules: string[]; error?: string }; timing?: PageTiming }[] } | null>(path.join(ex, "site-map.json"), null);
  if (sel.has("accessibility") && map) for (const p of map.pages ?? []) {
    if (FILE_EXT.test(p.path)) continue;
    const a = p.a11y, route = routeTemplate(p.path);
    add({ moduleId: "accessibility", ruleId: "axe:wcag2aa", routeTemplate: route, target: p.path, title: `axe-core on ${p.path}`, source: "rule",
      status: !a ? "SKIPPED" : a.error ? "INCONCLUSIVE" : a.violations ? "FAILED" : "PASSED",
      reason: !a ? (p.light ? "light check: one page of a template, the template's sample pages were inspected" : "axe-core did not run on this page in this run") : a.error ? `axe-core could not run: ${a.error}` : undefined,
      carriedOver: !a && p.light ? true : undefined,
      assertions: a && !a.error ? [{ id: "no_violations", expected: 0, actual: a.violations, passed: !a.violations, message: a.rules.join(", ") || undefined }] : [] });
  }

  // ---------------- SEO: each page rule, robots.txt and the sitemap ----------------
  const seo = readJson<{ pages?: { path: string; error?: string }[]; checks?: string[]; unanswered?: string[] } | null>(path.join(outDir, "seo.json"), null);
  if (sel.has("seo") && seo) {
    const found = defects.filter((d) => d.origin?.playbook === "seo").map((d) => ({ check: d.origin!.check!, path: (() => { try { return new URL(d.url).pathname; } catch { return d.url; } })() }));
    const outcome = (checks: string[], at?: string) => {
      const hits = found.filter((f) => checks.includes(f.check) && (at === undefined || f.path === at));
      const real = hits.filter((h) => SEO_RULES[h.check]?.severity !== "INFO");
      // A suggestion (an optional item missing, an INFO rule) leaves the rule PASSED, with the suggestion noted.
      return { status: (real.length ? "FAILED" : "PASSED") as TestStatus, advisory: false, message: real.length ? real.map((h) => h.check).join(", ") : hits.length ? `suggestion: ${[...new Set(hits.map((h) => h.check))].join(", ")}` : undefined };
    };
    if (!seo.pages?.length && seo.unanswered) add({ moduleId: "seo", ruleId: "seo:pages", title: "SEO · page checks", status: "SKIPPED", reason: "no page was read: the site did not answer in time", source: "rule" });
    for (const [rule, checks] of SEO_SITE_TESTS) {
      if (seo.checks && !checks.some((x) => seo.checks!.includes(x))) { add({ moduleId: "seo", ruleId: `seo:${rule}`, title: `SEO · ${rule}`, status: "INCONCLUSIVE", reason: "the site did not answer this check", source: "rule" }); continue; } const o = outcome(checks); add({ moduleId: "seo", ruleId: `seo:${rule}`, title: `SEO · ${rule}`, status: o.status, advisory: o.advisory || undefined, source: "rule", assertions: [{ id: rule, passed: o.status === "PASSED", message: o.message }] }); }
    // Only the rules this run's checker had (seo.json lists them): a rule added later is not "passed" by an older run.
    const had = (checks: string[]) => !seo.checks || checks.some((c) => seo.checks!.includes(c));
    for (const p of seo.pages ?? []) for (const [rule, checks] of SEO_PAGE_TESTS.filter(([, c]) => had(c))) {
      if (p.error) { add({ moduleId: "seo", ruleId: `seo:${rule}`, routeTemplate: routeTemplate(p.path), target: p.path, title: `SEO · ${rule} on ${p.path}`, status: "INCONCLUSIVE", reason: `the page did not load (${p.error})`, source: "rule" }); continue; }
      const o = outcome(checks, p.path);
      add({ moduleId: "seo", ruleId: `seo:${rule}`, routeTemplate: routeTemplate(p.path), target: p.path, title: `SEO · ${rule} on ${p.path}`, status: o.status, advisory: o.advisory || undefined, source: "rule", assertions: [{ id: rule, passed: o.status === "PASSED", message: o.message }] });
    }
  }

  // ---------------- security: header and traffic rules, OWASP ZAP, the login gate ----------------
  const sec = readJson<{ zap?: { ran: boolean; note: string }; findings?: { risk: string; title: string; source: string }[] } | null>(path.join(outDir, "security.json"), null);
  if (sel.has("security")) {
    if (sec) {
      for (const [rule, re, group] of SECURITY_RULES) {
        if (group === "file" && !(sec as { filesChecked?: boolean }).filesChecked) continue; // runs before this check existed
        if (group === "header" && (sec as { headersChecked?: boolean }).headersChecked === false) { add({ moduleId: "security", ruleId: `sec:${group}:${rule}`, title: `Security · ${rule.replace(/_/g, " ")}`, status: "INCONCLUSIVE", reason: "the site did not answer the header check", source: "rule" }); continue; }
        const hits = (sec.findings ?? []).filter((f) => re.test(f.title) && (group === "header" ? /header/i.test(f.source) : group === "file" ? /file/i.test(f.source) : /traffic/i.test(f.source)));
        add({ moduleId: "security", ruleId: `sec:${group}:${rule}`, title: `Security · ${rule.replace(/_/g, " ")}`, status: hits.length ? "FAILED" : "PASSED", source: "rule",
          advisory: hits.length > 0 && hits.every((h) => h.risk === "Info") || undefined, assertions: [{ id: rule, passed: !hits.length, message: hits.map((h) => h.title).join("; ") || undefined }] });
      }
      // Input reflection: active, so a test only when the plan carries an authorization; otherwise not applicable here.
      const inp = (sec as { input?: { ran: boolean; note: string; probed: string[] } }).input;
      if (inp?.ran) { const hits = (sec.findings ?? []).filter((f) => /input/i.test(f.source));
        add({ moduleId: "security", ruleId: "sec:input:reflection", title: "Security · input reflection (authorized)", source: "rule", status: inp.probed.length ? (hits.length ? "FAILED" : "PASSED") : "INCONCLUSIVE",
          reason: inp.probed.length ? undefined : "the site's links carry no query parameters to probe", assertions: [{ id: "escaped", expected: "every probed parameter is escaped in the page", actual: hits.length ? hits.map((h) => h.title).join("; ") : `${inp.probed.length} parameter(s) escaped`, passed: !hits.length }] }); }
      const zapHits = (sec.findings ?? []).filter((f) => /zap/i.test(f.source));
      add({ moduleId: "security", ruleId: "sec:zap:baseline", title: "Security · OWASP ZAP baseline (passive)", source: "rule",
        status: !sec.zap?.ran ? "INCONCLUSIVE" : zapHits.length ? "FAILED" : "PASSED", reason: !sec.zap?.ran ? sec.zap?.note ?? "OWASP ZAP did not run" : undefined,
        advisory: zapHits.length > 0 && zapHits.every((h) => h.risk === "Info" || h.risk === "Low") || undefined });
    } else add({ moduleId: "security", ruleId: "sec:passive", title: "Security · passive checks", status: "SKIPPED", reason: "the security check did not run (the run ended before it, or the security part was not included)", source: "rule" });
    for (const r of g?.site?.loginGate ?? []) add({ moduleId: "security", ruleId: "sec:login_gate", routeTemplate: routeTemplate(r.name.replace(/^Signed out:\s*/, "")), target: r.name, title: `Login gate · ${r.name}`, status: r.result === "pass" ? "PASSED" : r.result === "fail" ? "FAILED" : "SKIPPED", reason: r.result === "skipped" ? "skipped" : undefined, source: "rule" });
  }

  // ---------------- performance: Lighthouse per measured page (measurements: advisory) ----------------
  if (sel.has("performance")) {
    const lh = [...readJson<{ path: string; error?: string }[]>(path.join(outDir, "lighthouse.json"), []), ...readJson<{ path: string; error?: string }[]>(path.join(ex, "lighthouse.json"), [])];
    const poor = new Set(defects.filter((d) => d.origin?.playbook === "perf" || /^Page speed · /.test(d.title)).map((d) => routeTemplate(d.url)));
    for (const p of lh) add({ moduleId: "performance", ruleId: "lighthouse", routeTemplate: routeTemplate(p.path), target: p.path, title: `Lighthouse on ${p.path}`, source: "measurement",
      status: p.error ? (/time is nearly up/i.test(p.error) ? "SKIPPED" : "INCONCLUSIVE") : poor.has(routeTemplate(p.path)) ? "FAILED" : "PASSED", advisory: !p.error && poor.has(routeTemplate(p.path)) || undefined, reason: p.error });
    // The latency engine: each measured page (the main window's measurement wins over a walk-through tab's), one test
    // per metric, judged by core/latency-rules.ts. Lab measurements: a poor value is advisory, never a confirmed defect.
    const timings = new Map<string, PageTiming>();
    for (const t of map?.pages ?? []) if (t.timing && !FILE_EXT.test(t.path)) timings.set(routeTemplate(t.path), t.timing);
    for (const t of readJson<PageTiming[]>(path.join(outDir, "latency.json"), [])) timings.set(routeTemplate(t.path), t);
    const rules = latencyRules();
    for (const [route, t] of timings) for (const m of PAGE_METRICS) {
      const base = { moduleId: "performance" as const, ruleId: `latency:${m.replace(/Ms$/, "")}`, routeTemplate: route, target: t.path, title: `${rules[m].label} · ${t.path}`, source: "measurement" as const };
      if (t.unreliable && m !== "cls") { add({ ...base, status: "INCONCLUSIVE", reason: `not judged: ${t.unreliable}` }); continue; }
      if (m === "readyMs" && t.readyTimeout) {
        // The main window waits past the limit, so not ready there is a measured fail; a walk-through tab waits less: unknown.
        if (t.where === "main" || t.maxWaitMs > rules.readyMs.poor) add({ ...base, status: "FAILED", advisory: true, assertions: [{ id: "ready", expected: `≤ ${formatMetric(m, rules.readyMs.poor)}`, actual: `not ready after ${formatMetric(m, t.maxWaitMs)}`, passed: false, message: t.pending?.length ? `the site's own requests still running: ${t.pending.join(", ")}` : "the page had not finished loading (no load event)" }] });
        else add({ ...base, status: "INCONCLUSIVE", reason: `not ready within the walk-through's ${formatMetric(m, t.maxWaitMs)} wait (the limit is ${formatMetric(m, rules.readyMs.poor)}; the page was not measured in the main window)` });
        continue;
      }
      const v = t[m as keyof PageTiming] as number | undefined;
      if (v === undefined) { add({ ...base, status: "INCONCLUSIVE", reason: m === "cls" ? "this browser does not report layout shifts" : (m === "fcpMs" || m === "lcpMs") && t.paintNote ? `paint times could not be trusted: ${t.paintNote}` : `the browser did not report ${rules[m].label}` }); continue; }
      const r = rate(m as LatencyMetric, v);
      add({ ...base, status: r === "poor" ? "FAILED" : "PASSED", advisory: r === "poor" || undefined,
        assertions: [{ id: m, expected: `≤ ${formatMetric(m as LatencyMetric, rules[m].good)} good, ≤ ${formatMetric(m as LatencyMetric, rules[m].poor)} acceptable`, actual: formatMetric(m as LatencyMetric, v), passed: r !== "poor", message: r.replace("_", " ") }] });
    }
    // INP from the run's own interactions (interaction.json): one test per page that was interacted with; a run that
    // clicked nothing records INP as not measured, never as passed.
    const ix = readJson<{ measured?: boolean; note?: string; pages?: { path: string; interactions: number; inpMs: number; rating: string; slowest: { target: string; ms: number } }[] } | null>(path.join(outDir, "interaction.json"), null);
    if (ix && !ix.measured) add({ moduleId: "performance", ruleId: "latency:inp", title: "Interaction to Next Paint (INP)", status: "SKIPPED", reason: ix.note ?? "no interactions in this run", source: "measurement" });
    for (const p of ix?.pages ?? []) add({ moduleId: "performance", ruleId: "latency:inp", routeTemplate: routeTemplate(p.path), target: p.path, title: `${rules.inpMs.label} · ${p.path}`, source: "measurement",
      status: p.rating === "poor" ? "FAILED" : "PASSED", advisory: p.rating === "poor" || undefined,
      assertions: [{ id: "inpMs", expected: `≤ ${rules.inpMs.good} ms good, ≤ ${rules.inpMs.poor} ms acceptable`, actual: `${p.inpMs} ms over ${p.interactions} interaction(s); slowest "${p.slowest.target}" ${p.slowest.ms} ms`, passed: p.rating !== "poor", message: p.rating.replace("_", " ") }] });
    if (!lh.length && !timings.size) add({ moduleId: "performance", ruleId: "lighthouse", title: "Lighthouse", status: "SKIPPED", reason: "Lighthouse did not measure any page (the scan profile measures none, or the run ended first)", source: "measurement" });
  }

  // ---------------- API: each first-party endpoint the browser called ----------------
  if (sel.has("api")) {
    const site = host.replace(/^www\./, ""), also = runBackendHosts(outDir, host);
    const net = readJson<{ method: string; url: string; status?: number; type?: string; failure?: string; ms?: number }[]>(path.join(outDir, "network.json"), []).filter((n) => n.type === "xhr" || n.type === "fetch");
    const byEndpoint = new Map<string, typeof net>();
    for (const n of net) { let h = ""; try { h = new URL(n.url).hostname.replace(/^www\./, ""); } catch { continue; } if (h !== site && !h.endsWith(`.${site}`) && !also.includes(h)) continue; const k = `${n.method} ${h === site ? "" : h}${routeTemplate(n.url)}`; byEndpoint.set(k, [...(byEndpoint.get(k) ?? []), n]); }
    for (const [k, calls] of byEndpoint) {
      // Response time per endpoint: p50 / p95 / p99 of the calls that answered, judged against the p95 budget (a setting).
      const ms = calls.filter((n) => n.status && n.ms !== undefined).map((n) => n.ms!);
      if (ms.length) {
        const p95 = percentile(ms, 95)!, r = rate("apiP95Ms", p95), b = latencyRules().apiP95Ms;
        add({ moduleId: "api", ruleId: "http:latency", routeTemplate: routeTemplate(calls[0].url), target: k, title: `API response time · ${k}`, source: "measurement", status: r === "poor" ? "FAILED" : "PASSED", advisory: r === "poor" || undefined,
          assertions: [{ id: "p95", expected: `p95 ≤ ${formatMetric("apiP95Ms", b.good)} (budget), ≤ ${formatMetric("apiP95Ms", b.poor)} acceptable`, actual: { p50: percentile(ms, 50), p95, p99: percentile(ms, 99), calls: ms.length }, passed: r !== "poor", message: r.replace("_", " ") }] });
      }
      const bad = calls.filter((n) => httpFindingFor({ method: n.method, path: "", status: n.status ?? 0, type: n.type ?? "fetch", failure: n.failure, hasResponse: !!n.status }));
      add({ moduleId: "api", ruleId: "http:status", routeTemplate: routeTemplate(calls[0].url), target: k, title: `API · ${k}`, status: bad.length ? "FAILED" : "PASSED", source: "rule",
        assertions: [{ id: "no_error_status", expected: "< 400 (401 allowed)", actual: bad.map((b) => b.status || b.failure || 0).slice(0, 5), passed: !bad.length, message: `${calls.length} call(s)` }] });
    }
    if (!byEndpoint.size) add({ moduleId: "api", ruleId: "http:status", title: "API · calls observed", status: "SKIPPED", reason: "no first-party API calls were observed", source: "rule" });
    // Contract testing (runner/api/contract.ts): each documented operation is a test. Without a description it is not
    // applicable (no tests); a description that was given but could not be read is a test that did not run.
    const ct = readJson<{ ran?: boolean; given?: boolean; note?: string; source?: string; results?: { operation: string; path: string; assertions: { id: string; status: string; expected: string; actual: string }[] }[]; notExercised?: { operation: string; safe: boolean }[] } | null>(path.join(outDir, "contract.json"), null);
    if (ct?.ran) {
      for (const r of ct.results ?? []) {
        const failed = r.assertions.some((a) => a.status === "FAILED"), passed = r.assertions.some((a) => a.status === "PASSED");
        add({ moduleId: "api", ruleId: "contract", routeTemplate: r.path, target: r.operation, title: `API contract · ${r.operation}`, source: "rule",
          status: failed ? "FAILED" : passed ? "PASSED" : "INCONCLUSIVE", reason: !failed && !passed ? "no assertion could be evaluated (undocumented status or no JSON body)" : undefined,
          assertions: r.assertions.map((a) => ({ id: a.id, expected: a.expected, actual: a.actual, passed: a.status !== "FAILED", ...(a.status === "NOT_EVALUATED" ? { notEvaluated: true } : {}) })) });
      }
      for (const n of ct.notExercised ?? []) add({ moduleId: "api", ruleId: "contract", routeTemplate: n.operation.split(" ")[1], target: n.operation, title: `API contract · ${n.operation}`, source: "rule",
        ...(n.safe ? { status: "SKIPPED" as const, reason: "documented, but not called by the pages this run opened" } : { status: "BLOCKED" as const, reason: "an unsafe method: the contract check never sends it; it needs an authorized test environment and test data" }) });
    } else if (ct?.given) add({ moduleId: "api", ruleId: "contract", title: "API contract", status: "SKIPPED", reason: ct.note ?? "the API description could not be read", source: "rule" });
  }

  // ---------------- cross-browser: each grid cell, and each page the page limit skipped ----------------
  const grid = readJson<{ pagesSkipped?: string[]; cells?: { id: string; status: string; issues?: number; error?: string; isolation?: string; pages?: number; pagesDone?: number }[] } | null>(path.join(outDir, "grid.json"), null);
  if (sel.has("crossBrowser")) {
    if (grid) {
      for (const c of grid.cells ?? []) add({ moduleId: "crossBrowser", ruleId: "grid:cell", target: c.id, title: `Grid · ${c.id}${c.isolation === "local" ? " (local process, not sandboxed)" : ""}${c.pagesDone !== undefined && c.pagesDone < (c.pages ?? 0) ? ` (${c.pagesDone} of ${c.pages} pages; the rest come first next time)` : ""}`, source: "rule",
        status: c.status === "done" ? (c.issues ? "FAILED" : "PASSED") : c.status === "error" ? "BLOCKED" : "SKIPPED",
        reason: c.status === "done" ? undefined : c.status === "error" ? `the cell could not run (runner failure, not a website defect)${c.error ? `: ${c.error}` : ""}` : "not run: the run's time ended", assertions: c.status === "done" ? [{ id: "no_issues", expected: 0, actual: c.issues ?? 0, passed: !c.issues }] : [] });
      for (const p of grid.pagesSkipped ?? []) add({ moduleId: "crossBrowser", ruleId: "grid:page", routeTemplate: routeTemplate(p), target: p, title: `Grid · ${p}`, status: "SKIPPED", reason: "beyond the grid's page limit in Settings", source: "rule" });
    } else {
      // The reason it did not run, as precisely as the run's files tell it.
      const prof = scanProfile(readJson<{ scanProfile?: string }>(path.join(outDir, "summary.json"), {}).scanProfile);
      const reason = !prof.grid ? `the ${prof.label} profile does not include the cross-browser grid (Standard and Full scans do)`
        : "the cross-browser grid did not run (turned off in Settings, or the run's time limit was reached first)";
      add({ moduleId: "crossBrowser", ruleId: "grid:cell", title: "Grid", status: "SKIPPED", reason, source: "rule" });
    }
  }

  // ---------------- visual: each UI review check (a review: advisory) ----------------
  const ui = readJson<{ label: string; url: string; checks: { name: string; status: string; detail: string; module?: "accessibility" | "visual" }[] }[]>(path.join(outDir, "ui.json"), []);
  // Operated accessibility checks of the UI review (keyboard, focus, reflow): tests of the Accessibility module.
  if (sel.has("accessibility")) for (const p of ui) for (const c of p.checks.filter((x) => x.module === "accessibility"))
    add({ moduleId: "accessibility", ruleId: `kbd:${c.name.replace(/\s*\(.*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, routeTemplate: routeTemplate(p.url), target: p.label, title: `${c.name} · ${p.label}`, source: "rule",
      status: c.status === "issue" ? "FAILED" : c.status === "info" ? "INCONCLUSIVE" : "PASSED", reason: c.status === "info" ? c.detail : undefined, assertions: [{ id: "check", passed: c.status !== "issue", message: c.detail.slice(0, 200) }] });
  if (sel.has("visual")) {
    for (const p of ui) for (const c of p.checks.filter((x) => x.module !== "accessibility")) add({ moduleId: "visual", ruleId: `ui:${c.name.replace(/\s*\(.*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, routeTemplate: routeTemplate(p.url), target: p.label, title: `${c.name} · ${p.label}`, source: "rule",
      status: c.status === "issue" ? "FAILED" : "PASSED", advisory: c.status === "issue" || undefined, assertions: [{ id: "check", passed: c.status !== "issue", message: c.detail.slice(0, 200) }] });
    // Visual baselines (runner/visual-baseline.ts): each grid capture against the site's approved one.
    const vb = readJson<{ results?: { cell: string; route: string; status: string; ratio?: number; diff?: string }[] } | null>(path.join(outDir, "visual-baseline.json"), null);
    for (const b of vb?.results ?? []) add({ moduleId: "visual", ruleId: "visual:baseline", routeTemplate: routeTemplate(b.route), target: `${b.cell} ${b.route}`, title: `Visual baseline · ${b.route} · ${b.cell}`, source: "rule",
      status: b.status === "same" ? "PASSED" : b.status === "new" ? "INCONCLUSIVE" : "FAILED", advisory: b.status === "changed" || b.status === "size-changed" || undefined,
      reason: b.status === "new" ? "no approved baseline yet: review this run's captures and approve them to set it" : undefined,
      assertions: b.status === "new" ? [] : [{ id: "pixels", expected: "at most 0.2 % of pixels differ from the approved baseline", actual: b.status === "size-changed" ? "the page size changed" : `${((b.ratio ?? 0) * 100).toFixed(2)} % differ`, passed: b.status === "same" }],
      evidenceIds: b.diff ? [b.diff] : [] });
    if (!ui.length) add({ moduleId: "visual", ruleId: "ui:review", title: "UI review", status: "SKIPPED", reason: "no page was reviewed on a phone and a desktop in this run", source: "rule" });
  }

  // ---------------- reliability: browser-side fault scenarios (runner/resilience.ts) ----------------
  if (sel.has("reliability")) for (const r of readJson<{ scenario: string; path: string; intercepted: number; error?: string; assertions: { id: string; expected: string; actual: string; passed: boolean; advisory?: boolean }[] }[]>(path.join(outDir, "reliability.json"), [])) {
    const hard = r.assertions.filter((a) => !a.advisory);
    add({ moduleId: "reliability", ruleId: `rel:${r.scenario}`, routeTemplate: routeTemplate(r.path), target: r.path, title: `Resilience · ${r.scenario.replace(/_/g, " ")} · ${r.path}`, source: "rule",
      status: r.error || !hard.length ? "INCONCLUSIVE" : hard.every((a) => a.passed) ? "PASSED" : "FAILED", reason: r.error ? `the scenario could not run: ${r.error}` : !hard.length ? "no assertion was made" : undefined,
      assertions: r.assertions.map((a) => ({ id: a.id, expected: a.expected, actual: a.actual, passed: a.passed, ...(a.advisory ? { message: "recommendation" } : {}) })) });
  }
  // ---------------- load: the approved profile (runner/load.ts), or BLOCKED with the reason ----------------
  if (sel.has("load")) {
    const l = readJson<{ ran: boolean; note: string; mode?: string; requests?: number; errorRatePct?: number; rps?: number; p95Ms?: number; stoppedBy?: string; stoppedAtUsers?: number; unreliable?: string } | null>(path.join(outDir, "load.json"), null);
    if (l && !l.ran) add({ moduleId: "load", ruleId: "load:approved_profile", title: "Load test", status: "BLOCKED", reason: l.note, source: "rule" });
    else if (l) add({ moduleId: "load", ruleId: `load:${l.mode}`, title: `Load test · ${l.mode}`, source: "measurement", status: l.stoppedBy === "duration" ? "PASSED" : l.unreliable ? "INCONCLUSIVE" : "FAILED", reason: l.stoppedBy !== "duration" ? l.unreliable : undefined,
      assertions: [{ id: "held_the_profile", expected: "the approved profile runs to its end without reaching a stop threshold", actual: `${l.note}; ${l.requests} request(s), ${l.rps}/s, ${l.errorRatePct}% errors, p95 ${l.p95Ms ?? "?"} ms`, passed: l.stoppedBy === "duration" }] });
  }

  // ---------------- data: read-only integrity checks (runner/db/postgres.ts) ----------------
  if (sel.has("data")) {
    const d = readJson<{ ran: boolean; note: string; checks?: string[]; findings?: { check: string; object: string; detail: string }[] } | null>(path.join(outDir, "data.json"), null);
    if (d?.ran) for (const c of d.checks ?? []) { const hits = (d.findings ?? []).filter((f) => f.check === c);
      add({ moduleId: "data", ruleId: `data:${c}`, title: `Database · ${c.replace(/_/g, " ")}`, source: "rule", status: hits.length ? "FAILED" : "PASSED", assertions: [{ id: c, passed: !hits.length, actual: hits.map((h) => h.object).slice(0, 8), message: hits[0]?.detail }] }); }
    else if (d) add({ moduleId: "data", ruleId: "data:connection", title: "Database checks", status: "SKIPPED", reason: d.note, source: "rule" });
  }
  // ---------------- infrastructure: the owner's telemetry during the run (runner/telemetry.ts) ----------------
  if (sel.has("infrastructure")) {
    const t = readJson<{ ran: boolean; note: string; series?: { id: string; ok: boolean; note?: string; max?: number; points: number }[]; findings?: { id: string; detail: string }[] } | null>(path.join(outDir, "telemetry.json"), null);
    const by: Record<string, string> = { targets_up: "target_down", cpu: "cpu_saturated", error_ratio: "server_errors" };
    if (t?.ran) for (const s of t.series ?? []) { const hit = (t.findings ?? []).find((f) => f.id === by[s.id]);
      add({ moduleId: "infrastructure", ruleId: `infra:${s.id}`, title: `Infrastructure · ${s.id.replace(/_/g, " ")}`, source: "measurement",
        status: !s.ok || !s.points ? "INCONCLUSIVE" : hit ? "FAILED" : "PASSED", reason: !s.ok ? `the query failed: ${s.note}` : !s.points ? "no data for the run's period" : undefined,
        assertions: s.points ? [{ id: s.id, passed: !hit, actual: s.max, message: hit?.detail ?? (by[s.id] ? undefined : "reported, no verdict") }] : [] }); }
    else if (t) add({ moduleId: "infrastructure", ruleId: "infra:connection", title: "Infrastructure telemetry", status: "SKIPPED", reason: t.note, source: "rule" });
  }

  // A selected module this version can run, that produced no test at all, is accounted for too: never a silent absence.
  const NO_RUN: Partial<Record<ModuleId, string>> = { functional: "the walk-through did not run in this session", accessibility: "axe-core did not run (the walk-through did not reach any page)", seo: "the SEO checks did not run (the run ended before them)", reliability: "the fault scenarios did not run (the run ended before them)", load: "the load step did not run (the run ended before it)" };
  for (const [m, why] of Object.entries(NO_RUN) as [ModuleId, string][]) if (sel.has(m) && !tests.some((t) => t.moduleId === m)) add({ moduleId: m, ruleId: `${m}:run`, title: `${m} checks`, status: "SKIPPED", reason: why, source: "rule" });

  tests.sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.ruleId.localeCompare(b.ruleId) || (a.target ?? "").localeCompare(b.target ?? ""));
  const coverage: ResultsSnapshot["coverage"] = {};
  for (const m of [...new Set(tests.map((t) => t.moduleId))]) coverage[m] = summarize(tests.filter((t) => t.moduleId === m));
  return { schemaVersion: RESULT_SCHEMA_VERSION, accountingVersion: ACCOUNTING_VERSION, runId, generatedAt: new Date().toISOString(), tests, coverage };
}

export function writeResults(outDir: string, snap: ResultsSnapshot) { writeSteady(path.join(outDir, "results.json"), JSON.stringify(snap, null, 2)); }
export const readResults = (outDir: string) => readJson<ResultsSnapshot | null>(path.join(outDir, "results.json"), null);
export type { ModuleId };
