import path from "node:path";
import { loadImages } from "@qa/api/assist.ts";
import type { ImageIn } from "@qa/runner/agent.ts";
import fs from "node:fs";
import { Queue, Worker, type Job } from "bullmq";
import { db, audit } from "@qa/data/db.ts";
import { liveBus } from "@qa/data/bus.ts";
import { revealForRun } from "@qa/api/vault.ts";
import { liveRun, PROFILES, type Profile, type RunSummary } from "@qa/runner/live-run.ts";
import type { Intake } from "@qa/api/intake.ts";
import type { TestDatum } from "@qa/runner/agent.ts";

/**
 * Web runs go through BullMQ (Redis) with retry for infrastructure failures and a hard time limit (NFR-03).
 * Without REDIS_URL an in-process queue runs one job at a time (local development).
 */
export const RUN_LIMIT_MS = Number(process.env.QA_WEB_RUN_LIMIT_S ?? 900) * 1000; // 15 minutes
export const runsDir = () => path.resolve(process.env.QA_WEB_RUNS_DIR ?? "runs-web");
const QUEUE = process.env.QA_WEB_QUEUE ?? "qa-web-runs"; // separate names keep test and dev workers apart
const redisConn = () => { const u = new URL(process.env.REDIS_URL!); return { host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined, maxRetriesPerRequest: null }; };

let queue: Queue | undefined; let worker: Worker | undefined;
const memory: string[] = []; let memoryBusy = false;

export async function enqueueRun(sid: string) {
  if (process.env.REDIS_URL) {
    queue ??= new Queue(QUEUE, { connection: redisConn() });
    // jobId = session id: a session can only be queued once at a time
    await queue.add("run", { sid }, { jobId: sid, attempts: 2, backoff: { type: "fixed", delay: 5000 }, removeOnComplete: 200, removeOnFail: 500 });
  } else { memory.push(sid); if (process.env.QA_WEB_WORKER !== "0") void drainMemory(); } // QA_WEB_WORKER=0: jobs wait, nothing runs here
}
async function drainMemory() {
  if (memoryBusy) return; memoryBusy = true;
  try { while (memory.length) { const sid = memory.shift()!; await processRun(sid, true).catch((e) => console.error("[run]", sid, e)); } } finally { memoryBusy = false; }
}
/** Starts the BullMQ consumer in this process (serve does this unless QA_WEB_WORKER=0; `qa worker` runs only this). */
export function startWorker(concurrency = Number(process.env.QA_WEB_CONCURRENCY ?? 1)) {
  if (!process.env.REDIS_URL || worker) return;
  worker = new Worker(QUEUE, async (job: Job<{ sid: string }>) => processRun(job.data.sid, job.attemptsMade + 1 >= (job.opts.attempts ?? 1)),
    { connection: redisConn(), concurrency, lockDuration: 60_000 });
  worker.on("failed", (job, e) => console.error("[run] failed", job?.data.sid, e.message));
}
export async function stopJobs() { await worker?.close(); await queue?.close(); worker = undefined; queue = undefined; }

async function setState(sid: string, state: string, run?: RunSummary) {
  await db().query("UPDATE app_test_sessions SET state=$2, run=COALESCE($3, run), updated_at=now() WHERE id=$1", [sid, state, run ? JSON.stringify(run) : null]);
  liveBus().publish(sid, { type: "state", state });
}
async function say(sid: string, text: string, extra: Record<string, unknown> = {}) {
  await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'system',$2)", [sid, JSON.stringify({ text, ...extra })]);
}
export async function workspaceProfile(ws: string): Promise<Profile> {
  const v = (await db().query("SELECT value FROM app_settings WHERE workspace_id=$1 AND key='browserProfile'", [ws])).rows[0]?.value;
  return PROFILES.find((p) => p.name === v) ?? PROFILES[0];
}

