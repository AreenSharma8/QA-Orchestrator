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
  return u;
}

export function resolveInScope(base: string, pathOrUrl: string, scope: Scope): string {
  return assertInScope(new URL(pathOrUrl, base).toString(), scope).toString();
}
