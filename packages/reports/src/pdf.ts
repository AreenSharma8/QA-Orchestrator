import { runRelease } from "@qa/data/registry.ts";
import { isCounted } from "@qa/core/triage.ts";
import fs from "node:fs";
import { ensureRunDir } from "@qa/data/evidence.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { db, audit } from "@qa/data/db.ts";
import type { AuthUser } from "@qa/core/roles.ts";
import type { Defect } from "@qa/data/bus.ts";
import { consoleAround, type ConsoleMsg } from "@qa/core/evidence.ts";
import { confirmedDefects } from "./confirmed.ts";
import { createDrafts, harAround, toAdf } from "./jira.ts";
import { runsDir } from "@qa/data/runs.ts";
import { reportPdfHtml, type PdfSecurity, type PdfUiPage, type ReportAttachment, type ReportIssue } from "./report-html.ts";
import type { UiPage } from "@qa/runner/uireview.ts";
import type { SecResult } from "@qa/runner/websec.ts";
import { customerReportHtml } from "./customer-report.ts";
import { customerReportData } from "./customer-data.ts";
import { BUG_DOC_CSS, bugDocsHtml, bugRows, buildBugDocs, imageFrom, dismissedHtml, isDismissed, optionalHtml, placeOf, toCheckHtml, sortBugDocs, suggestionsHtml, type RegistryDefectSnap } from "./bug-doc.ts";
import { COVERAGE_CSS, coverageRows, coverageTableHtml } from "./coverage-table.ts";
import { moduleChaptersHtml, MODULE_CHAPTER_CSS } from "./module-chapters.ts";
import type { ModuleResult } from "@qa/data/registry.ts";

/**
 * QA Issue Reports as PDF (same eight sections as the Jira report): one defect, or a whole run with a cover page.
 * Screenshots are embedded; the console log and a HAR summary are included as panels. Files are kept in
 * runs-web/<session>/reports/ and the draft records when it was saved.
 */
const err = (status: number, m: string) => Object.assign(new Error(m), { status });
const readJson = <T>(f: string, dflt: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
interface DraftRow { id: string; session_id: string; defect_id: string; summary: string; description: string; priority: string; labels: string[]; attach_png: boolean; attach_har: boolean; created_at: Date | string }

function issueFor(d: DraftRow, dir: string, defect: Defect | undefined, consoleMsgs: ConsoleMsg[]): ReportIssue {
  const attachments: ReportAttachment[] = [];
  const add = (buf: Buffer, mimeType: string, filename: string) => attachments.push({ id: filename, filename, mimeType, size: buf.length, data: buf, url: mimeType.startsWith("image/") ? `data:${mimeType};base64,${buf.toString("base64")}` : "#" });
  if (defect && d.attach_png) for (const [rel, name] of [[defect.screenshot, "annotated"], [defect.consoleShot, "console"], [defect.networkShot, "network"]] as const)
    if (rel && fs.existsSync(path.join(dir, rel))) add(fs.readFileSync(path.join(dir, rel)), "image/png", `${d.defect_id}-${name}.png`);
  if (defect && d.attach_har) {
    const lines = consoleAround(defect, consoleMsgs, 200).map((m) => `${m.at} [${m.type}] ${m.text}${m.source ? `  (${m.source})` : ""}`);
    add(Buffer.from((lines.join("\n") || `No console errors or warnings within 30 s of ${defect.at}.`) + "\n"), "text/plain", `${d.defect_id}-console.log`);
    const har = harAround(dir, defect.at); if (har) add(har, "application/json", `${d.defect_id}-network.har`);
  }
  return { key: /Issue ID:\s*([^·\n]+)/.exec(d.description)?.[1]?.trim() ?? d.defect_id, summary: d.summary, priority: d.priority, type: "Bug", labels: d.labels ?? [],
    created: new Date(d.created_at).toISOString(), project: "QA", description: toAdf(d.description), attachments };
}

async function printPdf(html: string, file: string, footerLabel: string) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.route("**/*", (r) => (r.request().url().startsWith("data:") ? r.continue() : r.abort())); // nothing leaves the machine while printing
    await page.setContent(html, { waitUntil: "load" });
    // Written to a temporary name and renamed when complete: a download running at the same time never sees a half-written file.
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await page.pdf({ path: tmp, format: "A4", printBackground: true, displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="font:9px Segoe UI,sans-serif;color:#6b778c;width:100%;padding:0 12mm;display:flex;justify-content:space-between"><span>${footerLabel.replace(/[<>&]/g, "")}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
      margin: { top: "14mm", bottom: "16mm", left: "12mm", right: "12mm" } });
    fs.renameSync(tmp, file);
  } finally { await browser.close().catch(() => {}); }
}

