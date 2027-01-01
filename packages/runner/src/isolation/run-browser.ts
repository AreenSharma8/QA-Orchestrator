import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { Duplex } from "node:stream";
import { chromium, type Browser } from "playwright";
import { isPrivateHost } from "@qa/core/scope.ts";
import { DockerRunner, docker, RUNNER_IMAGE } from "./docker.ts";
import type { Sandbox } from "./runner.ts";

/**
 * The browser of a live run, in a sandbox of its own. Two ways, both driven from the worker over a private tunnel:
 *   - Docker (this computer): a new hardened container per run, removed with it (docker.ts);
 *   - a browser service (QA_BROWSER_BOX_URL; production, where the worker must not control Docker): a locked-down
 *     container next to the worker that starts a new browser with an empty profile per run.
 * Either way the only way out is the egress proxy: public addresses, never private ones or cloud metadata.
 *
 * QA_RUN_SANDBOX: "auto" (default: sandboxed when possible, and the run says when it is not), "required" (a run that
 * cannot be sandboxed does not start), "off".
 */
export type SandboxMode = "auto" | "required" | "off";
export function sandboxMode(env: NodeJS.ProcessEnv = process.env): SandboxMode {
  const v = (env.QA_RUN_SANDBOX ?? "auto").trim().toLowerCase();
  if (v === "" || v === "auto") return "auto";
  if (v === "required" || v === "off") return v;
  throw new Error(`QA_RUN_SANDBOX: "${v}" is not a choice (auto, required, off)`); // a typo must not turn the sandbox off
}
/** Why a run cannot use the sandbox, from its settings alone; undefined when it can. */
export function whyNotSandboxed(o: { mode: SandboxMode; target: string; watch: boolean; channel?: string }): string | undefined {
  if (o.mode === "off") return "turned off (QA_RUN_SANDBOX=off)";
  if (isPrivateHost(new URL(o.target).hostname)) return "the site runs on a private address, which the sandbox cannot reach";
  if (o.watch && o.mode !== "required") return "the browser window is shown on this computer (QA_WEB_WATCH=1)";
  if (o.channel && o.mode !== "required") return `it uses the ${o.channel} installed on this computer (QA_BROWSER_CHANNEL)`;
  return undefined;
}

/** A browser with a DevTools port inside the sandbox, reachable on this computer at 127.0.0.1:port. */
export interface CdpBrowser { port: number; close(): Promise<void> }
export interface RunSandbox {
  kind: "docker" | "service";
  /** Address of the run's own browser for the Playwright protocol, for tools that open it by themselves. */
  wsEndpoint: string;
  cdp(): Promise<CdpBrowser>;
  close(): Promise<void>;
}
type Dial = () => Duplex;

