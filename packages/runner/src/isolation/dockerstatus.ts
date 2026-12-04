import { execFile, spawnSync } from "node:child_process";

export interface DockerStatus { ok: boolean; version?: string; reason?: string; ms: number }
/**
 * Whether the Docker engine answers, without blocking the process (the web API keeps serving while it waits).
 * Asks for the server version (fast) with a generous limit and one retry: Docker Desktop pauses its engine when idle
 * ("Resource Saver") and the first call after that, on a busy machine, can take well over 20 s.
 */
export async function dockerStatus(timeoutMs = Number(process.env.QA_DOCKER_CHECK_S ?? 60) * 1000, tries = 2): Promise<DockerStatus> {
  const t0 = Date.now();
  let last: DockerStatus = { ok: false, ms: 0 };
  for (let i = 0; i < tries; i++) {
    last = await new Promise<DockerStatus>((resolve) => {
      execFile("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: timeoutMs, windowsHide: true }, (e, stdout, stderr) => {
        const ms = Date.now() - t0, out = String(stdout ?? "").trim(), err = String(stderr ?? "").trim().split(/\r?\n/)[0];
        if (!e && out) return resolve({ ok: true, version: out, ms });
        const code = (e as NodeJS.ErrnoException & { killed?: boolean })?.code, killed = (e as { killed?: boolean })?.killed;
        resolve({ ok: false, ms, reason: code === "ENOENT" ? "the docker command is not installed or not on PATH"
          : killed ? `the Docker engine did not answer within ${Math.round(timeoutMs / 1000)} s (it may be paused or still starting)`
          : err ? `docker said: ${err.slice(0, 200)}` : "the Docker engine is not running" });
      });
    });
    if (last.ok || /not installed/.test(last.reason ?? "")) break;
  }
  return last;
}

export function dockerAvailable(): boolean {
  return spawnSync("docker", ["info"], { timeout: 15000 }).status === 0;
}

