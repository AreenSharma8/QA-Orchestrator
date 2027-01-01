import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type BrowserServer } from "playwright";

/**
 * Runs INSIDE the sandbox of a live run: starts the browsers the run asks for and lets the worker reach them, and
 * nothing else. The worker drives them from outside (run-browser.ts), so the sandbox holds no AI key, no database
 * login and no app code: a site that breaks out of the browser finds itself in an empty container.
 *
 *   POST /browser     starts a Chromium for the Playwright protocol  → { id, port, path }
 *   POST /cdp         starts a Chromium with a DevTools port (Lighthouse, Browser Use) → { id, port }
 *   DELETE /<id>      ends one
 *   CONNECT 127.0.0.1:<port>   a tunnel to a browser started here (no other address or port)
 *
 * Every request needs the token (x-box-token). Pages cannot get here: the browsers send all their traffic, loopback
 * included, to the egress proxy.
 */
export interface BoxOptions { port?: number; host?: string; token: string; proxyUrl?: string; /** A browser nobody is connected to is ended after this long (the worker stopped). */ idleMs?: number; maxBrowsers?: number }
export interface Box { port: number; count(): number; close(): Promise<void> }

const same = (a: string, b: string) => { const h = (s: string) => crypto.createHash("sha256").update(s).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const freePort = () => new Promise<number>((res, rej) => { const s = net.createServer(); s.on("error", rej); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

export async function startBrowserBox(o: BoxOptions): Promise<Box> {
  const open = new Map<string, { port: number; end: () => Promise<void>; users: number; timer?: NodeJS.Timeout }>();
  // "<-loopback>": without it Chromium reaches 127.0.0.1 directly, past the proxy.
  const launch = { headless: true, ...(o.proxyUrl ? { proxy: { server: o.proxyUrl, bypass: "<-loopback>" } } : {}) };
  const add = (id: string, port: number, end: () => Promise<void>) => { open.set(id, { port, end, users: 0 }); idle(id); };
  const idle = (id: string) => { const b = open.get(id); if (!b) return; clearTimeout(b.timer); b.timer = b.users ? undefined : setTimeout(() => void drop(id), o.idleMs ?? 5 * 60_000); };
  const drop = async (id: string) => { const b = open.get(id); if (!b) return false; open.delete(id); clearTimeout(b.timer); await b.end().catch(() => {}); return true; };

  const startBrowser = async () => {
    const id = crypto.randomBytes(8).toString("hex"), wsPath = `/${crypto.randomBytes(16).toString("hex")}`;
    const s: BrowserServer = await chromium.launchServer({ ...launch, host: "127.0.0.1", port: 0, wsPath });
    const port = Number(new URL(s.wsEndpoint()).port);
    add(id, port, () => s.close()); s.on("close", () => void drop(id));
    return { id, port, path: wsPath };
  };
  const startCdp = async () => {
    const id = crypto.randomBytes(8).toString("hex"), port = await freePort(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-cdp-"));
    const ctx: BrowserContext = await chromium.launchPersistentContext(dir, { ...launch, viewport: null, args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] });
    add(id, port, async () => { await ctx.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }); ctx.on("close", () => void drop(id));
    return { id, port };
  };

  const allowed = (req: http.IncomingMessage) => same(String(req.headers["x-box-token"] ?? ""), o.token);
  const server = http.createServer((req, res) => {
    const reply = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body)); };
    void (async () => {
      req.resume();
      if (!allowed(req)) return reply(401, { error: "wrong token" });
      if (req.method === "GET" && req.url === "/") return reply(200, { ready: true, browsers: open.size });
      if (req.method === "DELETE") return reply((await drop((req.url ?? "").slice(1))) ? 200 : 404, {});
      if (req.method === "POST" && (req.url === "/browser" || req.url === "/cdp")) {
        if (open.size >= (o.maxBrowsers ?? 8)) return reply(429, { error: "too many browsers are open in this sandbox" });
        return reply(200, await (req.url === "/cdp" ? startCdp() : startBrowser()));
      }
      reply(404, { error: "unknown request" });
    })().catch((e: Error) => { if (!res.headersSent) reply(500, { error: e.message.split("\n")[0].slice(0, 300) }); });
  });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on("error", () => {});
    const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(req.url ?? "")?.[1]), found = [...open].find(([, b]) => b.port === port);
    if (!allowed(req) || !found) { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    const [id, b] = found; b.users++; idle(id); client.on("close", () => { b.users--; idle(id); });
    const up = net.connect(port, "127.0.0.1", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy()); client.on("close", () => up.destroy());
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(o.port ?? 0, o.host ?? "127.0.0.1", () => resolve()); });
  return { port: (server.address() as net.AddressInfo).port, count: () => open.size, close: async () => { await Promise.all([...open.keys()].map(drop)); server.close(); server.closeAllConnections(); } };
}

// In the container: node_modules/.bin/tsx packages/runner/src/isolation/browser-box.ts, with QA_BROWSER_BOX_MAIN=1.
if (process.env.QA_BROWSER_BOX_MAIN === "1") {
  const token = process.env.QA_BROWSER_BOX_TOKEN ?? "";
  if (token.length < 16) throw new Error("QA_BROWSER_BOX_TOKEN: at least 16 characters");
  const box = await startBrowserBox({ port: Number(process.env.QA_BROWSER_BOX_PORT ?? 3200), host: process.env.QA_BROWSER_BOX_HOST ?? "127.0.0.1", token, proxyUrl: process.env.QA_EGRESS_PROXY_URL || undefined, maxBrowsers: Number(process.env.QA_BROWSER_BOX_MAX ?? 8) });
  console.log(JSON.stringify({ ready: true, port: box.port }));
  // Asked to stop (an update): the runs that are using a browser finish first; the container's stop time is the limit.
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { setInterval(() => { if (!box.count()) void box.close().then(() => process.exit(0)); }, 500); });
}
