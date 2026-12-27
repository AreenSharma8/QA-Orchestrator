import type { Category } from "./triage.ts";
import { SCAN_PROFILES, type ScanProfileName } from "./scan-profile.ts";
import type { ModuleReadiness } from "./session.ts";

/**
 * Testing modules: the kinds of testing a user picks for a run. Each module says what it covers, whether this version
 * can run it from a public URL, and which checks it switches on. A module that was not selected, or that needs access
 * this version does not have, is reported as NOT SELECTED / NOT TESTED / REQUIRES ACCESS, never as passed.
 * The selection is part of the plan, so runs with the same modules and scan profile are comparable.
 */
export type ModuleId = "functional" | "performance" | "load" | "api" | "security" | "visual" | "accessibility" | "reliability" | "infrastructure" | "seo" | "crossBrowser" | "data";
/** available: runs fully; partial: runs a documented subset; requires_access / not_available: never executed here. */
export type Support = "available" | "partial" | "requires_access" | "not_available";
export interface TestingModule { id: ModuleId; label: string; covers: string; support: Support; runs: string; needs?: string; tools: string[] }

export const MODULES: TestingModule[] = [
  { id: "functional", label: "Functional testing", covers: "Navigation, links, forms, buttons, sign-up and login, cart, checkout, user journeys", support: "available",
    runs: "every page opened and its test cases (pages open, links work, forms validate, profile saves), every control acted on once, the site's journey; the values a user should be refused tried in each field (empty, over-length, bad e-mail, negative, special and unicode characters) in the browser and on the server, with duplicate-submit and error-message checks; off-site links; upload fields (and, with the owner's approval, an upload round trip — integrity, wrong type, size); back/forward history and a second language and time zone; with two accounts, multi-user conflicts (lost update, concurrent save); e-mail flows (sign-up, reset) when a test inbox is given; and requirements traceability when requirements are given", tools: ["Playwright", "@faker-js/faker"] },
  { id: "performance", label: "Performance testing", covers: "Page latency (TTFB, FCP, LCP, CLS, readiness), TBT, Speed Index, Lighthouse scores", support: "partial",
    runs: "the latency engine times every inspected page from the browser's own timing (TTFB, FCP, LCP, CLS, ready = load and the site's own requests quiet) against web.dev thresholds, Lighthouse (desktop) audits the scan profile's number of pages a run (changed pages first, then the longest unchecked, so every page is covered over a few runs), and INP is measured from the run's own clicks", tools: ["Browser timing APIs", "Lighthouse"] },
  { id: "load", label: "Load & stress testing", covers: "Load, stress, spike, soak, capacity", support: "partial",
    runs: "only with the owner's approval record (approver, exact target, users, requests per second, duration, error-rate stop, expiry): GET requests to the approved pages in a load, stress, spike or soak shape, stopped at once by the error-rate or p95 threshold; without an approval it is BLOCKED and nothing is sent", needs: "the owner's written approval with agreed limits", tools: ["Built-in load generator"] },
  { id: "api", label: "API & backend testing", covers: "Status codes, failed and slow API calls, response times, the documented contract, cross-account reads", support: "available",
    runs: "every API call the browser makes, checked for 4xx/5xx and dropped requests, with p50/p95/p99 response times per endpoint; when the site's OpenAPI description is given or published, each call is checked against it (status, media type, response schema) and secured GET endpoints are called again without credentials; without a description, each endpoint's answers are learnt and checked (one type per field, unchanged since the last run, JSON media type, slow outliers); with a second test account, each API URL account A used is requested again as account B and signed out, to catch one account reading another's data (broken object-level authorization, IDOR); with the site's GitHub repository, the routes its code defines are requested with plain GETs and a pull request's changed files are mapped to the endpoints they affect; it still sends no unsafe payloads", tools: ["Playwright network capture", "OpenAPI + ajv", "GitHub"] },
  { id: "security", label: "Security testing", covers: "Headers, cookies, OWASP passive scan, access control, active input and form probes", support: "partial",
    runs: "always: headers and cookie flags, OWASP ZAP baseline, the login gate, access control (account pages open to a signed-out visitor or to another account, admin pages open to a regular account, a session still working after log-out), and with the site's GitHub repository its dependencies against the OSV vulnerability database and committed keys; with the owner's written authorization for the site, active checks too: a harmless marker and one quote in link parameters and in submitted forms, to find reflected and stored cross-site scripting, database errors (SQL injection) and open redirects, and the server's handling of invalid form input — no destructive payloads", tools: ["OWASP ZAP", "Playwright", "OSV"] },
  { id: "visual", label: "Visual & responsive testing", covers: "Layouts on phone and desktop, overlapping and cut-off elements", support: "available",
    runs: "layout checks on a phone and a desktop for each page of the journey, a UI review of key pages, and the cross-browser captures compared with the look a person approved (visual baselines, approved in the app)", tools: ["Playwright", "pixel diff"] },
  { id: "accessibility", label: "Accessibility testing", covers: "WCAG 2.0/2.1 A and AA: alt text, labels, names, contrast, ARIA", support: "available",
    runs: "axe-core on every inspected page, one defect per rule with all its pages", tools: ["axe-core"] },
  { id: "reliability", label: "Reliability & resilience", covers: "Timeouts, recovery, retries, dependency failures", support: "partial",
    runs: "browser-side fault simulation on the start page (the site's API answering 503, the API never answering, every third party down): the page must still show content without uncaught errors, and should say what failed; nothing reaches the server. Service-level faults need the owner's staging tools", needs: "controlled fault injection in a test environment for server-side faults", tools: ["Playwright request interception"] },
  { id: "infrastructure", label: "Infrastructure testing", covers: "CPU, memory, targets up, server error ratio during the run", support: "partial",
    runs: "with the owner's Prometheus connected (QA_PROMETHEUS_URL): targets up, CPU, memory and the 5xx share for the minutes the run tested the site, shown with the run (correlation, never claimed as a cause); without it REQUIRES ACCESS", needs: "the owner's telemetry (Prometheus; cloud metrics or OpenTelemetry later)", tools: ["Prometheus HTTP API"] },
  { id: "seo", label: "SEO & quality testing", covers: "robots.txt, sitemap, indexability, titles, descriptions, canonical URLs, viewport, hreflang, structured data", support: "available",
    runs: "robots.txt (RFC 9309) and the sitemap, then each inspected page: blocked or noindex, title, description, canonical, viewport, hreflang, JSON-LD, crawlable links; pages built by JavaScript are rendered as Google does", tools: ["HTTP checks", "Playwright"] },
  { id: "crossBrowser", label: "Cross-browser testing", covers: "Chromium, Firefox, WebKit (Safari engine), phone, tablet and desktop sizes", support: "available",
    runs: "the visited pages (up to the page limit in Settings; the rest are listed) in every browser and screen size chosen, each in its own container when Docker is available, else a separate local process (reported)", tools: ["Playwright (Chromium, Firefox, WebKit)"] },
  { id: "data", label: "Database & data integrity", covers: "Keys, constraints, foreign keys, duplicates, sequences", support: "partial",
    runs: "with a test or replica database connected (QA_DATA_DATABASE_URL), read-only checks in a READ ONLY transaction: tables without a primary key, constraints never validated, foreign keys without an index, reference columns without a foreign key, duplicate emails or usernames, sequences near their limit; writes (CRUD, transactions) need an isolated test database and an approval. A profile change lost after saving is reported under Functional", needs: "a read-only connection to a test or replica database", tools: ["PostgreSQL catalog"] },
];
export const MODULE_IDS = MODULES.map((m) => m.id);
/** Selected for a new run unless the user changes it (the modules this version runs, except the slow or intrusive ones). */
export const DEFAULT_MODULES: ModuleId[] = ["functional", "performance", "api", "visual", "accessibility", "seo", "crossBrowser"];
export const moduleById = (id: string) => MODULES.find((m) => m.id === id);
export const runnable = (m: TestingModule) => m.support === "available" || m.support === "partial";

