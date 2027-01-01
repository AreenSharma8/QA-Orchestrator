import { fingerprintV2, identityOf, legacyFingerprint, type DefectIdentity } from "./defect-identity.ts";
import type { Defect } from "./events.ts";

/**
 * Defect triage: the deterministic step between a run's raw findings and the persistent defect registry.
 *
 * - **Identity** (Sentry-style fingerprint): what was checked, where (route template), on which element or rule, never
 *   the wording, timestamps, ports, ids or the run. The same issue keeps one fingerprint across runs and across pages.
 * - **Category and severity**: fixed rules per category, each with a written reason. No model is involved.
 * - **Lifecycle**: OPEN, REOPENED, RESOLVED (only after the run covered it and did not observe it), INTERMITTENT
 *   (Allure TestOps rule: at least 3 status changes in the last 10 covered runs), SUSPECTED, NOT_REPRODUCED,
 *   NEEDS_VERIFICATION, and the person-set FALSE_POSITIVE / WONT_FIX, which no run overrides.
 */
export type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
import { SEO_RULES } from "./seo-rules.ts";
export type Category = "functional" | "http" | "network" | "console" | "accessibility" | "performance" | "security" | "content" | "ai" | "visual" | "seo" | "data" | "infrastructure";
export const SEVERITIES: Severity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
/** triage-7: identity v2 (SHA-256 over the structured identity, core/defect-identity.ts); the same fields as triage-6. */
export const TRIAGE_VERSION = "triage-7";
/** Files, not web pages (llms.txt, sitemaps, feeds, data, documents, media): page checks such as axe-core do not apply. */
export const FILE_EXT = /\.(txt|md|xml|json|rss|atom|csv|pdf|zip|gz|tgz|png|jpe?g|gif|svg|webp|avif|ico|mp4|webm|mp3|wav|woff2?|ttf|js|mjs|css|map|wasm)$/i;

/** Structured origin of a finding (set by the explore engine); titles are only a fallback for older runs. */
export interface DefectOrigin { playbook?: string; check?: string; element?: string; rule?: string; page?: string; target?: string; impact?: string }
export interface TriageContext {
  /** The site's host; first-party = this host, its subdomains and the hosts the site loads its own resources from. */
  host: string; siteHosts?: string[];
  /** Host and method of a request, by the request id a network defect carries. */
  request?: (id: number) => { url: string; method: string } | undefined;
  /** The worst HTTP status a page (route template) answered in this run, from the run's network log. */
  pageStatus?: (route: string) => number | undefined;
}
export interface Triaged {
  defectId: string; fingerprint: string; category: Category; check: string; title: string;
  /** The structured identity behind `fingerprint` (v2), and the v1 fingerprint of the same identity (to find old rows). */
  identity: DefectIdentity; legacyFingerprint: string;
  route: string; element: string; environment?: string; severity: Severity; severityReason: string;
  /** For network defects: the request (method, host, path template), used to tell whether a later run re-checked it. */
  request?: { method: string; host: string; path: string };
  firstParty: boolean; confidence: Confidence; falsePositive?: string; url: string;
}

