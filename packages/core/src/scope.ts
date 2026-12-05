import net from "node:net";
import type { Scope } from "./types.ts";

export class ScopeError extends Error {}

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIPv6(h)) return h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
  return false;
}

/**
 * Production sites that runs must never test (QA_PRODUCTION_HOSTS: comma-separated hosts; "*.example.com" covers its
 * subdomains). Empty by default. Runs are for staging and test environments; a host on this list is refused by every
 * run, scan and exploration, on the command line and in the web app, whatever else allows it.
 */
export function productionHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.QA_PRODUCTION_HOSTS ?? "").split(",").map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean);
}
/** Why this URL or host may not be tested (it is on the production list), or undefined. */
export function productionReason(urlOrHost: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let host = urlOrHost.toLowerCase();
  try { if (/^[a-z]+:\/\//.test(host)) host = new URL(urlOrHost).hostname.toLowerCase(); } catch { /* a bare host */ }
  host = host.replace(/:\d+$/, "").replace(/^www\./, "");
  const hit = productionHosts(env).find((p) => { const x = p.replace(/^www\./, ""); return x.startsWith("*.") ? host === x.slice(2) || host.endsWith(x.slice(1)) : host === x; });
  return hit ? `${host} is a production site (on QA_PRODUCTION_HOSTS: ${hit}); runs only test staging and test environments` : undefined;
}

/** Throws ScopeError unless url is http(s), host is in allowedHosts, and private hosts are explicitly allowed. */
export function assertInScope(rawUrl: string, scope: Scope): URL {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new ScopeError(`invalid URL: ${rawUrl}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ScopeError(`protocol not allowed: ${u.protocol}`);
  if (u.username || u.password) throw new ScopeError("credentials in URL are not allowed");
  const host = u.hostname.toLowerCase();
  const allowed = scope.allowedHosts.map((x) => x.toLowerCase()).some((a) => (a.startsWith("*.") ? host === a.slice(2) || host.endsWith(a.slice(1)) : host === a));
  if (!allowed) throw new ScopeError(`host not in scope: ${host}`);
  if (isPrivateHost(host) && !scope.allowPrivate) throw new ScopeError(`private/internal host blocked by default: ${host}`);
  const prod = productionReason(host); if (prod) throw new ScopeError(prod);
  return u;
}

export function resolveInScope(base: string, pathOrUrl: string, scope: Scope): string {
  return assertInScope(new URL(pathOrUrl, base).toString(), scope).toString();
}
