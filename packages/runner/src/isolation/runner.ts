import type { EgressPolicy } from "@qa/core/egress.ts";
import type { EgressLog } from "./egress-proxy.ts";

/**
 * A Runner creates an isolated place to run one job step, and is the only thing the job system talks to:
 *   start(spec) → Sandbox;  sandbox.exec(cmd)  ·  sandbox.collectEvidence(dir)  ·  sandbox.stop()
 * Tiers, weakest to strongest:
 *   local    a child process on this machine (development; not isolated)
 *   docker   a hardened container on its own network whose only way out is an egress proxy (default)
 *   microvm  a Firecracker microVM (stub: needs a Linux host with KVM; see firecracker.ts)
 */
export type Tier = "local" | "docker" | "microvm";

export interface SandboxSpec {
  /** Used in names and labels (letters, digits, dashes). */
  runId: string;
  image?: string;
  limits?: { memoryMb?: number; cpus?: number; pids?: number; maxRuntimeS?: number; /** open files */ nofile?: number; /** shared memory (/dev/shm) */ shmMb?: number };
  egress: EgressPolicy;
  /** Plain settings for the job (written nowhere but the process environment). */
  env?: Record<string, string>;
  /** Names of host environment variables passed through by name only (secrets: their values never appear in argv or files). */
  passEnv?: string[];
  /** A folder copied into the sandbox (read by the job at sandbox.inputDir); node_modules and .git are left out. */
  input?: string;
}
export interface ExecResult { code: number | null; timedOut: boolean; log: string; ms: number }
export interface SandboxTimings { startMs: number; execMs: number; collectMs: number; stopMs: number }

export interface Sandbox {
  readonly id: string;
  readonly tier: Tier;
  /** Where the job writes its results and evidence, as seen inside the sandbox. */
  readonly outDir: string;
  /** Where spec.input was copied, as seen inside the sandbox. */
  readonly inputDir?: string;
  /** The egress proxy URL the job must use ("" when egress control is off). */
  readonly proxyUrl: string;
  writeFile(relPath: string, content: string): Promise<void>;
  exec(cmd: string[], opts?: { timeoutS?: number; env?: Record<string, string> }): Promise<ExecResult>;
  /** Copies everything the job wrote (outDir) to destDir on the host. */
  collectEvidence(destDir: string): Promise<void>;
  /** The egress proxy's decisions so far. */
  egressLog(): Promise<EgressLog[]>;
  /** Removes the sandbox and everything it created (idempotent). */
  stop(): Promise<void>;
  readonly timings: SandboxTimings;
}
export interface Runner {
  readonly tier: Tier;
  available(): Promise<{ ok: boolean; reason?: string }>;
  start(spec: SandboxSpec): Promise<Sandbox>;
}
export class RunnerUnavailable extends Error { constructor(public tier: Tier, reason: string) { super(`${tier} runner unavailable: ${reason}`); } }

/** Safe name part for containers, networks and volumes. */
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "run";

/**
 * Which tier a job gets. QA_ISOLATION_TIER forces one. Otherwise: code from the job's own repository or a local demo
 * (trusted) runs in Docker; anything pointed at a user-supplied URL or production asks for a microVM, and falls back to
 * hardened Docker (with the reason recorded) while no microVM host is configured.
 */
export async function chooseTier(job: { trusted: boolean; requested?: Tier }, runners: Record<Tier, Runner>): Promise<{ tier: Tier; note?: string }> {
  const forced = (process.env.QA_ISOLATION_TIER as Tier | undefined) ?? job.requested;
  if (forced) return { tier: forced };
  if (job.trusted) return { tier: "docker" };
  const vm = await runners.microvm.available();
  return vm.ok ? { tier: "microvm" } : { tier: "docker", note: `microVM not used (${vm.reason}); running in a hardened Docker container` };
}
