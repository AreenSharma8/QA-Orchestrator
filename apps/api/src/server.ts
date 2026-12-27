import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { QaConfig, Scope } from "@qa/core/types.ts";
import { openQueue } from "@qa/data/queue.ts";
import { openStore } from "@qa/pipeline/store.ts";
import { runPipeline } from "@qa/pipeline/pipeline.ts";
import type { Isolation } from "@qa/runner/executor.ts";
import { dockerAvailable } from "@qa/runner/executor.ts";
import { errorHandler, sendFile } from "./http.ts";
import { observe } from "./observe.ts";

interface RunRequest { project: string; config: QaConfig; repo: string; scope: Scope; isolation: Isolation; zap?: boolean; revision?: string; start?: boolean; }

const timingSafe = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/**
 * The run worker is its own app (apps/worker). With Redis it runs as a child process (restarted if it dies, stopped with
 * the API); without Redis the queue is in memory and cannot be shared, so the worker is loaded into this process.
 */
async function startWorkerApp(): Promise<() => void> {
  const main = fileURLToPath(new URL("../../worker/src/main.ts", import.meta.url));
  if (!process.env.REDIS_URL) { await import(pathToFileURL(main).href); return () => {}; }
  let child: ChildProcess | undefined, restarts = 0, stopping = false;
  const run = () => {
    child = spawn(process.execPath, ["--import", "tsx", main], { stdio: "inherit", env: process.env, windowsHide: true });
    child.on("exit", (code) => {
      if (stopping) return;
      if (restarts++ < 5) { console.error(`[worker] exited (code ${code}); restarting in 2 s`); setTimeout(run, 2000); }
      else console.error("[worker] keeps exiting; runs wait in the queue until a worker is started (npm run worker)");
    });
  };
  run();
  const stop = () => { stopping = true; child?.kill(); };
  process.on("exit", stop);
  return stop;
}

