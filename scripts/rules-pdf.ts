/**
 * Builds docs/QA_TESTING_RULES.pdf: every testing type's rules, with the code excerpts read from the source files
 * (exact file names and line numbers), so the document always matches the code it was built from.
 *
 *   npx tsx scripts/rules-pdf.ts
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { chromium } from "playwright";

type Excerpt = [file: string, from: number, to: number, note?: string];
interface Section { title: string; status?: string; rules: string[]; code: Excerpt[] }

const S: Section[] = [
  { title: "Rules shared by every testing type", rules: [
    "The 12 testing modules: what each covers and whether this version runs it fully, partly, not yet, or only with access.",
    "A selection switches checks on; a module that did not run is never PASSED (NOT TESTED / NOT SELECTED / REQUIRES ACCESS).",
    "Severity is decided by fixed rules per category, with a reason; third-party hosts are informational.",
    "One root cause is one defect (fingerprints); a defect is resolved only when a later run checked the same place.",
    "Lifecycle: NEEDS VERIFICATION → OPEN → RESOLVED / REOPENED; recurring but never reproduced = INTERMITTENT.",
    "Coverage counts only for selected modules; every run checks that all counts agree (consistency check)."],
    code: [["packages/core/src/modules.ts", 1, 88, "the module catalogue, selection and status"],
      ["packages/core/src/triage.ts", 46, 76, "identity helpers, third parties, core paths"],
      ["packages/core/src/triage.ts", 238, 343, "grouping, lifecycle and coverage (resolution)"],
      ["packages/data/src/registry.ts", 113, 160, "coverage per selected module, module results"],
      ["packages/core/src/scan-profile.ts", 1, 30, "scan profiles"]] },
  { title: "Functional testing", status: "Runs", rules: [
    "Test cases from the site map: page opens, links work, social and contact links, cards open, forms refuse empty and invalid input, profile keeps saved values.",
    "After every action: no HTTP error, no uncaught script error, logout works.",
    "Site-type playbooks (shop, login and sign-up, university) add their own checks.",
    "Every finding is re-checked in a fresh browser: confirmed, suspected, not reproduced or unverified.",
    "Severity: uncaught page error HIGH; test cases and journey graded by what broke."],
    code: [["packages/runner/src/explore/survey.ts", 283, 357, "test case types and generation"],
      ["packages/runner/src/explore/survey.ts", 600, 700, "how each case is executed and judged"],
      ["packages/runner/src/explore/crawl.ts", 486, 506, "checks after every action"],
      ["packages/runner/src/explore/crawl.ts", 712, 748, "verification in a fresh browser"],
      ["playbooks/ecommerce.yaml", 1, 45], ["playbooks/auth.yaml", 1, 53],
      ["packages/core/src/triage.ts", 158, 234, "severity of console, page, journey, sign-up and test-case findings"]] },
  { title: "UI/UX testing", status: "Partly", rules: [
    "Measured on each reviewed page: animations and reduced motion, layout shift, time to main content, form labels, image alt text, named buttons, page language.",
    "On a 390 px phone: no sideways scrolling; tap targets at least 44×44 px.",
    "The AI's improvement ideas are suggestions, never counted as defects."],
    code: [["packages/runner/src/uireview.ts", 20, 124]] },
  { title: "Latency testing", status: "Partly", rules: [
    "A page is slow when its network requests have not settled within 10 s (QA_SLOW_PAGE_MS).",
    "API response times: median and 95th percentile of the calls the browser made.",
    "Lab timings (FCP, LCP, TBT): see Performance testing."],
    code: [["packages/runner/src/live-run.ts", 104, 104, "the slow-page limit"], ["packages/runner/src/live-run.ts", 274, 300, "opening a page and judging its timing"],
      ["packages/reports/src/customer-data.ts", 17, 17], ["packages/reports/src/customer-data.ts", 62, 70, "API response times in the report"]] },
  { title: "Performance testing", status: "Partly", rules: [
    "Lighthouse (desktop) on the scan profile's key pages, 3 runs per page, the median run reported.",
    "Poor: LCP over 4 s, CLS over 0.25, TBT over 600 ms, a category score under 50.",
    "A measurement, never counted as a confirmed defect (LOW, suspected)."],
    code: [["packages/runner/src/explore/perf.ts", 1, 99], ["packages/core/src/triage.ts", 193, 193, "severity"]] },
  { title: "Load & stress testing", status: "Not available yet", rules: [
    "Needs the owner's written authorization, agreed traffic limits and a staging environment (planned with k6).",
    "Always reported as NOT TESTED; never inferred from functional browsing."],
    code: [["packages/core/src/modules.ts", 19, 20], ["packages/reports/src/customer-report.ts", 110, 111]] },
  { title: "API & backend testing", status: "Partly", rules: [
    "One HTTP rule for the main window and the walk-through tabs: 5xx on anything; 4xx on a page or data call (not 401 on a data call); a request with no answer unless cancelled.",
    "5xx on a page or core call (sign-in, cart, checkout, order, account) is CRITICAL, on another call HIGH.",
    "Resolved only when the same request answers fine in a later run."],
    code: [["packages/runner/src/lane-http.ts", 1, 72], ["packages/core/src/triage.ts", 138, 157, "severity of HTTP and network findings"]] },
  { title: "Security testing", status: "Partly (passive only)", rules: [
    "Headers: CSP (Medium), clickjacking protection (Medium), nosniff (Low), HSTS (Low), Referrer-Policy (Info), server version disclosed (Low).",
    "Traffic, the site's own responses only: error details exposed, failures as HTTP 200, wildcard CORS, mixed content, secrets in URLs, login over HTTP, token in localStorage.",
    "OWASP ZAP baseline (passive). No attacks.",
    "Findings join the registry: missing headers are confirmed; traffic and ZAP signals need a second sighting.",
    "Login gate: pages must not open signed out."],
    code: [["packages/runner/src/websec.ts", 16, 132], ["packages/data/src/registry.ts", 70, 92, "security findings into the registry"],
      ["packages/core/src/triage.ts", 172, 177, "severity"], ["packages/runner/src/explore/journey.ts", 757, 782, "the login gate"]] },
  { title: "Visual & responsive testing", status: "Partly", rules: [
    "Layout: sideways overflow, clipped text, overlapping controls (over 30% overlap), broken images.",
    "Each page of the journey is checked on a phone and a desktop.",
    "Plus the UI review (UI/UX testing)."],
    code: [["packages/runner/src/runners/visual.ts", 34, 75], ["packages/runner/src/runners/visual.ts", 184, 200]] },
  { title: "Accessibility testing", status: "Runs", rules: [
    "axe-core with WCAG 2.0 / 2.1 A and AA rules on every inspected page.",
    "One defect per rule for the whole site, listing every page; LOW, critical impact MEDIUM, minor INFO.",
    "A rule run on a file such as llms.txt is a false positive; a reused page's old result never counts as a fresh check."],
    code: [["packages/runner/src/explore/a11y.ts", 1, 37], ["packages/core/src/triage.ts", 185, 192, "severity"], ["packages/core/src/triage.ts", 25, 25, "files that are not pages"]] },
  { title: "Reliability & resilience", status: "Not available yet", rules: [
    "Needs controlled fault injection in a test environment.",
    "Today: findings are re-checked; a failure that recurs but never reproduces is INTERMITTENT; a run recovers when its browser window closes."],
    code: [["packages/core/src/modules.ts", 29, 30], ["packages/core/src/triage.ts", 262, 322, "intermittent and lifecycle"], ["packages/reports/src/customer-report.ts", 135, 137]] },
  { title: "Infrastructure testing", status: "Requires access", rules: [
    "CPU, memory, database, cache and load balancing need the owner's telemetry (Prometheus, cloud metrics, OpenTelemetry)."],
    code: [["packages/core/src/modules.ts", 31, 32], ["packages/reports/src/customer-report.ts", 119, 121]] },
  { title: "SEO & quality testing", status: "Runs", rules: [
    "23 rules after Lighthouse's SEO audits, Google Search Central and RFC 9309, each with its severity and reason.",
    "robots.txt: 404 is fine, 5xx stops crawling, Disallow: / blocks the site; pages blocked by robots.txt; noindex in meta and X-Robots-Tag (intended on private pages).",
    "Title and description (missing, duplicate), canonical (relative, conflicting, another site, all pointing home), viewport, hreflang, JSON-LD, crawlable links, sitemap.",
    "Pages built by JavaScript are rendered as Google does; optional items (canonical, sitemap, h1) are suggestions."],
    code: [["packages/core/src/seo-rules.ts", 1, 41], ["packages/runner/src/seo.ts", 1, 191]] },
  { title: "Cross-browser testing", status: "Runs", rules: [
    "The visited pages in Chromium, Firefox and WebKit at the sizes chosen in Settings, each in its own sandbox.",
    "Problems seen in only some browsers are reported per browser; browsers are environments of one defect.",
    "Clipping of visually hidden screen-reader text is a false positive."],
    code: [["packages/runner/src/grid-run.ts", 1, 123], ["packages/core/src/triage.ts", 84, 97, "severity and identity"]] },
  { title: "Database & data integrity", status: "Requires access", rules: [
    "CRUD, transactions, constraints and backups need database access or an API with an OpenAPI description.",
    "Today: a profile must keep saved values after a reload; an order placed although payment did not complete is CRITICAL."],
    code: [["packages/core/src/modules.ts", 37, 38], ["packages/runner/src/explore/survey.ts", 669, 690, "the profile-saves check"],
      ["packages/runner/src/explore/journey.ts", 476, 495, "reading the site's own order data"], ["packages/runner/src/explore/journey.ts", 660, 670, "unpaid order"],
      ["packages/core/src/triage.ts", 201, 201, "severity"]] },
];

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const read = (f: string) => fs.readFileSync(path.resolve(f), "utf8").split(/\r?\n/);
const commit = (() => { try { return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim(); } catch { return "working tree"; } })();

const block = ([file, from, to, note]: Excerpt) => {
  const lines = read(file), end = Math.min(to, lines.length);
  const rows = lines.slice(from - 1, end).map((l, i) => `<tr><td class="n">${from + i}</td><td class="c">${esc(l) || " "}</td></tr>`).join("");
  return `<figure class="code"><figcaption><b>${esc(file)}</b><span>lines ${from}${end > from ? `–${end}` : ""}${note ? ` · ${esc(note)}` : ""}</span></figcaption><table>${rows}</table></figure>`;
};
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>QA testing rules</title><style>
@page { size: A4; margin: 14mm 11mm 16mm; }
* { box-sizing: border-box; } body { font: 10px/1.5 "Segoe UI", system-ui, sans-serif; color: #2f3d33; margin: 0; }
h1, h2 { color: #13231c; margin: 0; font-family: "Arial Narrow", Arial, sans-serif; font-weight: 900; text-transform: uppercase; }
.cover { min-height: 255mm; padding-top: 40mm; page-break-after: always; }
.cover .eyebrow { font: 600 9.5px ui-monospace, Consolas, monospace; letter-spacing: .16em; text-transform: uppercase; color: #4f6713; }
.cover h1 { font-size: 40px; line-height: 1; margin: 4mm 0 6mm; } .cover p { font-size: 12px; max-width: 150mm; }
.toc { margin-top: 10mm; border-top: 2px solid #13231c; } .toc div { display: flex; justify-content: space-between; padding: 1.6mm 0; border-bottom: 1px solid #dfe5d6; font-size: 11px; }
.toc span { font: 9px ui-monospace, Consolas, monospace; color: #5a6759; }
.sec { page-break-before: always; } .sec h2 { font-size: 22px; border-bottom: 2px solid #13231c; padding-bottom: 2mm; display: flex; justify-content: space-between; align-items: baseline; }
.sec h2 span { font: 600 9px ui-monospace, Consolas, monospace; letter-spacing: .1em; padding: .6mm 2mm; border-radius: 3px; background: #e8f3c4; color: #3e5110; }
ul.rules { margin: 3mm 0 4mm; padding-left: 5mm; } ul.rules li { margin: .8mm 0; font-size: 10.5px; }
figure.code { margin: 0 0 4mm; border: 1px solid #dfe5d6; border-radius: 6px; overflow: hidden; }
figcaption { display: flex; justify-content: space-between; gap: 4mm; background: #13231c; color: #eef3ea; padding: 1.6mm 3mm; font: 8.5px ui-monospace, Consolas, monospace; }
figcaption span { color: #d3f15d; text-align: right; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; font: 7.4px/1.45 ui-monospace, Consolas, "Courier New", monospace; }
td.n { width: 9mm; text-align: right; color: #8a9488; padding: 0 2mm 0 1mm; background: #f6f8f2; vertical-align: top; user-select: none; }
td.c { white-space: pre-wrap; word-break: break-all; padding: 0 2mm; color: #13231c; }
tr:nth-child(even) td.c { background: #fbfcf8; }
</style><body>
<section class="cover"><div class="eyebrow">// QA Orchestrator · rules reference</div><h1>QA testing rules</h1>
<p>Every rule the orchestrator follows for each kind of testing: a short summary, then the code that implements it, read from the source files with their exact line numbers. Built from commit <b>${esc(commit)}</b> on ${new Date().toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.</p>
<div class="toc">${S.map((s, i) => `<div><b>${i + 1}. ${esc(s.title)}</b><span>${esc(s.status ?? "all modules")} · ${s.code.length} excerpt(s)</span></div>`).join("")}</div></section>
${S.map((s, i) => `<section class="sec"><h2>${i + 1}. ${esc(s.title)}${s.status ? `<span>${esc(s.status)}</span>` : ""}</h2>
<ul class="rules">${s.rules.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>${s.code.map(block).join("")}</section>`).join("")}
</body></html>`;

if (process.env.RULES_HTML) fs.writeFileSync(process.env.RULES_HTML, html); // for a visual check of the layout
const out = path.resolve("docs/QA_TESTING_RULES.pdf");
const b = await chromium.launch();
const p = await b.newPage();
await p.setContent(html, { waitUntil: "load" });
await p.pdf({ path: out, format: "A4", printBackground: true, displayHeaderFooter: true, headerTemplate: "<span></span>",
  footerTemplate: `<div style="font:8px Segoe UI,sans-serif;color:#6b778c;width:100%;padding:0 11mm;display:flex;justify-content:space-between"><span>QA Orchestrator · testing rules · ${commit}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
  margin: { top: "14mm", bottom: "16mm", left: "11mm", right: "11mm" } });
await b.close();
console.log(out, Math.round(fs.statSync(out).size / 1024), "KB");
