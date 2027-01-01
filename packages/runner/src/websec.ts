import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import { spawn } from "node:child_process";
import type { NetEntry } from "@qa/data/bus.ts";
import { pathOf } from "@qa/core/evidence.ts";
import { dockerStatus } from "./isolation/dockerstatus.ts";
import { isPrivateHost } from "@qa/core/scope.ts";

/**
 * Basic security check for a web run: OWASP ZAP baseline (passive scan, 1-minute spider, no attacks) in Docker,
 * response-header and cookie checks on the target, and checks on the traffic the run captured.
 * Findings are things to review and report; none of this is an active penetration test.
 */
export interface SecFinding { id: string; risk: "High" | "Medium" | "Low" | "Info"; title: string; where: string[]; description: string; solution: string; source: string; cwe?: string; falsePositive?: string }
export interface SecResult { findings: SecFinding[]; /** Alerts known to be false alarms, each with its reason: listed as such, not counted. */ dismissed?: SecFinding[]; zap: { ran: boolean; note: string; alerts: number; rules?: string[] }; checked: string[]; /** The exposed-file and security.txt checks were answered. */ filesChecked?: boolean; /** The site answered the header check, and the plain HTTP check. */ headersChecked?: boolean; plainHttpChecked?: boolean }
export interface PageNotes { tokenKeys: string[]; loginPostUrl?: string }

/** Pages whose job is to show code: documentation, guides, articles, and the text copies of them made for AI tools. */
export const DOC_PAGE = /(^|\/)(docs?|documentation|learn|guides?|tutorials?|blog|articles?|reference|examples?|handbook|wiki)(\/|$)|\/llms(-full)?\.txt$/i;
const CODE_ALERT = /^Source Code Disclosure\b/i;
/** Alerts that only say a public answer can be cached. The scan is signed out: everything it sees is public. */
const CACHE_ALERT = /^(Re-examine Cache-control Directives|(Non-)?Storable( (and|but) (Non-)?Cacheable)? Content)$/i;
/**
 * Alerts that are not problems, each with its reason. Code alerts match text that looks like code: on documentation that
 * is the content; anywhere else it stays a finding.
 */
export function dismissFalseAlarms(all: SecFinding[]): { findings: SecFinding[]; dismissed: SecFinding[] } {
  const cookieOf = (f: SecFinding) => /^Cookie "([^"]+)" without/.exec(f.title)?.[1] ?? "", shopify = all.some((f) => SHOPIFY_COOKIE.test(cookieOf(f)));
  const why = (f: SecFinding) => (SHOPIFY_COOKIE.test(cookieOf(f)) || (shopify && SHOPIFY_PLAIN_COOKIE.test(cookieOf(f))) ? "set by Shopify itself for visitor statistics, consent, language or currency; it holds no sign-in, and the shop cannot change it"
    : /^Secrets sent in the URL$/i.test(f.title) && f.where.length > 0 && f.where.every((w) => PLATFORM_SIGN_IN.test(w)) ? "Shopify's own \"Sign in with Shop\" step: Shopify builds this address, not the shop's code"
    : CODE_ALERT.test(f.title) && f.where.length > 0 && f.where.every((w) => DOC_PAGE.test(w)) ? "the matched text is a code example or prose on documentation pages, not leaked source code"
    : CACHE_ALERT.test(f.title) && f.source === "OWASP ZAP baseline" ? "the scan was signed out, so these are public pages: storing them in a cache is normal and makes the site faster"
    : f.risk === "Info" && /^Sub Resource Integrity/i.test(f.title) ? "only the Google Fonts stylesheet: it differs per browser, so a fixed hash would block the fonts"
    : f.risk === "Info" && f.source === "OWASP ZAP baseline" && OPTIONAL_HEADERS.some(([re]) => re.test(f.title)) ? "an optional header that most sites do not need, and that can break fonts, images or sign-in pop-ups" : undefined);
  return { findings: all.filter((f) => !why(f)), dismissed: all.flatMap((f) => { const falsePositive = why(f); return falsePositive ? [{ ...f, falsePositive }] : []; }) };
}
/** Cookies that the Shopify platform sets and that hold no sign-in. Its sign-in cookies (_shopify_essential, _secure_...) are not here on purpose. */
const SHOPIFY_COOKIE = /^(_shopify_(cmp|y|s|sa_p|sa_t|tm|tw|m|ga|fs|evids|analytics|marketing)|_tracking_consent)$/, SHOPIFY_PLAIN_COOKIE = /^(localization|cart_currency)$/;
/** An address of the platform's own sign-in, served on the shop's domain. */
const PLATFORM_SIGN_IN = /\/services\/login_with_shop(\/|$)/;
/** Optional isolation headers: ZAP rates them Low on every site, whether or not they would help. Stated as information, with what they do and may break. */
const OPTIONAL_HEADERS: [RegExp, string, string][] = [
  [/^Cross-Origin-Embedder-Policy/i, "An opt-in header that only pages using shared memory or precise timers (SharedArrayBuffer) need. With \"require-corp\", files from other sites that do not opt in (fonts, analytics, images, videos) are blocked.", "Do not add it unless a page needs cross-origin isolation."],
  [/^Cross-Origin-Opener-Policy/i, "An optional protection that stops other sites' windows from keeping a link to this page. It helps most on pages with accounts or private data.", "Optional: Cross-Origin-Opener-Policy: same-origin. Test sign-in or payment pop-ups first; they can stop working."],
  [/^Cross-Origin-Resource-Policy/i, "An optional protection that stops other sites from embedding this site's files. It helps most for files with private data.", "Optional: Cross-Origin-Resource-Policy: same-origin for private files. Leave it off images and files that other sites should be able to show."],
];

