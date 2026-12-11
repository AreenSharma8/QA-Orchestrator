import fs from "node:fs";
import path from "node:path";
import type { Defect } from "@qa/core/events.ts";
import {
  ACTIVE, coveredBy, emptyCoverage, groupRun, MANUAL, nextStatus, normalizeText, routeTemplate, triage, TRIAGE_VERSION,
  type Candidate, type Category, type Confidence, type HistoryEntry, type Lifecycle, type RunCoverage, type Severity, type Triaged,
} from "@qa/core/triage.ts";
import { db } from "./db.ts";
import { MODULES, moduleOf, moduleStatus, runnable, selectedModules, type ModuleId, type ModuleStatus, type Support } from "@qa/core/modules.ts";

/**
 * The persistent defect registry (one source of truth for the dashboard, history, PDF and Jira).
 *
 * After every run, `reconcileRun()` triages the run's raw defects (live checks, explore engine, Lighthouse, grid),
 * groups them by fingerprint, and updates the project's registry: new defects get the next permanent number
 * (BUG-0001…), known ones keep theirs, and the lifecycle moves only on evidence. A defect the run did not see is
 * RESOLVED only when the run covered the same place with the same kind of check; otherwise it keeps its status.
 */
export interface RegistryRow {
  workspace_id: string; project: string; fingerprint: string; bug_no: number; category: Category; check_id: string; title: string;
  severity: Severity; severity_reason: string; status: Lifecycle; status_reason: string; manual: boolean; confidence: Confidence; first_party: boolean;
  route: string; element: string; request: Triaged["request"] | null; pages: string[]; environments: string[]; history: HistoryEntry[];
  times_seen: number; first_seen: string; last_seen: string | null; first_session: string; last_session: string | null; triage_version: string; updated_at: string;
}
export interface RunDefect extends RegistryRow { bug: string; seenThisRun: boolean; change: "new" | "reopened" | "resolved" | "persistent" | "unchanged"; defectIds: string[] }
export interface RegistryCounts {
  /** Confirmed, active, counted defects: OPEN / REOPENED / INTERMITTENT, first-party, not INFO, not a suggestion or measurement. */
  active: number; bySeverity: Record<Severity, number>;
  needsVerification: number; suspected: number; notReproduced: number; resolved: number; falsePositive: number; wontFix: number;
  /** Informational: third-party errors, suggestions, AI checks, performance measurements. */
  informational: number; total: number;
  thisRun: { seen: number; new: number; reopened: number; resolved: number; persistent: number };
}
export const bugId = (n: number) => `BUG-${String(n).padStart(4, "0")}`;

const readJson = <T>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return d; } };