/** The report templates: a saved PDF older than any of them was made by older code and is rebuilt. */
const TEMPLATE_DIR = path.dirname(fileURLToPath(import.meta.url));
const newestFile = (files: string[]) => Math.max(0, ...files.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }));
const STARTED = Date.now() - process.uptime() * 1000;
/**
 * A PDF already saved for this run is sent as it is when nothing it is made from changed since: the run's data files,
 * its drafts, the workspace's defect registry and the report templates. Rendering a large run takes a
 * minute or more, so without this every click re-rendered it (and a slow render could outlast the connection).
 */
export async function savedPdfIsFresh(file: string, dir: string, ws: string, sid: string): Promise<boolean> {
  let at: number; try { at = fs.statSync(file).mtimeMs; } catch { return false; }
  if (at < STARTED) return false; // made by an earlier start of the app, perhaps by an older version
  const data = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f));
  const code = fs.existsSync(TEMPLATE_DIR) ? fs.readdirSync(TEMPLATE_DIR).filter((f) => f.endsWith(".ts")).map((f) => path.join(TEMPLATE_DIR, f)) : [];
  if (!code.length || newestFile([...data, ...code]) >= at) return false;
  const q = await db().query(`SELECT GREATEST(
      (SELECT max(updated_at) FROM app_drafts WHERE workspace_id=$1 AND session_id=$2),
      (SELECT max(updated_at) FROM app_defect_registry WHERE workspace_id=$1)) AS t`, [ws, sid]).catch(() => undefined);
  if (!q) return false;
  const t = q.rows[0]?.t as Date | null;
  return !t || t.getTime() < at;
}

async function sessionFacts(ws: string, sid: string) {
  const s = (await db().query("SELECT target_url, run FROM app_test_sessions WHERE id=$1 AND workspace_id=$2", [sid, ws])).rows[0];
  if (!s) throw err(404, "session not found");
  const dir = await ensureRunDir(sid);
  return { s, dir, defects: readJson<Defect[]>(path.join(dir, "defects.json"), []), consoleMsgs: readJson<ConsoleMsg[]>(path.join(dir, "console.json"), []) };
}
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);

/** One defect's report as a PDF. */
export async function draftPdf(u: AuthUser, draftId: string): Promise<{ file: string; name: string }> {
  const d = (await db().query("SELECT * FROM app_drafts WHERE id=$1 AND workspace_id=$2", [draftId, u.workspaceId])).rows[0] as DraftRow | undefined;
  if (!d) throw err(404, "draft not found");
  const { dir, defects, consoleMsgs } = await sessionFacts(u.workspaceId, d.session_id);
  const issue = issueFor(d, dir, defects.find((x) => x.id === d.defect_id), consoleMsgs);
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  const name = `${safeName(issue.key)}.pdf`, file = path.join(dir, "reports", name);
  await printPdf(reportPdfHtml([issue]), file, `${issue.key} · QA Issue Report`);
  await db().query("UPDATE app_drafts SET pdf_at=now() WHERE id=$1", [draftId]);
  await audit(u.workspaceId, u.id, "draft.pdf", { draft: draftId, issue: issue.key });
  return { file, name };
}

