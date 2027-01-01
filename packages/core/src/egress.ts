import net from "node:net";

/**
 * Egress policy for sandboxed runs: which host:port a run may connect to. Decided twice by the egress proxy: on the
 * host name the client asked for, and again on every IP address it resolves to (so a public name that resolves to a
 * private address, DNS rebinding, is still refused).
 */
export interface EgressPolicy {
  /** Host names allowed: exact ("shop.com") or a wildcard for subdomains ("*.shop.com" also allows "shop.com"), or "*" for any (public) host. */
  allowHosts: string[];
  /** Allow private / loopback addresses for allowed hosts (a local demo app). The metadata address is never allowed. */
  allowPrivate: boolean;
  /** Ports allowed (default 80 and 443; a local demo app adds its own). */
  ports?: number[];
}
export interface EgressDecision { allow: boolean; reason: string }

/** Cloud instance-metadata endpoints: credentials live there, so they are refused under every policy. */
const METADATA = new Set(["169.254.169.254", "fd00:ec2::254", "100.100.100.200", "metadata.google.internal", "metadata"]);

/** Private, loopback, link-local, CGNAT, multicast and other non-public addresses (IPv4 and IPv6). */
export function isNonPublicIp(ip: string): boolean {
  const a = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d+\.)/, "");
  if (net.isIPv4(a)) {
    const [p, q] = a.split(".").map(Number);
    return p === 0 || p === 10 || p === 127 || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168)
      || (p === 100 && q >= 64 && q <= 127) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  if (net.isIPv6(a)) return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a);
  return false;
}

const norm = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
export function hostAllowed(host: string, allowHosts: string[]): boolean {
  const h = norm(host);
  return allowHosts.map(norm).some((a) => a === "*" || (a.startsWith("*.") ? h === a.slice(2) || h.endsWith(a.slice(1)) : h === a));
}

/** Decision on the requested host name and port (before resolving it). */
export function decideHost(host: string, port: number, p: EgressPolicy): EgressDecision {
  const h = norm(host);
  if (METADATA.has(h)) return { allow: false, reason: "cloud metadata address" };
  if (!(p.ports ?? [80, 443]).includes(port)) return { allow: false, reason: `port ${port} not allowed` };
  if (!hostAllowed(h, p.allowHosts)) return { allow: false, reason: "host not in the run's scope" };
  if (net.isIP(h) && isNonPublicIp(h) && !p.allowPrivate) return { allow: false, reason: "private address" };
  return { allow: true, reason: "in scope" };
}
/** Decision on one resolved address of an allowed host name. */
export function decideIp(ip: string, p: EgressPolicy): EgressDecision {
  if (METADATA.has(norm(ip))) return { allow: false, reason: "cloud metadata address" };
  if (isNonPublicIp(ip) && !p.allowPrivate) return { allow: false, reason: `resolves to a private address (${ip})` };
  return { allow: true, reason: "public address" };
}