/** Runs one queued session. Browser/infrastructure errors throw so BullMQ retries; on the last attempt the session is marked failed. */
export async function processRun(sid: string, lastAttempt: boolean): Promise<RunSummary | undefined> {
  const row = (await db().query("SELECT id, workspace_id, target_url, state, intake FROM app_test_sessions WHERE id=$1", [sid])).rows[0] as { id: string; workspace_id: string; target_url: string; state: string; intake: Intake & { cancel?: boolean } } | undefined;
  if (!row || !["queued", "running"].includes(row.state) || !row.intake.plan) return undefined; // cancelled or already handled
  const plan = row.intake.plan, profile = await workspaceProfile(row.workspace_id);
  let credentials: { username: string; password: string; name?: string } | undefined;
  if (plan.credentials) {
    const sec = await revealForRun(row.workspace_id, [plan.credentials.usernameId, plan.credentials.passwordId]);
    const names = (await db().query("SELECT id, name FROM app_vault WHERE id = ANY($1)", [[plan.credentials.usernameId, plan.credentials.passwordId]])).rows as { id: string; name: string }[];
    const byId = Object.fromEntries(names.map((n) => [n.id, sec[n.name]]));
    if (byId[plan.credentials.usernameId] && byId[plan.credentials.passwordId]) credentials = { username: byId[plan.credentials.usernameId], password: byId[plan.credentials.passwordId] };
    else { await say(sid, "The test account in the plan is no longer in the vault; continuing without logging in."); }
  }
  // All saved test data of the workspace is available to the agent by name (values decrypted here, never sent to the model).
  const items = (await db().query("SELECT id, name, kind FROM app_vault WHERE workspace_id=$1", [row.workspace_id])).rows as { id: string; name: string; kind: TestDatum["kind"] }[];
  const plain = await revealForRun(row.workspace_id, items.map((i) => i.id));
  const data: TestDatum[] = items.filter((i) => plain[i.name] !== undefined).map((i) => ({ name: i.name, kind: i.kind, value: plain[i.name] }));
  if (credentials && plan.credentials) { // "kana.username" -> "kana.name"
    const userItem = items.find((i) => i.id === plan.credentials!.usernameId), prefix = userItem?.name.replace(/\.[^.]+$/, "");
    const nm = prefix ? data.find((d) => d.name === `${prefix}.name`) : undefined;
    if (nm) credentials.name = nm.value;
  }
  const outDir = path.join(runsDir(), sid);
  fs.rmSync(outDir, { recursive: true, force: true });
  await setState(sid, "running");
  await say(sid, `Run started (${profile.name} profile, ${profile.width}×${profile.height}).`);
  const bus = liveBus(), hintImages = new Map<string, ImageIn | undefined>();
  let summary: RunSummary;
  try {
    summary = await liveRun({
      target: row.target_url, plan, outDir, profile, credentials, data, deadline: Date.now() + RUN_LIMIT_MS,
      emit: (e) => bus.publish(sid, e),
      isCancelled: async () => !!(await db().query("SELECT (intake->>'cancel')::boolean AS c FROM app_test_sessions WHERE id=$1", [sid])).rows[0]?.c,
      hints: async () => {
        const h = (await db().query("SELECT intake->'hints' AS h FROM app_test_sessions WHERE id=$1", [sid])).rows[0]?.h;
        if (!Array.isArray(h)) return [];
        // Screenshots attached to a hint are read once and kept (the runner asks for hints every 1.5 s while the model works).
        return h.map((x: string | { text: string; attachments?: string[] }) => typeof x === "string" ? x
          : { text: String(x.text ?? ""), images: (x.attachments ?? []).flatMap((id) => { if (!hintImages.has(id)) hintImages.set(id, loadImages(sid, [id])[0]); const im = hintImages.get(id); return im ? [im] : []; }) });
      },
      queuedAt: row.intake.queuedAt,
      askInputs: async (req) => { await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text: req.text, inputRequest: { id: req.id, fields: req.fields.map(({ key, label, type, required, options }) => ({ key, label, type, required, options })) } })]); bus.publish(sid, { type: "chat" }); },
      inputAnswer: async (id) => { const r = (await db().query("SELECT intake->'inputAnswers'->$2 AS a, (intake->'inputAnswers') ? $2 AS has FROM app_test_sessions WHERE id=$1", [sid, id])).rows[0]; return r?.has ? (r.a as Record<string, string> | null) : undefined; },
      ask: async (text) => { await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text, help: true })]); bus.publish(sid, { type: "chat" }); },
    });
  } catch (e) { // the browser could not even start
    if (!lastAttempt) { await setState(sid, "queued"); await say(sid, `Runner error, retrying: ${(e as Error).message.split("\n")[0]}`); throw e; }
    summary = { outcome: "failed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 0, pages: [], requests: 0, failedRequests: 0, defects: 0, steps: [], profile: profile.name, error: (e as Error).message.split("\n")[0] };
  }
  const state = summary.outcome === "cancelled" ? "failed" : summary.outcome;
  await setState(sid, state, summary);
  await say(sid, summary.outcome === "defect_detected" ? `Run finished with ${summary.defects} defect${summary.defects === 1 ? "" : "s"} across ${summary.pages.length} page(s) and ${summary.requests} requests.`
    : summary.outcome === "completed" ? `Run finished with no defects across ${summary.pages.length} page(s) and ${summary.requests} requests.`
    : summary.outcome === "cancelled" ? "Run cancelled." : `Run failed: ${summary.error ?? "unknown error"}`, { run: true });
  if (summary.unfollowed?.length) await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text: `${summary.unfollowed.length} of your message${summary.unfollowed.length === 1 ? "" : "s"} came in when the AI could no longer act, so ${summary.unfollowed.length === 1 ? "it was" : "they were"} not carried out. Type “rerun” to start a new run with the same plan that does ${summary.unfollowed.length === 1 ? "it" : "them"}.` })]);
  await audit(row.workspace_id, null, "session.run", { sid, outcome: summary.outcome, defects: summary.defects });
  if (summary.defects) await (await import("@qa/api/jira.ts")).createDrafts(row.workspace_id, sid, { ai: true }).catch((e) => console.error("[drafts]", sid, e)); // Jira drafts for review
  return summary;
}