// ---------------- normalization ----------------
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, IS_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Lower-case text with numbers, ids, hex, ports and quotes removed, so wording noise does not change identity. */
export function normalizeText(s: string): string {
  return (s ?? "").toLowerCase().replace(UUID, "<id>").replace(/:\d{2,5}\b/g, ":<port>").replace(/\b[0-9a-f]{12,}\b/g, "<hex>")
    .replace(/\d+([.,]\d+)*/g, "#").replace(/["'`“”‘’]/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
}
/** A URL's path as a template: ids become :id, trailing slash and query dropped. `/product/4f2a91/` → `/product/:id`. */
export function routeTemplate(url: string | undefined): string {
  let p = "/";
  try { p = new URL(url ?? "/", "http://x").pathname; } catch { p = String(url ?? "/").split("?")[0]; }
  const seg = p.split("/").filter(Boolean).map((s) => (/^\d+$/.test(s) || IS_UUID.test(s) || /^[0-9a-f]{10,}$/i.test(s) || (/\d/.test(s) && /[a-z]/i.test(s) && s.length >= 16) ? ":id" : s.toLowerCase()));
  return "/" + seg.join("/");
}

// Third parties: payment, analytics, ads, social, monitoring. Their failures are recorded, not counted against the site.
const THIRD = /(razorpay|rzp\.io|stripe|paypal|paytm|phonepe|cashfree|payu|google-analytics|googletagmanager|doubleclick|googlesyndication|facebook|fbcdn|connect\.facebook|twitter|linkedin|hotjar|clarity\.ms|cloudflareinsights|segment\.io|sentry\.io|intercom|hubspot|mixpanel|amplitude|youtube|vimeo|gstatic|recaptcha)/i;
const CONSOLE_THIRD = /(x-rtb-fingerprint|razorpay|rzp|stripe|paypal|googletag|gtag|facebook|fbevents|hotjar|clarity|cloudflareinsights|\/cdn-cgi\/|recaptcha|permissions policy violation)/i;
export function isFirstParty(host: string, ctx: TriageContext): boolean {
  if (!host) return true;
  if (THIRD.test(host)) return false;
  const site = ctx.host.replace(/^www\./, "");
  return host === site || host.endsWith(`.${site}`) || host.replace(/^www\./, "") === site || (ctx.siteHosts ?? []).includes(host.toLowerCase());
}

/**
 * The site's own backend: the hosts its pages call with fetch/XHR that belong to the site even on another address.
 * - Named in the setup (API & backend step), or
 * - automatically, when not a known third party and sharing the site's name: the first label without its role word and
 *   deployment suffix ("lotusfrontend-demo.example.com" and "lotusbackend-demo.example.com" are both "lotus";
 *   "shop.example.com" and "api.example.com" share example.com already).
 * A host only the stem links must be called by the site's pages (fetch/XHR), so a link to a namesake is never one.
 */
const ROLE = /(frontend|front|backend|back|webapp|web|app|client|server|api|svc|service|site|ui|www|admin|dashboard|portal|store|shop)$/;
const APP_HOSTING = /\.(onrender\.com|vercel\.app|netlify\.app|herokuapp\.com|railway\.app|fly\.dev|azurewebsites\.net|web\.app|run\.app|workers\.dev|pages\.dev|deno\.dev|koyeb\.app|cyclic\.app|pythonanywhere\.com)$/i;
export function siteStem(host: string): string | undefined {
  const first = host.toLowerCase().replace(/^www\./, "").split(".")[0].split(/[-_]/)[0];
  let s = first; for (let i = 0; i < 2; i++) s = s.replace(ROLE, "");
  return s.length >= 4 ? s : undefined;
}
export function backendHosts(siteHost: string, calls: { url: string; type?: string }[], named: string[] = []): string[] {
  const site = siteHost.replace(/^www\./, "").toLowerCase(), stem = siteStem(site), out = new Set<string>();
  for (const n of named) { const h = n.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/:?#]/)[0]; if (h && h !== site) out.add(h); }
  for (const c of calls) {
    if (c.type !== "xhr" && c.type !== "fetch") continue;
    let h = ""; try { h = new URL(c.url).hostname.toLowerCase(); } catch { continue; }
    if (!h || h === site || h.endsWith(`.${site}`) || THIRD.test(h)) continue;
    const other = siteStem(h);
    if (stem && other === stem) out.add(h);
    // An app of its own on a hosting service ("pearlsalonapp.onrender.com" for "pearl-professional-app.vercel.app"):
    // one name starts with the other, at least 5 letters.
    else if (stem && other && APP_HOSTING.test(h) && Math.min(stem.length, other.length) >= 5 && (other.startsWith(stem) || stem.startsWith(other))) out.add(h);
  }
  return [...out].sort();
}

// ---------------- triage of one defect ----------------
const CORE_PATH = /(login|signin|sign-in|signup|register|auth|session|token|cart|checkout|order|payment|pay|account|profile|user)/i;
const parseExplore = (t: string) => /^Explore: ([\w-]+)\/([\w-]+) failed on "(.*)"$/.exec(t);
const stripCaseId = (s: string) => s.replace(/^(TC-\d+|D\d+)\s+/i, "");

/** Category, severity, identity and confidence of one raw defect. Pure: same input, same output. */
export function triage(d: Defect & { origin?: DefectOrigin }, ctx: TriageContext): Triaged {
  const conf: Confidence = d.verification === "confirmed" ? "confirmed" : d.verification === "suspected" ? "suspected" : d.verification === "not_reproduced" ? "not_reproduced" : "observed";
  const pageRoute = routeTemplate(d.url);
  const base = { defectId: d.id, url: d.url, confidence: conf };
  const out = (category: Category, check: string, key: string[], route: string, element: string, severity: Severity, severityReason: string, firstParty = true, extra: Partial<Triaged> = {}): Triaged => {
    const identity = identityOf(ctx.host, category, check, key);
    return { ...base, category, check, route, element, severity, severityReason, firstParty, title: extra.title ?? d.title, identity, fingerprint: fingerprintV2(identity), legacyFingerprint: legacyFingerprint(identity), ...extra };
  };

  // Cross-browser grid: "[chromium · phone 390px] text is cut off in 2 place(s)" → one issue per page and problem, browsers as environments.
  const grid = /^\[([^\]]+)\]\s*(.*)$/.exec(d.title);
  if (d.step === "Cross-browser grid" || (grid && d.id.startsWith("grid-"))) {
    const env = grid?.[1] ?? "grid";
    // "1 console error(s) on /docs/x (only in webkit)" → "console error": counts, pages and browser notes are not identity.
    const raw = (grid?.[2] ?? d.title).replace(/\s*\(only in [^)]*\)/gi, "").replace(/\s+on\s+\/\S*/g, "").replace(/\bin \d+ place\(s\)/, "").replace(/^\d+\s+(pair\(s\) of\s+)?/, "").replace(/\(s\)/g, "s");
    const what = normalizeText(raw);
    const kind: Category = /console error/i.test(raw) ? "console" : /failed request/i.test(raw) ? "network" : "visual";
    const fp = /sr-only|visually-hidden|screen-reader/i.test(d.detail ?? "") && /cut off|clipped/i.test(d.title) ? "visually hidden text (sr-only) is meant to be clipped" : undefined;
    const label = (raw.charAt(0).toUpperCase() + raw.slice(1)).trim();
    return out(kind, "cross_browser", kind === "visual" ? [what] : [what, pageRoute], kind === "visual" ? "*" : pageRoute, what, "LOW",
      kind === "visual" ? "a layout problem in some browsers or screen sizes; it does not stop a user" : `a ${kind === "console" ? "console error" : "failed request"} seen in the cross-browser check only (not re-checked)`, true,
      { environment: env, title: `Cross-browser: ${label}${kind === "visual" ? "" : ` on ${pageRoute}`}`, ...(fp ? { falsePositive: fp } : {}) });
  }

  // One root cause, one defect: a check that failed because a page answered an HTTP error (a page that does not open, a
  // link to a broken page, "no server error" after a click) is the same defect as that HTTP error, so it gets the HTTP
  // error's fingerprint and its evidence is merged into it. A "not found" page without an error status (a soft 404) is
  // not an HTTP error and stays a functional defect.
  if (d.kind === "check_failed" && !d.id.startsWith("grid-")) {
    const chk = d.origin?.check ?? "";
    const opens = /\bopens (\/[^\s:;,"]*)/.exec(d.title)?.[1];
    const said = /Got:\s*HTTP (\d{3})(?:\s+(https?:\/\/\S+))?/.exec(d.detail ?? "") ?? /:\s*HTTP (\d{3})\b/.exec(d.title);
    // A "not found" page counts as the HTTP error only when the run's network log shows that page answered one.
    const logged = !said && opens ? ctx.pageStatus?.(routeTemplate(new URL(opens, d.url || `https://${ctx.host}`).toString())) : undefined;
    const got: (string | undefined)[] | null = said ? [...said] : logged && logged >= 400 ? ["", String(logged), undefined] : null;
    if (got && Number(got[1]) >= 400 && ["page_opens", "link_works", "card_opens", "no_http_error"].includes(chk)) {
      const target = got[2] ?? (opens ? new URL(opens, d.url || `https://${ctx.host}`).toString() : d.url);
      // An API call after a click is merged only when the re-check recorded its method ("POST /api/cart → 500");
      // without the method it cannot be matched to the request, so it stays a functional defect.
      const call = chk === "no_http_error" ? /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S*|https?:\/\/\S+)\s*(?:→|->)\s*(\d{3})\b/.exec(d.detail ?? "") : null;
      if (call && Number(call[3]) >= 400) {
        const u = new URL(call[2], target), status = Number(call[3]);
        return { ...triage({ ...d, kind: status >= 500 ? "http_5xx" : "http_4xx", title: `HTTP ${status} from ${call[1]} ${u.toString()}`, requestId: undefined, origin: undefined }, ctx), defectId: d.id };
      }
      if (routeTemplate(target) === pageRoute || chk !== "no_http_error") {
        const status = Number(got[1]);
        return { ...triage({ ...d, kind: status >= 500 ? "http_5xx" : "http_4xx", title: `HTTP ${status} from GET ${new URL(target).pathname}`, url: target, requestId: undefined, origin: undefined }, ctx), defectId: d.id };
      }
    }
  }
  // A page that opened and only logged errors did open: what the console said is the finding, not "the page does not open".
  // The errors are judged together, so one echo of a failed request never hides another error beside it.
  if (d.kind === "check_failed" && d.origin?.check === "page_opens") {
    const said = /Got:\s*console errors:\s*([^\n]+)/.exec(d.detail ?? "")?.[1]?.trim();
    if (said) {
      const parts = said.split(" | "), own = parts.filter((x) => !CONSOLE_THIRD.test(x)), real = own.filter((x) => !/failed to load resource/i.test(x));
      const msg = real[0] ?? own[0] ?? parts[0];
      return { ...triage({ ...d, kind: "console_error", title: `Console error: ${msg}`, detail: msg, origin: undefined }, ctx), defectId: d.id };
    }
  }
  // The browser's own console line for a failed resource repeats an HTTP error that is reported on its own. Its identity
  // is the status alone: the run keeps the first page that logged it, and parallel tabs race, so a page in the key would
  // make the same site give different defects from run to run.
  if (d.kind === "console_error" && /failed to load resource: the server responded with a status of \d{3}/i.test(d.detail || d.title)) {
    const st = /status of (\d{3})/i.exec(d.detail || d.title)![1];
    return out("console", "resource_status_echo", [st], "*", "", "INFO", `the browser's console echo of an HTTP ${st} answer; the HTTP error itself is a separate defect`, true, { title: `Console: resources answered ${st}` });
  }
  // ...and for a request that got no answer ("Failed to load resource: net::ERR_CONNECTION_REFUSED"): the failed request is its own defect.
  if (d.kind === "console_error" && /failed to load resource:\s*net::(ERR_[A-Z_]+)/i.test(d.detail || d.title)) {
    const code = /net::(ERR_[A-Z_]+)/i.exec(d.detail || d.title)![1].toUpperCase();
    return out("console", "resource_failed_echo", [code], "*", "", "INFO", `the browser's console echo of a request that failed (${code}); the failed request itself is a separate defect`, true, { title: `Console: resources failed (${code})` });
  }

  // Network: the request's method and path template identify it, whatever page triggered it.
  if (d.kind === "http_5xx" || d.kind === "http_4xx" || d.kind === "request_failed") {
    const m = /(?:from|failed:)\s+([A-Z]+)\s+(\S+)/.exec(d.title);
    const req = d.requestId !== undefined ? ctx.request?.(d.requestId) : undefined;
    const method = req?.method ?? m?.[1] ?? "GET", reqUrl = req?.url ?? (m?.[2] ? new URL(m[2], d.url || `https://${ctx.host}`).toString() : d.url);
    let host = ""; try { host = new URL(reqUrl).hostname; } catch { /* relative */ }
    // /cdn-cgi/ is Cloudflare's own (its analytics beacon, its checks), served under the site's address.
    const path = routeTemplate(reqUrl), first = isFirstParty(host, ctx) && !path.startsWith("/cdn-cgi/"), status = /HTTP (\d{3})/.exec(d.title)?.[1] ?? "";
    const isDoc = path === pageRoute, core = CORE_PATH.test(path);
    const check = d.kind === "request_failed" ? "request_failed" : `http_${status || d.kind.slice(5)}`;
    const key = [method, host || "self", path, d.kind === "request_failed" ? normalizeText(d.detail ?? "") : status];
    const request = { method, host: host || ctx.host, path };
    const title = d.kind === "request_failed" ? `Request failed: ${method} ${path}${first ? "" : ` (${host})`}` : `HTTP ${status} from ${method} ${path}${first ? "" : ` (${host})`}`;
    if (!first) return out(d.kind === "request_failed" ? "network" : "http", check, key, path, `${method} ${path}`, "INFO", `a third-party service (${host}) answered with an error; recorded, not counted against the site`, false, { title, request });
    if (d.kind === "http_5xx") return out("http", check, key, path, `${method} ${path}`, isDoc || core ? "CRITICAL" : "HIGH",
      isDoc ? "the server failed (5xx) while serving a page: users see an error" : core ? "the server failed (5xx) on a sign-in, cart, checkout, order or account call: a core journey breaks" : "the server failed (5xx) on an API call", true, { title, request });
    if (d.kind === "http_4xx") return out("http", check, key, path, `${method} ${path}`, isDoc ? (status === "404" ? "MEDIUM" : "HIGH") : core && status !== "429" ? "HIGH" : "MEDIUM",
      isDoc ? (status === "404" ? "a page answers 404 (not found): a broken page or link" : `a page answers ${status}`) : core && status !== "429" ? `a core journey call (sign-in, cart, checkout, order or account) is refused with ${status}` : status === "429" ? "the site rate-limits a call (429)" : `an API call is refused with ${status}`, true, { title, request });
    return out("network", check, key, path, `${method} ${path}`, core ? "HIGH" : "MEDIUM", core ? "a core journey request did not get any answer" : "a request did not get any answer (network or server)", true, { title, request });
  }

  if (d.kind === "console_error") {
    const msg = normalizeText(d.detail || d.title.replace(/^Console error:\s*/, ""));
    const third = CONSOLE_THIRD.test(d.detail || d.title);
    return out("console", "console_error", [msg.slice(0, 120)], pageRoute, msg.slice(0, 80), third ? "INFO" : "LOW",
      third ? "logged by a third-party script (payment, analytics, ads)" : "a JavaScript error in the browser console; it may or may not break a feature", !third, { title: `Console error: ${(d.detail || d.title).replace(/^Console error:\s*/, "").slice(0, 120)}` });
  }
  if (d.kind === "page_error") return out("functional", "page_error", [normalizeText(d.detail || d.title).slice(0, 120)], pageRoute, "", "HIGH", "an uncaught error on the page", true);
  if (d.kind === "ui_error") return out("functional", "ui_error", [normalizeText(d.title)], pageRoute, "", "HIGH", "the page shows an error message to the user", true);
  if (d.kind === "expectation_failed") return out("ai", "ai_check", [normalizeText(d.title.replace(/^AI check not met:\s*/, ""))], pageRoute, "", "INFO", "a check planned and judged by the AI model: a judgment, not a measured fact", true);

  // check_failed from the explore engine: playbook / check / element.
  const o = d.origin, pe = parseExplore(d.title);
  const playbook = o?.playbook ?? pe?.[1] ?? (/^Test case /.test(d.title) ? "test_case" : /^Journey · /.test(d.title) ? "journey" : /^Sign-up · /.test(d.title) ? "survey" : /^Page speed · /.test(d.title) ? "perf" : /^Explore: missing /.test(d.title) ? "absent" : /^Opens without signing in/.test(d.title) ? "site" : "check");
  const check = o?.check ?? pe?.[2] ?? playbook;
  if (playbook === "security" && /^(header|traffic|zap|file|input|code):/.test(check)) {
    // The security check's findings: one defect per check for the site, rated as the scanner rates it (High/Medium/Low/Info).
    const risk = (o?.impact ?? "Low").toLowerCase(), sev: Severity = risk === "high" ? "HIGH" : risk === "medium" ? "MEDIUM" : risk === "low" ? "LOW" : "INFO";
    if (check.startsWith("code:")) return out("security", check, [check], "*", o?.element ?? "", sev, /secret/.test(check) ? "a key or password is readable in the site's repository" : sev === "INFO" ? "found in the site's repository; not part of what visitors get" : "a package the site runs with has published vulnerabilities (severity from the advisory)", true, { title: d.title });
    const how = /plain_http/.test(check) ? "the site's http:// address answers without encryption" : check.startsWith("header:") ? "a response header the site sends (or does not)" : check.startsWith("traffic:") ? "a signal in the site's own traffic during the run" : check.startsWith("file:") ? "a file the site serves publicly (read with one GET, matched by its content)" : check.startsWith("input:") ? "an authorized input probe: a harmless marker came back unescaped" : "an OWASP ZAP passive-scan alert";
    return out("security", check, [check], "*", o?.element ?? "", sev, `${how}; ${o?.impact ?? "Low"} risk in the scanner's rating (passive check, no attack)`, true, { title: d.title, ...(d.falsePositive ? { falsePositive: d.falsePositive } : {}) });
  }
  // Other environments (runner/environment-checks.ts): nothing was clicked; pages were opened and compared.
  if (playbook === "environment") {
    const element = normalizeText(o?.element ?? "");
    const sevOf: Record<string, [Severity, string]> = {
      missing_lang: ["LOW", "the page does not say which language it is in: screen readers may pronounce it wrongly (WCAG 3.1.1, A)"],
      back_forward: ["MEDIUM", "the browser's Back or Forward button does not return to the right page"],
      locale_error: ["MEDIUM", "the page logs errors for visitors with another language or time zone that do not happen in English"],
    };
    const [sev, why] = sevOf[check] ?? ["MEDIUM", "the page behaves differently in another environment"];
    return out("functional", `environment/${check}`, [pageRoute, element], pageRoute, element, sev, why, true,
      check === "missing_lang" && FILE_EXT.test(pageRoute) ? { falsePositive: `${pageRoute} is a file, not a web page: it has no <html> tag that could carry a language` } : {});
  }
  if (playbook === "seo") {
    // One defect per SEO rule for the whole site, listed with its pages; severity and reason from the rule table.
    const rule = SEO_RULES[check];
    const sev: Severity = rule?.severity ?? "LOW";
    return out("seo", check, [check], "*", check, sev, rule?.why ?? "weakens how pages appear in search results; it does not stop a user", true,
      { title: `SEO: ${rule?.label ?? d.title.replace(/^SEO:\s*/, "").replace(/\s+on\s+\/\S*$/, "").trim()}`, confidence: conf === "observed" ? "confirmed" : conf });
  }
  if (playbook === "a11y") {
    const impact = o?.impact ?? (/\((critical|serious|moderate|minor)\)/.exec(d.detail ?? "")?.[1] ?? "serious");
    const sev: Severity = impact === "critical" ? "MEDIUM" : impact === "minor" ? "INFO" : "LOW";
    return out("accessibility", check, [check], "*", check, sev, `WCAG rule ${check} (${impact} impact in axe-core): users of assistive technology are affected; one issue for the whole site, listed with its pages`, true,
      { title: `Accessibility: ${check} (${(d.detail ?? "").split("\n")[0].replace(/^(TC-\d+\s*)/, "").slice(0, 90)})`,
        // axe-core run on a file the browser displays as text (llms.txt, a sitemap): the rules do not apply to it.
        ...(FILE_EXT.test(pageRoute) ? { falsePositive: `${pageRoute} is a file, not a web page: accessibility rules do not apply to it` } : {}) });
  }
  // Database integrity (runner/db/postgres.ts): facts read from the database's own catalog, so confirmed.
  if (playbook === "data_integrity") return out("data", check, [o?.element ?? ""], "*", o?.element ?? "", (o?.impact as Severity) ?? "MEDIUM", o?.rule ?? "a data integrity check failed", true, { title: d.title, confidence: "confirmed" });
  // Infrastructure telemetry (runner/telemetry.ts): the owner's metrics during the run; a measurement, shown with the run.
  if (playbook === "telemetry") return out("infrastructure", check, [check], "*", check, (o?.impact as Severity) ?? "MEDIUM", "seen in the owner's telemetry while the site was being tested (correlated with the run, not a proven cause)", true, { title: d.title });
  // Operated accessibility checks (runner/a11y-keyboard.ts): one defect per check for the whole site, with its pages.
  if (playbook === "a11y_operated") {
    const sevOf: Record<string, [Severity, string]> = {
      kbd_access: ["MEDIUM", "keyboard users cannot reach or leave the page's controls (WCAG 2.1.1 / 2.1.2, level A)"],
      kbd_focus_visible: ["LOW", "keyboard users cannot see which control has focus (WCAG 2.4.7, AA)"],
      reflow_320: ["LOW", "at 320 px (400 % zoom) the page scrolls sideways (WCAG 1.4.10, AA)"],
    };
    const [sev, why] = sevOf[check] ?? ["LOW", "an operated accessibility check failed"];
    return out("accessibility", check, [check], "*", check, sev, why, true, { title: d.title });
  }
  // API answers checked without a description (runner/api-shapes.ts): like the contract, keyed by the operation.
  if (playbook === "api_shape") {
    const [method, opPath] = (o?.element ?? "GET /").split(" ");
    const sevOf: Record<string, [Severity, string]> = {
      consistent_shape: ["MEDIUM", "the same endpoint gives a field two different types: clients that rely on one break on the other"],
      stable_shape: ["LOW", "the endpoint's answer changed since the previous run (fields gone or retyped): verify it was intended"],
      json_media_type: ["LOW", "the endpoint sends JSON under another media type (or the reverse): strict clients and caches mishandle it"],
      latency_outlier: ["MEDIUM", "some calls to the endpoint are far slower than its usual time"],
    };
    const [sev, why] = sevOf[check] ?? ["LOW", "the API's answers have a problem"];
    return out("http", `shape_${check}`, [method, opPath], "*", `${method} ${opPath}`, sev, why, true, { title: `API response: ${method} ${opPath} · ${check.replace(/_/g, " ")}`, request: { method, host: ctx.host, path: opPath } });
  }
  // API contract (runner/api/contract.ts): one defect per operation and assertion; the request is the operation.
  if (playbook === "api_contract") {
    const [method, opPath] = (o?.element ?? "GET /").split(" ");
    const sevOf: Record<string, [Severity, string]> = {
      auth_enforced: ["HIGH", "an API documented as needing credentials answers with data without them: anyone can read it"],
      status_documented: ["MEDIUM", "the API answers with a status its description does not document"],
      schema: ["MEDIUM", "the API's answer does not match the schema in its description (clients that rely on it can break)"],
      content_type: ["LOW", "the API answers with a media type its description does not document"],
    };
    const [sev, why] = sevOf[check] ?? ["MEDIUM", "the API breaks its documented contract"];
    return out("http", `contract_${check}`, [method, opPath], "*", `${method} ${opPath}`, sev, why, true, { title: `API contract: ${method} ${opPath} · ${check.replace(/_/g, " ")}`, request: { method, host: ctx.host, path: opPath } });
  }
  // Off-site links (runner/external-links.ts): one defect per broken target, with every page that links to it.
  if (playbook === "link") {
    const target = String(o?.element ?? "");
    return out("functional", "offsite_link", [normalizeText(target)], pageRoute, normalizeText(target), "LOW", "a link to another site leads to a page that does not exist (requested twice); visitors who follow it reach an error page", true,
      { title: d.title.replace(/ on \S+$/, "") });
  }
  // The latency engine's readiness rule: a lab measurement of one page (core/latency-rules.ts), never a confirmed defect.
  if (playbook === "latency" && check === "interaction") return out("performance", "latency_interaction", [pageRoute], pageRoute, "", "LOW", "a lab measurement of Interaction to Next Paint above the poor threshold; it depends on the machine and what was clicked", true, { title: `Slow response to a click: ${pageRoute}` });
  if (playbook === "latency") return out("performance", `latency_${check}`, [pageRoute], pageRoute, "", "LOW", "the page was not ready (load event and the site's own requests quiet) within the latency limit; measurements vary between loads", true, { title: `Slow page: ${pageRoute}` });
  if (playbook === "perf") return out("performance", "lighthouse", [pageRoute], pageRoute, "", "LOW", "a Lighthouse measurement below the poor threshold; measurements vary between loads", true);
  if (playbook === "absent" || /^Explore: missing /.test(d.title)) {
    const what = normalizeText(d.title.replace(/^Explore: missing\s*/, "").replace(/\(on [^)]*\)\.?$/, ""));
    return out("content", "missing_content", [what], "*", what, "INFO", "content the site type usually has (an AI-chosen site type): a suggestion, not a defect", true,
      { title: `Suggestion (not found on the site): ${d.title.replace(/^Explore: missing\s*/, "").replace(/\(on [^)]*\)\.?$/, "").trim()}` });
  }
  if (playbook === "site" && (check === "login_gate" || /^Opens without signing in/.test(d.title))) return out("security", "login_gate", [pageRoute], pageRoute, "", "CRITICAL", "a page that needs an account opens without signing in: broken access control", true, { title: `Opens without signing in: ${pageRoute}` });
  // Not re-run (that would place another order), but the evidence is the site's own order data: objective, so confirmed.
  if (playbook === "site" && check === "unpaid_order_placed") return out("functional", "unpaid_order", ["order"], "*", "", "CRITICAL", "an order is placed although its payment did not complete (the site's own order list shows it unpaid): data integrity and revenue", true, { title: "An order is placed although its payment did not complete", confidence: conf === "observed" ? "confirmed" : conf });
  if (playbook === "survey") { const name = normalizeText(d.title.replace(/^Sign-up · /, "").split(":")[0]); return out("functional", "signup", [name], pageRoute, name, "HIGH", "the sign-up does not behave correctly: new users are blocked", true, { title: `Sign-up: ${d.title.replace(/^Sign-up · /, "")}`.slice(0, 160) }); }
  if (playbook === "journey") {
    const name = normalizeText(d.title.replace(/^Journey · /, "").split(":")[0]);
    const checkout = /checkout|payment|order|cart/.test(name);
    return out("functional", "journey", [name], "*", name, checkout ? "HIGH" : "MEDIUM", checkout ? "a step of the purchase journey fails" : "a step of a user journey fails", true);
  }
  if (playbook === "test_case") {
    const type = o?.check ?? "case", title = normalizeText(stripCaseId((o?.element ?? d.title.replace(/^Test case\s+/, "").split(":")[0]).trim()));
    const sevOf: Record<string, [Severity, string]> = {
      page_opens: ["HIGH", "a page does not open for a signed-in user"], link_works: ["MEDIUM", "a link leads to a page that does not work"], card_opens: ["MEDIUM", "a card does not open its page"],
      form_validation: ["MEDIUM", "a form accepts an empty required field"], email_validation: ["MEDIUM", "a form accepts an invalid email"], profile_saves: ["HIGH", "values typed into the profile are lost after saving: data loss"],
      profile_shows_account: ["MEDIUM", "the profile does not show the account's own name or email"], social_link: ["LOW", "a social icon points to the network's home page, not the business"], contact_link: ["LOW", "a phone or email link is malformed"],
      goal: ["INFO", "an open-ended goal judged by the Browser Use agent"],
    };
    // Older runs carry no case type: recognise it from the case title (social links first: "business's profile" is not the profile page).
    const guessed = /(facebook|instagram|twitter|linkedin|youtube|whatsapp|telegram|pinterest|tiktok|x) link reaches/.test(title) ? "social_link"
      : /^\/\S* opens/.test(title) ? "page_opens" : /profile shows/.test(title) ? "profile_shows_account" : /(keeps|saved|saving|lost)/.test(title) ? "profile_saves"
      : /(phone|email|tel|mailto) link/.test(title) ? "contact_link" : /empty|required/.test(title) ? "form_validation" : /invalid email/.test(title) ? "email_validation" : /card/.test(title) ? "card_opens" : /link/.test(title) ? "link_works" : "";
    const [sev, why] = sevOf[type] ?? sevOf[guessed] ?? ["MEDIUM", "a generated test case failed"];
    return out("functional", type, [title], pageRoute, title, sev, why, true, { title: `${stripCaseId(d.title.replace(/^Test case\s+/, ""))}` });
  }
  // Pages that answer 404 on a refresh (runner/refresh-check.ts): one missing rule on the host, so one defect for the site.
  if (playbook === "routing") return out("functional", `routing/${check}`, [check], pageRoute, "", "HIGH", "pages that work inside the app answer 404 on a refresh, a bookmark or a shared link", true, { title: d.title });
  // Who can open what (runner/access-checks.ts). An account page that answers a visitor may still send them to sign in with
  // JavaScript, so it is medium; what one account sees of another is not a matter of opinion.
  if (playbook === "access") {
    const sevOf: Record<string, [Severity, string]> = {
      signed_out_open: ["MEDIUM", "an account page answers a visitor who is not signed in"],
      other_account_visible: ["CRITICAL", "one account sees another account's details: a privacy breach"],
      session_after_logout: ["HIGH", "the old session still opens account pages after signing out"],
      admin_for_regular: ["HIGH", "an ordinary account opens an administrator page"],
      business_open: ["HIGH", "business records open to anyone with the link; a person has to say whether that is intended"],
    };
    const el = normalizeText(o?.element ?? ""), [sev, why] = sevOf[check] ?? ["MEDIUM", `the access check "${check}" failed`];
    return out("functional", `access/${check}`, [pageRoute, el], pageRoute, el, sev, why, true);
  }
  // core checks after a click (no_http_error, no_uncaught_error, …) and other playbooks (auth, ecommerce, …)
  const element = normalizeText(o?.element ?? pe?.[3] ?? "");
  const sev: Severity = /http|server|5\d\d/.test(check) ? "MEDIUM" : /uncaught|error/.test(check) ? "LOW" : /signup|login|cart|checkout|order/.test(check) ? "HIGH" : "MEDIUM";
  return out("functional", `${playbook}/${check}`, [pageRoute, element], pageRoute, element, sev, `the ${playbook} check "${check}" failed after acting on a control`, true);
}

// ---------------- one run: group by fingerprint ----------------
export interface Candidate {
  fingerprint: string; category: Category; check: string; title: string; severity: Severity; severityReason: string; firstParty: boolean;
  confidence: Confidence; route: string; element: string; pages: string[]; environments: string[]; defectIds: string[]; falsePositive?: string;
  request?: Triaged["request"]; identity: DefectIdentity; legacyFingerprint: string;
}
const CONF_RANK: Record<Confidence, number> = { confirmed: 3, observed: 2, suspected: 1, not_reproduced: 0 };
const SEV_RANK: Record<Severity, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, INFO: 0 };
/** Groups a run's triaged defects into one candidate per fingerprint (pages, environments and raw ids collected). */
export function groupRun(raw: Triaged[]): Candidate[] {
  // An HTTP error seen once, whose console echo came back when the page was opened again in a fresh browser, was
  // reproduced: confirmed, when it is the only request of that page that answered with this status.
  const items = raw.map((t) => {
    if (t.confidence !== "observed" || !t.firstParty || !/^http_[45]\d\d$/.test(t.check)) return t;
    const page = routeTemplate(t.url), same = new Set(raw.filter((x) => x.check === t.check && routeTemplate(x.url) === page).map((x) => x.fingerprint));
    const again = raw.some((x) => x.check === "resource_status_echo" && x.confidence === "confirmed" && routeTemplate(x.url) === page && x.title.endsWith(t.check.slice(5)));
    return again && same.size === 1 ? { ...t, confidence: "confirmed" as Confidence } : t;
  });
  const by = new Map<string, Candidate>();
  for (const t of items) {
    const c = by.get(t.fingerprint);
    const page = routeTemplate(t.url);
    if (!c) { by.set(t.fingerprint, { identity: t.identity, legacyFingerprint: t.legacyFingerprint, fingerprint: t.fingerprint, category: t.category, check: t.check, title: t.title, severity: t.severity, severityReason: t.severityReason, firstParty: t.firstParty, confidence: t.confidence, route: t.route, element: t.element, pages: [page], environments: t.environment ? [t.environment] : [], defectIds: [t.defectId], ...(t.falsePositive ? { falsePositive: t.falsePositive } : {}), ...(t.request ? { request: t.request } : {}) }); continue; }
    if (!c.pages.includes(page)) c.pages.push(page);
    if (t.environment && !c.environments.includes(t.environment)) c.environments.push(t.environment);
    c.defectIds.push(t.defectId);
    // A confirmed re-check wins; otherwise an independent re-check that did not reproduce it outweighs a single
    // unverified sighting (the flaky case): it is not reproduced, not "needs verification".
    if (t.confidence === "confirmed" || c.confidence === "confirmed") c.confidence = "confirmed";
    else if (t.confidence === "not_reproduced" && c.confidence === "observed" || c.confidence === "not_reproduced" && t.confidence === "observed") c.confidence = "not_reproduced";
    else if (CONF_RANK[t.confidence] > CONF_RANK[c.confidence]) c.confidence = t.confidence;
    if (SEV_RANK[t.severity] > SEV_RANK[c.severity]) { c.severity = t.severity; c.severityReason = t.severityReason; }
    if (!t.falsePositive) delete c.falsePositive; // false positive only if every instance is
  }
  return [...by.values()].sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || a.title.localeCompare(b.title));
}

