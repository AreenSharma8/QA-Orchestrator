import { isCounted, isToCheck } from "@qa/core/triage.ts";
import { tidyAiReason } from "@qa/core/ai-text.ts";
import fs from "node:fs";
import path from "node:path";
import type { Defect } from "@qa/core/events.ts";
import { consoleAround, type ConsoleMsg } from "@qa/core/evidence.ts";
import { moduleById, moduleOf } from "@qa/core/modules.ts";
import { rawFindings } from "@qa/data/registry.ts";
import { PROFILES } from "@qa/core/profiles.ts";
import { verdictLabel, type CoverageRow } from "./coverage-table.ts";
import { reproSteps } from "@qa/data/defect-evidence.ts";

/**
 * The bug document of the PDF reports, laid out like a JIRA Bug issue on a plain page: identification, description
 * (bug description, steps to reproduce, expected and actual result, environment, additional information),
 * classification (priority and severity apart, component, test category, status, assignee) and the attachments with
 * the screenshots of THIS bug. Every value comes from what the run recorded; what it did not record says
 * "Not Available". The BUG number is the registry's, the same in the app, the JSON files and every report.
 */
export interface BugDoc {
  project: string; bugId: string; summary: string; description: string;
  steps: string[]; expected: string; actual: string;
  environment: [string, string][]; additional: [string, string][];
  priority: "Critical" | "High" | "Medium" | "Low"; severity: "Blocker" | "Critical" | "Major" | "Minor" | "Trivial";
  component: string; category: string; status: string; assignee: string;
  /** The testing module whose check found it (modules.ts), for grouping. */ moduleId: string; moduleLabel: string;
  /** Content the site type usually has but this site lacks: a suggestion, listed apart from the bugs. */ suggestion: boolean;
  /** One of the confirmed defects every screen counts (core/triage.ts isCounted). */ counted: boolean; /** Serious, seen once in this run (isToCheck). */ toCheck: boolean;
  figures: { src: string; caption: string }[]; references: string[];
}
const NA = "Not Available";
const readJson = <T>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const first = (s?: string) => (s ?? "").split("\n")[0].trim();
/** Shortens text at a sentence end (or a word, with "…"), never mid-word. */
export function clip(s: string, max: number): string {
  // Text stored already shortened (it ends mid-word): back to its last full sentence when there is one.
  if (s.length <= max && !/[.!?)"'\]]$/.test(s.trim())) { const dot = s.lastIndexOf(". "); return dot > s.length * 0.4 ? s.slice(0, dot + 1) : s; }
  if (s.length <= max) return s;
  const cut = s.slice(0, max), dot = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"));
  return dot > max * 0.4 ? cut.slice(0, dot + 1) : `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.6)).trimEnd()}…`;
}

/** A registry defect of the run, as registry.json (the run's snapshot) stores it. */
export interface RegistryDefectSnap {
  bug: string; title: string; severity: string; severity_reason: string; status: string; status_reason?: string; confidence: string; category: string; check_id: string;
  first_party: boolean; route: string; pages: string[]; environments: string[]; request?: { method: string; host: string; path: string } | null; defectIds: string[]; seenThisRun: boolean; last_seen?: string | null; last_session?: string | null;
}

/**
 * Severity is the impact; priority is how urgently to fix it, which also depends on how sure the run is:
 * - severity: CRITICAL → Blocker when it stops a core journey (sign-in, cart, checkout, order, account, a page that
 *   does not open), else Critical; HIGH → Major; MEDIUM and LOW → Minor; INFO → Trivial.
 * - priority: the registry severity (CRITICAL → Critical ... LOW and INFO → Low), one step lower while the defect is
 *   not yet confirmed (needs verification, suspected, not reproduced), and Low for another site's error.
 */
export function classify(r: Pick<RegistryDefectSnap, "severity" | "severity_reason" | "status" | "first_party">): Pick<BugDoc, "priority" | "severity"> {
  const blocks = /core journey|users see an error|does not open|cannot|new users are blocked|broken access control|data loss|unpaid/i.test(r.severity_reason);
  const severity = r.severity === "CRITICAL" ? (blocks ? "Blocker" : "Critical") : r.severity === "HIGH" ? "Major" : r.severity === "INFO" ? "Trivial" : "Minor";
  const order = ["Critical", "High", "Medium", "Low"] as const;
  let p = r.severity === "CRITICAL" ? 0 : r.severity === "HIGH" ? 1 : r.severity === "MEDIUM" ? 2 : 3;
  if (["NEEDS_VERIFICATION", "SUSPECTED", "NOT_REPRODUCED"].includes(r.status)) p = Math.min(3, p + 1);
  if (!r.first_party) p = 3;
  return { severity, priority: order[p] };
}

const CATEGORY: Record<string, string> = { functional: "Functional", http: "Functional / HTTP", network: "Network", console: "Functional / script errors", accessibility: "Accessibility", performance: "Performance / latency",
  security: "Security", content: "Content", ai: "AI check", visual: "Visual / responsive", seo: "SEO & quality", data: "Database & data integrity", infrastructure: "Infrastructure" };

export interface BugDocInput {
  dir: string; project: string; defects: RegistryDefectSnap[];
  summary: { browser?: string; os?: string; viewport?: string; profile?: string; steps?: { text: string }[] };
  environmentName?: string; consoleMsgs?: ConsoleMsg[];
  /** Details of defects that are open since an earlier run (their ids are BUG numbers). */ extra?: Defect[];
  /** Image to embed (a data: URL), or undefined when the file is not there. */
  image: (rel: string) => string | undefined;
}
/** One BugDoc per registry defect of the run, from the run's own files. */
export function buildBugDocs(o: BugDocInput): BugDoc[] {
  const raw = new Map([...rawFindings(o.dir, o.project), ...(o.extra ?? [])].map((d) => [d.id, d]));
  const net = readJson<{ id: number; method: string; url: string; status: number; ms?: number; failure?: string; responseBody?: string }[]>(path.join(o.dir, "network.json"), []);
  const msgs = o.consoleMsgs ?? readJson<ConsoleMsg[]>(path.join(o.dir, "console.json"), []);
  const b = /^(.*?)\s+(\d+(?:\.\d+)+)/.exec(o.summary.browser ?? "");
  // Runs before the summary recorded the window size: the size of the profile the run used (the same table).
  const prof = PROFILES.find((p) => p.name === o.summary.profile);
  const vp = o.summary.viewport ?? (prof ? `${prof.width} × ${prof.height}${prof.mobile ? " (mobile emulation)" : ""}` : undefined);
  const files = ["console.log", "network.har", "trace.zip"].filter((f) => fs.existsSync(path.join(o.dir, f)));
  const usedImages = new Map<string, number>();
  for (const r of o.defects) for (const id of r.defectIds) { const s = raw.get(id)?.screenshot; if (s) usedImages.set(s, (usedImages.get(s) ?? 0) + 1); }
  return o.defects.map((r) => {
    const occ = r.defectIds.map((id) => raw.get(id)).filter((d): d is Defect => !!d);
    const d = occ.find((x) => x.screenshot) ?? occ[0];
    const rs = d ? reproSteps(d as Defect & { origin?: Record<string, string> }, o.dir) : { steps: [] as string[] };
    const { priority, severity } = classify(r);
    // The steps builder shortens the observed text for the app; the document gives it whole when it is the detail's first line.
    // An AI finding's text is its judgment only (core/ai-text.ts), also for runs recorded before the agent cleaned it.
    if (d && d.kind === "expectation_failed" && d.detail) d.detail = [tidyAiReason(first(d.detail).replace(/\s*\(verdict by [^)]*\)\s*$/, "")) || "(the AI gave no usable reason)", ...d.detail.split("\n").slice(1)].join("\n");
    const full = (a?: string) => (a && d?.detail && first(d.detail).startsWith(a.replace(/…$/, "")) ? clip(first(d.detail), 600) : a);
    const modId = moduleOf({ category: r.category, check: r.check_id, route: r.route, request: r.request }), mod = moduleById(modId)?.label ?? "Functional testing";
    const env = (prof ? `${prof.mobile ? "Mobile" : "Desktop"} browser window, "${prof.name}" profile` : "") + (r.environments.length ? `${prof ? "; " : ""}also seen in ${r.environments.join(", ")}` : "");
    const additional: [string, string][] = [];
    if (d) {
      const status = /HTTP (\d{3})/.exec(d.title)?.[1];
      if (status) additional.push(["HTTP status code", status]);
      const req = d.requestId !== undefined ? net.find((n) => n.id === d.requestId) : undefined;
      if (req) additional.push(["Network request", `${req.method} ${req.url} → ${req.status || req.failure || "no answer"}${req.ms ? ` (${req.ms} ms)` : ""}`]);
      if (req?.responseBody && req.status >= 400) additional.push(["API error message", req.responseBody.replace(/\s+/g, " ").slice(0, 400)]);
      if (d.kind === "request_failed" && d.detail) additional.push(["Network request failure", first(d.detail)]);
      if (d.kind === "page_error" && d.detail) additional.push(["Stack trace", d.detail.slice(0, 900)]);
      const cons = d.kind === "console_error" ? [first(d.detail || d.title)] : consoleAround(d, msgs, 5).filter((m) => m.type !== "warning").map((m) => `[${m.type}] ${m.text}`.slice(0, 240));
      if (cons.length) additional.push(["Browser console errors", cons.join("\n")]);
      const exp = /^Expected:\s*(.+)$/im.exec(d.detail ?? "")?.[1], got = /^(Got|Actual):\s*(.+)$/im.exec(d.detail ?? "")?.[2];
      if (exp && got) additional.push(["Failed assertion", `expected ${exp}; got ${got}`]);
      if (d.verification) additional.push(["Verification", `${d.verification.replace("_", " ")}${d.verificationNote ? `: ${d.verificationNote}` : ""}`]);
    }
    if (r.pages.length > 1) additional.push(["Also seen on", `${r.pages.length} pages: ${r.pages.slice(0, 10).join(", ")}${r.pages.length > 10 ? ", …" : ""}`]);
    if (r.status_reason) additional.push(["Status reason", r.status_reason]);
    if (!r.seenThisRun) additional.push(["Not seen in this run", `last seen ${r.last_seen ? r.last_seen.slice(0, 10) : "earlier"}${r.last_session ? ` in run ${r.last_session}` : ""}; that run holds its screenshots and steps`]);
    // The screenshots of THIS bug: its own capture, the other pages where it was seen, the console and network views.
    const figures: BugDoc["figures"] = [], seenImg = new Set<string>();
    for (const x of occ) {
      if (figures.length >= 3) break;
      // Console and network views only when they hold this bug's evidence: messages near it, or its own request.
      const hasConsole = x.kind === "console_error" || x.kind === "page_error" || consoleAround(x, msgs, 1).length > 0;
      for (const [rel, what] of [[x.screenshot, "Screenshot"], [hasConsole ? x.consoleShot : undefined, "Console view"], [x.requestId !== undefined ? x.networkShot : undefined, "Network view"]] as const) {
        if (!rel || seenImg.has(rel) || figures.length >= 4) continue;
        const src = o.image(rel); if (!src) continue;
        seenImg.add(rel);
        const shared = what === "Screenshot" && (usedImages.get(rel) ?? 0) > 1;
        figures.push({ src, caption: what === "Screenshot" ? `${shared ? "The page as captured for this check" : "Screenshot of the detected failure"}: ${r.title.slice(0, 90)} (${new URL(x.url).pathname})`
          : `${what} around the failure (drawn from the ${what === "Console view" ? "console messages" : "requests"} captured during the run)` });
      }
    }
    return {
      project: o.project, bugId: r.bug, summary: r.title,
      description: [`${r.title}.`, r.severity_reason ? `${r.severity_reason.charAt(0).toUpperCase()}${r.severity_reason.slice(1)}.` : "", `Affected: ${mod}${r.pages.length ? ` on ${r.pages.length === 1 ? r.pages[0] : `${r.pages.length} pages`}` : ""}.`,
        d?.detail && first(d.detail) !== r.title && first(d.detail) !== full(rs.actual) ? `Observed: ${clip(first(d.detail), 420)}` : ""].filter(Boolean).join(" "),
      steps: rs.steps, expected: rs.expected ?? NA, actual: full(rs.actual) ?? (d?.detail ? clip(first(d.detail), 600) : NA),
      environment: [["Browser", b?.[1] ?? (o.summary.browser ? o.summary.browser.replace(/\s*\(.*$/, "") : NA)], ["Browser version", b?.[2] ?? NA], ["Operating system", o.summary.os ?? NA],
        ["Application URL", d?.url ?? NA], ["Testing environment", o.environmentName ?? NA], ["Screen resolution", vp ?? NA], ["Device", env || NA]],
      additional, priority, severity, component: `${mod}${r.route && r.route !== "*" ? ` · ${r.route}` : ""}`, category: `${CATEGORY[r.category] ?? r.category} · ${r.check_id}`,
      status: `${r.status.replace(/_/g, " ")}${r.seenThisRun ? "" : " (found in an earlier run, not re-checked)"}`, assignee: NA, figures, moduleId: modId, moduleLabel: mod, suggestion: r.category === "content", counted: isCounted(r), toCheck: isToCheck(r),
      references: [...files.map((f) => f === "console.log" ? "Browser console log: console.log (run evidence)" : f === "network.har" ? "Network log: network.har (run evidence)" : "Execution trace: trace.zip (Playwright trace of the run)"),
        "Screen recording: Not Available (runs keep screenshots and a trace, not video)"],
    };
  });
}

/** Plain-document CSS: white page, dark text, thin rules; one bug per page when practical. */
export const BUG_DOC_CSS = `
.bugdoc{background:#fff;color:#1f2328;font:10pt/1.42 "Segoe UI",Arial,sans-serif;break-before:page;padding:0}
.bugdoc h2{font-size:15pt;margin:0 0 1mm;font-weight:600;color:#111}.bugdoc .bid{font:600 9.5pt Consolas,monospace;color:#444;letter-spacing:.04em}
.bugdoc h3{font-size:10pt;text-transform:uppercase;letter-spacing:.06em;color:#333;margin:4mm 0 1.2mm;padding-bottom:.8mm;border-bottom:.5pt solid #c9ccd1;break-after:avoid}
.bugdoc h4{font-size:10pt;margin:2.4mm 0 .6mm;color:#222;break-after:avoid}
.bugdoc table.f{border-collapse:collapse;width:100%;margin:1mm 0}.bugdoc table.f th{width:44mm;text-align:left;font-weight:600;color:#333;vertical-align:top;padding:.6mm 3mm .6mm 0}
.bugdoc table.f td{vertical-align:top;padding:.6mm 0;word-break:break-word;white-space:pre-wrap}.bugdoc table.f tr{border-bottom:.3pt solid #eceef0;break-inside:avoid}
.bugdoc ol{margin:1mm 0 0;padding-left:6mm}.bugdoc ol li{margin:.6mm 0;break-inside:avoid}.bugdoc p{margin:1mm 0}
.bugdoc .na{color:#6a6f76;font-style:italic}
.bugdoc h2,.bugdoc h3,.bugdoc h4{font-family:"Segoe UI",Arial,sans-serif;text-transform:none;letter-spacing:0;border-top:0;background:none}.bugdoc h2{border:0;padding:0;font-weight:600}
.bugdoc h3{text-transform:uppercase;letter-spacing:.06em}.bugdoc table.f tr,.bugdoc table.f th,.bugdoc table.f td{background:#fff!important;color:#1f2328;font-size:10pt}.bugdoc table.f th{color:#333}.bugdoc pre{font:8.8pt/1.4 Consolas,monospace;white-space:pre-wrap;word-break:break-word;margin:0}
.bugdoc figure{margin:3mm 0;break-inside:avoid;text-align:center}.bugdoc figure img{max-width:100%;max-height:150mm;height:auto;width:auto;border:.5pt solid #c9ccd1}
.bugmod{break-before:page;font:10pt/1.45 "Segoe UI",Arial,sans-serif;color:#1f2328;border-bottom:1pt solid #1f2328;padding-bottom:2mm;margin-bottom:4mm}.bugmod h1{font-size:18pt;margin:0 0 1mm;font-weight:600;text-transform:none;letter-spacing:0}.bugmod p{margin:0;color:#444}.bugmod+.bugdoc{break-before:auto}
.bugdoc figcaption{font-size:9pt;color:#444;margin-top:1mm;text-align:left}.bugdoc .refs{margin:1mm 0 0;padding-left:5mm;font-size:9.5pt;color:#333}`;

const val = (v: string, pre = false) => (v === NA || !v ? `<span class="na">${NA}</span>` : pre ? `<pre>${esc(v)}</pre>` : esc(v));
/**
 * The bug documents as HTML (figures numbered across the whole document). With `modules` (the coverage rows, in
 * their order), the bugs are grouped under one heading per testing module that found any, with that module's coverage.
 */
export function bugDocsHtml(docs: BugDoc[], modules?: CoverageRow[]): string {
  if (modules) {
    const order = new Map(modules.map((m, i) => [m.id, i]));
    const groups = [...new Set(docs.map((d) => d.moduleId))].sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
    let start = 0;
    return groups.map((g) => {
      const mine = docs.filter((d) => d.moduleId === g), m = modules.find((x) => x.id === g);
      const line = m ? [`Verdict: ${verdictLabel(m.verdict)}`, m.runNow !== undefined ? `${m.runNow} of ${m.planned} test(s) run in this run${m.reused ? `, ${m.reused} reused` : ""}` : "", m.confirmed !== undefined ? `${m.confirmed} confirmed defect(s), ${m.toVerify} to verify` : ""].filter(Boolean).join(" · ") : "";
      const html = `<section class="bugmod"><h1>${esc(mine[0].moduleLabel)}</h1><p>${mine.length} bug(s) found by this module${line ? `. ${esc(line)}` : ""}.</p></section>${renderBugDocs(mine, start)}`;
      start += mine.reduce((n, d) => n + d.figures.length, 0);
      return html;
    }).join("\n");
  }
  return renderBugDocs(docs, 0);
}
export function renderBugDocs(docs: BugDoc[], figStart: number): string {
  let fig = figStart;
  return docs.map((b) => `<section class="bugdoc">
  <div class="bid">${esc(b.bugId)} · Bug</div><h2>${esc(b.summary)}</h2>
  <h3>Bug identification</h3>
  <table class="f"><tr><th>Project</th><td>${esc(b.project)}</td></tr><tr><th>Issue type</th><td>Bug</td></tr><tr><th>Bug ID</th><td>${esc(b.bugId)}</td></tr><tr><th>Summary</th><td>${esc(b.summary)}</td></tr></table>
  <h3>Description</h3>
  <h4>1. Bug description</h4><p>${esc(b.description)}</p>
  <h4>2. Steps to reproduce</h4>${b.steps.length ? `<ol>${b.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : `<p class="na">${NA}: the run recorded no steps for this finding.</p>`}
  <h4>3. Expected result</h4><p>${val(b.expected)}</p>
  <h4>4. Actual result</h4><p>${val(b.actual)}</p>
  <h4>5. Environment</h4><table class="f">${b.environment.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${val(v)}</td></tr>`).join("")}</table>
  <h4>6. Additional information</h4>${b.additional.length ? `<table class="f">${b.additional.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${val(v, /trace|console|message/i.test(k))}</td></tr>`).join("")}</table>` : `<p class="na">No further technical evidence was recorded for this bug.</p>`}
  <h3>Bug classification</h3>
  <table class="f"><tr><th>Priority</th><td>${esc(b.priority)}</td></tr><tr><th>Severity</th><td>${esc(b.severity)}</td></tr><tr><th>Component / affected module</th><td>${esc(b.component)}</td></tr>
    <tr><th>Test category</th><td>${esc(b.category)}</td></tr><tr><th>Bug status</th><td>${esc(b.status)}</td></tr><tr><th>Assigned developer</th><td>${val(b.assignee)}</td></tr></table>
  <h3>Attachments and visual evidence</h3>
  ${b.figures.length ? b.figures.map((f) => `<figure><img src="${f.src}" alt="${esc(f.caption)}"><figcaption>Figure ${++fig}: ${esc(f.caption)}</figcaption></figure>`).join("") : `<p class="na">No screenshot or recording was captured for this bug.</p>`}
  <ul class="refs">${b.references.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
</section>`).join("\n");
}

const P_ORDER = ["Critical", "High", "Medium", "Low"], S_ORDER = ["Blocker", "Critical", "Major", "Minor", "Trivial"];
/** Most urgent first: priority, then severity, then the BUG number. */
export const sortBugDocs = (docs: BugDoc[]) => [...docs].sort((a, b) => P_ORDER.indexOf(a.priority) - P_ORDER.indexOf(b.priority) || S_ORDER.indexOf(a.severity) - S_ORDER.indexOf(b.severity) || a.bugId.localeCompare(b.bugId));
/** The cover-page index rows of the run report. */
export const bugRows = (docs: BugDoc[]) => docs.map((b) => ({ id: b.bugId, title: b.summary, module: b.moduleLabel, priority: b.priority, severity: b.severity, status: b.status, counted: b.counted }));
/** Embeds a run file as a data: URL (PNG or JPEG), or undefined when it is not there. */
export const imageFrom = (dir: string) => (rel: string) => {
  const f = path.isAbsolute(rel) ? rel : path.join(dir, rel);
  if (!fs.existsSync(f)) return undefined;
  return `data:image/${/\.jpe?g$/i.test(f) ? "jpeg" : "png"};base64,${fs.readFileSync(f).toString("base64")}`;
};

/** Defects decided not to be defects (by a rule or a person) are never written up as bugs: one table says what was left out and why. */
export const isDismissed = (r: { status: string }) => r.status === "FALSE_POSITIVE" || r.status === "WONT_FIX";
const plainTable = (head: string, intro: string, rows: [string, string][]) => `<section class="bugmod"><h1>${esc(head)}</h1><p>${esc(intro)}</p>
<table class="f" style="font:10pt/1.45 'Segoe UI',Arial,sans-serif;width:100%;border-collapse:collapse"><tbody>${rows.map(([a, b]) => `<tr style="border-bottom:.3pt solid #e5e7eb"><th style="text-align:left;vertical-align:top;width:45%;padding:4pt 8pt 4pt 0">${esc(a)}</th><td style="padding:4pt 0">${esc(b)}</td></tr>`).join("")}</tbody></table></section>`;
type Row = Pick<RegistryDefectSnap, "bug" | "title" | "status" | "status_reason">;
export function dismissedHtml(rows: Row[]): string {
  return rows.length ? plainTable("Checked and left out", `${rows.length} finding(s) that are not defects of the site, each with the reason. Nothing to do.`, rows.map((r) => [`${r.bug} · ${r.title}`, `${r.status === "WONT_FIX" ? "Accepted, will not be fixed" : "Not a defect"}: ${r.status_reason ?? ""}`])) : "";
}
/** Where a finding belongs in a report: a bug page of its own, the short list of optional improvements, or nowhere (a guess or a single measurement nobody confirmed). */
export function placeOf(r: { status: string; first_party: boolean; severity: string; category: string; check_id: string; seenThisRun?: boolean }): "defect" | "to_check" | "optional" | "left_out" | "hidden" {
  if (isDismissed(r)) return "left_out";
  if (isCounted(r)) return "defect";
  if (isToCheck(r)) return "to_check";
  return r.first_party && r.severity === "INFO" && ["OPEN", "REOPENED", "INTERMITTENT"].includes(r.status) && !["content", "ai", "performance"].includes(r.category) ? "optional" : "hidden";
}
export function toCheckHtml(docs: Pick<BugDoc, "bugId" | "summary" | "actual">[]): string {
  return docs.length ? plainTable("Seen once: please check", "These happened in this run but did not happen again, or could not be tried again. They are not counted as defects. A server error that comes and goes is still worth a look.", docs.map((d) => [`${d.bugId} · ${d.summary}`, d.actual])) : "";
}
export function optionalHtml(docs: Pick<BugDoc, "bugId" | "summary" | "expected" | "actual">[]): string {
  const say = (d: { summary: string; expected: string; actual: string }) => /^SEO:.*title.*(short|long)/i.test(d.summary) ? `Shorten to about 60 characters; search results cut longer titles. Example: ${d.actual}` : (d.expected && d.expected !== NA ? d.expected.replace(/^The check passes; the scanner's remedy:\s*/, "") : d.actual);
  return docs.length ? plainTable("Optional improvements", "Nice to have. These are not defects and are not counted.", docs.map((d) => [d.summary.replace(/^(Security|SEO):\s*/, ""), say(d)])) : "";
}
/** Suggestions (content the site type usually has): one short table after the bug reports, never written up as bugs. */
export function suggestionsHtml(docs: BugDoc[]): string {
  if (!docs.length) return "";
  return `<section class="bugmod"><h1>Suggestions</h1><p>${docs.length} thing(s) sites of this kind usually have that were not found. These are judgments to review, not defects; they are not counted.</p></section>
<table class="f" style="font:10pt/1.45 'Segoe UI',Arial,sans-serif;width:100%;border-collapse:collapse"><tbody>${docs.map((b) => `<tr style="border-bottom:.3pt solid #e5e7eb"><th style="width:28mm;text-align:left;padding:1.5mm 3mm 1.5mm 0;font-family:Consolas,monospace;font-size:9pt">${esc(b.bugId)}</th><td style="padding:1.5mm 0">${esc(b.summary.replace(/^Suggestion \(not found on the site\):\s*/i, ""))}</td></tr>`).join("")}</tbody></table>`;
}