/** What the run in `outDir` actually checked, read from its own files. */
export function coverageOf(outDir: string): RunCoverage {
  const c = emptyCoverage();
  const summary = readJson<{ pages?: (string | { url: string })[] }>(path.join(outDir, "summary.json"), {});
  for (const p of summary.pages ?? []) c.visited.add(routeTemplate(typeof p === "string" ? p : p.url));
  for (const n of readJson<{ url: string; method: string; status?: number; type?: string }[]>(path.join(outDir, "network.json"), [])) {
    let host = ""; try { host = new URL(n.url).hostname; } catch { continue; }
    if (n.type === "document") c.visited.add(routeTemplate(n.url));
    if (n.status && n.status < 400) c.okRequests.add(`${n.method} ${host} ${routeTemplate(n.url)}`);
  }
  const ex = path.join(outDir, "explore");
  const map = readJson<{ pages?: { path: string; a11y?: { error?: string } }[] }>(path.join(ex, "site-map.json"), {});
  for (const p of map.pages ?? []) { c.visited.add(routeTemplate(p.path)); if (p.a11y && !p.a11y.error) c.a11y.add(routeTemplate(p.path)); }
  const g = readJson<{ survey?: { results?: { name: string; result: string; step?: string }[]; signUp?: { name: string; result: string }[] }; site?: { journey?: { name: string; result: string }[]; loginGate?: { name: string; result: string }[] }; states?: unknown[] } | null>(path.join(ex, "graph.json"), null);
  if (g) {
    c.explore = true;
    for (const r of g.survey?.results ?? []) if (r.result === "pass") c.passedCases.add(normalizeText(r.name.replace(/^TC-\d+\s+/, "")));
    for (const r of g.survey?.signUp ?? []) if (r.result === "pass") c.passedJourney.add(`signup:${normalizeText(r.name)}`);
    for (const r of g.site?.journey ?? []) if (r.result === "pass") c.passedJourney.add(normalizeText(r.name));
    for (const r of g.site?.loginGate ?? []) if (r.result === "pass") c.gateClosed.add(routeTemplate(r.name.replace(/^Signed out:\s*/, "")));
  }
  for (const p of readJson<{ path?: string; url?: string; error?: string }[]>(path.join(outDir, "lighthouse.json"), []).concat(readJson(path.join(ex, "lighthouse.json"), [])))
    if (!p.error) c.perf.add(routeTemplate(p.path ?? p.url));
  const secRes = readJson<{ zap?: { ran?: boolean } } | null>(path.join(outDir, "security.json"), null);
  if (secRes) c.security = new Set(["header", "traffic", ...(secRes.zap?.ran ? ["zap"] : [])]);
  const seo = readJson<{ checks?: string[]; pages?: { path: string; error?: string }[] } | null>(path.join(outDir, "seo.json"), null);
  if (seo) { c.seo = new Set(seo.checks ?? []); c.seoPages = new Set((seo.pages ?? []).filter((p) => !p.error).map((p) => routeTemplate(p.path))); }
  const grid = readJson<{ pages?: string[]; cells?: { status: string }[] } | null>(path.join(outDir, "grid.json"), null);
  if (grid?.cells?.some((x) => x.status === "done")) for (const p of grid.pages ?? []) c.grid.add(routeTemplate(p));
  return c;
}

/** The run's raw defects, triaged and grouped (pure; no database). */
/**
 * A run's raw findings: its defects, plus the security check's findings (security.json) as findings of their own
 * (ids sec-1, sec-2, …), so the Security module, the registry and the reports all see them. Missing headers are facts
 * (confirmed); traffic signals and OWASP ZAP alerts need a second sighting or a person (observed).
 */
export function rawFindings(outDir: string, host: string): Defect[] {
  const defects = readJson<Defect[]>(path.join(outDir, "defects.json"), []);
  const sec = readJson<{ findings?: { risk: string; title: string; where: string[]; description: string; solution: string; source: string }[] } | null>(path.join(outDir, "security.json"), null);
  const kind = (src: string) => (/header/i.test(src) ? "header" : /traffic/i.test(src) ? "traffic" : "zap");
  const slug = (t: string) => normalizeText(t).replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
  const fromSec: Defect[] = (sec?.findings ?? []).map((f, i) => ({
    id: `sec-${i + 1}`, kind: "check_failed", title: `Security: ${f.title}`, detail: `${f.description}
Where: ${f.where.join(", ")}
Fix: ${f.solution}`, url: `https://${host}/`, at: "",
    verification: kind(f.source) === "header" ? "confirmed" : undefined, origin: { playbook: "security", check: `${kind(f.source)}:${slug(f.title)}`, element: f.where.slice(0, 3).join(", "), impact: f.risk },
  }) as Defect);
  return [...defects, ...fromSec];
}

export function candidatesOf(outDir: string, host: string): Candidate[] {
  const defects = rawFindings(outDir, host);
  const log = readJson<{ id: number; url: string; method: string; status?: number; type?: string }[]>(path.join(outDir, "network.json"), []);
  const net = new Map(log.map((n) => [n.id, n]));
  const pages = new Map<string, number>(); // the worst status each page (route template) answered in this run
  for (const n of log) if (n.type === "document" && n.status) { const r = routeTemplate(n.url); pages.set(r, Math.max(pages.get(r) ?? 0, n.status)); }
  return groupRun(defects.map((d) => triage(d, { host, request: (id) => net.get(id), pageStatus: (r) => pages.get(r) })));
}

