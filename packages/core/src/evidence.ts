import type { Defect, NetEntry } from "@qa/data/bus.ts";

/**
 * Evidence for one defect, shared by the panel images and the Jira report: the related request, the console lines
 * around it, server-side request IDs, and a rules-based root-cause hypothesis (replaced by the AI's when available).
 */
export interface ConsoleMsg { type: "error" | "warning" | "log" | "info" | "debug" | "exception"; text: string; at: string; source?: string }
export interface Rca { cause: string; sourceFile: string; confidence: "Low" | "Medium" | "High"; fix: string; verifyTest: string; by: "rules" | string;
  /** The AI's view when the rules recognised a specific pattern: shown as a second opinion, it does not replace them. */
  second?: { cause: string; fix: string; confidence: string; by: string } }

const WINDOW_MS = 30_000;
export const pathOf = (u: string) => { try { const x = new URL(u); return x.pathname + (x.search.length > 1 && x.search.length < 60 ? x.search : ""); } catch { return u; } };

/** The request a defect is about: its own, or (for an on-page error) the response that carried the same message. */
export function relatedRequest(d: Defect, net: NetEntry[]): NetEntry | undefined {
  if (d.requestId) return net.find((n) => n.id === d.requestId);
  // A failed login or sign-up: the POST that the form sent just before the defect was recorded.
  if (/^(Login|Sign-up)/.test(d.title)) {
    const t = Date.parse(d.at);
    return [...net].reverse().find((n) => n.method === "POST" && /login|signin|sign-in|register|signup|sign-up|auth|session|user/i.test(n.url) && Date.parse(n.startedAt) <= t && t - Date.parse(n.startedAt) <= 60_000);
  }
  if (d.kind === "ui_error" || d.kind === "console_error" || d.kind === "page_error") {
    const needle = d.detail.replace(/^.*?:\s*/, "").slice(0, 40).trim();
    if (needle.length >= 12) return net.find((n) => n.responseBody?.includes(needle)) ?? net.find((n) => n.responseBody?.includes(d.detail.slice(0, 40)));
  }
  return undefined;
}
const near = (iso: string, at: string, ms = WINDOW_MS) => Math.abs(Date.parse(iso) - Date.parse(at)) <= ms;
/** Console errors and warnings within 30 s of the defect (most relevant last), at most `max`. */
export function consoleAround(d: Defect, msgs: ConsoleMsg[], max = 20): ConsoleMsg[] {
  return msgs.filter((m) => (m.type === "error" || m.type === "warning" || m.type === "exception") && near(m.at, d.at)).slice(-max);
}
/** Requests within 30 s of the defect, the related one always included. */
export function requestsAround(d: Defect, net: NetEntry[], related?: NetEntry, max = 18): NetEntry[] {
  const rows = net.filter((n) => near(n.startedAt, d.at));
  const pick = rows.filter((n) => n.type === "xhr" || n.type === "fetch" || n.type === "document" || n.status >= 400 || n.status === 0);
  const list = (pick.length ? pick : rows).slice(-max);
  if (related && !list.some((n) => n.id === related.id)) list.push(related);
  return list.sort((a, b) => a.id - b.id);
}
/** Headers that let someone find the matching server log line. */
const ID_HEADERS = ["x-request-id", "x-correlation-id", "x-vercel-id", "x-amzn-requestid", "x-amz-cf-id", "cf-ray", "traceparent", "x-trace-id", "x-cloud-trace-context", "x-render-request-id"];
export function serverRequestIds(r?: NetEntry): string[] {
  if (!r?.responseHeaders) return [];
  return Object.entries(r.responseHeaders).filter(([k, v]) => ID_HEADERS.includes(k.toLowerCase()) && v && v !== "[redacted]").map(([k, v]) => `${k}: ${v}`);
}
const isApiFailure200 = (r?: NetEntry) => !!r && r.status >= 200 && r.status < 300 && /"success"\s*:\s*false|"error"\s*:/.test(r.responseBody ?? "");