const headerEnd = Buffer.from("\r\n\r\n");
/** One request to the box over a fresh connection. */
function ask(dial: Dial, token: string, method: string, url: string, timeoutMs = 60_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const s = dial();
    const req = http.request({ method, path: url, headers: { host: "box", "x-box-token": token, "content-length": 0, connection: "close" }, createConnection: () => s as net.Socket, timeout: timeoutMs }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("error", reject);
      res.on("end", () => { s.destroy(); let j: Record<string, unknown> = {}; try { j = JSON.parse(b); } catch { /* not JSON */ } if (res.statusCode === 200) resolve(j); else reject(new Error(String(j.error ?? `the sandbox answered ${res.statusCode}`))); });
    });
    req.on("timeout", () => req.destroy(new Error("the sandbox did not answer in time"))); req.on("error", (e) => { s.destroy(); reject(e); }); req.end();
  });
}
/** Listens on 127.0.0.1 and carries every connection to one port inside the box. */
async function tunnel(dial: Dial, token: string, boxPort: number): Promise<{ port: number; close(): void }> {
  const all = new Set<Duplex>();
  const server = net.createServer((client) => {
    client.setNoDelay(true); client.pause(); client.on("error", () => {});
    const up = dial(); all.add(client); all.add(up);
    const end = () => { client.destroy(); up.destroy(); all.delete(client); all.delete(up); };
    client.on("close", end); up.on("close", end); up.on("error", end);
    let got = Buffer.alloc(0);
    const onHead = (d: Buffer) => {
      got = Buffer.concat([got, d]); const i = got.indexOf(headerEnd);
      if (i < 0) { if (got.length > 8192) end(); return; }
      up.off("data", onHead);
      if (!/^HTTP\/1\.1 200 /.test(got.toString("latin1", 0, 20))) return end();
      const rest = got.subarray(i + 4); if (rest.length) client.write(rest);
      up.pipe(client); client.pipe(up);
    };
    up.on("data", onHead);
    up.write(`CONNECT 127.0.0.1:${boxPort} HTTP/1.1\r\nHost: 127.0.0.1:${boxPort}\r\nx-box-token: ${token}\r\n\r\n`);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  return { port: (server.address() as net.AddressInfo).port, close: () => { server.close(); for (const s of all) s.destroy(); } };
}

/** The run's browser and everything it needs, once the box answers through `dial`. */
export async function browserInBox(kind: RunSandbox["kind"], dial: Dial, token: string, shut: () => Promise<void>): Promise<{ browser: Browser; sandbox: RunSandbox }> {
  const tunnels: { close(): void }[] = [], ids = new Set<string>(); let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    await Promise.all([...ids].map((id) => ask(dial, token, "DELETE", `/${id}`, 15_000).catch(() => {}))); // a service keeps running: end this run's browsers
    for (const t of tunnels) t.close();
    await shut();
  };
  try {
    const b = await ask(dial, token, "POST", "/browser") as { id: string; port: number; path: string }; ids.add(b.id);
    const t = await tunnel(dial, token, b.port); tunnels.push(t);
    const wsEndpoint = `ws://127.0.0.1:${t.port}${b.path}`, browser = await chromium.connect(wsEndpoint, { timeout: 60_000 });
    return { browser, sandbox: { kind, wsEndpoint, close, cdp: async () => {
      const c = await ask(dial, token, "POST", "/cdp") as { id: string; port: number }; ids.add(c.id);
      const ct = await tunnel(dial, token, c.port); tunnels.push(ct);
      return { port: ct.port, close: async () => { ids.delete(c.id); await ask(dial, token, "DELETE", `/${c.id}`, 15_000).catch(() => {}); ct.close(); } };
    } } };
  } catch (e) { await close(); throw e; }
}

const BOX_PORT = 3200;
/** Carries bytes between its own input and output and the box, inside the container (the run's network has no way in). */
const RELAY = `const s=require("net").connect(${BOX_PORT},"127.0.0.1");s.setNoDelay(true);process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(1))`;
const execDial = (box: string): Dial => () => {
  const p = spawn("docker", ["exec", "-i", box, "node", "-e", RELAY], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  p.stdin.on("error", () => {});
  const d = Duplex.from({ readable: p.stdout, writable: p.stdin }); d.on("error", () => {});
  p.on("error", (e) => d.destroy(e)); p.on("close", () => d.destroy()); d.on("close", () => p.kill());
  return Object.assign(d, { setTimeout: () => d, setNoDelay: () => d, setKeepAlive: () => d, ref: () => d, unref: () => d }); // what http expects of a socket
};
const tcpDial = (u: URL): Dial => () => { const s = net.connect(Number(u.port || BOX_PORT), u.hostname); s.setNoDelay(true); return s; };

/** Public addresses only; the usual web ports and the site's own. */
export const sandboxEgress = (target: string) => { const u = new URL(target); return { allowHosts: ["*"], allowPrivate: false, ports: [...new Set([80, 443, 8080, 8443, Number(u.port || (u.protocol === "http:" ? 80 : 443))])] }; };

export interface RunBrowser { browser: Browser; sandbox?: RunSandbox; /** Why it is not in a sandbox. */ note?: string }
/**
 * The run's browser: sandboxed when possible. In "auto" a run whose sandbox cannot start still runs, on this computer,
 * and says so; in "required" it stops here instead. `local` starts the browser on this computer.
 */
export async function startRunBrowser(o: { runId: string; target: string; watch: boolean; channel?: string; mode?: SandboxMode }, local: () => Promise<Browser>, open: typeof openRunBrowser = openRunBrowser): Promise<RunBrowser> {
  const mode = o.mode ?? sandboxMode(); let note = whyNotSandboxed({ ...o, mode });
  if (note && mode === "required") throw new Error(`This run needs a sandbox (QA_RUN_SANDBOX=required), but ${note}`);
  if (!note) {
    try { return await open({ runId: o.runId, target: o.target, maxRuntimeS: 4 * 3600 }); }
    catch (e) {
      const why = (e as Error).message.split("\n")[0].slice(0, 200);
      if (mode === "required") throw new Error(`The run's sandbox could not start: ${why}`);
      note = `the sandbox could not start (${why})`;
    }
  }
  return { browser: await local(), note };
}

export async function openRunBrowser(o: { runId: string; target: string; maxRuntimeS: number }): Promise<{ browser: Browser; sandbox: RunSandbox }> {
  const service = process.env.QA_BROWSER_BOX_URL;
  if (service) return browserInBox("service", tcpDial(new URL(service)), process.env.QA_BROWSER_BOX_TOKEN ?? "", async () => {});
  const token = crypto.randomBytes(24).toString("hex");
  const sb: Sandbox = await new DockerRunner().start({
    runId: `live-${o.runId}`, egress: sandboxEgress(o.target),
    limits: { memoryMb: Number(process.env.QA_SANDBOX_MEMORY_MB ?? 2048), cpus: Number(process.env.QA_SANDBOX_CPUS ?? 4), pids: 1024, nofile: 8192, shmMb: 512, maxRuntimeS: o.maxRuntimeS },
    env: { QA_BROWSER_BOX_TOKEN: token, QA_BROWSER_BOX_PORT: String(BOX_PORT), TMPDIR: "/out" }, // recordings can be larger than the memory-backed /tmp
  });
  const box = `qa-run-${sb.id}`;
  try {
    const r = await docker(["exec", "-d", "-e", "QA_BROWSER_BOX_MAIN=1", box, "node_modules/.bin/tsx", "packages/runner/src/isolation/browser-box.ts"], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`starting the browser in the sandbox failed: ${r.err.trim().slice(0, 200)}`);
    const dial = execDial(box); let last = "";
    for (const until = Date.now() + 60_000; ;) {
      try { await ask(dial, token, "GET", "/", 10_000); break; } catch (e) { last = (e as Error).message; }
      if (Date.now() > until) throw new Error(`the sandbox's browser service did not start (${last}); the image ${RUNNER_IMAGE()} may be older than the app: npm run build:runner`);
      await new Promise((res) => setTimeout(res, 700));
    }
    return await browserInBox("docker", dial, token, () => sb.stop());
  } catch (e) { await sb.stop(); throw e; }
}