/** Counts every screen and report uses: computed here only, from registry rows. */
export function countsOf(rows: RunDefect[]): RegistryCounts {
  const counted = (r: RegistryRow) => ACTIVE.includes(r.status) && r.first_party && r.severity !== "INFO" && !["content", "ai", "performance"].includes(r.category);
  const bySeverity = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 } as Record<Severity, number>;
  for (const r of rows) if (counted(r)) bySeverity[r.severity]++;
  const n = (f: (r: RunDefect) => boolean) => rows.filter(f).length;
  return {
    active: n(counted), bySeverity,
    needsVerification: n((r) => r.status === "NEEDS_VERIFICATION" && r.severity !== "INFO"), suspected: n((r) => r.status === "SUSPECTED"), notReproduced: n((r) => r.status === "NOT_REPRODUCED"),
    resolved: n((r) => r.status === "RESOLVED"), falsePositive: n((r) => r.status === "FALSE_POSITIVE"), wontFix: n((r) => r.status === "WONT_FIX"),
    informational: n((r) => !counted(r) && ACTIVE.includes(r.status)) + n((r) => r.severity === "INFO" && !ACTIVE.includes(r.status) && r.status !== "RESOLVED"),
    total: rows.length,
    thisRun: { seen: n((r) => r.seenThisRun), new: n((r) => r.change === "new"), reopened: n((r) => r.change === "reopened"), resolved: n((r) => r.change === "resolved"), persistent: n((r) => r.change === "persistent") },
  };
}

/**
 * Coverage counts only for the modules the run selected: a check of a module that was not selected cannot resolve a
 * defect, whatever the run's files suggest (defence in depth against a reused record that looks like a fresh check).
 */
export function scopedCoverage(cov: RunCoverage, modules?: string[]): RunCoverage {
  const sel = selectedModules(modules ? { modules } : undefined);
  if (!sel.has("accessibility")) cov.a11y = new Set();
  if (!sel.has("performance")) cov.perf = new Set();
  if (!sel.has("crossBrowser")) cov.grid = new Set();
  if (!sel.has("seo")) { cov.seo = undefined; cov.seoPages = undefined; }
  if (!sel.has("security")) { cov.security = undefined; cov.gateClosed = new Set(); }
  if (!sel.has("functional")) { cov.passedCases = new Set(); cov.passedJourney = new Set(); cov.explore = false; }
  return cov;
}

