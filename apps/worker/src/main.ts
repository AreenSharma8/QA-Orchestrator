import fs from "node:fs";
import { redactConsole } from "@qa/core/redaction.ts";
import { recoverRuns, startJanitor, startWorker, stopJobs } from "./jobs.ts";
import { startScheduler, stopScheduler } from "@qa/data/schedules.ts";

/**
 * Worker entry point: `npm run worker`, or started by the API as a child process. Takes queued runs from Redis
 * (BullMQ) and executes them. Without REDIS_URL there is nothing to take: the API then runs the in-memory queue itself.
 */
try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("warning: could not read .env:", (e as Error).message); }
redactConsole(); // the log exit of central redaction: registered run secrets never reach stdout/stderr
if (!process.env.REDIS_URL || !process.env.DATABASE_URL) {
  if (process.argv[1]?.replace(/\\/g, "/").endsWith("apps/worker/src/main.ts")) { console.error("qa worker needs REDIS_URL and DATABASE_URL"); process.exit(1); }
  // Loaded into the API process (no Redis): the in-memory queue starts empty, so pick up runs the last process left behind.
  if (process.env.DATABASE_URL) await recoverRuns({ startup: true }).catch((e) => console.error("[recover]", e));
  if (process.env.DATABASE_URL) startJanitor();
  if (process.env.DATABASE_URL) await startScheduler(); // monitoring schedules: a timer in this process
} else {
  startWorker();
  await recoverRuns({ startup: true }).catch((e) => console.error("[recover]", e));
  startJanitor();
  await startScheduler(); // monitoring schedules: one BullMQ job scheduler tick shared by all workers
  console.log(`qa worker: taking runs from the queue (concurrency ${process.env.QA_WEB_CONCURRENCY ?? 1}, ${process.env.QA_PROJECT_CONCURRENCY ?? 1} per site)`);
  const stop = async () => { await stopScheduler().catch(() => {}); await stopJobs().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", () => void stop()); process.on("SIGINT", () => void stop());
}
