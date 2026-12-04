import path from "node:path";
import { Queue } from "bullmq";
import { db } from "./db.ts";
import { PROFILES, type Profile } from "@qa/core/profiles.ts";

/**
 * Web runs go through BullMQ (Redis) with retry for infrastructure failures and a hard time limit (NFR-03).
 * Without REDIS_URL an in-process queue runs one job at a time (local development).
 */
export const RUN_LIMIT_MS = Number(process.env.QA_WEB_RUN_LIMIT_S ?? 900) * 1000; // 15 minutes
export const runsDir = () => path.resolve(process.env.QA_WEB_RUNS_DIR ?? "runs-web");
export const QUEUE = process.env.QA_WEB_QUEUE ?? "qa-web-runs"; // separate names keep test and dev workers apart
export const redisConn = () => { const u = new URL(process.env.REDIS_URL!); return { host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined, maxRetriesPerRequest: null }; };

let queue: Queue | undefined;
const memory: string[] = []; let memoryBusy = false;

export async function enqueueRun(sid: string) {
  if (process.env.REDIS_URL) {
    queue ??= new Queue(QUEUE, { connection: redisConn() });
    // jobId = session id: a session can only be queued once at a time
    await queue.add("run", { sid }, { jobId: sid, attempts: 2, backoff: { type: "fixed", delay: 5000 }, removeOnComplete: 200, removeOnFail: 500 });
  } else { memory.push(sid); if (process.env.QA_WEB_WORKER !== "0") void drainMemory(); } // QA_WEB_WORKER=0: jobs wait, nothing runs here
}
/** Without Redis, runs are executed in this process by the worker that registered itself here (tests, quick local use). */
let localRunner: ((sid: string, lastAttempt: boolean) => Promise<unknown>) | undefined;
export function setLocalRunner(fn: (sid: string, lastAttempt: boolean) => Promise<unknown>) { localRunner = fn; if (memory.length) void drainMemory(); }
async function drainMemory() {
  if (memoryBusy || !localRunner) return; memoryBusy = true;
  try { while (memory.length) { const sid = memory.shift()!; await localRunner(sid, true).catch((e) => console.error("[run]", sid, e)); } } finally { memoryBusy = false; }
}
export async function closeQueue() { await queue?.close(); queue = undefined; }

export async function workspaceProfile(ws: string): Promise<Profile> {
  const v = (await db().query("SELECT value FROM app_settings WHERE workspace_id=$1 AND key='browserProfile'", [ws])).rows[0]?.value;
  return PROFILES.find((p) => p.name === v) ?? PROFILES[0];
}
