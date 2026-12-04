import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { startEgressProxy, type EgressLog, type EgressProxy } from "./egress-proxy.ts";
import { slug, type ExecResult, type Runner, type Sandbox, type SandboxSpec } from "./runner.ts";

/**
 * Local tier: a child process on this machine. NOT isolated (same user, same file system); for development and CI only.
 * It still gets a fresh output folder per step (removed on stop) and, unless QA_EGRESS_PROXY=0, an egress proxy in this
 * process that the job's HTTP clients and browser are pointed at (a cooperative limit: the job's own code honours it).
 */
export class LocalRunner implements Runner {
  readonly tier = "local" as const;
  async available() { return { ok: true }; }
  async start(spec: SandboxSpec): Promise<Sandbox> {
    const t0 = Date.now();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qa-local-${slug(spec.runId)}-`));
    const out = path.join(dir, "out");
    fs.mkdirSync(out, { recursive: true });
    const log: EgressLog[] = [];
    let proxy: EgressProxy | undefined, proxyUrl = "";
    if (process.env.QA_EGRESS_PROXY !== "0") {
      proxy = await startEgressProxy({ port: 0, host: "127.0.0.1", policy: spec.egress, log: (e) => log.push(e) });
      proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    }
    const timings = { startMs: Date.now() - t0, execMs: 0, collectMs: 0, stopMs: 0 };
    let stopped = false;
    const sandbox: Sandbox = {
      // input is used in place: the local tier is not isolated, and project scripts need its node_modules
      id: path.basename(dir), tier: "local", outDir: out, inputDir: spec.input, proxyUrl, timings,
      async writeFile(rel, content) { const f = path.join(out, rel); if (!f.startsWith(out + path.sep)) throw new Error("path outside the sandbox"); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); },
      exec(cmd, opts = {}) {
        const te = Date.now();
        const env: NodeJS.ProcessEnv = { ...process.env, ...spec.env, ...opts.env, ...(proxyUrl ? { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "", NODE_USE_ENV_PROXY: "1", QA_EGRESS_PROXY_URL: proxyUrl } : {}) };
        return new Promise<ExecResult>((resolve) => {
          const child = spawn(cmd[0], cmd.slice(1), { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
          let buf = "", timedOut = false;
          child.stdout.on("data", (d) => (buf += d)); child.stderr.on("data", (d) => (buf += d));
          const timer = opts.timeoutS ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutS * 1000) : undefined;
          const done = (code: number | null) => { clearTimeout(timer); const ms = Date.now() - te; timings.execMs += ms; resolve({ code, timedOut, log: buf, ms }); };
          child.on("close", done); child.on("error", (e) => { buf += String(e); done(null); });
        });
      },
      async collectEvidence(dest) { const tc = Date.now(); fs.mkdirSync(dest, { recursive: true }); fs.cpSync(out, dest, { recursive: true }); timings.collectMs += Date.now() - tc; },
      async egressLog() { return [...log]; },
      async stop() {
        if (stopped) return; stopped = true; const ts = Date.now();
        proxy?.destroyAll();
        await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()));
        fs.rmSync(dir, { recursive: true, force: true });
        timings.stopMs = Date.now() - ts;
      },
    };
    return sandbox;
  }
}
