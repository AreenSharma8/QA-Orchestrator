import { releaseOf, tierOf, type Release } from "@qa/core/release.ts";
import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import type { Defect } from "@qa/core/events.ts";
import {
  ACTIVE, coveredBy, isCounted, emptyCoverage, groupRun, MANUAL, nextStatus, normalizeText, routeTemplate, triage, TRIAGE_VERSION,
  type Candidate, type Category, type Confidence, type HistoryEntry, type Lifecycle, type RunCoverage, type Severity, type Triaged,
} from "@qa/core/triage.ts";
import { db } from "./db.ts";
import type { DefectIdentity } from "@qa/core/defect-identity.ts";
import { eventsFor, type DefectEvent } from "@qa/core/lifecycle.ts";
import { buildResults, readResults, runBackendHosts, writeResults } from "./results.ts";
import { evaluateModule, summarize } from "@qa/core/coverage.ts";
import type { CoverageSummary } from "@qa/core/result-schema.ts";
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
  workspace_id: string; project: string; fingerprint: string; fingerprint_v2?: string | null; identity?: DefectIdentity | null; bug_no: number; category: Category; check_id: string; title: string;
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
  /** Can the site launch? (core/release.ts) Missing in runs from before it existed: sessionRegistry adds it. */
  release?: Release;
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
  const g = readJson<{ survey?: { results?: { name: string; result: string; step?: string; details?: string[] }[]; signUp?: { name: string; result: string }[] }; site?: { journey?: { name: string; result: string }[]; loginGate?: { name: string; result: string }[] }; states?: unknown[] } | null>(path.join(ex, "graph.json"), null);
  if (g) {
    c.explore = true;
    // A page that opened and only logged errors did open: an older "does not open" finding about it is answered.
    for (const r of g.survey?.results ?? []) if (r.result === "pass" || (r.step === "page_opens" && /^console errors: /.test(r.details?.[0] ?? ""))) c.passedCases.add(normalizeText(r.name.replace(/^TC-\d+\s+/, "")));
    for (const r of g.survey?.signUp ?? []) if (r.result === "pass") c.passedJourney.add(`signup:${normalizeText(r.name)}`);
    for (const r of g.site?.journey ?? []) if (r.result === "pass") c.passedJourney.add(normalizeText(r.name));
    for (const r of g.site?.loginGate ?? []) if (r.result === "pass") c.gateClosed.add(routeTemplate(r.name.replace(/^Signed out:\s*/, "")));
  }
  for (const p of readJson<{ path?: string; url?: string; error?: string }[]>(path.join(outDir, "lighthouse.json"), []).concat(readJson(path.join(ex, "lighthouse.json"), [])))
    if (!p.error) c.perf.add(routeTemplate(p.path ?? p.url));
  // Database checks that ran; telemetry series that answered.
  const djc = readJson<{ ran?: boolean; checks?: string[] } | null>(path.join(outDir, "data.json"), null);
  if (djc?.ran) c.data = new Set(djc.checks ?? []);
  const tjc = readJson<{ ran?: boolean; series?: { id: string; ok: boolean }[] } | null>(path.join(outDir, "telemetry.json"), null);
  if (tjc?.ran) c.telemetry = new Set((tjc.series ?? []).filter((s) => s.ok).map((s) => s.id));
  // Pages whose keyboard, focus and reflow were checked (the UI review).
  for (const p of readJson<{ url: string; checks: { module?: string }[] }[]>(path.join(outDir, "ui.json"), [])) if (p.checks.some((c) => c.module === "accessibility")) (c.operated ??= new Set()).add(routeTemplate(p.url));
  // Pages whose INP was measured in this run (a slow-click defect not seen again there is gone).
  const ix = readJson<{ pages?: { path: string }[] } | null>(path.join(outDir, "interaction.json"), null);
  if (ix?.pages?.length) c.interactions = new Set(ix.pages.map((p) => routeTemplate(p.path)));
  // Off-site links the link check got a definite answer for (a broken link that now opens is gone).
  const lk = readJson<{ ran?: boolean; results?: { url: string; result: string }[] } | null>(path.join(outDir, "links.json"), null);
  if (lk?.ran) c.links = new Set((lk.results ?? []).filter((r) => ["ok", "restricted", "broken"].includes(r.result)).map((r) => normalizeText(r.url)));
  // Pages opened again the way a refresh does (a page that now opens is fixed).
  const rf = readJson<{ ran?: boolean; checked?: string[] } | null>(path.join(outDir, "refresh.json"), null);
  if (rf?.ran) c.refreshed = new Set((rf.checked ?? []).map(routeTemplate));
  // API operations the contract check judged in this run (a contract defect not seen again there is gone).
  const ctr = readJson<{ ran?: boolean; results?: { operation: string }[] } | null>(path.join(outDir, "contract.json"), null);
  if (ctr?.ran) c.contract = new Set((ctr.results ?? []).map((r) => r.operation));
  // ...and the endpoints whose answers were learnt and checked without a description (api-shapes.json).
  const shp = readJson<{ ran?: boolean; results?: { operation: string }[] } | null>(path.join(outDir, "api-shapes.json"), null);
  if (shp?.ran) c.contract = new Set([...(c.contract ?? []), ...(shp.results ?? []).map((r) => r.operation)]);
  // The latency engine measured these pages in the main window (the readiness rule is judged there).
  const speed = new Map(readJson<{ path: string; unreliable?: string }[]>(path.join(outDir, "latency.json"), []).map((t) => [routeTemplate(t.path), !t.unreliable]));
  for (const [route, judged] of speed) if (judged) c.perf.add(route); // measured over a slow connection: not checked
  // Only what got an answer was checked: a header check the site did not answer must not close a header defect.
  type SecRun = { zap?: { ran?: boolean; rules?: string[] }; filesChecked?: boolean; headersChecked?: boolean; plainHttpChecked?: boolean; input?: { ran?: boolean } };
  const secRes = readJson<SecRun | null>(path.join(outDir, "security.json"), null);
  if (secRes) {
    c.security = new Set([...(secRes.headersChecked === false ? [] : ["header"]), "traffic", ...(secRes.zap?.ran ? ["zap"] : []), ...(secRes.filesChecked ? ["file"] : []), ...(secRes.input?.ran ? ["input"] : [])]);
    if (secRes.zap?.ran && secRes.zap.rules?.length) c.scannerRules = new Set(secRes.zap.rules.map((r) => `zap:${slug(r)}`));
    if (secRes.plainHttpChecked === false) c.securityUnanswered = new Set(["header:site_opens_over_plain_http_without_switching_to_https"]);
  }
  c.code = !!readJson<{ ran?: boolean } | null>(path.join(outDir, "repo.json"), null)?.ran;
  const seo = readJson<{ checks?: string[]; pages?: { path: string; error?: string }[] } | null>(path.join(outDir, "seo.json"), null);
  const envs = readJson<{ ran?: boolean; pages?: string[] } | null>(path.join(outDir, "environments.json"), null);
  if (envs?.ran) c.environments = new Set((envs.pages ?? []).map(routeTemplate));
  if (seo) { c.seo = new Set(seo.checks ?? []); c.seoPages = new Set((seo.pages ?? []).filter((p) => !p.error).map((p) => routeTemplate(p.path))); }
  // Pages every browser of the grid finished (older runs kept only the list of pages that were planned).
  const grid = readJson<{ pages?: string[]; pagesChecked?: string[]; cells?: { status: string }[] } | null>(path.join(outDir, "grid.json"), null);
  if (grid?.pagesChecked) for (const p of grid.pagesChecked) c.grid.add(routeTemplate(p));
  else if (grid?.cells?.length && grid.cells.every((x) => x.status === "done")) for (const p of grid.pages ?? []) c.grid.add(routeTemplate(p));
  return c;
}

