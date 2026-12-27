import { PolicyBlocked, validateSecurityScope, type SecurityScope } from "@qa/core/safety-policy.ts";
import type { SecFinding } from "./websec.ts";

/**
 * Input security (spec 4.8), an ACTIVE check: it sends input the site did not ask for, so it runs only with a current,
 * written authorization for the host (safety-policy.ts: SecurityScope mode "active" with an authorization id and an
 * expiry). Without one it does nothing and says why.
 *
 * What it does: for each query parameter the site itself uses in its links (search, filters, pages), one GET with the
 * parameter set to a harmless marker (`qa"'<x-qa-NNNN>`). If the answer contains the marker's tag unescaped, the input
 * is reflected into the page as HTML: a likely cross-site-scripting hole (CWE-79). No script is ever sent or run, no
 * form is submitted, nothing is written. At most `max` requests (default 20), one at a time.
 */
export interface InputProbeResult { ran: boolean; note: string; probed: string[]; findings: SecFinding[] }

/** Distinct (path, parameter) pairs of the site's own links with a query string. */
export function probeTargets(origin: string, hrefs: string[], max = 20): { url: URL; param: string }[] {
  const o = new URL(origin), seen = new Set<string>(), out: { url: URL; param: string }[] = [];
  for (const h of hrefs) {
    let u: URL; try { u = new URL(h, origin); } catch { continue; }
    if (u.hostname.replace(/^www\./, "") !== o.hostname.replace(/^www\./, "")) continue;
    for (const p of u.searchParams.keys()) {
      const k = `${u.pathname}?${p}`; if (seen.has(k)) continue; seen.add(k);
      out.push({ url: u, param: p }); if (out.length >= max) return out;
    }
  }
  return out;
}

/** Parameters that name where to send the visitor next. */
export const REDIRECT_PARAM = /^(redirect|redirect_?uri|return|return_?to|returnurl|next|url|continue|dest|destination|target|goto|callback|forward)$/i;
/** A destination on a domain that never resolves (RFC 2606 .invalid): nothing is contacted. */
export const REDIRECT_PROBE = "https://qa-redirect-probe.invalid/";

/** Database error messages (MySQL, PostgreSQL, SQLite, SQL Server, Oracle, generic). Pure. */
export const SQL_ERROR = /You have an error in your SQL syntax|mysql_fetch|mysqli?_|MySQL server version|PostgreSQL.*ERROR|valid PostgreSQL result|Npgsql\.|SQLSTATE\[|SQLite\/JDBCDriver|SQLite\.Exception|System\.Data\.SQLite|ORA-\d{5}|Microsoft OLE DB Provider for SQL Server|Unclosed quotation mark after the character string|Incorrect syntax near/i;

/**
 * One quote in the parameter. Reported only when the quote causes a database error that the normal value does not.
 * Returns the matched error text, or undefined.
 */
export async function sqlErrorCheck(t: { url: URL; param: string }, o: { fetchImpl?: typeof fetch } = {}): Promise<string | undefined> {
  const f = o.fetchImpl ?? fetch;
  const get = async (value: string) => {
    const u = new URL(t.url); u.searchParams.set(t.param, value);
    return f(u.toString(), { redirect: "follow", headers: { "user-agent": "AgenticQA-InputCheck/1.0", accept: "text/html" }, signal: AbortSignal.timeout(15_000) })
      .then(async (x) => (await x.text().catch(() => "")).slice(0, 300_000), () => "");
  };
  const normal = await get("1");
  const quoted = await get("1'\"");
  const m = SQL_ERROR.exec(quoted);
  if (!m || SQL_ERROR.test(normal)) return undefined;
  return m[0].slice(0, 80);
}

export async function inputReflection(origin: string, hrefs: string[], scope: SecurityScope | undefined, o: { max?: number; fetchImpl?: typeof fetch; now?: number } = {}): Promise<InputProbeResult> {
  if (!scope || scope.mode !== "active") return { ran: false, note: "not run: input testing is active testing and needs a written authorization for this site (an active security scope in the plan)", probed: [], findings: [] };
  try { validateSecurityScope(scope, new URL(origin), o.now); } catch (e) { return { ran: false, note: `not run: ${(e as PolicyBlocked).message}`, probed: [], findings: [] }; }
  const f = o.fetchImpl ?? fetch, targets = probeTargets(origin, hrefs, o.max ?? 20), findings: SecFinding[] = [], probed: string[] = [];
  for (const [i, t] of targets.entries()) {
    const tag = `x-qa-${1000 + i}`, marker = `qa"'<${tag}>`, u = new URL(t.url); u.searchParams.set(t.param, marker);
    const where = `${u.pathname}?${t.param}=`;
    probed.push(where);
    const r = await f(u.toString(), { redirect: "follow", headers: { "user-agent": "AgenticQA-InputCheck/1.0", accept: "text/html" }, signal: AbortSignal.timeout(15_000) })
      .then(async (x) => ({ type: x.headers.get("content-type") ?? "", text: (await x.text().catch(() => "")).slice(0, 500_000) }), () => undefined);
    const html = !!r && /html/i.test(r.type);
    // Redirect check first: it does not depend on the page's type (a redirect has no HTML of its own).
    if (REDIRECT_PARAM.test(t.param)) {
      const ru = new URL(t.url); ru.searchParams.set(t.param, REDIRECT_PROBE);
      const loc = await f(ru.toString(), { redirect: "manual", headers: { "user-agent": "AgenticQA-InputCheck/1.0" }, signal: AbortSignal.timeout(10_000) })
        .then((x) => x.headers.get("location") ?? "", () => "");
      if (loc.startsWith(REDIRECT_PROBE)) findings.push({ id: "", risk: "Medium", title: "Open redirect: the site sends visitors to any address", where: [where], source: "Input check", cwe: "601",
        description: `The parameter "${t.param}" on ${u.pathname} sends the visitor to the address given in it (${REDIRECT_PROBE} was accepted). A link with that parameter could send people to a phishing site.`,
        solution: "Only allow redirects to a fixed list of your own pages (or relative paths), and refuse anything else." });
    }
    if (!html) continue;
    // Error-based SQL check: one quote in the parameter. A database error that the normal value does not cause is a sign
    // the input reaches a query unescaped (CWE-89). One request each, read-only; no data is read or changed.
    const sqlSeen = await sqlErrorCheck(t, { fetchImpl: o.fetchImpl });
    if (sqlSeen) findings.push({ id: "", risk: "High", title: "Database error when a quote is put in an input (possible SQL injection)", where: [where], source: "Input check", cwe: "89",
      description: `Putting a single quote into "${t.param}" on ${u.pathname} made the page show a database error (${sqlSeen}); the normal value does not. The input is probably put into a query without parameters.`,
      solution: "Use parameterised queries (never string concatenation), and show a generic error page instead of database messages." });
    if (r!.text.includes(`<${tag}>`)) findings.push({ id: "", risk: "High", title: "Input reflected into the page without escaping", where: [where], source: "Input check", cwe: "79",
      description: `The value of "${t.param}" on ${u.pathname} is written into the page as HTML (a harmless marker tag came back unescaped). A link with a script in that parameter would run in the visitor's browser (reflected XSS).`,
      solution: "Encode user input for the context it is written into (HTML-escape < > \" ' &), and add a Content Security Policy." });
  }
  return { ran: true, note: `${probed.length} parameter(s) probed with a harmless marker; ${findings.length} reflected without escaping`, probed, findings };
}