/**
 * The plan's modules. A plan made before modules existed keeps exactly what such runs did (every runnable module
 * except SEO, which came with modules), so re-running an old plan does not change its results.
 */
export function selectedModules(plan: { modules?: string[] } | undefined): Set<ModuleId> {
  const list = plan?.modules?.filter((x): x is ModuleId => MODULE_IDS.includes(x as ModuleId));
  // Modules that became runnable later (SEO, load, reliability, data, infrastructure) are not added to old plans.
  return new Set(list?.length ? list : MODULES.filter((m) => runnable(m) && !["seo", "load", "reliability", "data", "infrastructure"].includes(m.id)).map((m) => m.id));
}

/** What a selection switches on in the runner and the worker. */
export interface ModuleChecks { functional: boolean; a11y: boolean; lighthouse: boolean; seo: boolean; uiReview: boolean; grid: boolean; security: boolean; api: boolean; walkThrough: boolean; load: boolean; reliability: boolean; data: boolean; infrastructure: boolean }
export function checksFor(sel: Set<ModuleId>): ModuleChecks {
  const has = (m: ModuleId) => sel.has(m);
  return {
    // The UI review also runs the operated accessibility checks (keyboard, focus, reflow).
    functional: has("functional"), a11y: has("accessibility"), lighthouse: has("performance"), seo: has("seo"), uiReview: has("visual") || has("accessibility"), grid: has("crossBrowser"),
    security: has("security"), api: has("api"), load: has("load"), reliability: has("reliability"), data: has("data"), infrastructure: has("infrastructure"),
    // The walk-through finds the pages every page-level module checks.
    walkThrough: has("functional") || has("accessibility") || has("performance") || has("seo") || has("visual") || has("crossBrowser"),
  };
}