/** Waits until Postgres answers (every 3 s, a reminder every 30 s); gives up after QA_DB_WAIT_S (default 10 min). */
export async function waitForDatabase(url: string, o: { maxMs?: number; everyMs?: number; log?: (m: string) => void } = {}): Promise<void> {
  const { default: pg } = await import("pg");
  const maxMs = o.maxMs ?? Number(process.env.QA_DB_WAIT_S ?? 600) * 1000, every = o.everyMs ?? 3000, log = o.log ?? ((m: string) => console.warn(m));
  let at = "the database"; try { const u = new URL(url); at = `${u.hostname}:${u.port || 5432}`; } catch { /* keep */ }
  const t0 = Date.now(); let said = 0;
  for (;;) {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
    try { await c.connect(); await c.end(); if (said) log(`[api] the database at ${at} is reachable; starting`); return; }
    catch (e) {
      await c.end().catch(() => {});
      if (Date.now() - t0 > maxMs) throw new Error(`the database at ${at} did not answer for ${Math.round(maxMs / 1000)} s: ${(e as Error).message}`);
      if (Date.now() - said > 30_000) { log(`[api] waiting for the database at ${at} (${(e as Error).message.split("\n")[0]}). Is Docker Desktop running? Then: docker compose up -d`); said = Date.now(); }
      await new Promise((r) => setTimeout(r, every));
    }
  }
}
export async function serve(port: number): Promise<void> {
  const key = process.env.QA_API_KEY;
  const webApp = !!process.env.DATABASE_URL; // the workspace UI's API needs Postgres
  if ((!key || key.length < 16) && !webApp) throw new Error("Set QA_API_KEY (>=16 chars) for the run API and/or DATABASE_URL for the web app");
  const workspaces = path.resolve(process.env.QA_WORKSPACES ?? "workspaces"); // repos must live under this root
  const outDir = path.resolve(process.env.QA_RUNS_DIR ?? "runs");
  // A database that is not up yet (Docker Desktop still starting) is waited for, not a crash: the API comes up by itself.
  if (process.env.DATABASE_URL) await waitForDatabase(process.env.DATABASE_URL);
  const store = await openStore(path.resolve(process.env.QA_DATA_DIR ?? "data"));
  const queue = openQueue<RunRequest>();
  const runIdOf = new Map<string, string>(); // job id -> run id

  queue.work(async (job) => {
    const p = job.payload;
    const repoDir = path.resolve(p.repo);
    if (!repoDir.startsWith(workspaces + path.sep)) throw new Error("repo path outside QA_WORKSPACES");
    const out = await runPipeline({ project: p.project, config: p.config, repoDir, scope: p.scope, isolation: p.isolation, store, outDir, revision: p.revision, zap: p.zap });
    runIdOf.set(job.id, out.run_id);
    return { run_id: out.run_id, score: out.score.overall, findings: out.findings.length };
  });

  // Whose X-Forwarded-For is believed: the Next.js server on this machine, or (QA_TRUST_PROXY=uniquelocal, addresses or
  // CIDR ranges) the reverse proxy in front. Rate limits and the audit trail depend on it, so never "true".
  const app = Fastify({ trustProxy: (process.env.QA_TRUST_PROXY ?? "loopback").split(",").map((x) => x.trim()).filter(Boolean), bodyLimit: 1024 * 1024,
    genReqId: () => crypto.randomUUID(), requestTimeout: 120_000, forceCloseConnections: true });
  app.setErrorHandler(errorHandler);
  observe(app, timingSafe);
  let stopWorker = () => {};
  if (webApp) {
    const { migrate } = await import("@qa/data/db.ts");
    const { appRoutes } = await import("./routes.ts");
    await migrate();
    await (await import("./assist.ts")).closeStaleReplies();
    await app.register(appRoutes, { prefix: "/api" });
    if (process.env.QA_WEB_WORKER !== "0") stopWorker = await startWorkerApp(); // apps/worker: a child process with Redis, in this process without
  }
  // Port 8080 is the API, not the app: a browser that opens it is sent to the web app.
  const appUrl = (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
  app.get("/", async (req, reply) => {
    if (webApp && (req.headers.accept ?? "").includes("text/html")) return reply.redirect(`${appUrl}/`, 302);
    return { service: "AI QA Orchestrator API", app: webApp ? appUrl : undefined, health: "/healthz", webApi: webApp ? "/api" : undefined, runApi: key ? "Bearer key required: POST /runs, GET /runs/:job, GET /projects/:project/defects" : "off (set QA_API_KEY to turn it on)" };
  });

  // Legacy machine API (Bearer key). Everything here, and every unknown address, is off when QA_API_KEY is not set.
  const keyOn = !!key && key.length >= 16;
  /** Without a key the machine API is off: unknown addresses are "not found", not "unauthorized". Undefined = allowed. */
  const refuse = (req: FastifyRequest, reply: FastifyReply) => {
    if (!keyOn) return reply.code(404).send({ error: "not found", hint: webApp ? `The app is at ${appUrl}; this port only serves its API under /api.` : "The run API is off (set QA_API_KEY)." });
    const h = req.headers.authorization ?? "";
    if (h.startsWith("Bearer ") && timingSafe(h.slice(7), key!)) return undefined;
    return reply.code(401).send({ error: "unauthorized", hint: "Send Authorization: Bearer <QA_API_KEY>." });
  };
  app.setNotFoundHandler(async (req, reply) => refuse(req, reply) ?? reply.code(404).send({ error: "not found" }));
  await app.register(async (m) => {
    m.addHook("onRequest", async (req, reply) => refuse(req, reply)); // a sent reply ends the request here
    m.post<{ Body: Partial<RunRequest> }>("/runs", async (req, reply) => {
      const b = req.body;
      if (!b?.project || !b.config?.baseUrl || !b.repo || !b.scope?.authorizedBy?.trim() || !Array.isArray(b.scope.allowedHosts)) return reply.code(400).send({ error: "project, config, repo, scope{allowedHosts,authorizedBy} required" });
      const isolation: Isolation = b.isolation === "local" ? "local" : "docker";
      if (isolation === "local" && process.env.QA_ALLOW_LOCAL_ISOLATION !== "1") return reply.code(400).send({ error: "isolation=local is disabled on this server" });
      if (isolation === "docker" && !dockerAvailable()) return reply.code(503).send({ error: "docker unavailable" });
      if (!path.resolve(b.repo).startsWith(workspaces + path.sep)) return reply.code(400).send({ error: "repo must be under the workspaces root" });
      const id = `job-${crypto.randomBytes(6).toString("hex")}`;
      await queue.enqueue(id, { ...(b as RunRequest), isolation, scope: { allowedHosts: b.scope.allowedHosts, allowPrivate: !!b.scope.allowPrivate && process.env.QA_ALLOW_PRIVATE === "1", authorizedBy: b.scope.authorizedBy } });
      return reply.code(202).send({ job_id: id });
    });
    m.get<{ Params: { job: string } }>("/runs/:job", async (req, reply) => { const s = await queue.status(req.params.job); return s ? reply.send(s) : reply.code(404).send({ error: "not found" }); });
    m.get<{ Params: { project: string } }>("/projects/:project/defects", async (req) => store.defects(req.params.project));
    // Artifacts: run ids are validated; files are served only from inside that run's directory, never dotfiles.
    m.get<{ Params: { run: string; "*": string } }>("/artifacts/:run/*", async (req, reply) => {
      if (!/^run-\d{14}-[0-9a-f]{6}$/.test(req.params.run)) return reply.code(400).send();
      const dir = path.join(outDir, req.params.run);
      if (!fs.existsSync(dir)) return reply.code(404).send();
      const parts = (req.params["*"] || "index.html").split("/").filter(Boolean);
      if (parts.some((p) => p.startsWith(".") || p.includes("\\"))) return reply.code(403).send();
      const f = path.join(dir, ...parts);
      if (!f.startsWith(dir + path.sep) || !fs.statSync(f, { throwIfNoEntry: false })?.isFile()) return reply.code(404).send();
      return sendFile(reply, f);
    });
  });

  // Asked to stop (a deployment, Ctrl+C): take no new requests, finish the ones being answered, then go.
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
    if (stopping) return; stopping = true;
    stopWorker(); setTimeout(() => process.exit(0), 10_000).unref();
    void app.close().catch(() => {}).then(async () => { if (webApp) await (await import("@qa/data/db.ts")).closeDb().catch(() => {}); process.exit(0); });
  });
  // Stop when the port is taken instead of running on as a second worker without the port.
  try { await app.listen({ port, host: "::" }); }
  catch (e) { const m = (e as Error).message; console.error(`qa api could not listen on :${port}: ${m}${/EADDRINUSE/.test(m) ? " (another server is already running on this port; stop it first)" : ""}`); process.exit(1); }
  console.log(`qa api listening on :${port} (web app: ${webApp ? "on" : "off"}, run API: ${key ? "on" : "off"}, queue: ${process.env.REDIS_URL ? "redis" : "memory"}, store: ${process.env.DATABASE_URL ? "postgres" : "file"})`);
}
