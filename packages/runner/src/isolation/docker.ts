import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { dockerStatus } from "./dockerstatus.ts";
import type { EgressLog } from "./egress-proxy.ts";
import { slug, RunnerUnavailable, type ExecResult, type Runner, type Sandbox, type SandboxSpec } from "./runner.ts";

export const RUNNER_IMAGE = () => process.env.QA_RUNNER_IMAGE ?? "qa-runner:dev";
const PROXY_PORT = 3128;
/** Label set on everything this runner creates; the janitor finds leftovers by it. */
export const MANAGED = "qa.managed";

/** Runs the docker CLI; resolves with its exit code and output (never rejects). */
export function docker(args: string[], opts: { input?: string | NodeJS.ReadableStream; timeoutMs?: number } = {}): Promise<{ code: number | null; out: string; err: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const p = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "", timedOut = false;
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    const t = opts.timeoutMs ? setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, opts.timeoutMs) : undefined;
    p.on("error", (e) => { clearTimeout(t); resolve({ code: null, out, err: err + String(e), timedOut }); });
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out, err, timedOut }); });
    if (typeof opts.input === "string") p.stdin.end(opts.input);
    else if (opts.input) opts.input.pipe(p.stdin);
    else p.stdin.end();
  });
}
const must = async (args: string[], what: string, timeoutMs = 120_000) => {
  const r = await docker(args, { timeoutMs });
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.err || r.out).trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
  return r.out.trim();
};

/**
 * Docker tier. Per step it creates, with labels for the janitor:
 *   - a fresh internal network (no route out of it);
 *   - an egress proxy container on that network and on the default bridge: the only way out, enforcing the run's policy;
 *   - output (and, if needed, input) volumes: nothing from the host is mounted, files go in and out with docker exec/cp;
 *   - the job container: non-root, read-only root file system, tmpfs /tmp, all capabilities dropped, no new privileges,
 *     Docker's default seccomp profile, memory (no swap) / CPU / process / open-file limits, no Docker socket.
 * The job runs with docker exec; stop() removes the containers, the network and the volumes.
 */
export class DockerRunner implements Runner {
  readonly tier = "docker" as const;
  async available() {
    const s = await dockerStatus(Number(process.env.QA_DOCKER_CHECK_S ?? 60) * 1000, 1);
    if (!s.ok) return { ok: false, reason: s.reason };
    const img = await docker(["image", "inspect", "--format", "{{.Id}}", RUNNER_IMAGE()], { timeoutMs: 30_000 });
    return img.code === 0 ? { ok: true } : { ok: false, reason: `the runner image ${RUNNER_IMAGE()} is not built (npm run build:runner)` };
  }