/** The module a registry defect belongs to (an HTTP error on a page is functional; on an API call it is API). */
export function moduleOf(d: { category: Category | string; check?: string; route?: string; request?: { path: string } | null }): ModuleId {
  switch (d.category) {
    case "accessibility": return "accessibility";
    case "performance": return "performance";
    case "security": return "security";
    case "seo": return "seo";
    case "visual": return d.check === "cross_browser" ? "crossBrowser" : "visual";
    case "http": case "network": return d.check === "cross_browser" ? "crossBrowser" : d.request && d.route && d.request.path !== d.route ? "api" : d.request && /^\/(api|graphql|rest|v\d)\b/.test(d.request.path) ? "api" : "functional";
    case "console": return d.check === "cross_browser" ? "crossBrowser" : "functional";
    case "data": return "data";
    case "infrastructure": return "infrastructure";
    default: return "functional";
  }
}

/** One module's result in one run. NOT TESTED is never shown as PASSED. */
export type ModuleStatus = "PASSED" | "FAILED" | "WARNING" | "PARTIAL" | "NOT_TESTED" | "NOT_SELECTED" | "REQUIRES_ACCESS";
export function moduleStatus(m: TestingModule, o: { selected: boolean; ran: boolean; active: number; unconfirmed: number }): ModuleStatus {
  if (!o.selected) return "NOT_SELECTED";
  if (m.support === "requires_access") return "REQUIRES_ACCESS";
  if (m.support === "not_available" || !o.ran) return "NOT_TESTED";
  return o.active ? "FAILED" : o.unconfirmed ? "WARNING" : "PASSED";
}

/** What this installation has for the modules that need more than a public URL. */
export interface ReadinessEnv { gridEnabled: boolean; loadApproved: boolean; dataConnected: boolean; telemetryConnected: boolean }
/**
 * Before the run: whether a selected module will run under a scan profile, and if not, why and what would make it run.
 * "limited" runs a documented subset in that profile. The run itself still reports what actually happened.
 */
export function moduleReadiness(id: ModuleId, profileName: ScanProfileName, env: ReadinessEnv): ModuleReadiness {
  const p = SCAN_PROFILES[profileName], withGrid = (Object.keys(SCAN_PROFILES) as ScanProfileName[]).find((n) => SCAN_PROFILES[n].grid);
  switch (id) {
    case "crossBrowser":
      if (!env.gridEnabled) return { runs: "no", reason: "the cross-browser grid is turned off in Settings", fix: { settings: "Settings → Cross-browser grid" } };
      if (!p.grid) return { runs: "no", reason: `a ${p.label} does not include the cross-browser grid`, fix: withGrid ? { profile: withGrid } : undefined };
      return { runs: "yes" };
    case "functional":
      return p.maxSteps === 0 ? { runs: "limited", reason: `in a ${p.label}, pages, links and forms are checked but controls are not clicked one by one`, fix: { profile: "standard" } } : { runs: "yes" };
    case "performance":
      return p.lighthousePages === 0 ? { runs: "limited", reason: `in a ${p.label}, every page is timed but no Lighthouse audit runs`, fix: { profile: "standard" } } : { runs: "yes" };
    case "security":
      return p.name === "quick" ? { runs: "limited", reason: `in a ${p.label}, the OWASP ZAP scan only gets the time the rest of the run takes; if it does not finish, the report says so`, fix: { profile: "standard" } } : { runs: "yes" };
    case "load":
      return env.loadApproved ? { runs: "yes" } : { runs: "no", reason: "load testing needs the owner's written approval with agreed limits; without it the run reports it as blocked" };
    case "data":
      return env.dataConnected ? { runs: "yes" } : { runs: "no", reason: "needs a read-only connection to a test or replica database (QA_DATA_DATABASE_URL); reported as requires access", fix: { settings: "QA_DATA_DATABASE_URL" } };
    case "infrastructure":
      return env.telemetryConnected ? { runs: "yes" } : { runs: "no", reason: "needs the site's Prometheus connected (QA_PROMETHEUS_URL); reported as requires access", fix: { settings: "QA_PROMETHEUS_URL" } };
    default:
      return { runs: "yes" };
  }
}