/** One testing module's result in one run (the run's snapshot carries these; screens and reports read them). */
export interface ModuleResult { id: ModuleId; label: string; support: Support; selected: boolean; ran: boolean; status: ModuleStatus; active: number; unconfirmed: number; detail: string }
const counted = (r: RegistryRow) => ACTIVE.includes(r.status) && r.first_party && r.severity !== "INFO" && !["content", "ai", "performance"].includes(r.category);
/** What each module did in the run in `outDir`, from the run's own files: a module that did not run is never PASSED. */
export function moduleResults(outDir: string, rows: RunDefect[], modules?: string[]): ModuleResult[] {
  const sel = selectedModules(modules ? { modules } : undefined), cov = coverageOf(outDir);
  const net = readJson<{ type?: string }[]>(path.join(outDir, "network.json"), []), api = net.filter((n) => n.type === "xhr" || n.type === "fetch").length;
  const summary = readJson<{ outcome?: string } | null>(path.join(outDir, "summary.json"), null);
  const ui = readJson<unknown[]>(path.join(outDir, "ui.json"), []);
  const ran: Record<ModuleId, [boolean, string]> = {
    functional: [!!summary && summary.outcome !== "failed" && (cov.explore || cov.visited.size > 0), `${cov.passedCases.size} test case(s) passed, ${cov.visited.size} page(s) opened`],
    performance: [cov.perf.size > 0, cov.perf.size ? `Lighthouse measured ${cov.perf.size} page(s)` : "Lighthouse did not measure any page"],
    api: [api > 0, api ? `${api} API call(s) checked` : "no API calls were observed"],
    security: [fs.existsSync(path.join(outDir, "security.json")), fs.existsSync(path.join(outDir, "security.json")) ? "passive checks (headers, cookies, OWASP ZAP baseline)" : "the security check did not run (the run ended before it)"],
    visual: [ui.length > 0 || cov.explore, ui.length ? `${ui.length} page(s) reviewed on a phone and a desktop` : cov.explore ? "layout checks during the walk-through" : "no page layout was reviewed"],
    accessibility: [cov.a11y.size > 0, cov.a11y.size ? `axe-core on ${cov.a11y.size} page(s)` : "axe-core did not run on any page"],
    seo: [!!cov.seo, cov.seoPages ? `${cov.seoPages.size} page(s), robots.txt and the sitemap` : "the SEO checks did not run (the run ended before them)"],
    crossBrowser: [cov.grid.size > 0, cov.grid.size ? `${cov.grid.size} page(s) in the cross-browser grid` : "the cross-browser grid did not run"],
    load: [false, ""], reliability: [false, ""], infrastructure: [false, ""], data: [false, ""],
  };
  return MODULES.map((m) => {
    const mine = rows.filter((r) => r.first_party && moduleOf({ category: r.category, check: r.check_id, route: r.route, request: r.request }) === m.id);
    const active = mine.filter(counted).length;
    const unconfirmed = mine.filter((r) => !counted(r) && (r.status === "NEEDS_VERIFICATION" || (ACTIVE.includes(r.status) && r.category === "performance"))).length;
    // A module that produced a finding in this run evidently ran, whatever its files say.
    const selected = sel.has(m.id), [ranFiles, how] = ran[m.id], didRun = ranFiles || (runnable(m) && mine.some((r) => r.seenThisRun));
    const status = moduleStatus(m, { selected, ran: selected && didRun, active, unconfirmed });
    const detail = !selected ? "not selected for this run" : m.support === "requires_access" || m.support === "not_available" ? `needs ${m.needs}` : !didRun ? how : `${ranFiles ? how : "findings in this run"}; ${active} confirmed defect(s)${unconfirmed ? `, ${unconfirmed} to verify or measured as poor` : ""}`;
    return { id: m.id, label: m.label, support: m.support, selected, ran: selected && didRun, status, active, unconfirmed, detail };
  });
}

/**
 * Updates the project's registry from one finished run and writes the run's snapshot (`registry.json` in its folder).
 * Idempotent per run: reconciling the same run twice changes nothing the second time.
 */