  async start(spec: SandboxSpec): Promise<Sandbox> {
    const t0 = Date.now();
    const avail = await this.available();
    if (!avail.ok) throw new RunnerUnavailable("docker", avail.reason ?? "unknown");
    const id = `${slug(spec.runId)}-${crypto.randomBytes(3).toString("hex")}`;
    const lim = { memoryMb: 2048, cpus: 2, pids: 512, maxRuntimeS: 1800, nofile: 2048, shmMb: 64, ...spec.limits };
    const labels = ["--label", `${MANAGED}=1`, "--label", `qa.run=${slug(spec.runId)}`, "--label", `qa.created=${Math.floor(Date.now() / 1000)}`, "--label", `qa.max_runtime_s=${lim.maxRuntimeS}`];
    const net = `qa-net-${id}`, proxy = `qa-proxy-${id}`, box = `qa-run-${id}`, outVol = `qa-out-${id}`, workVol = spec.input ? `qa-work-${id}` : undefined;
    const created: { kind: "container" | "network" | "volume"; name: string }[] = [];
    const cleanup = async () => {
      for (const c of created.filter((x) => x.kind === "container")) await docker(["rm", "-f", "-v", c.name], { timeoutMs: 60_000 });
      for (const c of created.filter((x) => x.kind === "network")) await docker(["network", "rm", c.name], { timeoutMs: 60_000 });
      for (const c of created.filter((x) => x.kind === "volume")) await docker(["volume", "rm", "-f", c.name], { timeoutMs: 60_000 });
    };
    const hardening = ["--user", "pwuser", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m,mode=1777", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--ulimit", `nofile=${Math.max(1024, lim.nofile / 2)}:${lim.nofile}`];
    try {
      await must(["network", "create", "--internal", ...labels, net], "creating the run network"); created.push({ kind: "network", name: net });
      await must(["volume", "create", ...labels, outVol], "creating the output volume"); created.push({ kind: "volume", name: outVol });
      if (workVol) { await must(["volume", "create", ...labels, workVol], "creating the input volume"); created.push({ kind: "volume", name: workVol }); }
      // Egress proxy: starts on the internal network, then joins the default bridge for its way out.
      await must(["run", "-d", "--name", proxy, ...labels, "--network", net, ...hardening, "--memory", "256m", "--memory-swap", "256m", "--cpus", "0.5", "--pids-limit", "128",
        "--add-host", "host.docker.internal:host-gateway", "-e", "QA_EGRESS_PROXY_MAIN=1", "-e", `QA_EGRESS_PORT=${PROXY_PORT}`, "-e", `QA_EGRESS_POLICY=${JSON.stringify(spec.egress)}`,
        RUNNER_IMAGE(), "node_modules/.bin/tsx", "packages/runner/src/isolation/egress-proxy.ts"], "starting the egress proxy");
      created.push({ kind: "container", name: proxy });
      await must(["network", "connect", "bridge", proxy], "connecting the egress proxy");
      const proxyUrl = `http://${proxy}:${PROXY_PORT}`;
      await must(["run", "-d", "--name", box, ...labels, "--network", net, ...hardening,
        "--memory", `${lim.memoryMb}m`, "--memory-swap", `${lim.memoryMb}m`, "--cpus", String(lim.cpus), "--pids-limit", String(lim.pids), "--shm-size", `${lim.shmMb}m`, "--init",
        "-v", `${outVol}:/out`, ...(workVol ? ["-v", `${workVol}:/work`] : []),
        "-e", `HTTP_PROXY=${proxyUrl}`, "-e", `HTTPS_PROXY=${proxyUrl}`, "-e", "NO_PROXY=", "-e", "NODE_USE_ENV_PROXY=1", "-e", `QA_EGRESS_PROXY_URL=${proxyUrl}`,
        ...Object.entries(spec.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]), ...(spec.passEnv ?? []).flatMap((n) => ["-e", n]),
        RUNNER_IMAGE(), "sleep", "infinity"], "starting the run container");
      created.push({ kind: "container", name: box });
      // Wait until the proxy listens (its first log line).
      for (let i = 0; i < 60; i++) { if (/"ready":true/.test((await docker(["logs", proxy], { timeoutMs: 10_000 })).out)) break; await new Promise((r) => setTimeout(r, 500)); }
      if (spec.input && workVol) {
        const tar = spawn("tar", ["-c", "--exclude=node_modules", "--exclude=.git", "-C", spec.input, "."], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        const r = await docker(["exec", "-i", box, "tar", "-x", "-C", "/work"], { input: tar.stdout, timeoutMs: 300_000 });
        if (r.code !== 0) throw new Error(`copying the input failed: ${r.err.trim().slice(0, 200)}`);
      }
    } catch (e) { await cleanup(); throw e; }

    const timings = { startMs: Date.now() - t0, execMs: 0, collectMs: 0, stopMs: 0 };
    let stopped = false;
    return {
      id, tier: "docker", outDir: "/out", inputDir: spec.input ? "/work" : undefined, proxyUrl: `http://${proxy}:${PROXY_PORT}`, timings,
      async writeFile(rel, content) {
        if (!/^[A-Za-z0-9._/-]+$/.test(rel) || rel.includes("..")) throw new Error("bad file name");
        const r = await docker(["exec", "-i", box, "sh", "-c", `mkdir -p "$(dirname "/out/${rel}")" && cat > "/out/${rel}"`], { input: content, timeoutMs: 60_000 });
        if (r.code !== 0) throw new Error(`writing ${rel} failed: ${r.err.trim().slice(0, 200)}`);
      },
      async exec(cmd, opts = {}) {
        const te = Date.now();
        const r = await docker(["exec", ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]), box, ...cmd], { timeoutMs: (opts.timeoutS ?? lim.maxRuntimeS) * 1000 });
        if (r.timedOut) await docker(["restart", "-t", "0", box], { timeoutMs: 60_000 }); // ends whatever the step left running
        const ms = Date.now() - te; timings.execMs += ms;
        return { code: r.code, timedOut: r.timedOut, log: r.out + r.err, ms } satisfies ExecResult;
      },
      async collectEvidence(dest) {
        const tc = Date.now(); fs.mkdirSync(dest, { recursive: true });
        const r = await docker(["cp", `${box}:/out/.`, dest], { timeoutMs: 300_000 });
        timings.collectMs += Date.now() - tc;
        if (r.code !== 0) throw new Error(`collecting evidence failed: ${r.err.trim().slice(0, 200)}`);
      },
      async egressLog() {
        const r = await docker(["logs", proxy], { timeoutMs: 30_000 });
        return r.out.split("\n").flatMap((l) => { try { const j = JSON.parse(l); return j.decision ? [j as EgressLog] : []; } catch { return []; } });
      },
      async stop() { if (stopped) return; stopped = true; const ts = Date.now(); await cleanup(); timings.stopMs = Date.now() - ts; },
    };
  }
}