/** The run's raw defects, triaged and grouped (pure; no database). */
/**
 * A run's raw findings: its defects, plus the security check's findings (security.json) as findings of their own
 * (ids sec-1, sec-2, …), so the Security module, the registry and the reports all see them. Missing headers are facts
 * (confirmed); traffic signals and OWASP ZAP alerts need a second sighting or a person (observed).
 */
const DATA_LABEL: Record<string, string> = { no_primary_key: "table without a primary key", invalid_constraint: "constraint never validated", unindexed_foreign_key: "foreign key without an index", missing_foreign_key: "reference column without a foreign key", duplicate_values: "duplicate emails or usernames", sequence_near_limit: "sequence close to its maximum" };
const DATA_WHY: Record<string, string> = { no_primary_key: "rows cannot be told apart and duplicates cannot be prevented", invalid_constraint: "existing rows were never checked against the constraint", unindexed_foreign_key: "slow joins, and deleting a parent row scans and locks the child table", missing_foreign_key: "rows can point to a parent that does not exist", duplicate_values: "two accounts share an identifier the application treats as unique", sequence_near_limit: "new rows will fail to insert when the sequence runs out" };
const slug = (t: string) => normalizeText(t).replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
export function rawFindings(outDir: string, host: string): Defect[] {
  const defects = readJson<Defect[]>(path.join(outDir, "defects.json"), []);
  type Sec = { risk: string; title: string; where: string[]; description: string; solution: string; source: string; falsePositive?: string };
  const sec = readJson<{ findings?: Sec[]; dismissed?: Sec[] } | null>(path.join(outDir, "security.json"), null);
  const kind = (src: string) => (/^(dependency check|secret scan)/i.test(src) ? "code" : /header/i.test(src) ? "header" : /traffic/i.test(src) ? "traffic" : /file/i.test(src) ? "file" : /input/i.test(src) ? "input" : "zap");
  const fromSec: Defect[] = [...(sec?.findings ?? []), ...(sec?.dismissed ?? [])].map((f, i) => ({
    id: `sec-${i + 1}`, kind: "check_failed", title: `Security: ${f.title}`, detail: `${f.description}
Where: ${f.where.join(", ")}
Fix: ${f.solution}`, url: `https://${host}/`, at: "",
    verification: ["header", "file", "input", "code"].includes(kind(f.source)) ? "confirmed" : undefined, origin: { playbook: "security", check: `${kind(f.source)}:${slug(f.title)}`, element: f.where.slice(0, 3).join(", "), impact: f.risk }, ...(f.falsePositive ? { falsePositive: f.falsePositive } : {}),
  }) as Defect);
  // API contract failures (contract.json): one finding per operation and failed assertion. The missing-credentials check
  // re-requested the endpoint itself (confirmed); the others are judged from one captured call (observed).
  const ct = readJson<{ ran?: boolean; results?: { operation: string; path: string; assertions: { id: string; status: string; expected: string; actual: string }[] }[] } | null>(path.join(outDir, "contract.json"), null);
  const fromContract: Defect[] = (ct?.ran ? ct.results ?? [] : []).flatMap((r) => r.assertions.filter((a) => a.status === "FAILED").map((a, i) => ({
    id: `api-${r.operation.replace(/[^a-z0-9]+/gi, "-")}-${i + 1}`.slice(0, 80), kind: "check_failed" as const, title: `API contract: ${r.operation} · ${a.id.replace(/_/g, " ")}`,
    detail: `${r.operation}\nExpected: ${a.expected}\nGot: ${a.actual}`, url: `https://${host}${r.path}`, at: "",
    verification: a.id === "auth_enforced" ? "confirmed" as const : undefined, origin: { playbook: "api_contract", check: a.id, element: r.operation } }) as Defect));
  // API answers checked without a description (api-shapes.json): one finding per endpoint and failed check.
  const sh = readJson<{ ran?: boolean; results?: { operation: string; path: string; assertions: { id: string; status: string; expected: string; actual: string }[] }[] } | null>(path.join(outDir, "api-shapes.json"), null);
  const fromShapes: Defect[] = (sh?.ran ? sh.results ?? [] : []).flatMap((r) => r.assertions.filter((a) => a.status === "FAILED").map((a, i) => ({
    id: `shape-${r.operation.replace(/[^a-z0-9]+/gi, "-")}-${i + 1}`.slice(0, 80), kind: "check_failed" as const, title: `API response: ${r.operation} · ${a.id.replace(/_/g, " ")}`,
    detail: `${r.operation}\nExpected: ${a.expected}\nGot: ${a.actual}`, url: `https://${host}${r.path}`, at: "",
    verification: a.id === "stable_shape" ? "suspected" as const : undefined, verificationNote: a.id === "stable_shape" ? "the answer changed since the previous run: it may be an intended change" : undefined,
    origin: { playbook: "api_shape", check: a.id, element: r.operation } }) as Defect));
  // Operated accessibility checks of the UI review (ui.json): one finding per check and page; triage joins a check's pages.
  const ui = readJson<{ label: string; url: string; checks: { id?: string; name: string; status: string; detail: string; module?: string }[] }[]>(path.join(outDir, "ui.json"), []);
  const fromUi: Defect[] = ui.flatMap((p, i) => p.checks.filter((c) => c.module === "accessibility" && c.status === "issue" && c.id).map((c) => ({
    id: `ui-${i + 1}-${c.id}`, kind: "check_failed" as const, title: `Accessibility: ${c.name}`, detail: `${c.detail}\nPage: ${p.label}`, url: p.url, at: "",
    origin: { playbook: "a11y_operated", check: c.id!, element: p.label } }) as Defect));
  // Database integrity (data.json) and infrastructure telemetry (telemetry.json): one finding per object / signal.
  const dj = readJson<{ ran?: boolean; findings?: { check: string; severity: string; object: string; detail: string }[] } | null>(path.join(outDir, "data.json"), null);
  const fromData: Defect[] = (dj?.ran ? dj.findings ?? [] : []).map((f, i) => ({ id: `data-${i + 1}`, kind: "check_failed" as const, title: `Database: ${DATA_LABEL[f.check] ?? f.check} (${f.object})`, detail: f.detail, url: `https://${host}/`, at: "",
    origin: { playbook: "data_integrity", check: f.check, element: f.object, impact: f.severity, rule: DATA_WHY[f.check] } }) as Defect);
  const tj = readJson<{ ran?: boolean; findings?: { id: string; severity: string; detail: string }[] } | null>(path.join(outDir, "telemetry.json"), null);
  const fromTel: Defect[] = (tj?.ran ? tj.findings ?? [] : []).map((f, i) => ({ id: `tel-${i + 1}`, kind: "check_failed" as const, title: `Infrastructure: ${f.detail}`, detail: f.detail, url: `https://${host}/`, at: "",
    origin: { playbook: "telemetry", check: f.id, impact: f.severity } }) as Defect);
  return [...defects, ...fromSec, ...fromContract, ...fromShapes, ...fromUi, ...fromData, ...fromTel];
}