// ---------------- lifecycle: core/lifecycle.ts ----------------
export { ACTIVE, isIntermittent, MANUAL, nextStatus, type Confidence, type HistoryEntry, type Lifecycle } from "./lifecycle.ts";
import type { Confidence } from "./lifecycle.ts";

// ---------------- coverage: did this run re-check the place where a defect was? ----------------
/** What a run actually checked (from its own files); a defect not seen in a covered place counts as gone. */
/**
 * The one definition of "confirmed defect": reproduced, on the site itself, and more than information, a suggestion or a
 * measurement. Every number on a screen or in a report that says "defects" counts exactly these rows.
 */
export const isCounted = (r: { status: string; first_party: boolean; severity: string; category: string }) =>
  ["OPEN", "REOPENED", "INTERMITTENT"].includes(r.status) && r.first_party && r.severity !== "INFO" && !["content", "ai", "performance"].includes(r.category);

/**
 * Seen once in this run and serious when real: a server error, a failed step or request, a security signal. Never counted as
 * a defect, and never left out of a report either. Guesses, layout judgments and timings do not belong here.
 */
export const isToCheck = (r: { status: string; first_party: boolean; severity: string; category: string; check_id: string; seenThisRun?: boolean }) =>
  !!r.seenThisRun && r.first_party && ["NEEDS_VERIFICATION", "NOT_REPRODUCED", "SUSPECTED"].includes(r.status) && ["CRITICAL", "HIGH", "MEDIUM"].includes(r.severity)
  && ["functional", "http", "network", "security", "data"].includes(r.category) && r.check_id !== "shape_latency_outlier";

