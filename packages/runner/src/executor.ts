import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runZap } from "./runners/security.ts";
import { evidenceDir } from "./runners/common.ts";
import type { PlanStep, QaConfig, RunnerResult, Scope, Step } from "@qa/core/types.ts";
import type { EgressPolicy } from "@qa/core/egress.ts";
import { LocalRunner } from "./isolation/local.ts";
import { DockerRunner, RUNNER_IMAGE as image } from "./isolation/docker.ts";
import { FirecrackerRunner } from "./isolation/firecracker.ts";
import type { Runner, Sandbox, Tier } from "./isolation/runner.ts";
export { dockerStatus, dockerAvailable, type DockerStatus } from "./isolation/dockerstatus.ts";

/** Where a step runs: local (not isolated), docker (hardened container, default for the API) or microvm (stub). */
export type Isolation = Tier;
export const RUNNER_IMAGE = image();
const here = path.dirname(fileURLToPath(import.meta.url));
/** The job system talks only to these runners (packages/runner/src/isolation). */
export const runners: Record<Tier, Runner> = { local: new LocalRunner(), docker: new DockerRunner(), microvm: new FirecrackerRunner() };

/** Docker containers reach the host app via host.docker.internal; scope hostnames are rewritten identically. */
function toContainerHost(s: string): string { return s.replace(/\/\/(localhost|127\.0\.0\.1)/g, "//host.docker.internal"); }
/** The run's egress policy: its scope's hosts on 80/443 plus the target's own port (a local demo on :4010). */
export function egressPolicy(scope: Scope, baseUrl: string): EgressPolicy {
  const port = Number(new URL(baseUrl).port || 0);
  return { allowHosts: scope.allowedHosts, allowPrivate: !!scope.allowPrivate, ports: [80, 443, ...(port ? [port] : [])] };
}

export interface ExecInput { step: PlanStep; cfg: QaConfig; scope: Scope; runDir: string; repoDir?: string; isolation: Isolation; limits?: { memoryMb?: number; cpus?: number; pids?: number }; sandboxName?: string }

const ENV_LABEL: Record<Tier, string> = {
  local: "LOCAL PROCESS — NOT ISOLATED",
  docker: "docker container (non-root, read-only rootfs, cap-drop ALL, seccomp, mem/cpu/pids limited, egress via allowlist proxy, no host mounts)",
  microvm: "Firecracker microVM",
};

/** Runs one approved tool in a fresh sandbox of the requested tier, collects its evidence into runDir, removes the sandbox. */
export async function executeStep(inp: ExecInput): Promise<RunnerResult> {
  const { step, runDir, isolation } = inp;
  const t0 = Date.now(), resultPath = path.join(runDir, `result-${step.tool}.json`), logName = `exec-${step.tool}.log`;
  fs.rmSync(resultPath, { force: true });
  const fail = (error: string, log = ""): RunnerResult => {
    fs.writeFileSync(path.join(runDir, logName), log || error);
    return { tool: step.tool, tool_version: "n/a", environment: ENV_LABEL[isolation], checks: [], findings: [], raw_output_ref: logName, limitations: [], duration_ms: Date.now() - t0, error };
  };
  const inContainer = isolation !== "local";
  const cfg = inContainer ? { ...inp.cfg, baseUrl: toContainerHost(inp.cfg.baseUrl) } : inp.cfg;
  const scope = inContainer ? { ...inp.scope, allowedHosts: inp.scope.allowedHosts.map((h) => (h === "localhost" || h === "127.0.0.1" ? "host.docker.internal" : h)) } : inp.scope;

  let sb: Sandbox;
  try {
    sb = await runners[isolation].start({
      runId: inp.sandboxName ?? `${path.basename(runDir)}-${step.tool}`, egress: egressPolicy(scope, cfg.baseUrl), passEnv: secretEnvNames(inp.cfg),
      input: inp.repoDir, limits: { ...inp.limits, maxRuntimeS: step.timeout_s + 120 },
    });
  } catch (e) { return fail(`${isolation} runner could not start: ${(e as Error).message}`); }
  try {
    const inside = (f: string) => (inContainer ? `${sb.outDir}/${f}` : path.join(sb.outDir, f));
    // ZAP is launched from the host below (it needs Docker); the step itself never starts containers.
    const job = { cfg, scope, runDir: sb.outDir, repoDir: sb.inputDir, args: inContainer ? { ...step.args, zap: false } : step.args };
    await sb.writeFile(`job-${step.tool}.json`, JSON.stringify(job));
    const cli = inContainer ? ["node_modules/.bin/tsx", "packages/runner/src/runner-cli.ts"] : [process.execPath, "--import", "tsx", path.join(here, "runner-cli.ts")];
    const r = await sb.exec([...cli, step.tool, inside(`job-${step.tool}.json`)], { timeoutS: step.timeout_s });
    await sb.collectEvidence(runDir).catch((e) => { r.log += `\n[evidence] ${(e as Error).message}`; });
    const egress = await sb.egressLog().catch(() => []);
    const blocked = egress.filter((x) => x.decision === "block");
    if (blocked.length) fs.writeFileSync(path.join(runDir, `egress-blocked-${step.tool}.jsonl`), blocked.map((x) => JSON.stringify(x)).join("\n") + "\n");
    fs.writeFileSync(path.join(runDir, logName), r.log);
    const sandbox = () => ({ tier: isolation, id: sb.id, ...sb.timings, egress: { allowed: egress.length - blocked.length, blocked: blocked.length, blockedHosts: [...new Set(blocked.map((x) => x.host))].slice(0, 20) } });
    if (r.timedOut || !fs.existsSync(resultPath)) {
      await sb.stop();
      return { ...fail(r.timedOut ? `timeout after ${step.timeout_s}s` : `runner produced no result (see ${logName})`, r.log), sandbox: sandbox() };
    }
    const res = JSON.parse(fs.readFileSync(resultPath, "utf8")) as RunnerResult;
    res.environment = ENV_LABEL[isolation];
    if (blocked.length) res.limitations.push(`Egress proxy blocked ${blocked.length} connection(s) outside the run's scope (${[...new Set(blocked.map((x) => x.host))].slice(0, 5).join(", ")}); see egress-blocked-${step.tool}.jsonl.`);
    if (inContainer && step.tool === "project_scripts") res.limitations.push("In a container the repository is copied without node_modules and .git: scripts that need installed packages fail there.");
    if (inContainer && step.tool === "security_baseline" && step.args.zap && !res.error) {
      const ctx = { runDir, repoDir: inp.repoDir, scope: inp.scope, baseUrl: inp.cfg.baseUrl };
      const z = runZap(new URL("/", inp.cfg.baseUrl).toString(), evidenceDir(ctx, "security"), ctx);
      res.checks.push(...z.checks); res.findings.push(...z.findings); res.limitations.push(...z.limitations);
      if (z.ran) res.tool_version += " + zap-baseline (zaproxy:stable)";
    }
    await sb.stop();
    res.sandbox = sandbox();
    return res;
  } finally { await sb.stop().catch(() => {}); }
}

/** QA_SECRET_* variables named by fillEnv steps: passed by name only (values inherited from the host env, never written to disk or argv). */
function secretEnvNames(cfg: QaConfig): string[] {
  const names = new Set<string>();
  const walk = (list: Step[]) => { for (const st of list) { if (st.action === "fillEnv" && /^QA_SECRET_[A-Z0-9_]+$/.test(st.env)) names.add(st.env); if (st.action === "ifUrlContains") walk(st.then); } };
  for (const w of cfg.workflows) walk(w.steps);
  return [...names];
}