export function candidatesOf(outDir: string, host: string): Candidate[] {
  const defects = rawFindings(outDir, host);
  const log = readJson<{ id: number; url: string; method: string; status?: number; type?: string }[]>(path.join(outDir, "network.json"), []);
  const net = new Map(log.map((n) => [n.id, n]));
  const pages = new Map<string, number>(); // the worst status each page (route template) answered in this run
  for (const n of log) if (n.type === "document" && n.status) { const r = routeTemplate(n.url); pages.set(r, Math.max(pages.get(r) ?? 0, n.status)); }
  const siteHosts = runBackendHosts(outDir, host); // the site's backend on other addresses is first-party too
  const out = groupRun(defects.map((d) => triage(d, { host, siteHosts, request: (id) => net.get(id), pageStatus: (r) => pages.get(r) })));
  // Pages that break on a refresh are one defect for the site (refresh-check.ts): their separate 404 answers are the same thing.
  const rf = readJson<{ broken?: string[]; linked?: string[] } | null>(path.join(outDir, "refresh.json"), null);
  const same = new Set(rf?.broken?.length ? [...rf.broken, ...(rf.linked ?? [])].map(routeTemplate) : []);
  return out.map((c) => (c.check === "http_404" && c.firstParty && same.has(c.route) ? { ...c, falsePositive: 'the same problem as "Pages break when refreshed or opened from a link", counted there' } : c));
}