/** The run report's bug part: the cover index, the coverage table and the bug pages grouped by testing module. */
function bugsPart(docs: ReturnType<typeof sortBugDocs>, modules?: ModuleResult[], chapters?: { dir: string; security?: PdfSecurity; ui: PdfUiPage[] }) {
  const cov = modules?.length ? coverageRows(modules) : undefined;
  // One chapter per selected module, in the module order: KPIs and charts, its defects, how to improve (module-chapters.ts).
  if (cov && chapters) {
    const bugs = docs.filter((d) => !d.suggestion), suggestions = docs.filter((d) => d.suggestion);
    const order = new Map(cov.map((m, i) => [m.id, i]));
    const ordered = [...bugs].sort((a, b) => (order.get(a.moduleId) ?? 99) - (order.get(b.moduleId) ?? 99));
    return { rows: bugRows(ordered), html: moduleChaptersHtml({ dir: chapters.dir, modules: cov, docs: ordered, security: chapters.security, ui: chapters.ui }) + suggestionsHtml(suggestions),
      css: `${BUG_DOC_CSS}\n${COVERAGE_CSS}\n${MODULE_CHAPTER_CSS}`, coverage: coverageTableHtml(cov) };
  }
  const order = new Map((cov ?? []).map((m, i) => [m.id, i]));
  const bugs = docs.filter((d) => !d.suggestion), suggestions = docs.filter((d) => d.suggestion); // suggestions are listed, not written up as bugs
  const ordered = cov ? [...bugs].sort((a, b) => (order.get(a.moduleId) ?? 99) - (order.get(b.moduleId) ?? 99)) : bugs; // stable: priority order kept within a module
  return { rows: bugRows(ordered), html: bugDocsHtml(ordered, cov) + suggestionsHtml(suggestions), css: `${BUG_DOC_CSS}\n${COVERAGE_CSS}`, coverage: cov ? coverageTableHtml(cov) : undefined };
}