export async function reconcileRun(o: { workspaceId: string; project: string; sessionId: string; outDir: string; scanProfile?: string; modules?: string[]; at?: string }): Promise<{ rows: RunDefect[]; counts: RegistryCounts; modules: ModuleResult[] }> {
  const project = o.project.replace(/^www\./, ""), at = o.at ?? new Date().toISOString();
  const candidates = candidatesOf(o.outDir, project), cov = scopedCoverage(coverageOf(o.outDir), o.modules);
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`registry:${o.workspaceId}:${project}`]);
    const prev = new Map(((await c.query("SELECT * FROM app_defect_registry WHERE workspace_id=$1 AND project=$2", [o.workspaceId, project])).rows as RegistryRow[]).map((r) => [r.fingerprint, r]));
    const already = new Set(((await c.query("SELECT fingerprint FROM app_defect_observations WHERE workspace_id=$1 AND project=$2 AND session_id=$3", [o.workspaceId, project, o.sessionId])).rows as { fingerprint: string }[]).map((r) => r.fingerprint));
    let nextNo = Number((await c.query("SELECT COALESCE(MAX(bug_no),0) AS n FROM app_defect_registry WHERE workspace_id=$1 AND project=$2", [o.workspaceId, project])).rows[0].n);
    const out: RunDefect[] = [];
    const seenFp = new Set<string>();
    for (const k of candidates) {
      seenFp.add(k.fingerprint);
      const p = prev.get(k.fingerprint);
      if (already.has(k.fingerprint) && p) { out.push({ ...p, bug: bugId(p.bug_no), seenThisRun: true, change: "unchanged", defectIds: k.defectIds }); continue; }
      const entry: HistoryEntry = { run: o.sessionId, at, seen: true, confidence: k.confidence, covered: true };
      const history = [...(p?.history ?? []), entry].slice(-20);
      const ns = nextStatus(p?.status, { seen: true, confidence: k.confidence, covered: true, falsePositive: !!k.falsePositive }, history);
      const pages = [...new Set([...(p?.pages ?? []), ...k.pages])].slice(0, 200), envs = [...new Set([...(p?.environments ?? []), ...k.environments])];
      const bugNo = p?.bug_no ?? ++nextNo;
      const row = (await c.query(`INSERT INTO app_defect_registry(workspace_id, project, fingerprint, bug_no, category, check_id, title, severity, severity_reason, status, status_reason, manual, confidence, first_party, route, element, request, pages, environments, history, times_seen, first_seen, last_seen, first_session, last_session, triage_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,false,$12,$13,$14,$15,$16,$17,$18,$19,1,$20,$20,$21,$21,$22)
        ON CONFLICT (workspace_id, project, fingerprint) DO UPDATE SET title=EXCLUDED.title, severity=EXCLUDED.severity, severity_reason=EXCLUDED.severity_reason,
          status=CASE WHEN app_defect_registry.manual THEN app_defect_registry.status ELSE EXCLUDED.status END, status_reason=CASE WHEN app_defect_registry.manual THEN app_defect_registry.status_reason ELSE EXCLUDED.status_reason END,
          confidence=EXCLUDED.confidence, first_party=EXCLUDED.first_party, request=COALESCE(EXCLUDED.request, app_defect_registry.request), pages=EXCLUDED.pages, environments=EXCLUDED.environments, history=EXCLUDED.history,
          times_seen=app_defect_registry.times_seen+1, last_seen=EXCLUDED.last_seen, last_session=EXCLUDED.last_session, triage_version=EXCLUDED.triage_version, updated_at=now()
        RETURNING *`, [o.workspaceId, project, k.fingerprint, bugNo, k.category, k.check, k.title, k.severity, k.severityReason, ns.status, ns.reason, k.confidence, k.firstParty, k.route, k.element,
        k.request ? JSON.stringify(k.request) : null, JSON.stringify(pages), JSON.stringify(envs), JSON.stringify(history), at, o.sessionId, TRIAGE_VERSION])).rows[0] as RegistryRow;
      await c.query(`INSERT INTO app_defect_observations(workspace_id, project, fingerprint, session_id, observed_at, seen, covered, confidence, status, status_reason, severity, defect_ids, pages, scan_profile, modules)
        VALUES ($1,$2,$3,$4,$5,true,true,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
        [o.workspaceId, project, k.fingerprint, o.sessionId, at, k.confidence, row.status, row.status_reason, k.severity, JSON.stringify(k.defectIds), JSON.stringify(k.pages), o.scanProfile ?? null, o.modules ? JSON.stringify(o.modules) : null]);
      const change: RunDefect["change"] = !p ? "new" : row.status === "REOPENED" && p.status !== "REOPENED" ? "reopened" : "persistent";
      out.push({ ...row, bug: bugId(row.bug_no), seenThisRun: true, change, defectIds: k.defectIds });
    }
    // Known defects this run did not see: resolved only if the run checked the same place.
    for (const p of prev.values()) {
      if (seenFp.has(p.fingerprint)) continue;
      if (already.has(p.fingerprint)) { out.push({ ...p, bug: bugId(p.bug_no), seenThisRun: false, change: "unchanged", defectIds: [] }); continue; }
      const covered = coveredBy({ category: p.category, check: p.check_id, element: p.element, route: p.route, pages: p.pages, request: p.request ?? undefined }, cov);
      const history = [...p.history, { run: o.sessionId, at, seen: false, covered } as HistoryEntry].slice(-20);
      const ns = nextStatus(p.status, { seen: false, covered }, history);
      const row = (await c.query(`UPDATE app_defect_registry SET status=CASE WHEN manual THEN status ELSE $4 END, status_reason=CASE WHEN manual THEN status_reason ELSE $5 END, history=$6, updated_at=now()
        WHERE workspace_id=$1 AND project=$2 AND fingerprint=$3 RETURNING *`, [o.workspaceId, project, p.fingerprint, ns.status, ns.reason, JSON.stringify(history)])).rows[0] as RegistryRow;
      await c.query(`INSERT INTO app_defect_observations(workspace_id, project, fingerprint, session_id, observed_at, seen, covered, status, status_reason, severity, scan_profile, modules)
        VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [o.workspaceId, project, p.fingerprint, o.sessionId, at, covered, row.status, row.status_reason, row.severity, o.scanProfile ?? null, o.modules ? JSON.stringify(o.modules) : null]);
      out.push({ ...row, bug: bugId(row.bug_no), seenThisRun: false, change: row.status === "RESOLVED" && p.status !== "RESOLVED" ? "resolved" : "unchanged", defectIds: [] });
    }
    await c.query("COMMIT");
    out.sort((a, b) => a.bug_no - b.bug_no);
    const counts = countsOf(out), modules = moduleResults(o.outDir, out, o.modules);
    fs.writeFileSync(path.join(o.outDir, "registry.json"), JSON.stringify({ sessionId: o.sessionId, project, generatedAt: new Date().toISOString(), triageVersion: TRIAGE_VERSION, scanProfile: o.scanProfile ?? null, modulesSelected: o.modules ?? null, modules, counts, defects: out }, null, 2));
    return { rows: out, counts, modules };
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

