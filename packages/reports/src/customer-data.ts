import fs from "node:fs";
import path from "node:path";
import { db } from "@qa/data/db.ts";
import { sessionRegistry, type RunDefect } from "@qa/data/registry.ts";
import { checkConsistency } from "@qa/data/consistency.ts";
import { moduleOf } from "@qa/core/modules.ts";
import { isFirstParty, routeTemplate } from "@qa/core/triage.ts";
import { scanProfile } from "@qa/core/scan-profile.ts";
import type { Defect } from "@qa/data/bus.ts";
import type { CustomerReportData, ReportDefect, Sev } from "./customer-report.ts";

/**
 * Everything the customer report shows, read from the run's own files and the defect registry: the one source of
 * truth for counts. Nothing is estimated; what was not measured stays undefined and the report says so.
 */
const readJson = <T>(f: string, dflt: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
const pct = (xs: number[], p: number) => { if (!xs.length) return undefined; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const tcId = (name: string) => /^(TC-\d+)\s+/.exec(name)?.[1];

export async function customerReportData(ws: string, sid: string, dir: string, targetUrl: string): Promise<CustomerReportData> {
  const host = new URL(targetUrl).hostname.replace(/^www\./, "");
  const reg = await sessionRegistry(ws, sid, dir);
  const summary = readJson<Record<string, any>>(path.join(dir, "summary.json"), {});
  const ex = path.join(dir, "explore");
  const map = readJson<{ pages?: { path: string; links?: unknown[]; buttons?: unknown[]; forms?: { fields?: unknown[] }[] }[]; gaps?: string[] } | null>(path.join(ex, "site-map.json"), null);
  const graph = readJson<{ survey?: { results?: { name: string; result: string; details?: string[]; url?: string }[] }; site?: { journey?: { name: string; result: string }[] }; ai?: unknown } | null>(path.join(ex, "graph.json"), null);
  const cases = new Map(readJson<{ id: string; title: string; expected?: string; steps?: string[] }[]>(path.join(ex, "test-cases.json"), []).map((c) => [c.id, c]));
  const raw = new Map(readJson<Defect[]>(path.join(dir, "defects.json"), []).map((d) => [d.id, d]));
  const shot = (rel?: string) => { if (!rel) return undefined; const f = path.isAbsolute(rel) ? rel : path.join(dir, rel); return fs.existsSync(f) ? `data:image/png;base64,${fs.readFileSync(f).toString("base64")}` : undefined; };

  // Defects: registry rows, with the evidence of the run's raw findings behind each one.
  const all: RunDefect[] = reg?.defects ?? [];
  const defects: ReportDefect[] = all.map((r) => {
    const src = r.defectIds.map((id) => raw.get(id)).filter(Boolean) as Defect[];
    const first = src[0] as (Defect & { expected?: string; actual?: string; steps?: string[]; url?: string }) | undefined;
    const evidence = src.slice(0, 2).flatMap((d) => { const u = shot(d.screenshot); return u ? [{ label: `${r.bug} · ${d.title}`.slice(0, 160), dataUrl: u }] : []; });
    return { module: moduleOf({ category: r.category, check: r.check_id, route: r.route, request: r.request }), bug: r.bug, title: r.title, severity: r.severity as Sev, severityReason: r.severity_reason, status: r.status, statusReason: r.status_reason, category: r.category, firstParty: r.first_party,
      confidence: r.confidence, pages: r.pages, environments: r.environments, firstSeen: r.first_seen, lastSeen: r.last_seen, timesSeen: r.times_seen, seenThisRun: r.seenThisRun, change: r.change,
      expected: first?.expected, actual: first?.actual, steps: first?.steps, url: first?.url, evidence };
  });

  // Coverage: the site map (inspected pages, and pages found but not reached).
  // Files the walk-through listed (llms.txt, sitemaps, documents) are not pages that were missed.
  const gaps = (map?.gaps ?? []).filter((g) => !/: a file\b/.test(g));
  const coverage = map ? {
    pagesInspected: map.pages?.length ?? 0, pagesNotReached: gaps.length, pagesDiscovered: (map.pages?.length ?? 0) + gaps.length,
    elementsDiscovered: (map.pages ?? []).reduce((n, p) => n + (p.links?.length ?? 0) + (p.buttons?.length ?? 0) + (p.forms ?? []).reduce((m, f) => m + (f.fields?.length ?? 0), 0), 0),
    untested: gaps.map((g) => g.replace(/:.*$/, "")),
  } : undefined;

  // Functional: the run's test cases and journey, with the registry defect each failed case became.
  // Accessibility results are per page and rule; they are reported in their own section, not as functional tests.
  const results = (graph?.survey?.results ?? []).filter((r) => (r as { step?: string }).step !== "a11y");
  const failed = results.filter((r) => r.result === "fail");
  const bugFor = (name: string) => { const t = name.replace(/^TC-\d+\s+/, "").toLowerCase(); return all.find((d) => d.seenThisRun && (d.title.toLowerCase().includes(t.slice(0, 40)) || t.includes(d.title.toLowerCase().slice(0, 40))))?.bug; };
  const functional = { total: results.length, passed: results.filter((r) => r.result === "pass").length, failed: failed.length, skipped: results.filter((r) => r.result !== "pass" && r.result !== "fail").length,
    failedRows: failed.map((r) => { const id = tcId(r.name) ?? ""; const c = cases.get(id); return { id, name: c?.title ?? r.name.replace(/^TC-\d+\s+/, ""), expected: c?.expected, actual: (r.details ?? []).join("; ").slice(0, 300), bug: bugFor(r.name) }; }),
    journey: (graph?.site?.journey ?? []).map((j) => ({ name: j.name, result: j.result })) };

  // Performance: Lighthouse pages of this run.
  const performance = [...readJson<{ path: string; scores?: Record<string, number>; metrics?: any; error?: string }[]>(path.join(dir, "lighthouse.json"), []), ...readJson<{ path: string; scores?: Record<string, number>; metrics?: any; error?: string }[]>(path.join(ex, "lighthouse.json"), [])].map((p) => ({ path: p.path, scores: p.scores, metrics: p.metrics, error: p.error }));

  // API: the fetch/XHR calls the browser made.
  const net = readJson<{ method: string; url: string; status?: number; type?: string; ms?: number }[]>(path.join(dir, "network.json"), []).filter((n) => n.type === "xhr" || n.type === "fetch");
  const byClass: Record<string, number> = {};
  for (const n of net) { const k = !n.status ? "failed" : `${String(n.status)[0]}xx`; byClass[k] = (byClass[k] ?? 0) + 1; }
  const api = net.length ? { total: net.length, byClass, p50: pct(net.map((n) => n.ms ?? 0).filter(Boolean), 50), p95: pct(net.map((n) => n.ms ?? 0).filter(Boolean), 95),
    failures: [...new Map(net.filter((n) => !n.status || n.status >= 400).map((n) => { const u = new URL(n.url); return [`${n.method} ${u.hostname} ${routeTemplate(n.url)} ${n.status ?? 0}`,
      { method: n.method, path: routeTemplate(n.url), status: n.status ?? 0, host: u.hostname, firstParty: isFirstParty(u.hostname, { host }) }] as const; })).values()] } : null;

  const sec = readJson<{ findings: { risk: string; title: string; where: string[] }[]; zap: { note: string } } | null>(path.join(dir, "security.json"), null);
  const security = sec ? { ran: true, note: sec.zap.note, findings: sec.findings.map((f) => ({ risk: f.risk, title: f.title, where: f.where.slice(0, 3).join(", ") })) } : { ran: false, note: "Security checks were not selected for this run.", findings: [] };

  // History: every run of this site in the registry; new = first seen in that run, resolved = became RESOLVED in that run.
  const hist = reg ? (await db().query(`
    WITH o AS (SELECT session_id, fingerprint, observed_at, seen, status, scan_profile,
                      lag(status) OVER (PARTITION BY fingerprint ORDER BY observed_at) AS prev
                 FROM app_defect_observations WHERE workspace_id=$1 AND project=$2)
    SELECT o.session_id, coalesce(max(s.run->>'startedAt')::timestamptz, min(o.observed_at)) AS at, count(*) FILTER (WHERE o.seen) AS seen, max(o.scan_profile) AS profile,
           count(*) FILTER (WHERE o.status='RESOLVED' AND coalesce(o.prev,'') <> 'RESOLVED') AS resolved,
           (SELECT count(*) FROM app_defect_registry r WHERE r.workspace_id=$1 AND r.project=$2 AND r.first_session=o.session_id) AS new
      FROM o LEFT JOIN app_test_sessions s ON s.id = o.session_id GROUP BY o.session_id ORDER BY at`, [ws, reg.project])).rows : [];
  const history = hist.map((h) => ({ runId: h.session_id, at: new Date(h.at).toISOString(), seen: Number(h.seen), newCount: Number(h.new), resolvedCount: Number(h.resolved), profile: h.profile ?? undefined, current: h.session_id === sid }));

  const prof = scanProfile(summary.scanProfile ?? (reg as { scanProfile?: string } | undefined)?.scanProfile);
  const c = reg?.counts;
  return {
    ids: { project: reg?.project ?? host, reportId: `RPT-${sid.replace(/^ts_/, "").slice(0, 8).toUpperCase()}`, runId: sid, websiteVersion: summary.appBuild ?? "not exposed by the site", generatedAt: new Date().toISOString() },
    site: host, startedAt: summary.startedAt, durationMs: summary.durationMs, browser: summary.browser, scanProfile: prof.name, scanProfileSummary: prof.summary, model: summary.agent?.model,
    counts: c ? { active: c.active, bySeverity: c.bySeverity as Record<Sev, number>, needsVerification: c.needsVerification + c.notReproduced, suspected: c.suspected, resolved: c.resolved, informational: c.informational, thisRun: c.thisRun }
      : { active: 0, bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 }, needsVerification: 0, suspected: 0, resolved: 0, informational: 0, thisRun: { new: 0, persistent: 0, reopened: 0, resolved: 0 } },
    coverage, functional, performance, api, security, defects, history, consistency: checkConsistency(dir), modules: reg?.modules,
    seo: readJson<CustomerReportData["seo"]>(path.join(dir, "seo.json"), undefined),
  };
}
