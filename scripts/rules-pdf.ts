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

/**
 * An excerpt: a file and a range. A number is a line number (-1: the end of the file). A string is a text anchor, found
 * from the start (for `from`) or from `from` onwards (for `to`), so the excerpt follows the code when lines move: "+N"
 * means N lines after `from`; a leading "<" stops before the anchor. An anchor that is not found stops the build.
 */
type Excerpt = [file: string, from: number | string, to: number | string, note?: string];
interface Section { title: string; status?: string; rules: string[]; code: Excerpt[] }

const S: Section[] = [
  { title: "Rules shared by every testing type", rules: [
    "The 12 testing modules: what each covers and whether this version runs it fully, partly, not yet, or only with access.",
    "Every planned test of every selected module ends in exactly one state: PASSED, FAILED, SKIPPED, BLOCKED, TIMED OUT, INCONCLUSIVE or FLAKY. A test that did not pass or fail says why; nothing is dropped silently (results.json).",
    "Coverage = tests that reached a result ÷ tests planned; with nothing planned it is NOT APPLICABLE, never 100 %.",
    "Module verdict, in order: NOT SELECTED → REQUIRES ACCESS → NOT TESTED (nothing reached a result) → FAILED (a confirmed defect) → PARTIAL (some planned tests did not run) → WARNING (failed checks not confirmed as defects, inconclusive or flaky tests) → PASSED.",
    "Severity is decided by fixed rules per category, with a reason; third-party hosts are informational.",
    "Identity v2: one root cause is one defect; its structured identity (project, category, rule and the rule's own fields, never wording, counts, browser or run) is hashed with SHA-256. Defects found before v2 keep their BUG number.",
    "Lifecycle: NEEDS VERIFICATION → OPEN → RESOLVED / REOPENED; recurring but never reproduced = INTERMITTENT; resolved only when a later run checked the same place. Every change is recorded with its reason and run (defect history).",
    "Intrusive testing (load, active security, fault injection, destructive data checks) never starts without a current, scoped approval; secrets are redacted before anything is stored.",
    "One State & Navigation Coverage Graph per session, shared by the walk-through, the explorer and the AI agent: each UI state (a page, or the same page with a drawer, modal or tab open) is a node, each control an edge (UNVISITED, VISITED, FAILED, IGNORED). Routes drop ids, query values and tracking parameters; a link is keyed by its destination, a header or footer control once for the whole site. No engine repeats what another tested, the AI is told what is already done, audits run once per state, and the run reports its UI coverage.",
    "Workflow cache: a task the AI finished (log in, sign up, edit the profile, a tester's request) is kept as semantic steps (role and accessible name, with the field's label and the link's destination as fallbacks; values as {{templates}}, never secrets) and replayed by the next run without a model call. Every replayed step passes the same guardrails; a payment step stops when the page carries a LIVE key (rzp_live_, pk_live_); a replay passes only when it ends on the page the AI ended on. When it no longer fits, the AI does the task again and its path replaces the old one (self-healing). Checks are never replayed: they need a fresh judgement.",
    "Coverage counts only for selected modules; every run checks that all counts agree (consistency check)."],
    code: [["packages/core/src/modules.ts", 1, -1, "the module catalogue, selection and status"],
      ["packages/core/src/result-schema.ts", 1, -1, "the canonical test result and its states"],
      ["packages/core/src/coverage.ts", 1, -1, "coverage and module verdicts"],
      ["packages/data/src/results.ts", 1, -1, "execution accounting: every planned test, one state each"],
      ["packages/core/src/defect-identity.ts", 1, -1, "defect identity v2"],
      ["packages/core/src/triage.ts", "// ---------------- normalization", "const stripCaseId", "identity helpers, third parties, core paths"],
      ["packages/core/src/triage.ts", "// ---------------- one run: group by fingerprint", -1, "grouping and coverage (resolution)"],
      ["packages/core/src/lifecycle.ts", 1, -1, "lifecycle, intermittent rule and defect history"],
      ["packages/data/src/registry.ts", " * Coverage counts only for the modules the run selected", "<export async function reconcileRun", "coverage per selected module, module verdicts"],
      ["packages/data/src/registry.ts", "export async function reconcileRun", "return { rows: out, counts, modules };", "matching by identity (v2, then v1), history events"],
      ["packages/data/src/consistency.ts", 1, -1, "the consistency check"],
      ["packages/core/src/safety-policy.ts", 1, -1, "safe execution: approvals, scope and redaction"],
      ["packages/core/src/coverage-graph.ts", 1, -1, "the State & Navigation Coverage Graph"],
      ["packages/core/src/workflows.ts", 1, -1, "the workflow cache"],
      ["packages/runner/src/agent.ts", "// ---------------- the workflow cache: replay first, the AI heals", -1, "replay and self-healing"],
      ["packages/core/src/scan-profile.ts", 1, 30, "scan profiles"]] },
  { title: "Functional testing", status: "Runs", rules: [
    "Test cases from the site map: page opens, links work, social and contact links, cards open, forms refuse empty and invalid input, profile keeps saved values.",
    "After every action: no HTTP error, no uncaught script error, logout works.",
    "Site-type playbooks (shop, login and sign-up, university) add their own checks.",
    "Every finding is re-checked in a fresh browser: confirmed, suspected, not reproduced or unverified. A failure a re-check does not reproduce is FLAKY.",
    "The explorer acts on every control once, in order: the current state first, then the shallowest state with controls left; it ends by itself when none is left. At most 3 variants of one page pattern are explored (a ticked filter, a moved slide). A destination the walk-through or the AI already tested is not clicked again; a new state opened inside a page gets one axe-core pass.",
    "A case skipped because its page is unchanged and it passed before counts as carried over (covered); a case the run had no time for is SKIPPED with that reason.",
    "Assertions decide every case: a link or card passes only when its destination answers below 400, is not a 'not found' page (heading, title or a short page's text) and shows content.",
    "A form submitted empty (or with an invalid email) passes only when the site refuses it visibly (a field flagged, an error message, a disabled submit or a 4xx answer), nothing is saved and no success message appears; staying on the page with no feedback fails. A valid email must then be accepted by the same field.",
    "Quests: after discovery the AI plans up to 5 isolated objectives for THIS site (a check or a task, its start route, whether it needs sign-in, a 3–12 step budget, success criteria). Code drops quests from undiscovered routes and anything that pays, orders, deletes or cancels; a quest that needs sign-in on a signed-out run is BLOCKED.",
    "Every quest runs in the same fixed loop for every site: RESET (its start route), PERCEIVE (numbered elements, a Set-of-Mark screenshot), DECIDE (the AI picks one action), ACT (code runs it under the guardrails), VERIFY (server and script errors are logged as bugs at once, without asking the AI). When the page is unchanged for two steps the AI is told, and repeating the same action is refused. The page a quest reaches gets an axe-core pass if nothing audited it yet. A quest verdict is an AI judgment: reported for review, never a confirmed defect on its own.",
    "Severity: uncaught page error HIGH; test cases and journey graded by what broke."],
    code: [["packages/runner/src/explore/survey.ts", 283, 357, "test case types and generation"],
      ["packages/runner/src/explore/assertions.ts", 1, -1, "the assertion engine"],
      ["packages/runner/src/agent.ts", " * A test quest: one isolated objective", "<export async function summarize", "the quest planner"],
      ["packages/runner/src/live-run.ts", "       * One quest in the fixed loop: RESET", "<      if (inp.plan.expected && looksLikeSteps", "running a quest"],
      ["packages/runner/src/explore/survey.ts", "const record = async (c: TestCase", '<} else if (c.type === "profile_shows_account") {', "how each case is executed and judged"],
      ["packages/runner/src/explore/crawl.ts", 486, 506, "checks after every action"],
      ["packages/runner/src/explore/crawl.ts", 712, 748, "verification in a fresh browser"],
      ["packages/runner/src/explore/crawl.ts", "const pick = (): { node: StateNode; rec: ElementRecord } | undefined => {", "+8", "the next control to act on (and when to stop)"],
      ["playbooks/ecommerce.yaml", 1, 45], ["playbooks/auth.yaml", 1, 53],
      ["packages/core/src/triage.ts", 'if (d.kind === "console_error") {', "<// ---------------- one run: group by fingerprint", "severity of console, page, journey, sign-up and test-case findings"]] },
  { title: "UI/UX testing", status: "Partly", rules: [
    "Measured on each reviewed page: animations and reduced motion, layout shift, time to main content, form labels, image alt text, named buttons, page language.",
    "On a 390 px phone: no sideways scrolling (the overflowing elements are named); tap targets follow WCAG 2.2 SC 2.5.8 (24×24 px, with the spacing and inline-link exceptions); 44×44 px is a recommendation only.",
    "Fixed or sticky bars may cover at most 30 % of a 390 × 844 phone screen (sticky ones only while stuck at an edge).",
    "The keyboard, focus and reflow checks of the same review count under Accessibility.",
    "The AI's improvement ideas are suggestions, never counted as defects; each check is one test result, and a failed UI check is a review finding (WARNING), not a confirmed defect."],
    code: [["packages/runner/src/uireview.ts", "async function measure(", "<export async function aiSuggestions", "the review and its checks"]] },
  { title: "Latency testing", status: "Partly", rules: [
    "Every opened page is timed from the browser's own APIs (Navigation Timing, Paint, LCP, layout shifts), in the main window and in each walk-through tab.",
    "Thresholds (web.dev, configurable): TTFB 0.8 / 1.8 s, FCP 1.8 / 3 s, LCP 2.5 / 4 s, CLS 0.1 / 0.25; good, needs improvement, poor.",
    "Ready = the load event fired and the site's own data requests (fetch/XHR) were quiet for 0.5 s; other sites' requests, websockets and beacons never count. Not ready within 10 s (QA_SLOW_PAGE_MS) is a slow page.",
    "Headless Chromium paints only when asked for a frame: an unwatched tab gets a tiny screencast while it is measured; when paint times cannot be trusted, FCP and LCP are INCONCLUSIVE, never a wrong number.",
    "API: p50 / p95 / p99 per endpoint, judged against the p95 budget (QA_API_P95_MS, default 2 s).",
    "Measurements vary between loads: a poor value is reported (advisory), never a confirmed defect."],
    code: [["packages/core/src/latency-rules.ts", 1, -1, "thresholds and ratings"], ["packages/runner/src/latency.ts", 1, -1, "the latency engine"],
      ["packages/runner/src/live-run.ts", "const timings: PageTiming[] = [];", "<    /** An error message the user can see", "the main window: readiness and the slow-page rule"],
      ["packages/data/src/results.ts", "// The latency engine: each measured page", '<    if (!lh.length && !timings.size)', "one test per page and metric"]] },
  { title: "Performance testing", status: "Partly", rules: [
    "Lighthouse (desktop) on the scan profile's key pages, 3 runs per page, the median run reported.",
    "Poor: LCP over 4 s, CLS over 0.25, TBT over 600 ms, a category score under 50.",
    "A measurement, never counted as a confirmed defect (LOW, suspected); a page Lighthouse could not audit is INCONCLUSIVE."],
    code: [["packages/runner/src/explore/perf.ts", 1, 99], ["packages/core/src/triage.ts", 'if (playbook === "perf") return out(', 'if (playbook === "perf") return out(', "severity"]] },
  { title: "Load & stress testing", status: "Behind an approval", rules: [
    "Never runs without the owner's approval record: approver, exact target origin, maximum users, requests per second and duration, an error-rate stop threshold (optional p95 stop) and an expiry. Without it, or beyond it, the test is BLOCKED with the reason and nothing is sent.",
    "GET requests only, to the approved pages, in a load (constant), stress (ramp), spike (10 % then all) or soak shape, paced so all users together stay under the approved rate.",
    "Checked every second: when the error rate (5xx, timeouts, refusals) over the last 20+ requests reaches the threshold, or p95 passes the limit, it stops at once and reports the users at that moment.",
    "Results: requests, rate, errors, p50 / p95 / p99, and what ended it; capacity is never inferred from functional browsing."],
    code: [["packages/core/src/safety-policy.ts", "// ---------------- load and stress", "<// ---------------- security scope", "the approval gate"], ["packages/runner/src/load.ts", 1, -1, "the load generator"]] },
  { title: "API & backend testing", status: "Partly", rules: [
    "One HTTP rule for the main window, the walk-through tabs and the result accounting: 5xx on anything; 4xx on a page or data call (not 401 on a data call); a request with no answer unless cancelled.",
    "Each first-party endpoint (method and path template) the browser called is one test; third-party endpoints are not the site's API tests.",
    "Contract: with the site's OpenAPI description (given in the plan, or found at /openapi.json, /swagger.json, /v3/api-docs and similar), every call is checked for a documented status, media type and response schema (ajv). A check that cannot be judged is NOT EVALUATED, never passed.",
    "Secured GET endpoints the site called are called once more without credentials: anything but 401/403 with data is a HIGH defect. Unsafe methods are never sent by the check (BLOCKED until an authorized test environment).",
    "5xx on a page or core call (sign-in, cart, checkout, order, account) is CRITICAL, on another call HIGH.",
    "Resolved only when the same request answers fine in a later run."],
    code: [["packages/core/src/http-rule.ts", 1, -1, "the HTTP rule"], ["packages/runner/src/api/contract.ts", 1, -1, "API contract testing"], ["packages/runner/src/lane-http.ts", "export function recordLaneHttp", -1, "recording a walk-through tab's traffic"],
      ["packages/core/src/triage.ts", "// Network: the request's method and path template identify it", '<if (d.kind === "console_error") {', "severity of HTTP and network findings"]] },
  { title: "Security testing", status: "Partly (passive; active with authorization)", rules: [
    "Headers: CSP (Medium), clickjacking protection (Medium), nosniff (Low), HSTS (Low), Referrer-Policy (Info), server version disclosed (Low); cookie flags HttpOnly, Secure, SameSite (Medium).",
    "Traffic, the site's own responses only: error details exposed (CWE-209), failures as HTTP 200, wildcard CORS on account APIs, mixed content, secrets in URLs, login over HTTP, token in localStorage.",
    "Files that must never be public, one GET each and matched by their own content (a home page answering every path is not a finding; the content is never stored): /.git (High), /.env (High), /server-status (Medium), /.DS_Store (Low); no /.well-known/security.txt (RFC 9116) is Info.",
    "OWASP ZAP baseline (passive). No attacks. A ZAP scan that could not run is INCONCLUSIVE, with the reason.",
    "Login gate: pages must not open signed out. API endpoints documented as secured must answer 401/403 without credentials (API contract).",
    "Active input testing only with a written, unexpired authorization for the host: a harmless marker in the site's own query parameters (GET only, at most 20); a marker reflected unescaped is a likely XSS (High, CWE-79).",
    "Findings join the registry: headers, exposed files and authorized probes are confirmed; traffic and ZAP signals need a second sighting."],
    code: [["packages/runner/src/websec.ts", 16, -1, "headers, files, traffic, ZAP"], ["packages/runner/src/input-security.ts", 1, -1, "authorized input probes"],
      ["packages/data/src/registry.ts", "/** The run's raw defects, triaged and grouped", "<export function candidatesOf", "security findings into the registry"],
      ["packages/core/src/triage.ts", 'if (playbook === "security" && /^(header', "+5", "severity"], ["packages/runner/src/explore/journey.ts", 757, 782, "the login gate"],
      ["packages/core/src/safety-policy.ts", "// ---------------- security scope", "<// ---------------- fault injection", "scope of security testing"]] },
  { title: "Visual & responsive testing", status: "Partly", rules: [
    "Layout in every grid cell: sideways overflow, clipped text, overlapping controls (over 30 % overlap), broken images; each page of the journey on a phone and a desktop.",
    "Baselines: each grid capture (route × browser × size) is compared with the site's approved one; at most 0.2 % of pixels may differ (QA_VISUAL_MAX_DIFF). Captures are stabilised first: animations frozen, clock fixed, dynamic areas masked.",
    "A first capture has no baseline (INCONCLUSIVE) until a person approves the run's captures; a change is drawn as a diff image and is for review (intended or a regression), never a confirmed defect.",
    "Plus the UI review (UI/UX testing)."],
    code: [["packages/runner/src/visual-baseline.ts", 1, -1, "baselines and approval"], ["packages/runner/src/runners/visual.ts", 34, 75, "layout checks"], ["packages/runner/src/runners/visual.ts", "export function diffPng", "+15", "the pixel comparison"]] },
  { title: "Accessibility testing", status: "Runs", rules: [
    "axe-core with WCAG 2.0 / 2.1 A and AA rules on every inspected page (WCAG 2.2 AA rules with QA_AXE_WCAG22=1); each page is one test.",
    "Operated checks on the reviewed pages: Tab reaches the controls and focus never gets stuck (WCAG 2.1.1, 2.1.2, A), a focused control looks different from an unfocused one (2.4.7, AA, read with transitions off), and the page reflows at 320 px without sideways scrolling (1.4.10, AA).",
    "One defect per rule for the whole site, listing every page; axe: LOW, critical impact MEDIUM, minor INFO; a keyboard trap or unreachable controls MEDIUM, missing focus style and reflow LOW.",
    "A rule run on a file such as llms.txt is a false positive; a reused page's old result never counts as a fresh check; a page axe-core could not check is INCONCLUSIVE.",
    "Automated checks are a first pass, not a conformance claim."],
    code: [["packages/runner/src/explore/a11y.ts", 1, 38], ["packages/runner/src/a11y-keyboard.ts", 1, -1, "keyboard, focus, reflow"], ["packages/core/src/triage.ts", 'if (playbook === "a11y") {', "+7", "severity"],
      ["packages/core/src/triage.ts", 'if (playbook === "a11y_operated") {', "+8", "severity of the operated checks"], ["packages/core/src/triage.ts", "export const FILE_EXT", "export const FILE_EXT", "files that are not pages"]] },
  { title: "Reliability & resilience", status: "Partly (browser-side)", rules: [
    "Faults are simulated inside the browser on the start page (and one more visited page): the site's API answering 503, the API never answering, every third party (CDN, analytics, chat, fonts) down. Nothing reaches the servers.",
    "The page must still show content and throw no uncaught error; whether it tells the user what failed is a recommendation.",
    "Server-side faults (a database or queue down) need the owner's staging tools: an approval, an isolated test or staging environment, at most 60 s per fault and a rollback.",
    "Across runs: findings are re-checked; a failure that recurs but never reproduces is INTERMITTENT."],
    code: [["packages/runner/src/resilience.ts", 1, -1, "browser-side fault scenarios"], ["packages/core/src/lifecycle.ts", "export function isIntermittent", "+5", "the intermittent rule"],
      ["packages/core/src/safety-policy.ts", "// ---------------- fault injection", "<// ---------------- data checks", "the fault-injection gate"]] },
  { title: "Infrastructure testing", status: "With the owner's telemetry", rules: [
    "Reads the owner's Prometheus (QA_PROMETHEUS_URL) for the minutes the run tested the site: targets up, CPU, memory and the share of 5xx answers; the queries can be replaced.",
    "A target down (HIGH), more than 5 % 5xx (HIGH) or CPU above 0.9 CPU-seconds per second (MEDIUM) is reported with the run; memory is reported without a verdict.",
    "Shown as a correlation with the run's timeline, never claimed as a cause. Without telemetry the module REQUIRES ACCESS."],
    code: [["packages/runner/src/telemetry.ts", 1, -1, "the telemetry reader"]] },
  { title: "SEO & quality testing", status: "Runs", rules: [
    "27 rules after Lighthouse's SEO audits, Google Search Central, RFC 9309 and the Open Graph protocol, each with its severity and reason.",
    "robots.txt: 404 is fine, 5xx stops crawling, Disallow: / blocks the site; pages blocked by robots.txt; noindex in meta and X-Robots-Tag (intended on private pages).",
    "Title and description (missing, duplicate), canonical (relative, conflicting, another site, all pointing home), viewport, hreflang, JSON-LD, crawlable links, sitemap.",
    "Redirects followed by hand (up to 10): more than one hop is a chain (LOW), returning to a visited address a loop (MEDIUM). Pages with the same visible text are duplicate content (LOW).",
    "Pages built by JavaScript are rendered as Google does; optional items (canonical, sitemap, h1, title length, Open Graph) are suggestions: the test passes with the suggestion noted. A rule added later is never counted as passed by an older run."],
    code: [["packages/core/src/seo-rules.ts", 1, -1], ["packages/runner/src/seo.ts", 1, -1]] },
  { title: "Cross-browser testing", status: "Runs", rules: [
    "Within the page limit in Settings: the start page, then the core journey pages (sign-in, cart, checkout, account), then one page per URL template, then the rest; pages beyond the limit are listed as not checked.",
    "Chromium, Firefox and WebKit at the sizes chosen; each cell in its own container when Docker is available, else a separate local process (the report says which). A cell that could not run is BLOCKED (a runner failure, not a website defect).",
    "Problems seen in only some browsers are reported per browser; browsers are environments of one defect. Clipping of visually hidden screen-reader text is a false positive."],
    code: [["packages/runner/src/grid-run.ts", 1, -1], ["packages/core/src/triage.ts", '// Cross-browser grid: "[chromium', "+13", "severity and identity"]] },
  { title: "Database & data integrity", status: "With a test database", rules: [
    "With a read-only connection to a test or replica database (QA_DATA_DATABASE_URL), every query runs in a READ ONLY transaction with a 10 s statement timeout.",
    "Checks: tables without a primary key (MEDIUM), constraints added NOT VALID and never validated (MEDIUM), foreign keys without an index (LOW), <table>_id columns without a foreign key (LOW), duplicate emails or usernames without a unique constraint (HIGH), sequences past 80 % of their maximum (HIGH).",
    "Writes (CRUD, transactions, constraint violations) need an isolated test database and an approval; destructive checks are forbidden in production. Without a connection the module REQUIRES ACCESS.",
    "From the browser: a profile must keep saved values after a reload; an order placed although payment did not complete is CRITICAL."],
    code: [["packages/runner/src/db/postgres.ts", 1, -1, "read-only integrity checks"], ["packages/core/src/safety-policy.ts", "// ---------------- data checks", "<// ---------------- redaction", "the data-check gate"],
      ["packages/runner/src/explore/journey.ts", 660, 670, "unpaid order"], ["packages/core/src/triage.ts", 'if (playbook === "site" && check === "unpaid_order_placed")', 'if (playbook === "site" && check === "unpaid_order_placed")', "severity"]] },
];

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const read = (f: string) => fs.readFileSync(path.resolve(f), "utf8").split(/\r?\n/);
// The commit the excerpts come from, and whether the source files differ from it (then the label says so).
const commit = (() => { try {
  const head = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  const dirty = execSync("git status --porcelain -- packages playbooks", { encoding: "utf8" }).trim();
  return dirty ? `${head} + uncommitted changes` : head;
} catch { return "working tree"; } })();

/** Line numbers (1-based, inclusive) of an excerpt; throws when an anchor is not in the file. */
function resolve(file: string, lines: string[], fromA: number | string, toA: number | string): [number, number] {
  const find = (anchor: string, start: number) => { const i = lines.findIndex((l, k) => k >= start && l.includes(anchor)); if (i < 0) throw new Error(`${file}: anchor not found: ${anchor}`); return i + 1; };
  const from = typeof fromA === "number" ? fromA : find(fromA, 0);
  let to = typeof toA === "number" ? (toA < 0 ? lines.length : toA) : /^\+\d+$/.test(toA) ? from + Number(toA.slice(1)) : toA.startsWith("<") ? find(toA.slice(1), from) - 1 : find(toA, from - 1);
  to = Math.min(to, lines.length);
  while (to > from && /^\s*(\/\*\*)?\s*$/.test(lines[to - 1])) to--; // no trailing blank lines or an opening doc comment
  return [from, to];
}
const block = ([file, fromA, toA, note]: Excerpt) => {
  const lines = read(file), [from, end] = resolve(file, lines, fromA, toA);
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
