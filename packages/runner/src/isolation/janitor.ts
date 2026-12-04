import { docker, MANAGED } from "./docker.ts";

/**
 * Removes sandboxes nobody cleaned up (a worker killed mid-run, a crash): containers older than their own maximum
 * runtime plus a grace period, then networks and volumes from the same runs. Only objects carrying the qa.managed
 * label are touched (the runner's containers, egress proxies, networks, volumes and OWASP ZAP scans).
 */
export interface JanitorReport { containers: string[]; networks: string[]; volumes: string[]; ms: number }

const GRACE_S = 120;
const now = () => Math.floor(Date.now() / 1000);
const expired = (created: string, max: string, at: number) => {
  const c = Number(created), m = Number(max || 1800);
  return Number.isFinite(c) && c > 0 && c + m + GRACE_S < at;
};
const rows = (out: string) => out.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => l.split("|"));

export async function sweepSandboxes(at = now()): Promise<JanitorReport> {
  const t0 = Date.now(), report: JanitorReport = { containers: [], networks: [], volumes: [], ms: 0 };
  const ps = await docker(["ps", "-a", "--filter", `label=${MANAGED}=1`, "--format", '{{.Names}}|{{.Label "qa.created"}}|{{.Label "qa.max_runtime_s"}}|{{.Label "qa.run"}}'], { timeoutMs: 60_000 });
  if (ps.code !== 0) return { ...report, ms: Date.now() - t0 }; // Docker not running: nothing to do
  const staleRuns = new Set<string>();
  for (const [name, created, max, run] of rows(ps.out)) {
    if (!expired(created, max, at)) continue;
    if ((await docker(["rm", "-f", "-v", name], { timeoutMs: 60_000 })).code === 0) { report.containers.push(name); if (run) staleRuns.add(run); }
  }
  const nets = await docker(["network", "ls", "--filter", `label=${MANAGED}=1`, "--format", '{{.Name}}|{{.Label "qa.created"}}|{{.Label "qa.max_runtime_s"}}'], { timeoutMs: 60_000 });
  for (const [name, created, max] of rows(nets.out)) if (expired(created, max, at) && (await docker(["network", "rm", name], { timeoutMs: 60_000 })).code === 0) report.networks.push(name);
  const vols = await docker(["volume", "ls", "--filter", `label=${MANAGED}=1`, "--format", '{{.Name}}|{{.Label "qa.created"}}|{{.Label "qa.max_runtime_s"}}'], { timeoutMs: 60_000 });
  for (const [name, created, max] of rows(vols.out)) if (expired(created, max, at) && (await docker(["volume", "rm", "-f", name], { timeoutMs: 60_000 })).code === 0) report.volumes.push(name);
  report.ms = Date.now() - t0;
  return report;
}
