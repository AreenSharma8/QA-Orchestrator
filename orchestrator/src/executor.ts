import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runZap } from "./runners/security.ts";
import { evidenceDir, rel } from "./runners/common.ts";
import type { PlanStep, QaConfig, RunnerResult, Scope, Step } from "./types.ts";

export type Isolation = "local" | "docker";
export const RUNNER_IMAGE = process.env.QA_RUNNER_IMAGE ?? "qa-runner:dev";
const here = path.dirname(fileURLToPath(import.meta.url));

export function dockerAvailable(): boolean {
  return spawnSync("docker", ["info"], { timeout: 15000 }).status === 0;
}

/** Docker containers reach the host app via host.docker.internal; scope hostnames are rewritten identically. */
function toContainerHost(s: string): string { return s.replace(/\/\/(localhost|127\.0\.0\.1)/g, "//host.docker.internal"); }

export interface ExecInput { step: PlanStep; cfg: QaConfig; scope: Scope; runDir: string; repoDir?: string; isolation: Isolation; }

export async function executeStep(inp: ExecInput): Promise<RunnerResult> {
  const { step, runDir, isolation } = inp;
  const resultPath = path.join(runDir, `result-${step.tool}.json`);
  fs.rmSync(resultPath, { force: true });
  let cmd: string, args: string[], jobPath: string;
  const env = isolation === "docker" ? "docker container (non-root, read-only rootfs, cap-drop ALL, mem/cpu/pids limited)" : "LOCAL PROCESS — NOT ISOLATED";

  if (isolation === "docker") {
    const cfg = { ...inp.cfg, baseUrl: toContainerHost(inp.cfg.baseUrl) };
    const scope = { ...inp.scope, allowedHosts: inp.scope.allowedHosts.map((h) => (h === "localhost" || h === "127.0.0.1" ? "host.docker.internal" : h)), allowPrivate: inp.scope.allowPrivate };
    // paths inside the container
    const job = { cfg, scope, runDir: "/out", repoDir: inp.repoDir ? "/work" : undefined, args: { ...step.args, zap: false } }; // ZAP is launched from the host below (needs Docker)
    jobPath = path.join(runDir, `job-${step.tool}.json`);
    fs.writeFileSync(jobPath, JSON.stringify(job));
    cmd = "docker";
    args = ["run", "--rm", "--user", "pwuser", "--read-only", "--tmpfs", "/tmp:rw,size=512m", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--memory", "2g", "--cpus", "2", "--pids-limit", "512", "--add-host", "host.docker.internal:host-gateway",
      ...secretEnvFlags(inp.cfg), "-v", `${runDir}:/out:rw`, ...(inp.repoDir ? ["-v", `${inp.repoDir}:/work:ro`] : []),
      RUNNER_IMAGE, "node_modules/.bin/tsx", "orchestrator/src/runner-cli.ts", step.tool, `/out/${path.basename(jobPath)}`];
  } else {
    const job = { cfg: inp.cfg, scope: inp.scope, runDir, repoDir: inp.repoDir, args: step.args };
    jobPath = path.join(runDir, `job-${step.tool}.json`);
    fs.writeFileSync(jobPath, JSON.stringify(job));
    cmd = process.execPath;
    args = ["--import", "tsx", path.join(here, "runner-cli.ts"), step.tool, jobPath];
  }

  const t0 = Date.now();
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let log = "";
  child.stdout.on("data", (d) => (log += d)); child.stderr.on("data", (d) => (log += d));
  const timedOut = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(true); }, step.timeout_s * 1000);
    child.on("close", () => { clearTimeout(timer); resolve(false); });
    child.on("error", () => { clearTimeout(timer); resolve(false); });
  });
  fs.writeFileSync(path.join(runDir, `exec-${step.tool}.log`), log);
  if (timedOut || !fs.existsSync(resultPath)) {
    return { tool: step.tool, tool_version: "n/a", environment: env, checks: [], findings: [], raw_output_ref: `exec-${step.tool}.log`, limitations: [], duration_ms: Date.now() - t0, error: timedOut ? `timeout after ${step.timeout_s}s` : `runner produced no result (see exec-${step.tool}.log)` };
  }
  const res = JSON.parse(fs.readFileSync(resultPath, "utf8")) as RunnerResult;
  res.environment = env;
  if (isolation === "docker" && step.tool === "security_baseline" && step.args.zap && !res.error) {
    const ctx = { runDir, repoDir: inp.repoDir, scope: inp.scope, baseUrl: inp.cfg.baseUrl };
    const z = runZap(new URL("/", inp.cfg.baseUrl).toString(), evidenceDir(ctx, "security"), ctx);
    res.checks.push(...z.checks); res.findings.push(...z.findings); res.limitations.push(...z.limitations);
    if (z.ran) res.tool_version += " + zap-baseline (zaproxy:stable)";
  }
  return res;
}

/** Pass through ONLY the QA_SECRET_* variables named by fillEnv steps (values inherited from the host env, never written to disk or argv). */
function secretEnvFlags(cfg: QaConfig): string[] {
  const names = new Set<string>();
  const walk = (list: Step[]) => { for (const st of list) { if (st.action === "fillEnv" && /^QA_SECRET_[A-Z0-9_]+$/.test(st.env)) names.add(st.env); if (st.action === "ifUrlContains") walk(st.then); } };
  for (const w of cfg.workflows) walk(w.steps);
  return [...names].flatMap((n) => ["-e", n]);
}