/**
 * A known defect this run did not see, judged by today's rules. Rules improve, and a finding kept from an earlier run must
 * not hold up a launch by a rule that no longer exists. The raw finding is read again from the run that last saw it:
 * - same defect today: its severity of today, or the reason it is now known to be a false alarm;
 * - read as something else that is not counted, or that the registry has on its own: no longer a defect here;
 * - read as something else that is real and not listed: it stays, with that severity.
 * Undefined when that run's files are gone or nothing changed: the row stays as it is.
 */
export function rejudge(outDir: string, project: string, p: Pick<RegistryRow, "fingerprint" | "fingerprint_v2" | "severity">, defectIds: string[], known: (c: Candidate) => boolean): { falsePositive?: string; severity?: Severity; reason?: string } | undefined {
  if (!defectIds.length || !fs.existsSync(path.join(outDir, "defects.json"))) return undefined;
  const mine = candidatesOf(outDir, project).filter((c) => c.defectIds.some((id) => defectIds.includes(id)));
  if (!mine.length) return undefined;
  const same = mine.find((c) => c.fingerprint === (p.fingerprint_v2 ?? p.fingerprint) || c.legacyFingerprint === p.fingerprint);
  if (same && !same.falsePositive) return same.severity === p.severity ? undefined : { severity: same.severity, reason: same.severityReason };
  const left = same ? [same] : mine.filter((c) => !known(c));
  const real = left.find((c) => !c.falsePositive && c.firstParty && c.severity !== "INFO"); // the most severe first
  if (!real) { const c = left[0] ?? mine[0]!; return { falsePositive: c.falsePositive ?? `today's rules read it as "${c.title}": ${c.severityReason}` }; }
  return real.severity === p.severity ? undefined : { severity: real.severity, reason: real.severityReason };
}

/** Counts every screen and report uses: computed here only, from registry rows. */
export function countsOf(rows: RunDefect[]): RegistryCounts {
  const counted = isCounted;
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
  if (!sel.has("api")) cov.contract = undefined;
  if (!sel.has("accessibility")) cov.operated = undefined;
  if (!sel.has("data")) cov.data = undefined;
  if (!sel.has("infrastructure")) cov.telemetry = undefined;
  if (!sel.has("functional")) { cov.passedCases = new Set(); cov.passedJourney = new Set(); cov.explore = false; }
  return cov;
}