/** Every defect of a run in one PDF: cover page with the issue list, then one report per defect. */
export async function runPdf(u: AuthUser, sid: string): Promise<{ file: string; name: string }> {
  const { s, dir, defects, consoleMsgs } = await sessionFacts(u.workspaceId, sid);
  const savedName = `QA-report-${safeName(new URL(s.target_url).hostname)}-${sid}.pdf`, saved = path.join(dir, "reports", savedName);
  if (await savedPdfIsFresh(saved, dir, u.workspaceId, sid)) return { file: saved, name: savedName };
  const load = async () => (await db().query("SELECT * FROM app_drafts WHERE workspace_id=$1 AND session_id=$2 ORDER BY issue_no NULLS LAST, defect_id", [u.workspaceId, sid])).rows as DraftRow[];
  let drafts = await load();
  // The run writes its drafts in the background (with the AI, slow on a small model): any still missing are made now, without it.
  if (!fs.existsSync(path.join(dir, "registry.json")) && drafts.length < defects.length) { await createDrafts(u.workspaceId, sid); drafts = await load(); }
  const sec = readJson<SecResult | null>(path.join(dir, "security.json"), null), ui = readJson<UiPage[]>(path.join(dir, "ui.json"), []);
  const envName = (await db().query("SELECT value->>'environmentName' AS e FROM app_settings WHERE workspace_id=$1 AND key='jira'", [u.workspaceId])).rows[0]?.e ?? undefined;
  // The bugs of this run, each as a JIRA-style bug document, numbered as in the defect registry (registry.json).
  const reg = readJson<{ project: string; defects: RegistryDefectSnap[]; modules?: ModuleResult[] } | null>(path.join(dir, "registry.json"), null);
  // This run's findings, and the confirmed defects of earlier runs that are still open: the same rows the screens count.
  const inRun = (reg?.defects ?? []).filter((x) => (x.seenThisRun || isCounted(x)) && placeOf(x) !== "hidden"), earlier = new Map(((await confirmedDefects(dir)) ?? []).filter((x) => !x.here).map((x) => [x.row.bug, x.defect])),
    seen = inRun.filter((x) => !isDismissed(x)).map((x) => (earlier.has(x.bug) ? { ...x, defectIds: [x.bug] } : x)), leftOut = dismissedHtml(inRun.filter(isDismissed));
  const docs = reg ? sortBugDocs(buildBugDocs({ dir, project: reg.project, defects: seen, extra: [...earlier.values()], summary: readJson(path.join(dir, "summary.json"), {}), environmentName: envName, consoleMsgs, image: imageFrom(dir) })) : [];
  const bugs = docs.filter((d) => d.counted), optional = toCheckHtml(docs.filter((d) => d.toCheck)) + optionalHtml(docs.filter((d) => !d.counted && !d.toCheck));
  if (!reg && !drafts.length && defects.length) throw err(409, "drafts are not created yet; open the run in the workspace first");
  if (!docs.length && !drafts.length && !sec && !ui.length) throw err(409, "this run has nothing to report yet");
  const dataUrl = (rel?: string) => (rel && fs.existsSync(path.join(dir, rel)) ? `data:image/png;base64,${fs.readFileSync(path.join(dir, rel)).toString("base64")}` : undefined);
  const security: PdfSecurity | undefined = sec ? { findings: sec.findings, zapNote: sec.zap.note, checked: sec.checked } : undefined;
  const uiPages: PdfUiPage[] = ui.map((p) => ({ label: p.label, url: p.url, desktop: dataUrl(p.desktopShot), mobile: dataUrl(p.mobileShot), checks: p.checks, suggestions: p.suggestions, suggestionsBy: p.suggestionsBy }));
  // WICE: confirmed bugs (and defects from checks that need no verification) are the report's defects; findings
  // labelled suspected, not reproduced or unverified get their own section.
  const isOther = (x?: Defect) => !!x?.verification && x.verification !== "confirmed";
  const issues = drafts.filter((d) => !isOther(defects.find((x) => x.id === d.defect_id))).map((d) => issueFor(d, dir, defects.find((x) => x.id === d.defect_id), consoleMsgs));
  const others = defects.filter(isOther).map((x) => ({ id: x.id, title: x.title, label: x.verification as "suspected" | "not_reproduced" | "unverified", note: x.verificationNote ?? "", image: dataUrl(x.screenshot) }));
  const run = s.run ?? {}, withLeftOut = <T extends { html: string }>(b: T) => ({ ...b, ...(reg ? { release: runRelease(dir, reg.defects as Parameters<typeof runRelease>[1], reg.modules) } : {}), html: b.html + optional + leftOut, high: (reg?.defects ?? []).filter((x) => isCounted(x) && /^(CRITICAL|HIGH)$/.test(x.severity)).length });
  const html = reportPdfHtml(issues, { title: "QA Test Report", target: s.target_url, runId: sid, startedAt: run.startedAt, browser: run.browser, requests: run.requests, pages: run.pages?.length, durationMs: run.durationMs, steps: run.steps,
    environment: envName }, reg?.modules?.length
    // the module chapters carry Security and the UI review in their own chapters
    ? { others, bugs: withLeftOut(bugsPart(bugs, reg.modules, { dir, security, ui: uiPages })) }
    : { security, ui: uiPages, others, bugs: reg ? withLeftOut(bugsPart(bugs, reg.modules)) : undefined });
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  const name = `QA-report-${safeName(new URL(s.target_url).hostname)}-${sid}.pdf`, file = path.join(dir, "reports", name);
  await printPdf(html, file, `QA Test Report · ${new URL(s.target_url).hostname} · ${sid}`);
  await db().query("UPDATE app_drafts SET pdf_at=now() WHERE session_id=$1 AND workspace_id=$2", [sid, u.workspaceId]);
  await audit(u.workspaceId, u.id, "session.pdf", { sid, issues: reg ? docs.length : issues.length });
  return { file, name };
}

/** The customer-facing report: 15 sections built from the defect registry and the run's measurements only. */
export async function customerPdf(u: AuthUser, sid: string): Promise<{ file: string; name: string }> {
  const { s, dir } = await sessionFacts(u.workspaceId, sid);
  const savedName = `QA-assessment-${safeName(new URL(s.target_url).hostname.replace(/^www\./, ""))}-${sid}.pdf`, saved = path.join(dir, "reports", savedName);
  if (await savedPdfIsFresh(saved, dir, u.workspaceId, sid)) return { file: saved, name: savedName };
  const data = await customerReportData(u.workspaceId, sid, dir, s.target_url);
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  const name = `QA-assessment-${safeName(data.site)}-${sid}.pdf`, file = path.join(dir, "reports", name);
  await printPdf(customerReportHtml(data), file, `${data.ids.reportId} · ${data.site} · Confidential`);
  await audit(u.workspaceId, u.id, "session.customer_pdf", { sid, active: data.counts.active });
  return { file, name };
}
