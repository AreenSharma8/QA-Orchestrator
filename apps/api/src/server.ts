import express from "express";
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

interface RunRequest { project: string; config: QaConfig; repo: string; scope: Scope; isolation: Isolation; zap?: boolean; revision?: string; start?: boolean; }

const timingSafe = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/**
 * The run worker is its own app (apps/worker). With Redis it runs as a child process (restarted if it dies, stopped with
 * the API); without Redis the queue is in memory and cannot be shared, so the worker is loaded into this process.
 */
async function startWorkerApp() {
  const main = fileURLToPath(new URL("../../worker/src/main.ts", import.meta.url));
  if (!process.env.REDIS_URL) { await import(pathToFileURL(main).href); return; }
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
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { stop(); process.exit(0); });
}

export async function serve(port: number): Promise<void> {
  const key = process.env.QA_API_KEY;
  const webApp = !!process.env.DATABASE_URL; // the workspace UI's API needs Postgres
  if ((!key || key.length < 16) && !webApp) throw new Error("Set QA_API_KEY (>=16 chars) for the run API and/or DATABASE_URL for the web app");
  const workspaces = path.resolve(process.env.QA_WORKSPACES ?? "workspaces"); // repos must live under this root
  const outDir = path.resolve(process.env.QA_RUNS_DIR ?? "runs");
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

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));
  app.set("trust proxy", "loopback"); // the Next.js dev server proxies /api from localhost
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  if (webApp) {
    const { migrate } = await import("@qa/data/db.ts");
    const { appRouter } = await import("./routes.ts");
    await migrate();
    await (await import("./assist.ts")).closeStaleReplies();
    app.use("/api", appRouter());
    if (process.env.QA_WEB_WORKER !== "0") await startWorkerApp(); // apps/worker: a child process with Redis, in this process without
  }
  // Port 8080 is the API, not the app: a browser that opens it is sent to the web app.
  const appUrl = (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
  app.get("/", (req, res) => {
    if (webApp && (req.header("accept") ?? "").includes("text/html")) return res.redirect(302, `${appUrl}/`);
    res.json({ service: "AI QA Orchestrator API", app: webApp ? appUrl : undefined, health: "/healthz", webApi: webApp ? "/api" : undefined, runApi: key ? "Bearer key required: POST /runs, GET /runs/:job, GET /projects/:project/defects" : "off (set QA_API_KEY to turn it on)" });
  });
  // Legacy machine API (Bearer key). Everything below is disabled when QA_API_KEY is not set.
  app.use((req, res, next) => {
    // Without a key the machine API is off: unknown addresses are "not found", not "unauthorized".
    if (!key || key.length < 16) return res.status(404).json({ error: "not found", hint: webApp ? `The app is at ${appUrl}; this port only serves its API under /api.` : "The run API is off (set QA_API_KEY)." });
    const h = req.header("authorization") ?? "";
    if (h.startsWith("Bearer ") && timingSafe(h.slice(7), key)) return next();
    res.status(401).json({ error: "unauthorized", hint: "Send Authorization: Bearer <QA_API_KEY>." });
  });

  app.post("/runs", async (req, res) => {
    const b = req.body as Partial<RunRequest>;
    if (!b?.project || !b.config?.baseUrl || !b.repo || !b.scope?.authorizedBy?.trim() || !Array.isArray(b.scope.allowedHosts)) return res.status(400).json({ error: "project, config, repo, scope{allowedHosts,authorizedBy} required" });
    const isolation: Isolation = b.isolation === "local" ? "local" : "docker";
    if (isolation === "local" && process.env.QA_ALLOW_LOCAL_ISOLATION !== "1") return res.status(400).json({ error: "isolation=local is disabled on this server" });
    if (isolation === "docker" && !dockerAvailable()) return res.status(503).json({ error: "docker unavailable" });
    if (!path.resolve(b.repo).startsWith(workspaces + path.sep)) return res.status(400).json({ error: "repo must be under the workspaces root" });
    const id = `job-${crypto.randomBytes(6).toString("hex")}`;
    await queue.enqueue(id, { ...(b as RunRequest), isolation, scope: { allowedHosts: b.scope.allowedHosts, allowPrivate: !!b.scope.allowPrivate && process.env.QA_ALLOW_PRIVATE === "1", authorizedBy: b.scope.authorizedBy } });
    res.status(202).json({ job_id: id });
  });
  app.get("/runs/:job", async (req, res) => { const s = await queue.status(req.params.job); s ? res.json(s) : res.status(404).json({ error: "not found" }); });
  app.get("/projects/:project/defects", async (req, res) => res.json(await store.defects(req.params.project)));
  // Artifacts: run ids are validated; static serving is confined to that run's directory.
  app.use("/artifacts/:run", (req, res, next) => {
    if (!/^run-\d{14}-[0-9a-f]{6}$/.test(req.params.run)) return res.status(400).end();
    const dir = path.join(outDir, req.params.run);
    if (!fs.existsSync(dir)) return res.status(404).end();
    express.static(dir, { dotfiles: "deny" })(req, res, next);
  });
  // Express 5 calls this with an error when the port is taken: stop instead of running on as a second worker without the port.
  app.listen(port, (e?: Error) => {
    if (e) { console.error(`qa api could not listen on :${port}: ${e.message}${/EADDRINUSE/.test(e.message) ? " (another server is already running on this port; stop it first)" : ""}`); process.exit(1); }
    console.log(`qa api listening on :${port} (web app: ${webApp ? "on" : "off"}, run API: ${key ? "on" : "off"}, queue: ${process.env.REDIS_URL ? "redis" : "memory"}, store: ${process.env.DATABASE_URL ? "postgres" : "file"})`);
  });
}