/** A cautious, rules-based root-cause hypothesis from the captured evidence. */
export function rulesRca(d: Defect, r: NetEntry | undefined, consoleLines: ConsoleMsg[]): Rca {
  const body = r?.responseBody ?? "", where = r ? `${r.method} ${pathOf(r.url)}` : pathOf(d.url);
  const srcLine = consoleLines.find((c) => c.type === "error" && c.source)?.source;
  const verifyApi = r ? `Load ${pathOf(d.url)} and assert that ${where} returns a 2xx status within 3 s and the page shows no error message.` : `Load ${pathOf(d.url)} and assert the failing check passes.`;
  const two00 = isApiFailure200(r) ? " The API also reports the failure with HTTP 200, which hides it from monitoring and clients." : "";
  if (/buffering timed out|MongooseServerSelectionError|MongoNetworkError|ECONNREFUSED|ETIMEDOUT|connection (refused|timed out)|getaddrinfo/i.test(body + d.detail))
    return { by: "rules", confidence: "Medium",
      cause: `The backend could not reach its database: the query behind ${where} waited for a connection and timed out.${two00}`,
      sourceFile: `Backend handler for ${r ? pathOf(r.url) : "this endpoint"} and the database connection setup (front-end caller: ${r?.initiator ?? srcLine ?? "unknown"}).`,
      fix: "Check the database connection string and network access for the hosting platform (for MongoDB Atlas: the IP access list), open the connection before handling requests, and return HTTP 5xx with a user-friendly message instead of the raw database error.",
      verifyTest: `${verifyApi} Add an API test that simulates the database being down and expects a 5xx status and a generic message.` };
  if (d.kind === "http_5xx" || (r && r.status >= 500))
    return { by: "rules", confidence: "Low", cause: `Unhandled server error in ${where} (HTTP ${r?.status ?? 500}).${body ? " The response body is in the Network evidence." : ""}`,
      sourceFile: `Backend handler for ${r ? pathOf(r.url) : pathOf(d.url)}${r?.initiator ? ` (called from ${r.initiator})` : ""}.`,
      fix: "Find the server log line with the request ID below, fix the exception, and return a clear error message.", verifyTest: verifyApi };
  if (r && (r.status === 401 || r.status === 403))
    return { by: "rules", confidence: "Medium", cause: `${where} rejects the request as unauthenticated or forbidden (HTTP ${r.status}).`, sourceFile: `Auth check for ${pathOf(r.url)}${r.initiator ? `; caller ${r.initiator}` : ""}.`,
      fix: "Send the session token with the request or allow this route for signed-out users, and show a sign-in prompt instead of an error.", verifyTest: verifyApi };
  if (r && r.status === 404)
    return { by: "rules", confidence: "Medium", cause: `${where} does not exist on the server (HTTP 404).`, sourceFile: `The caller ${r.initiator ?? srcLine ?? pathOf(d.url)} uses a wrong or removed URL.`,
      fix: "Correct the URL in the caller or restore the route/file.", verifyTest: verifyApi };
  if (isApiFailure200(r))
    return { by: "rules", confidence: "Medium", cause: `${where} answers HTTP ${r!.status} but its body reports a failure.${two00}`, sourceFile: `Backend handler for ${pathOf(r!.url)}.`,
      fix: "Return an error status (4xx/5xx) when the operation fails and show users a friendly message.", verifyTest: verifyApi };
  if (d.kind === "request_failed")
    return { by: "rules", confidence: "Low", cause: `The browser could not complete ${where}: ${d.detail} (CORS, DNS, TLS or a blocked/cancelled request).`, sourceFile: r?.initiator ?? "Caller of the request.",
      fix: "Check the API host, CORS headers and certificate for this origin.", verifyTest: verifyApi };
  if (d.kind === "console_error" || d.kind === "page_error") {
    const top = (d.detail.match(/\(?((?:https?:\/\/|\/)[^\s)]+:\d+:\d+)\)?/)?.[1]) ?? srcLine;
    const nullRead = /Cannot read propert(y|ies) of (undefined|null)|is not a function|undefined is not an object/i.test(d.detail);
    return { by: "rules", confidence: nullRead ? "Medium" : "Low",
      cause: nullRead ? "Front-end code uses data that is missing (undefined/null), usually because an API returned an unexpected shape or failed." : `JavaScript error on ${pathOf(d.url)}: ${d.detail.split("\n")[0].slice(0, 160)}`,
      sourceFile: top ? `${top} (bundled file; the source map gives the original file and line)` : "Not reported by the browser.",
      fix: nullRead ? "Guard the code against missing data and handle the failed API response." : "Fix the error at the reported location.", verifyTest: `Load ${pathOf(d.url)} and assert there are no console errors.` };
  }
  if (/^Slow page/.test(d.title))
    return { by: "rules", confidence: r ? "Medium" : "Low", cause: r ? `The page waits for ${where}, which took ${(r.ms / 1000).toFixed(1)} s.` : "Requests on the page take more than 10 s to settle.",
      sourceFile: r ? `Backend handler for ${pathOf(r.url)}${r.initiator ? `; called from ${r.initiator}` : ""}.` : "Not identified.",
      fix: "Speed up or cache the slow endpoint, add a timeout with a fallback in the UI, and load non-critical data after the page renders.", verifyTest: `Load ${pathOf(d.url)} and assert all requests settle within 10 s (and ${r ? where : "the API"} answers within 3 s).` };
  if (/Broken image/.test(d.title))
    return { by: "rules", confidence: "Medium", cause: "Image files referenced by the page do not load (missing file, wrong path or blocked host).", sourceFile: `Component that renders the images on ${pathOf(d.url)}; URLs in the Actual result.`,
      fix: "Fix the image paths or upload the missing files, and add a fallback image.", verifyTest: `Load ${pathOf(d.url)} and assert every <img> has loaded (naturalWidth > 0).` };
  if (/Login/.test(d.title))
    return { by: "rules", confidence: "Low", cause: "Signing in with the test account did not leave the login page (wrong account, failing login API, or a form the runner could not submit).", sourceFile: "Login form and the login API handler.",
      fix: "Check the login API response in the Network evidence and the test account.", verifyTest: "Sign in with the test account and assert the account page opens." };
  if (d.kind === "expectation_failed")
    return { by: "rules", confidence: "Low", cause: `The page did not meet the expectation: ${d.detail.split(" (verdict by")[0]}`, sourceFile: `Page ${pathOf(d.url)}.`,
      fix: "Confirm the expected behaviour with the product owner, then adjust the page or the expectation.", verifyTest: `Re-run the check "${d.title.replace(/^(Expectation|AI check) not met:\s*/, "")}".` };
  return { by: "rules", confidence: "Low", cause: d.detail.slice(0, 300) || d.title, sourceFile: "Not identified.", fix: "Investigate with the evidence below.", verifyTest: `Re-run the run's check on ${pathOf(d.url)}.` };
}