/** The registry as one run left it (its snapshot), or rebuilt from the database when the snapshot is missing. */
export async function sessionRegistry(workspaceId: string, sessionId: string, outDir: string): Promise<{ counts: RegistryCounts; defects: RunDefect[]; project: string; modules: ModuleResult[]; scanProfile?: string | null } | undefined> {
  const snap = readJson<{ counts: RegistryCounts; defects: RunDefect[]; project: string; modules?: ModuleResult[]; modulesSelected?: string[] | null; scanProfile?: string | null } | null>(path.join(outDir, "registry.json"), null);
  if (snap) return { ...snap, modules: snap.modules ?? moduleResults(outDir, snap.defects, snap.modulesSelected ?? undefined) };
  const rows = (await db().query(`SELECT r.*, o.seen, o.defect_ids FROM app_defect_observations o JOIN app_defect_registry r USING (workspace_id, project, fingerprint)
    WHERE o.workspace_id=$1 AND o.session_id=$2 ORDER BY r.bug_no`, [workspaceId, sessionId])).rows as (RegistryRow & { seen: boolean; defect_ids: string[] })[];
  if (!rows.length) return undefined;
  const defects: RunDefect[] = rows.map((r) => ({ ...r, bug: bugId(r.bug_no), seenThisRun: r.seen, change: "unchanged", defectIds: r.defect_ids }));
  return { counts: countsOf(defects), defects, project: rows[0].project, modules: moduleResults(outDir, defects) };
}

/** The whole registry of a project (current state). */
export async function projectRegistry(workspaceId: string, project: string): Promise<RunDefect[]> {
  const rows = (await db().query("SELECT * FROM app_defect_registry WHERE workspace_id=$1 AND project=$2 ORDER BY bug_no", [workspaceId, project.replace(/^www\./, "")])).rows as RegistryRow[];
  return rows.map((r) => ({ ...r, bug: bugId(r.bug_no), seenThisRun: false, change: "unchanged", defectIds: [] }));
}

/** A person's triage: FALSE_POSITIVE / WONT_FIX (kept by every later run), or back to automatic. */
export async function setManualStatus(workspaceId: string, project: string, bugNo: number, status: "FALSE_POSITIVE" | "WONT_FIX" | "AUTO", reason: string): Promise<RegistryRow | undefined> {
  const r = status === "AUTO"
    ? await db().query("UPDATE app_defect_registry SET manual=false, status='NEEDS_VERIFICATION', status_reason=$4, updated_at=now() WHERE workspace_id=$1 AND project=$2 AND bug_no=$3 RETURNING *", [workspaceId, project, bugNo, reason || "returned to automatic triage"])
    : await db().query("UPDATE app_defect_registry SET manual=true, status=$4, status_reason=$5, updated_at=now() WHERE workspace_id=$1 AND project=$2 AND bug_no=$3 RETURNING *", [workspaceId, project, bugNo, status, reason || (status === "FALSE_POSITIVE" ? "marked as a false positive" : "accepted, will not be fixed")]);
  return r.rows[0] as RegistryRow | undefined;
}
export { MANUAL };
