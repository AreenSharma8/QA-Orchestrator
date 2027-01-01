import http from "node:http";
import net from "node:net";
import dns from "node:dns/promises";
import { decideHost, decideIp, type EgressPolicy } from "@qa/core/egress.ts";

/**
 * Egress proxy for a sandboxed run. The run's network has no route out; this proxy (on that network and on one with
 * internet access) is the only way out. HTTPS goes through CONNECT, plain HTTP as absolute-URI requests. Each request
 * is checked on its host name, then on every address the name resolves to; the proxy then connects to the address it
 * checked (no second lookup), so a name cannot be re-pointed in between. Every decision is logged as one JSON line.
 */
export interface EgressLog { at: string; decision: "allow" | "block"; host: string; port: number; ip?: string; reason: string; method: string }

const NO_NAME = "name does not resolve";
async function check(host: string, port: number, policy: EgressPolicy): Promise<{ ip: string } | { reason: string; ip?: string }> {
  const d = decideHost(host, port, policy);
  if (!d.allow) return { reason: d.reason };
  let ips: string[];
  try { ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).sort((a, b) => a.family - b.family).map((a) => a.address); } // IPv4 first: a container often has no IPv6 route
  catch { return { reason: NO_NAME }; }
  for (const ip of ips) { const r = decideIp(ip, policy); if (!r.allow) return { reason: r.reason, ip }; }
  return { ip: ips[0] };
}
const splitHostPort = (s: string, dflt: number): [string, number] => {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]+)(?::(\d+))?$/.exec(s);
  return m ? [m[1], Number(m[2] ?? dflt)] : [s, dflt];
};

export type EgressProxy = http.Server & { destroyAll(): void };
export function startEgressProxy(opts: { port?: number; host?: string; policy: EgressPolicy; log?: (e: EgressLog) => void }): Promise<EgressProxy> {
  const log = opts.log ?? ((e) => console.log(JSON.stringify(e)));
  const note = (decision: EgressLog["decision"], host: string, port: number, method: string, reason: string, ip?: string) => log({ at: new Date().toISOString(), decision, host, port, ip, reason, method });
  const server = http.createServer(async (req, res) => { // plain HTTP: the client sends the absolute URL
    let u: URL;
    try { u = new URL(req.url ?? ""); } catch { res.writeHead(400).end("absolute URL required"); return; }
    const port = Number(u.port || 80), r = await check(u.hostname, port, opts.policy);
    if (!("ip" in r) || "reason" in r) { note("block", u.hostname, port, req.method ?? "GET", (r as { reason: string }).reason, r.ip); res.writeHead((r as { reason: string }).reason === NO_NAME ? 502 : 403, { "x-qa-egress": "blocked" }).end(`blocked by the run's egress policy: ${(r as { reason: string }).reason}`); return; }
    note("allow", u.hostname, port, req.method ?? "GET", "in scope", r.ip);
    const up = http.request({ host: r.ip, port, method: req.method, path: `${u.pathname}${u.search}`, headers: { ...req.headers, host: u.host } }, (ur) => { res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res); });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502).end("upstream error"); else res.destroy(); });
    req.pipe(up);
  });
  server.on("connect", async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => { // HTTPS tunnel
    const [host, port] = splitHostPort(req.url ?? "", 443);
    client.on("error", () => {});
    const r = await check(host, port, opts.policy);
    if (!("ip" in r) || "reason" in r) { note("block", host, port, "CONNECT", (r as { reason: string }).reason, r.ip); client.end("HTTP/1.1 403 Forbidden\r\nX-QA-Egress: blocked\r\n\r\n"); return; }
    note("allow", host, port, "CONNECT", "in scope", r.ip);
    const up = net.connect(port, r.ip, () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy());
  });
  // Tunnels leave the HTTP server's bookkeeping once open: track every socket so stop() can end them all.
  const sockets = new Set<net.Socket>();
  server.on("connection", (s: net.Socket) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  const proxy = Object.assign(server, { destroyAll: () => { for (const s of sockets) s.destroy(); } });
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(opts.port ?? 3128, opts.host ?? "0.0.0.0", () => resolve(proxy)); });
}

// The proxy container runs this file with QA_EGRESS_PROXY_MAIN=1: policy from QA_EGRESS_POLICY (JSON), logs to stdout.
if (process.env.QA_EGRESS_PROXY_MAIN === "1") {
  const policy = JSON.parse(process.env.QA_EGRESS_POLICY ?? "{}") as EgressPolicy;
  const server = await startEgressProxy({ port: Number(process.env.QA_EGRESS_PORT ?? 3128), policy: { allowHosts: policy.allowHosts ?? [], allowPrivate: !!policy.allowPrivate, ports: policy.ports } });
  console.log(JSON.stringify({ at: new Date().toISOString(), ready: true, policy }));
  // Asked to stop (an update): the browsers' open connections finish first; the container's stop time is the limit.
  process.on("SIGTERM", () => { server.close(() => process.exit(0)); setInterval(() => server.getConnections((_e, n) => { if (!n) process.exit(0); }), 500); });
}
