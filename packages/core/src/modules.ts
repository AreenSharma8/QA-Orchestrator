import type { Category } from "./triage.ts";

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
    runs: "every page opened and its test cases (pages open, links work, forms validate, profile saves), every control acted on once, the site's journey", tools: ["Playwright"] },
  { id: "performance", label: "Performance testing", covers: "LCP, FCP, CLS, TBT, Speed Index, Lighthouse scores", support: "partial",
    runs: "Lighthouse (desktop) on the scan profile's key pages; INP and TTFB need field data and are not measured", tools: ["Lighthouse"] },
  { id: "load", label: "Load & stress testing", covers: "Load, stress, spike, soak, capacity", support: "not_available",
    runs: "nothing in this version", needs: "the owner's written authorization, agreed traffic limits and a staging environment (planned with k6)", tools: [] },
  { id: "api", label: "API & backend testing", covers: "Status codes, failed and slow API calls, response times", support: "partial",
    runs: "every API call the browser makes, checked for 4xx/5xx and dropped requests, with response times; schema and authorization checks need an OpenAPI description", tools: ["Playwright network capture"] },
  { id: "security", label: "Security testing", covers: "Security headers, cookies, OWASP passive scan, pages open without signing in", support: "partial",
    runs: "passive only: headers and cookie flags, OWASP ZAP baseline, the login gate; no attacks (active scanning needs an authorized environment)", tools: ["OWASP ZAP", "Playwright"] },
  { id: "visual", label: "Visual & responsive testing", covers: "Layouts on phone and desktop, overlapping and cut-off elements", support: "partial",
    runs: "layout checks on a phone and a desktop for each page of the journey, and a UI review of key pages; no screenshot baselines yet", tools: ["Playwright"] },
  { id: "accessibility", label: "Accessibility testing", covers: "WCAG 2.0/2.1 A and AA: alt text, labels, names, contrast, ARIA", support: "available",
    runs: "axe-core on every inspected page, one defect per rule with all its pages", tools: ["axe-core"] },
  { id: "reliability", label: "Reliability & resilience", covers: "Timeouts, recovery, retries, dependency failures", support: "not_available",
    runs: "nothing in this version (flaky failures are re-checked and reported as not reproduced)", needs: "controlled fault injection in a test environment", tools: [] },
  { id: "infrastructure", label: "Infrastructure testing", covers: "CPU, memory, database, cache, load balancing", support: "requires_access",
    runs: "nothing from a public URL", needs: "the owner's telemetry (Prometheus, cloud metrics or OpenTelemetry)", tools: [] },
  { id: "seo", label: "SEO & quality testing", covers: "robots.txt, sitemap, indexability, titles, descriptions, canonical URLs, viewport, hreflang, structured data", support: "available",
    runs: "robots.txt (RFC 9309) and the sitemap, then each inspected page: blocked or noindex, title, description, canonical, viewport, hreflang, JSON-LD, crawlable links; pages built by JavaScript are rendered as Google does", tools: ["HTTP checks", "Playwright"] },
  { id: "crossBrowser", label: "Cross-browser testing", covers: "Chromium, Firefox, WebKit (Safari engine), phone, tablet and desktop sizes", support: "available",
    runs: "the visited pages in every browser and screen size chosen in Settings, each in its own sandbox", tools: ["Playwright (Chromium, Firefox, WebKit)"] },
  { id: "data", label: "Database & data integrity", covers: "CRUD, transactions, constraints, backups", support: "requires_access",
    runs: "nothing from a public URL (a profile change that is lost after saving is reported under Functional)", needs: "database access or an API with an OpenAPI description", tools: [] },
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
  return new Set(list?.length ? list : MODULES.filter((m) => runnable(m) && m.id !== "seo").map((m) => m.id));
}

/** What a selection switches on in the runner and the worker. */
export interface ModuleChecks { functional: boolean; a11y: boolean; lighthouse: boolean; seo: boolean; uiReview: boolean; grid: boolean; security: boolean; api: boolean; walkThrough: boolean }
export function checksFor(sel: Set<ModuleId>): ModuleChecks {
  const has = (m: ModuleId) => sel.has(m);
  return {
    functional: has("functional"), a11y: has("accessibility"), lighthouse: has("performance"), seo: has("seo"), uiReview: has("visual"), grid: has("crossBrowser"),
    security: has("security"), api: has("api"),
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
    default: return "functional";
  }
}

/** One module's result in one run. NOT TESTED is never shown as PASSED. */
export type ModuleStatus = "PASSED" | "FAILED" | "WARNING" | "NOT_TESTED" | "NOT_SELECTED" | "REQUIRES_ACCESS";
export function moduleStatus(m: TestingModule, o: { selected: boolean; ran: boolean; active: number; unconfirmed: number }): ModuleStatus {
  if (!o.selected) return "NOT_SELECTED";
  if (m.support === "requires_access") return "REQUIRES_ACCESS";
  if (m.support === "not_available" || !o.ran) return "NOT_TESTED";
  return o.active ? "FAILED" : o.unconfirmed ? "WARNING" : "PASSED";
}