const RISK_ORDER = { High: 0, Medium: 1, Low: 2, Info: 3 } as const;
const strip = (h: string) => String(h ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** Asks up to three times, with a pause. Undefined: the site gave no answer (or only "temporarily unavailable"). */
export async function answered(ask: () => Promise<Response>, pauseMs = 3000): Promise<Response | undefined> {
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, pauseMs * i));
    const r = await ask().catch(() => undefined);
    if (r && ![429, 502, 503, 504].includes(r.status)) return r;
  }
  return undefined;
}
/** Header and cookie checks on one GET of the target (the same checks a browser's DevTools "Security" view would point at). */
export async function headerChecks(target: string, get: typeof fetch = fetch): Promise<SecFinding[] | undefined> {
  const out: SecFinding[] = [];
  // No answer is not a pass: asked three times, then reported as not checked (undefined).
  const res = await answered(() => get(target, { redirect: "follow", headers: { "user-agent": "AgenticQA-SecurityCheck/1.0" }, signal: AbortSignal.timeout(20_000) }));
  if (!res) return undefined;
  const h = (n: string) => res.headers.get(n) ?? "";
  const https = new URL(res.url || target).protocol === "https:", where = [pathOf(res.url || target)];
  const add = (risk: SecFinding["risk"], title: string, description: string, solution: string, cwe?: string) => out.push({ id: "", risk, title, where, description, solution, source: "Header check", cwe });
  const csp = h("content-security-policy");
  if (!csp) add("Medium", "Content Security Policy (CSP) header not set", "Without a CSP the browser will run any script injected into the page, so an XSS bug has full effect.", "Send a Content-Security-Policy header that allows only your own scripts and the payment/analytics hosts you use.", "693");
  if (!h("x-frame-options") && !/frame-ancestors/i.test(csp)) add("Medium", "Missing anti-clickjacking protection", "The site can be shown inside an invisible frame on another site and users tricked into clicking (login, pay).", "Send X-Frame-Options: DENY or CSP frame-ancestors 'none'.", "1021");
  if (!/nosniff/i.test(h("x-content-type-options"))) add("Low", "X-Content-Type-Options header missing", "Browsers may guess file types and run uploaded or misnamed files as scripts.", "Send X-Content-Type-Options: nosniff.", "693");
  if (https && !h("strict-transport-security")) add("Low", "Strict-Transport-Security (HSTS) not set", "Browsers may still try plain HTTP first, which can be intercepted.", "Send Strict-Transport-Security: max-age=31536000; includeSubDomains.", "319");
  if (!h("referrer-policy")) add("Info", "Referrer-Policy not set", "Full page URLs may be sent to other sites in the Referer header.", "Send Referrer-Policy: strict-origin-when-cross-origin.");
  const powered = h("x-powered-by"), server = h("server");
  if (powered || /\d/.test(server)) add("Low", "Server technology or version disclosed", `Response headers reveal ${[powered && `X-Powered-By: ${powered}`, /\d/.test(server) && `Server: ${server}`].filter(Boolean).join(", ")}.`, "Remove X-Powered-By and version numbers from the Server header.", "200");
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const name = c.split("=")[0], miss = [!/;\s*httponly/i.test(c) && "HttpOnly", https && !/;\s*secure/i.test(c) && "Secure", !/;\s*samesite=/i.test(c) && "SameSite"].filter(Boolean);
    if (miss.length) add("Medium", `Cookie "${name}" without ${miss.join(", ")}`, "Cookies without these flags can be read by scripts, sent over plain HTTP or sent with cross-site requests.", "Set HttpOnly, Secure and SameSite=Lax (or Strict) on session cookies.", "1004");
  }
  return out;
}