/** One testing module's result in one run (the run's snapshot carries these; screens and reports read them). */
export interface ModuleResult { id: ModuleId; label: string; support: Support; selected: boolean; ran: boolean; status: ModuleStatus; active: number; unconfirmed: number; detail: string; /** Execution accounting (results.json), when the run has it. */ tests?: CoverageSummary }
const counted = (r: RegistryRow) => ACTIVE.includes(r.status) && r.first_party && r.severity !== "INFO" && !["content", "ai", "performance"].includes(r.category);
/** The launch decision of the run in `outDir` (core/release.ts), with what only its files know: whether it could sign in. */
export function runRelease(outDir: string, rows: (Pick<RegistryRow, "status" | "first_party" | "severity" | "category" | "check_id"> & { seenThisRun?: boolean })[], modules?: ModuleResult[]): Release {
  const s = readJson<{ signIn?: { ok?: boolean; note?: string } } | null>(path.join(outDir, "explore", "graph.json"), null)?.signIn;
  return releaseOf(rows, modules, { signInFailed: !!s && !s.ok && !/^no sign-up or sign-in form/.test(s.note ?? "") });
}
/** What each module did in the run in `outDir`, from the run's own files: a module that did not run is never PASSED. */
export function moduleResults(outDir: string, rows: RunDefect[], modules?: string[]): ModuleResult[] {
  const sel = selectedModules(modules ? { modules } : undefined), cov = coverageOf(outDir), results = readResults(outDir);
  const net = readJson<{ type?: string }[]>(path.join(outDir, "network.json"), []), api = net.filter((n) => n.type === "xhr" || n.type === "fetch").length;
  const summary = readJson<{ outcome?: string } | null>(path.join(outDir, "summary.json"), null);
  const ui = readJson<unknown[]>(path.join(outDir, "ui.json"), []);
  const gridSkipped = readJson<{ pagesSkipped?: string[] }>(path.join(outDir, "grid.json"), {}).pagesSkipped?.length ?? 0;
  const ran: Record<ModuleId, [boolean, string]> = {
    functional: [!!summary && summary.outcome !== "failed" && (cov.explore || cov.visited.size > 0), `${cov.passedCases.size} test case(s) passed, ${cov.visited.size} page(s) opened`],
    performance: [cov.perf.size > 0, cov.perf.size ? `Lighthouse or the latency engine measured ${cov.perf.size} page(s)` : "no page was measured (Lighthouse or the latency engine)"],
    api: [api > 0, api ? `${api} API call(s) checked` : "no API calls were observed"],
    security: [fs.existsSync(path.join(outDir, "security.json")), fs.existsSync(path.join(outDir, "security.json")) ? "passive checks (headers, cookies, OWASP ZAP baseline)" : "the security check did not run (the run ended before it)"],
    visual: [ui.length > 0 || cov.explore, ui.length ? `${ui.length} page(s) reviewed on a phone and a desktop` : cov.explore ? "layout checks during the walk-through" : "no page layout was reviewed"],
    accessibility: [cov.a11y.size > 0, cov.a11y.size ? `axe-core on ${cov.a11y.size} page(s)` : "axe-core did not run on any page"],
    seo: [!!cov.seo, cov.seoPages ? `${cov.seoPages.size} page(s), robots.txt and the sitemap` : "the SEO checks did not run (the run ended before them)"],
    crossBrowser: [cov.grid.size > 0, cov.grid.size ? `${cov.grid.size} page(s) in the cross-browser grid${gridSkipped ? `; ${gridSkipped} visited page(s) beyond the grid's page limit were not checked` : ""}` : "the cross-browser grid did not run"],
    load: [false, ""], reliability: [false, ""], infrastructure: [false, ""], data: [false, ""],
  };
  return MODULES.map((m) => {
    const mine = rows.filter((r) => r.first_party && moduleOf({ category: r.category, check: r.check_id, route: r.route, request: r.request }) === m.id);
    const active = mine.filter(counted).length;
    // FAILED is for problems users meet; a module with only small improvements for later is a WARNING (core/release.ts).
    const failing = mine.filter((r) => counted(r) && tierOf(r) !== "later").length, small = active - failing;
    // Only what this run saw: a single sighting in an old run is not work for today's reader.
    const unconfirmed = mine.filter((r) => r.seenThisRun && !counted(r) && (r.status === "NEEDS_VERIFICATION" || (ACTIVE.includes(r.status) && r.category === "performance"))).length;
    // A module that produced a finding in this run evidently ran, whatever its files say.
    const selected = sel.has(m.id), [ranFiles, how] = ran[m.id], didRun = ranFiles || (runnable(m) && mine.some((r) => r.seenThisRun));
    // Database and infrastructure need the owner's connection: without it the module REQUIRES ACCESS (never NOT TESTED).
    if (selected && (m.id === "data" || m.id === "infrastructure")) {
      const j = readJson<{ ran?: boolean; note?: string } | null>(path.join(outDir, m.id === "data" ? "data.json" : "telemetry.json"), null);
      if (j && !j.ran && /requires access/i.test(j.note ?? "")) return { id: m.id, label: m.label, support: m.support, selected, ran: false, status: "REQUIRES_ACCESS" as ModuleStatus, active, unconfirmed, detail: j.note ?? `needs ${m.needs}` };
    }
    // With execution accounting (results.json): the verdict comes from the module's planned tests and its defects.
    const acc = results && selected && runnable(m) ? results.tests.filter((t) => t.moduleId === m.id) : undefined;
    if (acc) {
      // FAILED comes from confirmed defects only: the registry's triage decides what a failed check means (third-party,
      // below the defect threshold, still to verify). A failed check without a confirmed defect makes the module WARNING.
      const c = summarize(acc), failedChecks = acc.filter((t) => t.status === "FAILED").length;
      const soft = acc.filter((t) => t.status === "INCONCLUSIVE" || t.status === "FLAKY").length;
      const verdict = evaluateModule({ selected, accessAvailable: true, supported: true, planned: c.planned, complete: c.executed + c.carriedOver, mandatoryFailures: 0, unresolvedFindings: failing, inconclusive: (active ? 0 : failedChecks) + soft + unconfirmed + small });
      const notRun = acc.filter((t) => (t.status === "SKIPPED" && !t.carriedOver) || t.status === "BLOCKED");
      const detail = verdict === "NOT_TESTED" ? (notRun[0]?.reason ?? how)
        : `${c.executed} of ${c.planned} test(s) run in this run${c.carriedOver ? `, ${c.carriedOver} reused from an earlier run (page unchanged, not re-tested)` : ""}${notRun.length ? `, ${notRun.length} not run` : ""}: ${c.passed} passed, ${c.failed} failed${c.failed && !active ? " (none confirmed as a defect)" : ""}${c.inconclusive ? `, ${c.inconclusive} inconclusive` : ""}${c.flaky ? `, ${c.flaky} flaky` : ""}; ${active} confirmed defect(s)${unconfirmed ? `, ${unconfirmed} to verify or measured as poor` : ""}`;
      return { id: m.id, label: m.label, support: m.support, selected, ran: verdict !== "NOT_TESTED", status: verdict, active, unconfirmed, detail, tests: c };
    }
    const status = moduleStatus(m, { selected, ran: selected && didRun, active: failing, unconfirmed: unconfirmed + small });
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
    // Identity v2: a row is found by its v2 fingerprint, else by its key (v2 for new rows, v1 for rows created before v2).
    const byV2 = new Map([...prev.values()].filter((r) => r.fingerprint_v2).map((r) => [r.fingerprint_v2!, r]));
    const event = (key: string, e: DefectEvent) => c.query(`INSERT INTO app_defect_events(workspace_id, project, fingerprint, kind, from_status, to_status, reason, session_id, evidence, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [o.workspaceId, project, key, e.kind, e.from, e.to, e.reason, e.run, JSON.stringify(e.evidence), e.at]);
    const already = new Set(((await c.query("SELECT fingerprint FROM app_defect_observations WHERE workspace_id=$1 AND project=$2 AND session_id=$3", [o.workspaceId, project, o.sessionId])).rows as { fingerprint: string }[]).map((r) => r.fingerprint));
    let nextNo = Number((await c.query("SELECT COALESCE(MAX(bug_no),0) AS n FROM app_defect_registry WHERE workspace_id=$1 AND project=$2", [o.workspaceId, project])).rows[0].n);
    const out: RunDefect[] = [];
    const seenFp = new Set<string>();
    for (const k of candidates) {
      const p = byV2.get(k.fingerprint) ?? prev.get(k.fingerprint) ?? prev.get(k.legacyFingerprint);
      const key = p?.fingerprint ?? k.fingerprint;
      if (seenFp.has(key)) continue; // cannot happen (v1 and v2 identities map one to one); never write a row twice
      seenFp.add(key);
      if (already.has(key) && p) { out.push({ ...p, bug: bugId(p.bug_no), seenThisRun: true, change: "unchanged", defectIds: k.defectIds }); continue; }
      const entry: HistoryEntry = { run: o.sessionId, at, seen: true, confidence: k.confidence, covered: true };
      const history = [...(p?.history ?? []), entry].slice(-20);
      const ns = nextStatus(p?.status, { seen: true, confidence: k.confidence, covered: true, falsePositive: k.falsePositive, auto: !p?.manual }, history);
      const pages = [...new Set([...(p?.pages ?? []), ...k.pages])].slice(0, 200), envs = [...new Set([...(p?.environments ?? []), ...k.environments])];
      const bugNo = p?.bug_no ?? ++nextNo;
      const row = (await c.query(`INSERT INTO app_defect_registry(workspace_id, project, fingerprint, bug_no, category, check_id, title, severity, severity_reason, status, status_reason, manual, confidence, first_party, route, element, request, pages, environments, history, times_seen, first_seen, last_seen, first_session, last_session, triage_version, fingerprint_v2, identity)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,false,$12,$13,$14,$15,$16,$17,$18,$19,1,$20,$20,$21,$21,$22,$23,$24)
        ON CONFLICT (workspace_id, project, fingerprint) DO UPDATE SET title=EXCLUDED.title, severity=EXCLUDED.severity, severity_reason=EXCLUDED.severity_reason,
          status=CASE WHEN app_defect_registry.manual THEN app_defect_registry.status ELSE EXCLUDED.status END, status_reason=CASE WHEN app_defect_registry.manual THEN app_defect_registry.status_reason ELSE EXCLUDED.status_reason END,
          confidence=EXCLUDED.confidence, first_party=EXCLUDED.first_party, request=COALESCE(EXCLUDED.request, app_defect_registry.request), pages=EXCLUDED.pages, environments=EXCLUDED.environments, history=EXCLUDED.history,
          times_seen=app_defect_registry.times_seen+1, last_seen=EXCLUDED.last_seen, last_session=EXCLUDED.last_session, triage_version=EXCLUDED.triage_version,
          fingerprint_v2=EXCLUDED.fingerprint_v2, identity=EXCLUDED.identity, updated_at=now()
        RETURNING *`, [o.workspaceId, project, key, bugNo, k.category, k.check, k.title, k.severity, k.severityReason, ns.status, ns.reason, k.confidence, k.firstParty, k.route, k.element,
        k.request ? JSON.stringify(k.request) : null, JSON.stringify(pages), JSON.stringify(envs), JSON.stringify(history), at, o.sessionId, TRIAGE_VERSION, k.fingerprint, JSON.stringify(k.identity)])).rows[0] as RegistryRow;
      if (p && !p.fingerprint_v2) await event(key, { kind: "identity_upgraded", from: p.status, to: p.status, reason: `identity v2 recorded (${k.fingerprint}); the BUG number and history are kept`, run: o.sessionId, evidence: [], at });
      for (const e of eventsFor(p?.status, { status: row.status, reason: row.status_reason }, o.sessionId, at, k.defectIds)) await event(key, e);
      await c.query(`INSERT INTO app_defect_observations(workspace_id, project, fingerprint, session_id, observed_at, seen, covered, confidence, status, status_reason, severity, defect_ids, pages, scan_profile, modules)
        VALUES ($1,$2,$3,$4,$5,true,true,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
        [o.workspaceId, project, key, o.sessionId, at, k.confidence, row.status, row.status_reason, k.severity, JSON.stringify(k.defectIds), JSON.stringify(k.pages), o.scanProfile ?? null, o.modules ? JSON.stringify(o.modules) : null]);
      const change: RunDefect["change"] = !p ? "new" : row.status === "REOPENED" && p.status !== "REOPENED" ? "reopened" : "persistent";
      out.push({ ...row, bug: bugId(row.bug_no), seenThisRun: true, change, defectIds: k.defectIds });
    }
    // Known defects this run did not see: resolved only if the run checked the same place.
    for (const p of prev.values()) {
      if (seenFp.has(p.fingerprint)) continue;
      if (already.has(p.fingerprint)) { out.push({ ...p, bug: bugId(p.bug_no), seenThisRun: false, change: "unchanged", defectIds: [] }); continue; }
      const covered = coveredBy({ category: p.category, check: p.check_id, element: p.element, route: p.route, pages: p.pages, request: p.request ?? undefined }, cov);
      const history = [...p.history, { run: o.sessionId, at, seen: false, covered } as HistoryEntry].slice(-20);
      const ns = nextStatus(p.status, { seen: false, covered, auto: !p.manual }, history);
      // Still counted from an earlier run only: judged again by today's rules, from that run's own files.
      let severity = p.severity, severityReason = p.severity_reason;
      if (!p.manual && [...ACTIVE, "NEEDS_VERIFICATION", "SUSPECTED"].includes(ns.status) && p.last_session && p.last_session !== o.sessionId) {
        const ids = (await c.query("SELECT defect_ids FROM app_defect_observations WHERE workspace_id=$1 AND project=$2 AND fingerprint=$3 AND session_id=$4", [o.workspaceId, project, p.fingerprint, p.last_session])).rows[0]?.defect_ids as string[] | undefined;
        const now = rejudge(path.join(path.dirname(o.outDir), p.last_session), project, p, ids ?? [], (k) => [k.fingerprint, k.legacyFingerprint].some((f) => byV2.has(f) || prev.has(f)) || candidates.some((x) => x.fingerprint === k.fingerprint));
        if (now?.falsePositive) { ns.status = "FALSE_POSITIVE"; ns.reason = now.falsePositive; }
        else if (now?.severity) { severity = now.severity; severityReason = now.reason ?? severityReason; }
      }
      if (p.status === "FALSE_POSITIVE" && p.status_reason) ns.reason = p.status_reason; // keep why, in words
      const row = (await c.query(`UPDATE app_defect_registry SET status=CASE WHEN manual THEN status ELSE $4 END, status_reason=CASE WHEN manual THEN status_reason ELSE $5 END, history=$6, severity=$7, severity_reason=$8, updated_at=now()
        WHERE workspace_id=$1 AND project=$2 AND fingerprint=$3 RETURNING *`, [o.workspaceId, project, p.fingerprint, ns.status, ns.reason, JSON.stringify(history), severity, severityReason])).rows[0] as RegistryRow;
      // Evidence of the retest that closed it: which place the run re-checked without seeing it (so a RESOLVED is auditable).
      const retestEvidence = covered ? [`re-checked ${p.pages.length ? p.pages.slice(0, 5).join(", ") : p.route || p.element || "the same place"} with the ${p.category}/${p.check_id} check; not seen`] : [];
      for (const e of eventsFor(p.status, { status: row.status, reason: row.status_reason }, o.sessionId, at, retestEvidence)) await event(p.fingerprint, e);
      await c.query(`INSERT INTO app_defect_observations(workspace_id, project, fingerprint, session_id, observed_at, seen, covered, status, status_reason, severity, scan_profile, modules)
        VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [o.workspaceId, project, p.fingerprint, o.sessionId, at, covered, row.status, row.status_reason, row.severity, o.scanProfile ?? null, o.modules ? JSON.stringify(o.modules) : null]);
      out.push({ ...row, bug: bugId(row.bug_no), seenThisRun: false, change: row.status === "RESOLVED" && p.status !== "RESOLVED" ? "resolved" : "unchanged", defectIds: [] });
    }
    await c.query("COMMIT");
    out.sort((a, b) => a.bug_no - b.bug_no);
    // Execution accounting first (results.json), so the module verdicts below read it.
    writeResults(o.outDir, buildResults(o.outDir, o.sessionId, project, o.modules));
    const modules = moduleResults(o.outDir, out, o.modules), counts = { ...countsOf(out), release: runRelease(o.outDir, out, modules) };
    writeSteady(path.join(o.outDir, "registry.json"), JSON.stringify({ sessionId: o.sessionId, project, generatedAt: new Date().toISOString(), triageVersion: TRIAGE_VERSION, scanProfile: o.scanProfile ?? null, modulesSelected: o.modules ?? null, modules, counts, defects: out }, null, 2));
    return { rows: out, counts, modules };
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

/** The registry as one run left it (its snapshot), or rebuilt from the database when the snapshot is missing. */
export async function sessionRegistry(workspaceId: string, sessionId: string, outDir: string): Promise<{ counts: RegistryCounts; defects: RunDefect[]; project: string; modules: ModuleResult[]; scanProfile?: string | null } | undefined> {
  const snap = readJson<{ counts: RegistryCounts; defects: RunDefect[]; project: string; modules?: ModuleResult[]; modulesSelected?: string[] | null; scanProfile?: string | null } | null>(path.join(outDir, "registry.json"), null);
  if (snap) { const modules = snap.modules ?? moduleResults(outDir, snap.defects, snap.modulesSelected ?? undefined); return { ...snap, modules, counts: { ...snap.counts, release: runRelease(outDir, snap.defects, modules) } }; }
  const rows = (await db().query(`SELECT r.*, o.seen, o.defect_ids FROM app_defect_observations o JOIN app_defect_registry r USING (workspace_id, project, fingerprint)
    WHERE o.workspace_id=$1 AND o.session_id=$2 ORDER BY r.bug_no`, [workspaceId, sessionId])).rows as (RegistryRow & { seen: boolean; defect_ids: string[] })[];
  if (!rows.length) return undefined;
  const defects: RunDefect[] = rows.map((r) => ({ ...r, bug: bugId(r.bug_no), seenThisRun: r.seen, change: "unchanged", defectIds: r.defect_ids }));
  const modules = moduleResults(outDir, defects);
  return { counts: { ...countsOf(defects), release: runRelease(outDir, defects, modules) }, defects, project: rows[0].project, modules };
}

const verdicts = new Map<string, Release["verdict"]>();
/** The launch decision of a finished run, from its local snapshot (null: none here). Kept until a person changes a defect of it. */
export function snapshotVerdict(outDir: string): Release["verdict"] | null {
  const had = verdicts.get(outDir);
  if (had !== undefined) return had;
  const s = readJson<{ defects?: RunDefect[]; modules?: ModuleResult[]; modulesSelected?: string[] | null } | null>(path.join(outDir, "registry.json"), null);
  const v = s?.defects ? runRelease(outDir, s.defects, s.modules ?? moduleResults(outDir, s.defects, s.modulesSelected ?? undefined)).verdict : null;
  if (v) verdicts.set(outDir, v);
  return v;
}

/** The whole registry of a project (current state). */
export async function projectRegistry(workspaceId: string, project: string): Promise<RunDefect[]> {
  const rows = (await db().query("SELECT * FROM app_defect_registry WHERE workspace_id=$1 AND project=$2 ORDER BY bug_no", [workspaceId, project.replace(/^www\./, "")])).rows as RegistryRow[];
  return rows.map((r) => ({ ...r, bug: bugId(r.bug_no), seenThisRun: false, change: "unchanged", defectIds: [] }));
}

/** A person's triage: FALSE_POSITIVE / WONT_FIX (kept by every later run), or back to automatic. */
export async function setManualStatus(workspaceId: string, project: string, bugNo: number, status: "FALSE_POSITIVE" | "WONT_FIX" | "AUTO", reason: string): Promise<RegistryRow | undefined> {
  const before = (await db().query("SELECT status FROM app_defect_registry WHERE workspace_id=$1 AND project=$2 AND bug_no=$3", [workspaceId, project, bugNo])).rows[0]?.status ?? null;
  const r = status === "AUTO"
    ? await db().query("UPDATE app_defect_registry SET manual=false, status='NEEDS_VERIFICATION', status_reason=$4, updated_at=now() WHERE workspace_id=$1 AND project=$2 AND bug_no=$3 RETURNING *", [workspaceId, project, bugNo, reason || "returned to automatic triage"])
    : await db().query("UPDATE app_defect_registry SET manual=true, status=$4, status_reason=$5, updated_at=now() WHERE workspace_id=$1 AND project=$2 AND bug_no=$3 RETURNING *", [workspaceId, project, bugNo, status, reason || (status === "FALSE_POSITIVE" ? "marked as a false positive" : "accepted, will not be fixed")]);
  const row = r.rows[0] as RegistryRow | undefined;
  if (row) await db().query(`INSERT INTO app_defect_events(workspace_id, project, fingerprint, kind, from_status, to_status, reason, session_id) VALUES ($1,$2,$3,'manual',$4,$5,$6,NULL)`, [workspaceId, project, row.fingerprint, before, row.status, row.status_reason]);
  return row;
}
/** The chat's closing message of a run. Only confirmed defects are named: the number every screen and report shows. */
export function finishedText(pages: number, requests: number, c: Pick<RegistryCounts, "active" | "bySeverity" | "release">): string {
  const by = (["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const).filter((x) => c.bySeverity[x]).map((x) => `${c.bySeverity[x]} ${x.toLowerCase()}`).join(", ");
  return `Run finished across ${pages} page(s) and ${requests} requests: ${c.active ? `${c.active} confirmed defect${c.active === 1 ? "" : "s"} (${by})` : "no confirmed defects"}.${c.release ? ` ${c.release.headline}.` : ""}`;
}
/**
 * Puts a defect's new status into the latest run's report (its snapshot, module results and summary), so the report,
 * its PDFs and the defects page never show different numbers. Returns false when that run holds no such defect.
 */
export async function syncSnapshot(sessionId: string, outDir: string, rows: RegistryRow[]): Promise<boolean> {
  const file = path.join(outDir, "registry.json"), reg = readJson<{ project: string; counts: RegistryCounts; defects: RunDefect[]; modules?: ModuleResult[]; modulesSelected?: string[] | null } | null>(file, null);
  if (!reg) return false;
  let hit = false;
  for (const row of rows) { const d = reg.defects.find((x) => x.bug_no === row.bug_no); if (d) { Object.assign(d, { status: row.status, status_reason: row.status_reason, severity: row.severity, severity_reason: row.severity_reason, manual: row.manual }); hit = true; } }
  if (!hit) return false;
  verdicts.delete(outDir);
  reg.modules = moduleResults(outDir, reg.defects, reg.modulesSelected ?? undefined); reg.counts = { ...countsOf(reg.defects), release: runRelease(outDir, reg.defects, reg.modules) };
  writeSteady(file, JSON.stringify(reg, null, 2));
  const sum = readJson<Record<string, unknown> | null>(path.join(outDir, "summary.json"), null);
  if (sum) writeSteady(path.join(outDir, "summary.json"), JSON.stringify({ ...sum, registry: reg.counts }, null, 2));
  await db().query("UPDATE app_test_sessions SET run = jsonb_set(run, '{registry}', $2::jsonb) WHERE id=$1 AND run IS NOT NULL", [sessionId, JSON.stringify(reg.counts)]);
  // ...and the closing message in the run's chat, which was written when the run ended.
  if (sum) await db().query("UPDATE app_messages SET body = jsonb_set(body, '{text}', to_jsonb($2::text)) WHERE session_id=$1 AND body->>'run'='true' AND body->>'text' LIKE 'Run finished across %'",
    [sessionId, finishedText(((sum.pages as unknown[]) ?? []).length, Number(sum.requests ?? 0), reg.counts)]);
  return true;
}
/** The defect's history, oldest first: every status change with its reason and run. */
export async function defectEvents(workspaceId: string, project: string, bugNo: number) {
  return (await db().query(`SELECT e.kind, e.from_status, e.to_status, e.reason, e.session_id, e.evidence, e.at FROM app_defect_events e JOIN app_defect_registry r USING (workspace_id, project, fingerprint)
    WHERE r.workspace_id=$1 AND r.project=$2 AND r.bug_no=$3 ORDER BY e.at, e.id`, [workspaceId, project.replace(/^www\./, ""), bugNo])).rows;
}
export { MANUAL };
