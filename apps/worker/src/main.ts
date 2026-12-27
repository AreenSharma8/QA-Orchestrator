import fs from "node:fs";
import { redactConsole } from "@qa/core/redaction.ts";
import { isLocked } from "@qa/core/files.ts";
import { structuredConsole } from "@qa/core/log.ts";
import { recoverRuns, startJanitor, startWorker, stopJobs } from "./jobs.ts";
import { startScheduler, stopScheduler } from "@qa/data/schedules.ts";

/**
 * Worker entry point: `npm run worker`, or started by the API as a child process. Takes queued runs from Redis
 * (BullMQ) and executes them. Without REDIS_URL there is nothing to take: the API then runs the in-memory queue itself.
 */
try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("warning: could not read .env:", (e as Error).message); }
structuredConsole("worker");
redactConsole(); // the log exit of central redaction: registered run secrets never reach stdout/stderr
// Runs must recover, not fail: an error thrown inside one of Playwright's own callbacks (a request handler, a page
// event) belongs to one browser event of one run, not to the worker; so does a file another program held for a moment
// (EBUSY from a sync client or a virus scanner). It is logged and the run goes on. Anything
// else still ends the process (the API restarts the worker and the run is picked up again).
const fromBrowserCallback = (e: unknown) => isLocked(e) && !!(e as NodeJS.ErrnoException).path || e instanceof Error && /node_modules[\\/]playwright-core[\\/]/.test(e.stack ?? "") && !/out of memory|heap/i.test(e.message);
process.on("uncaughtException", (e) => { if (fromBrowserCallback(e)) { console.error("[worker] recovered from an error in a callback:", (e as Error).message.split("\n")[0]); return; } console.error(e); process.exit(1); });
process.on("unhandledRejection", (e) => { if (fromBrowserCallback(e)) { console.error("[worker] recovered from a failed promise:", (e as Error).message.split("\n")[0]); return; } console.error(e); process.exit(1); });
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
  // Optional health page (QA_WORKER_HEALTH_PORT, loopback only): proves the worker is up, for local tooling and probes.
  const hp = Number(process.env.QA_WORKER_HEALTH_PORT);
  if (hp > 0) {
    const http = await import("node:http"), started = new Date().toISOString();
    http.createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ ok: true, role: "worker", started, pid: process.pid })); })
      .listen(hp, "127.0.0.1", () => console.log(`qa worker: health on http://127.0.0.1:${hp}`));
  }
  const stop = async () => { await stopScheduler().catch(() => {}); await stopJobs().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", () => void stop()); process.on("SIGINT", () => void stop());
}