/**
 * Files that must never be public, read with one GET each (no attack, nothing changed). A finding needs the file's own
 * signature, not just a 200: many sites answer every path with their home page. The content is never stored.
 * Plus /.well-known/security.txt (RFC 9116): how to report a vulnerability (Info when missing).
 */
export const EXPOSED: { path: string; title: string; risk: SecFinding["risk"]; sig: RegExp; why: string; fix: string; cwe: string }[] = [
  { path: "/.git/HEAD", title: "Git repository exposed (/.git)", risk: "High", sig: /^ref: refs\/|^[0-9a-f]{40}\s*$/m, why: "The site's source code and its history (often with passwords and keys) can be downloaded.", fix: "Block /.git on the web server and deploy without the .git folder.", cwe: "527" },
  { path: "/.env", title: "Environment file exposed (/.env)", risk: "High", sig: /^(?!\s*<)\s*[A-Z][A-Z0-9_]{2,}\s*=.*\n\s*[A-Z][A-Z0-9_]{2,}\s*=/m, why: "Configuration with database passwords and API keys can be read by anyone.", fix: "Remove .env from the web root and block dot-files on the web server.", cwe: "538" },
  { path: "/.DS_Store", title: "macOS folder index exposed (/.DS_Store)", risk: "Low", sig: /Bud1/, why: "It lists the files in the folder, including ones not linked from the site.", fix: "Delete .DS_Store files from the server and block dot-files.", cwe: "538" },
  { path: "/server-status", title: "Web server status page exposed (/server-status)", risk: "Medium", sig: /Apache Server Status|Server uptime/i, why: "It shows the requests being served, client addresses and internal paths.", fix: "Restrict /server-status to localhost or remove mod_status.", cwe: "200" },
];
export async function exposureChecks(target: string, f: typeof fetch = fetch): Promise<SecFinding[] | undefined> {
  const out: SecFinding[] = [], origin = new URL(target).origin;
  const get = (p: string) => f(new URL(p, origin).toString(), { redirect: "manual", headers: { "user-agent": "AgenticQA-SecurityCheck/1.0" }, signal: AbortSignal.timeout(15_000) })
    .then(async (r) => ({ status: r.status, text: r.status === 200 ? (await r.text().catch(() => "")).slice(0, 4000) : "" }), () => ({ status: 0, text: "" }));
  for (const e of EXPOSED) {
    const r = await get(e.path);
    if (r.status === 200 && e.sig.test(r.text)) out.push({ id: "", risk: e.risk, title: e.title, where: [e.path], description: `${e.why} GET ${e.path} answered 200 with the file's own content (not shown here).`, solution: e.fix, source: "File check", cwe: e.cwe });
  }
  let st = await get("/.well-known/security.txt"); if (!st.status) st = await get("/.well-known/security.txt");
  if (!st.status) return out.length ? out : undefined; // no answer: a missing file is not claimed
  if (!(st.status === 200 && /^\s*Contact\s*:/im.test(st.text))) out.push({ id: "", risk: "Info", title: "No security.txt (RFC 9116)", where: ["/.well-known/security.txt"], description: "Security researchers have no published way to report a vulnerability.", solution: "Publish /.well-known/security.txt with a Contact: line and an Expires: date.", source: "File check" });
  return out;
}

