import path from "node:path";
import { Queue } from "bullmq";
import { db } from "./db.ts";
import { PROFILES, type Profile } from "@qa/core/profiles.ts";
import { PRIORITY, type RunKind } from "@qa/core/runstate.ts";
import { createRun, type RunRow } from "./runstore.ts";

/**
 * Web runs go through BullMQ (Redis) with retries for infrastructure failures and a hard time limit (NFR-03).
 * Without REDIS_URL an in-process queue runs one job at a time (local development, tests) with the same priorities and
 * retry delays. Either way the run's state lives in Postgres (app_runs); the queue only delivers run ids.
 */
export const RUN_LIMIT_MS = Number(process.env.QA_WEB_RUN_LIMIT_S ?? 900) * 1000; // 15 minutes
export const runsDir = () => path.resolve(process.env.QA_WEB_RUNS_DIR ?? "runs-web");
export const QUEUE = process.env.QA_WEB_QUEUE ?? "qa-web-runs"; // separate names keep test and dev workers apart
export const redisConn = () => { const u = new URL(process.env.REDIS_URL!); return { host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined, maxRetriesPerRequest: null }; };
export interface RunJob { sid: string; runId: string }

/** Thrown by the run processor to be delivered again later: a retry after a retryable error, or the project is busy. */
export class RetryLater extends Error {
  constructor(public delayMs: number, public reason: "retry" | "busy", message: string) { super(message); }
}

let queue: Queue | undefined;
export const runQueue = () => (queue ??= new Queue(QUEUE, { connection: redisConn() }));

/** Creates the run record (refused if the session already has an active run) and hands the run to the queue. */
export async function enqueueRun(sid: string, opts: { kind?: RunKind; createdBy?: string | null; retryOf?: string | null } = {}): Promise<RunRow> {
  const run = await createRun({ sessionId: sid, ...opts });
  // Redis away or slow: the run is recorded as queued, and the worker's recovery (every minute) delivers it. The same run
  // delivered twice is one job, so a late delivery does no harm.
  let t: NodeJS.Timeout | undefined;
  const late = new Promise<void>((r) => { t = setTimeout(() => { console.warn(`[queue] Redis did not take run ${run.id} within 5 s; it is delivered when Redis answers`); r(); }, 5000); });
  const sent = deliver(run).catch((e: Error) => console.warn(`[queue] run ${run.id} not delivered yet: ${e.message}`));
  await Promise.race([sent, late]); clearTimeout(t);
  return run;
}
/** (Re)delivers an existing queued run to the queue, e.g. after a restart of an in-memory setup. */
export async function deliver(run: Pick<RunRow, "id" | "session_id" | "kind" | "max_attempts">, delayMs = 0) {
  const job: RunJob = { sid: run.session_id, runId: run.id };
  if (process.env.REDIS_URL) {
    // jobId = run id: delivering the same run twice is one job
    await runQueue().add("run", job, { jobId: run.id, priority: PRIORITY[run.kind], delay: delayMs, attempts: run.max_attempts,
      backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 500, removeOnFail: 1000 });
  } else pushMemory(job, PRIORITY[run.kind], delayMs);
}

// ---- in-memory queue (no Redis) ----
interface MemoryEntry { job: RunJob; priority: number; notBefore: number; seq: number }
const memory: MemoryEntry[] = []; let memoryBusy = false, memorySeq = 0, wake: NodeJS.Timeout | undefined;
let localRunner: ((job: RunJob) => Promise<unknown>) | undefined;
function pushMemory(job: RunJob, priority: number, delayMs: number) {
  if (memory.some((m) => m.job.runId === job.runId)) return;
  memory.push({ job, priority, notBefore: Date.now() + delayMs, seq: memorySeq++ });
  if (process.env.QA_WEB_WORKER !== "0") void drainMemory(); // QA_WEB_WORKER=0: jobs wait, nothing runs here
}
/** Without Redis, runs are executed in this process by the worker that registered itself here. */
export function setLocalRunner(fn: (job: RunJob) => Promise<unknown>) { localRunner = fn; if (memory.length) void drainMemory(); }
async function drainMemory() {
  if (memoryBusy || !localRunner) return; memoryBusy = true;
  try {
    for (;;) {
      const now = Date.now(), ready = memory.filter((m) => m.notBefore <= now).sort((a, b) => a.priority - b.priority || a.seq - b.seq)[0];
      if (!ready) {
        const next = Math.min(...memory.map((m) => m.notBefore));
        if (Number.isFinite(next)) { clearTimeout(wake); wake = setTimeout(() => void drainMemory(), Math.max(50, next - now)); wake.unref?.(); }
        break;
      }
      memory.splice(memory.indexOf(ready), 1);
      try { await localRunner(ready.job); }
      catch (e) {
        if (e instanceof RetryLater) memory.push({ ...ready, notBefore: Date.now() + e.delayMs, seq: memorySeq++ });
        else console.error("[run]", ready.job.runId, e);
      }
    }
  } finally { memoryBusy = false; }
}
/** Runs waiting in this process's memory queue (none with Redis). */
export const memoryQueued = () => memory.map((m) => m.job.runId);
export async function closeQueue() { clearTimeout(wake); await queue?.close(); queue = undefined; }

export async function workspaceProfile(ws: string): Promise<Profile> {
  const v = (await db().query("SELECT value FROM app_settings WHERE workspace_id=$1 AND key='browserProfile'", [ws])).rows[0]?.value;
  return PROFILES.find((p) => p.name === v) ?? PROFILES[0];
}