/** "Login page", "Home page", "Collection page"... from a URL path. */
export function pageName(u: string): string {
  let p = "/"; try { p = new URL(u).pathname; } catch { /* keep "/" */ }
  if (p === "/" || p === "") return "Home page";
  if (/login|signin|sign-in/i.test(p)) return "Login page";
  if (/register|signup|sign-up/i.test(p)) return "Sign-up page";
  if (/place-?order|checkout/i.test(p)) return "Checkout page";
  if (/cart|basket|bag/i.test(p)) return "Cart page";
  if (/orders?$/i.test(p)) return "Orders page";
  if (/product|item|\/p\//i.test(p)) return "Product page";
  const seg = p.split("/").filter(Boolean)[0] ?? "";
  return `${seg.charAt(0).toUpperCase()}${seg.slice(1).replace(/[-_]/g, " ")} page`;
}
const quote = (s: string, n = 70) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A title a person understands at a glance: where it happens and what goes wrong (details stay in the report). */
export function plainTitle(d: Defect, r?: NetEntry): string {
  const page = pageName(d.url), msg = (/:\s(.+)$/.exec(d.title)?.[1] ?? "").replace(/^"|"$/g, "");
  const timeout = /^Server timed out on (sign-up|login)/.exec(d.title);
  if (timeout) return `${timeout[1] === "login" ? `${page}: login` : "Sign-up"} fails at times — the site's server timed out ("${quote(msg)}"), the second try worked`;
  if (/^Login with the test account failed|^Login after sign-up failed/.test(d.title)) return `${page}: login does not work${msg ? ` — the site shows "${quote(msg)}"` : ""}`;
  if (/^Sign-up/.test(d.title)) return `Sign-up: the account cannot be created${msg ? ` — the site shows "${quote(msg)}"` : ""}`;
  if (/^Login form not found/.test(d.title)) return `${page}: the login form cannot be found`;
  if (d.kind === "ui_error") return `${page}: an error message is shown to users ("${quote(d.detail, 60)}")`;
  if (d.kind === "http_5xx") return `${page}: server error (HTTP ${r?.status ?? 500}) when loading ${r ? pathOf(r.url) : "data"}`;
  if (d.kind === "http_4xx") return `${page}: a request fails (HTTP ${r?.status ?? "4xx"}) for ${r ? pathOf(r.url) : pathOf(d.url)}`;
  if (d.kind === "request_failed") return `${page}: a request cannot be completed (${r ? pathOf(r.url) : "network"})`;
  if (d.kind === "console_error") return `${page}: JavaScript error in the browser console`;
  if (d.kind === "page_error") return `${page}: the page hits an uncaught JavaScript error`;
  if (/^Slow page/.test(d.title)) return `${page}: loads slowly${r ? ` (waits ${(r.ms / 1000).toFixed(1)} s for ${pathOf(r.url)})` : ""}`;
  if (/Broken image/.test(d.title)) return `${page}: some images do not load`;
  if (/Cart has no visible total/.test(d.title)) return "Cart page: no total is shown after adding a product";
  if (d.kind === "expectation_failed") return `${page}: expectation not met — ${quote(d.title.replace(/^(Expectation|AI check) not met:\s*/, ""), 90)}`;
  return d.title;
}