/** Checks on the traffic and page state captured during the run. */
export function trafficChecks(target: string, net: NetEntry[], notes: PageNotes): SecFinding[] {
  const out: SecFinding[] = [];
  const add = (risk: SecFinding["risk"], title: string, where: string[], description: string, solution: string, cwe?: string) => out.push({ id: "", risk, title, where: [...new Set(where)].slice(0, 6), description, solution, source: "Traffic check", cwe });
  // Only the site's own responses are judged (a third-party API's content is not the site's disclosure).
  const site = (() => { try { return new URL(target).hostname.replace(/^www\./, ""); } catch { return ""; } })();
  const own = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return false; } };
  const mine = net.filter((n) => own(n.url));
  // Error disclosure (CWE-209), as in ZAP's Application Error Disclosure rule: an unmistakable stack trace or driver
  // message anywhere, or a generic "stack" field only in an error response (4xx/5xx).
  const TRACE = /buffering timed out|Mongo(ose|Server|Network)?Error|ECONNREFUSED|\bat [\w.<>$]+ \([^)\s]*\.(js|ts|mjs|cjs):\d+:\d+\)|SQLSTATE\[|syntax error at or near|Traceback \(most recent call last\)|Exception in thread "|java\.lang\.\w+Exception/;
  const leak = mine.filter((n) => TRACE.test(n.responseBody ?? "") || (n.status >= 400 && /"(stack|stackTrace|trace)"\s*:\s*"/.test(n.responseBody ?? "")));
  if (leak.length) add("Medium", "Internal error details exposed to users (database / stack messages)", leak.map((n) => `${n.method} ${pathOf(n.url)}`),
    `API responses contain raw internal error text, e.g. "${(leak[0].responseBody ?? "").slice(0, 120)}". This reveals the technology and internals to anyone and is shown to users.`,
    "Log the details on the server and return a generic message with an error ID; never send driver or stack messages to the client.", "209");
  const ok200 = mine.filter((n) => n.status >= 200 && n.status < 300 && (n.type === "xhr" || n.type === "fetch") && /"success"\s*:\s*false/.test(n.responseBody ?? ""));
  if (ok200.length) add("Low", "API reports failures with HTTP 200", ok200.map((n) => `${n.method} ${pathOf(n.url)}`), "Failed operations answer with status 200 and success:false, so monitoring, caches and clients treat them as successes.", "Return 4xx/5xx status codes for failures.", "754");
  const corsAll = mine.filter((n) => (n.type === "xhr" || n.type === "fetch") && n.responseHeaders?.["access-control-allow-origin"] === "*" && /user|login|order|cart|account|profile/i.test(n.url));
  if (corsAll.length) add("Low", "Wildcard CORS on account/order APIs", corsAll.map((n) => `${n.method} ${pathOf(n.url)}`), "These APIs allow any website to call them from a visitor's browser (Access-Control-Allow-Origin: *). With token-based auth this widens the impact of a stolen token.", "Allow only your own front-end origin on user, cart and order APIs.", "942");
  if (target.startsWith("https:")) {
    const mixed = net.filter((n) => n.url.startsWith("http:"));
    if (mixed.length) add("Medium", "Mixed content: resources loaded over plain HTTP", mixed.map((n) => n.url), "Parts of the HTTPS page load over HTTP and can be read or changed in transit.", "Load every resource over HTTPS.", "319");
  }
  // The platform's own sign-in step never hides or joins a real one: it is named only when it is all there is (and then dismissed with its reason).
  const inUrl = net.filter((n) => /[?&](password|pass|pwd|token|access_token|secret)=/i.test(n.url)), real = inUrl.filter((n) => !(own(n.url) && PLATFORM_SIGN_IN.test(pathOf(n.url)))), secretUrl = real.length ? real : inUrl;
  if (secretUrl.length) add("High", "Secrets sent in the URL", secretUrl.map((n) => `${n.method} ${pathOf(n.url)}`), "Passwords or tokens in URLs end up in browser history, server logs and Referer headers.", "Send them in the request body or headers.", "598");
  if (notes.loginPostUrl && notes.loginPostUrl.startsWith("http:") && !isPrivateHost(new URL(notes.loginPostUrl).hostname)) add("High", "Login sent over plain HTTP", [pathOf(notes.loginPostUrl)], "The password is sent unencrypted.", "Serve the login API over HTTPS only.", "319");
  if (notes.tokenKeys.length) add("Low", "Session token stored in localStorage", notes.tokenKeys.map((k) => `localStorage["${k}"]`), "Any script on the page (including one injected through an XSS bug or a compromised third-party script) can read the token and take over the session.", "Prefer an HttpOnly, Secure, SameSite cookie for the session; if a token must stay in storage, keep it short-lived and add a CSP.", "922");
  return out;
}

/** The first pages of an alert. For code alerts, pages that are not documentation come first, so the cut never hides one. */
const wherePaths = (name: string, paths: string[]) => { const u = [...new Set(paths)]; return (CODE_ALERT.test(name) ? u.sort((a, b) => Number(DOC_PAGE.test(a)) - Number(DOC_PAGE.test(b))) : u).slice(0, 6); };
export interface ZapReport { site?: { alerts?: { name: string; riskcode: string; desc: string; solution: string; cweid?: string; /** ZAP lists only a few of the pages. */ systemic?: boolean; instances?: { uri: string; evidence?: string }[] }[] }[] }
/** ZAP's report as findings. Its integrity alert on Google Fonts is information: that stylesheet differs per browser, so a fixed hash would block it. */
export function zapFindings(z: ZapReport): SecFinding[] {
  const out: SecFinding[] = [];
  for (const site of z.site ?? []) for (const a of site.alerts ?? []) {
    const list = a.instances ?? [], risk = (({ "3": "High", "2": "Medium", "1": "Low" } as Record<string, SecFinding["risk"]>)[a.riskcode] ?? "Info");
    const where = wherePaths(a.name, list.map((x) => pathOf(x.uri)));
    if (CODE_ALERT.test(a.name) && a.systemic) where.splice(5, 1, "(and pages the scanner did not list)");
    const fonts = /^Sub Resource Integrity/i.test(a.name) && list.length > 0 && list.every((x) => /(href|src)=["']https:\/\/fonts\.googleapis\.com\//i.test(x.evidence ?? ""));
    const optional = OPTIONAL_HEADERS.find(([re]) => re.test(a.name));
    out.push({ id: "", risk: fonts || optional ? "Info" : risk, title: a.name, where, source: "OWASP ZAP baseline", cwe: a.cweid && a.cweid !== "-1" ? a.cweid : undefined,
      description: fonts ? "Every listed case is the Google Fonts stylesheet. Google sends different contents to different browsers, so an integrity hash would block the fonts for some visitors: do not add one." : optional?.[1] ?? strip(a.desc).slice(0, 500),
      solution: fonts ? "Nothing is required. To remove the dependency on Google, host the font files on your own site." : optional?.[2] ?? strip(a.solution).slice(0, 400) });
  }
  return out;
}
export interface ZapResult { ran: boolean; note: string; findings: SecFinding[]; /** The rules that ran, by name. */ rules?: string[] }
/** ZAP's log names every rule that ran, with its result. An alert whose rule did not run is not "gone". */
export const zapRules = (log: string) => [...new Set([...log.matchAll(/^(?:PASS|INFO|IGNORE|(?:WARN|FAIL)-(?:NEW|INPROG)): (.+?) \[\d+\]/gm)].map((m) => m[1]))];
/**
 * OWASP ZAP baseline in Docker (passive): returns alerts as findings. The container is named so that a timeout or
 * a stopped run removes it (stopping the docker command alone leaves the container running). ZAP limits itself to
 * a 1-minute spider and 3 minutes of passive scanning (-m 1 -T 3).
 */
export async function zapBaseline(target: string, outDir: string, timeoutMs: number, signal?: AbortSignal): Promise<ZapResult> {
  if (process.env.QA_ZAP === "0") return { ran: false, note: "OWASP ZAP was turned off for this run (QA_ZAP=0).", findings: [] };
  const docker = await dockerStatus();
  if (!docker.ok) return { ran: false, note: `OWASP ZAP did not run: ${docker.reason}. Check that Docker Desktop is running, then run the test again.`, findings: [] };
  const dir = path.join(outDir, "zap"); fs.mkdirSync(dir, { recursive: true });
  const url = target.replace(/\/\/(localhost|127\.0\.0\.1)/, "//host.docker.internal");
  const args = ["run", "--rm", "--label", "qa.managed=1", "--label", "qa.kind=zap", "--label", `qa.created=${Math.floor(Date.now() / 1000)}`, "--label", "qa.max_runtime_s=900", "--user", "root", "--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--security-opt", "no-new-privileges", "--memory", "1200m", "--cpus", "2", "-e", "PYTHONUNBUFFERED=1", "--pids-limit", "512",
    "--add-host", "host.docker.internal:host-gateway", "-v", `${dir}:/zap/wrk:rw`, "ghcr.io/zaproxy/zaproxy:stable", "zap-baseline.py", "-t", url, "-J", "zap.json", "-m", "1", "-T", "3", "-I", "-z", "-silent"]; // -silent: no add-on download before every scan (it took minutes, or never ended)
  const name = `qa-zap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  args.splice(1, 0, "--name", name);
  const log = await new Promise<string>((resolve) => {
    const p = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] }); let buf = "";
    p.stdout.on("data", (d) => (buf += d)); p.stderr.on("data", (d) => (buf += d));
    const stop = (why: string) => { buf += `\n[${why}]`; p.kill(); spawn("docker", ["rm", "-f", name], { stdio: "ignore" }).on("error", () => {}); };
    const t = setTimeout(() => stop("timed out"), timeoutMs);
    const onAbort = () => stop("stopped with the run");
    signal?.addEventListener("abort", onAbort, { once: true });
    p.on("close", () => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); resolve(buf); });
    p.on("error", (e) => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); resolve(`${buf}\n${e.message}`); });
  });
  writeSteady(path.join(dir, "zap.log"), log);
  const f = path.join(dir, "zap.json");
  if (!fs.existsSync(f)) return { ran: false, note: `OWASP ZAP did not produce a report${/timed out/.test(log) ? " in time" : ""} (see zap/zap.log).`, findings: [] };
  const findings = zapFindings(JSON.parse(fs.readFileSync(f, "utf8")) as ZapReport);
  return { ran: true, note: `OWASP ZAP baseline ran (passive scan, 1-minute spider): ${findings.length} alert type(s).`, findings, rules: zapRules(log) };
}

/** The scan's result, waited for at most waitMs more; then it is stopped and reported as not finished (never as clean). */
export async function zapWithin(scan: Promise<ZapResult>, waitMs: number, stop: () => void): Promise<ZapResult> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ZapResult>((r) => { t = setTimeout(() => { stop(); r({ ran: false, note: "OWASP ZAP did not finish in the time this scan depth gives it, so its rules were not checked in this run. A Standard scan waits for it.", findings: [] }); }, waitMs); });
  return Promise.race([scan, late]).finally(() => clearTimeout(t));
}

/** Same issue from ZAP and our header check: keep one, mark both sources. */
const KEY: [RegExp, string][] = [[/content security policy|csp/i, "csp"], [/clickjacking|x-frame/i, "frame"], [/x-content-type/i, "nosniff"], [/strict-transport|hsts/i, "hsts"], [/x-powered-by|server leaks|version (information )?disclos|technology or version/i, "server"]];
const keyOf = (t: string) => KEY.find(([re]) => re.test(t))?.[1];

/** An https site must not also answer on plain http: visitors who type the address stay on a connection anyone can read or change. */
export async function plainHttpCheck(target: string, get: typeof fetch = fetch, pauseMs = 3000): Promise<SecFinding[] | undefined> {
  const u = new URL(target); if (u.protocol !== "https:" || u.port) return [];
  u.protocol = "http:"; u.search = "";
  let next = u.toString();
  for (let i = 0; i < 4; i++) {
    let refused = false;
    const r = await answered(() => get(next, { redirect: "manual", headers: { "user-agent": "AgenticQA-SecurityCheck/1.0" }, signal: AbortSignal.timeout(15_000) })
      .catch((e: Error & { cause?: { code?: string } }) => { refused = e.cause?.code === "ECONNREFUSED"; if (refused) return new Response(null, { status: 404 }); throw e; }), pauseMs);
    if (!r) return undefined; // no answer: not known
    if (refused || r.status >= 400) return []; // http is closed, or refuses
    const to = r.status >= 300 ? r.headers.get("location") : undefined;
    if (!to) return r.status >= 300 ? [] : [{ id: "", risk: "Medium", title: "Site opens over plain HTTP without switching to HTTPS", where: [u.pathname], source: "Header check", cwe: "319",
      description: `${next} answers with the page itself (HTTP ${r.status}) instead of sending visitors to https. On a shared network, someone could read or change what they see.`,
      solution: "Redirect every http:// address to https:// (on Cloudflare: SSL/TLS, Edge Certificates, Always Use HTTPS). Then add Strict-Transport-Security." }];
    next = new URL(to, next).toString(); if (next.startsWith("https:")) return [];
  }
  return [];
}

export async function securityCheck(target: string, outDir: string, net: NetEntry[], notes: PageNotes, o: { zapTimeoutMs?: number; zap?: Promise<ZapResult> } = {}): Promise<SecResult> {
  // o.zap: a scan the runner started at the beginning of the run (it only needs the public site)
  const [hdr, plain, zap, files] = await Promise.all([headerChecks(target), plainHttpCheck(target).catch(() => undefined), o.zap ?? zapBaseline(target, outDir, o.zapTimeoutMs ?? 480_000), exposureChecks(target).catch(() => undefined)]);
  const traffic = trafficChecks(target, net, notes);
  const merged: SecFinding[] = [];
  for (const f of [...zap.findings, ...(hdr ?? []), ...(plain ?? []), ...traffic, ...(files ?? [])]) {
    const k = keyOf(f.title), same = k ? merged.find((m) => keyOf(m.title) === k) : undefined;
    if (same) { if (!same.source.includes(f.source)) same.source += ` + ${f.source}`; same.where = [...new Set([...same.where, ...f.where])].slice(0, 6); continue; }
    merged.push({ ...f });
  }
  merged.sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk]);
  const { findings, dismissed } = dismissFalseAlarms(merged);
  findings.forEach((f, i) => (f.id = `S${i + 1}`));
  const left = dismissed.length ? ` Left out as a false alarm: ${dismissed.map((f) => `${f.title} (${f.falsePositive})`).join("; ")}.` : "";
  const silent = [!hdr && "headers", !plain && "plain HTTP", !files && "exposed files"].filter(Boolean);
  if (silent.length) zap.note += ` The site did not answer these checks, so they say nothing either way: ${silent.join(", ")}.`;
  const res: SecResult = { findings, headersChecked: !!hdr, plainHttpChecked: !!plain, ...(dismissed.length ? { dismissed } : {}), zap: { ran: zap.ran, note: zap.note + left, alerts: zap.findings.length, ...(zap.rules?.length ? { rules: zap.rules } : {}) },
    checked: ["OWASP ZAP baseline (passive)", "Security headers and cookies", "Plain HTTP moves to HTTPS", "Error details in API responses", "Failures returned as HTTP 200", "CORS on account APIs", "Mixed content", "Secrets in URLs", "Session token storage", "Exposed files (.git, .env, .DS_Store, server-status)", "security.txt (RFC 9116)"], filesChecked: !!files };
  writeSteady(path.join(outDir, "security.json"), JSON.stringify(res, null, 2));
  return res;
}