export interface RunCoverage {
  /** Route templates the run opened (main browser, lanes, walk-through). */
  visited: Set<string>;
  /** Route templates where axe-core ran (full or targeted). */
  a11y: Set<string>;
  /** `METHOD host path` of requests that answered below 400. */
  okRequests: Set<string>;
  /** Normalized titles of test cases that passed; journey step names that passed. */
  passedCases: Set<string>; passedJourney: Set<string>;
  /** Route templates the cross-browser grid opened; Lighthouse measured; the login gate checked and found closed. */
  grid: Set<string>; perf: Set<string>; gateClosed: Set<string>;
  /** The explore engine ran (site-type and AI checks happen there). */
  explore: boolean;
  /** The second language, time zone and back/forward pass opened these route templates (environments.json). */
  environments?: Set<string>;
  /** Security check groups that ran: header, traffic, zap. */
  security?: Set<string>;
  /** Single security checks (check ids) that got no answer in this run although their group ran. */
  securityUnanswered?: Set<string>;
  /** The scanner rules that ran (check ids), when the run recorded them. */
  scannerRules?: Set<string>;
  /** The site's code was read in this run (repo.json): known-vulnerable packages and secrets were looked for. */
  code?: boolean;
  /** Database checks that ran (data.json) and telemetry series that answered (telemetry.json). */
  data?: Set<string>; telemetry?: Set<string>;
  /** Route templates where the keyboard, focus and reflow checks ran. */
  operated?: Set<string>;
  /** API operations (METHOD path as documented) the contract check judged. */
  contract?: Set<string>;
  /** Route templates where INP was measured (the run clicked something there). */
  interactions?: Set<string>;
  /** Off-site link targets (normalized) the link check got a definite answer for. */
  links?: Set<string>;
  /** Addresses opened again as a refresh does (refresh.json). */
  refreshed?: Set<string>;
  /** SEO checks that ran, and the route templates of the pages they read. */
  seo?: Set<string>; seoPages?: Set<string>;
}
export const emptyCoverage = (): RunCoverage => ({ visited: new Set(), a11y: new Set(), okRequests: new Set(), passedCases: new Set(), passedJourney: new Set(), grid: new Set(), perf: new Set(), gateClosed: new Set(), explore: false });
export interface RegistryRef { category: Category; check: string; element: string; route: string; pages: string[]; request?: Triaged["request"] }
/** True when this run checked the same place with the same kind of check (so not seeing the defect means it is gone). */
export function coveredBy(r: RegistryRef, c: RunCoverage): boolean {
  const any = (s: Set<string>) => (r.route !== "*" && s.has(r.route)) || r.pages.some((p) => s.has(p));
  switch (r.category) {
    case "accessibility": return /^(kbd_|reflow_)/.test(r.check) ? any(c.operated ?? new Set()) : any(c.a11y);
    case "performance": return r.check === "latency_interaction" ? any(c.interactions ?? new Set()) : any(c.perf);
    case "http": case "network": return r.check.startsWith("contract_") || r.check.startsWith("shape_") ? !!c.contract?.has(r.element) : r.check === "cross_browser" ? any(c.grid) : !!r.request && c.okRequests.has(`${r.request.method} ${r.request.host} ${r.request.path}`);
    case "console": return r.check === "cross_browser" ? any(c.grid) : any(c.visited);
    case "visual": return any(c.grid);
    case "security": if (/^\w+:(vulnerable_dependency|secret_in_the_code|development_packages)/.test(r.check)) return !!c.code;
      if (c.securityUnanswered?.has(r.check) || (r.check.startsWith("zap:") && c.scannerRules && !c.scannerRules.has(r.check))) return false;
      return r.check === "login_gate" ? any(c.gateClosed) : /^(header|traffic|zap|file|input):/.test(r.check) ? !!c.security?.has(r.check.split(":")[0]) : any(c.visited);
    case "content": case "ai": return c.explore;
    case "data": return !!c.data?.has(r.check);
    case "infrastructure": return !!c.telemetry?.has({ target_down: "targets_up", cpu_saturated: "cpu", server_errors: "error_ratio" }[r.check] ?? r.check);
    case "seo": return !!c.seo?.has(r.check) && (r.route === "*" && !/^(robots|sitemap)/.test(r.check) ? r.pages.some((p) => c.seoPages?.has(p)) : true);
    case "functional":
      if (r.check === "journey" || r.check === "unpaid_order") return c.passedJourney.has(r.element) || (r.check === "unpaid_order" && c.passedJourney.size > 0 && [...c.passedJourney].some((j) => /checkout/.test(j)));
      if (r.check === "signup") return c.passedJourney.has(`signup:${r.element}`);
      if (r.check.startsWith("routing/")) return any(c.refreshed ?? new Set());
      if (r.check === "offsite_link") return !!c.links?.has(r.element);
      if (r.check.startsWith("environment/")) return any(c.environments ?? new Set());
      return c.passedCases.has(r.element) || (r.check.includes("/") && any(c.visited) && c.explore);
  }
  return false;
}
