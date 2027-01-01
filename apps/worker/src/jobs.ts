import path from "node:path";
import { loadImages } from "@qa/data/uploads.ts";
import type { ImageIn } from "@qa/ai/client.ts";
import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import { Worker, DelayedError } from "bullmq";
import { QUEUE, redisConn, setLocalRunner, closeQueue, RUN_LIMIT_MS, runsDir, workspaceProfile, RetryLater, deliver, memoryQueued, runQueue, type RunJob } from "@qa/data/runs.ts";
import { activeRunOf, getRun, heartbeat, noteRun, runningOnProject, saveDefects, saveSteps, transition, type RunRow } from "@qa/data/runstore.ts";
import { backoffMs, crashToRetry, isActive, isRetryable, type ErrorKind } from "@qa/core/runstate.ts";
import type { Defect } from "@qa/core/events.ts";
import { isAllowed } from "@qa/data/allowlist.ts";
import { eventId, runEmitter, storeLiveEvent, pruneLiveEvents } from "@qa/data/live.ts";
import { uploadRunEvidence, sweepEvidence } from "@qa/data/evidence.ts";
import { forgetSecrets, registerSecrets } from "@qa/core/redaction.ts";
/** The vault name of the read-only database connection (apps/api/src/intake.ts DATA_SECRET). */
const DATA_SECRET = "data.connection";
/** The parts of a connection URL that must never be shown: the password, and the user name with it. */
const secretsOfUrl = (u: string) => { try { const x = new URL(u); return [x.password && decodeURIComponent(x.password), x.password && x.username ? `${x.username}:${x.password}` : undefined]; } catch { return []; } };
import { sweepRecordings } from "@qa/data/retention.ts";
import { aiCacheOn, dbDecisionCache, pruneDecisions } from "@qa/data/decisions.ts";
import { dbWorkflowCache, pruneWorkflows } from "@qa/data/workflows.ts";
export { RUN_LIMIT_MS, runsDir, enqueueRun, workspaceProfile } from "@qa/data/runs.ts";
import { db, audit } from "@qa/data/db.ts";
import { liveBus } from "@qa/data/bus.ts";
import { revealForRun } from "@qa/data/vault.ts";
import { liveRun, PROFILES, type Profile, type RunSummary } from "@qa/runner/live-run.ts";
import { approvalPrompt } from "@qa/runner/visual-baseline.ts";
import type { Intake } from "@qa/core/session.ts";
import type { TestDatum } from "@qa/runner/agent.ts";
import { readOnlyPlan } from "@qa/core/monitor.ts";
import { evaluateAlerts, stopScheduler } from "@qa/data/schedules.ts";
import { runGrid } from "@qa/runner/grid-run.ts";
import { gridSettings } from "@qa/data/grid-settings.ts";
import { finishedText, reconcileRun } from "@qa/data/registry.ts";
import { checkConsistency } from "@qa/data/consistency.ts";
import { checksFor, selectedModules } from "@qa/core/modules.ts";
import { scanProfile } from "@qa/core/scan-profile.ts";

const PROJECT_LIMIT = () => Number(process.env.QA_PROJECT_CONCURRENCY ?? 1); // runs at a time against one site
const MAX_RECOVERIES = () => Number(process.env.QA_RUN_MAX_RECOVERIES ?? 2); // a stalled run is picked up again at most this often
const HEARTBEAT_MS = 15_000, STALE_MS = 90_000;

/** Starts the BullMQ consumer in this process (serve does this unless QA_WEB_WORKER=0; `npm run worker` runs only this). */
export function startWorker(concurrency = Number(process.env.QA_WEB_CONCURRENCY ?? 1)) {
  if (!process.env.REDIS_URL || worker) return;
  worker = new Worker<RunJob | { sid: string }>(QUEUE, async (job, token) => {
    const runId = "runId" in job.data ? job.data.runId : (await activeRunOf(job.data.sid))?.id; // jobs queued before run records existed
    if (!runId) return;
    try { await processRun(runId); }
    catch (e) {
      if (e instanceof RetryLater && e.reason === "busy") { await job.moveToDelayed(Date.now() + e.delayMs, token); throw new DelayedError(); }
      throw e; // a retry: BullMQ waits (exponential backoff) and delivers it again
    }
  }, { connection: redisConn(), concurrency, lockDuration: 60_000, maxStalledCount: MAX_RECOVERIES() });
  // BullMQ gave up on a job (attempts used up, or stalled too often): end its run if it is still active.
  worker.on("failed", (job, e) => {
    const runId = job && "runId" in job.data ? job.data.runId : undefined;
    console.error("[run] failed", runId ?? job?.data.sid, e.message);
    if (runId) void endIfActive(runId, /stalled/i.test(e.message) ? "interrupted" : "failed", e.message, /stalled/i.test(e.message) ? "stalled" : "retryable");
  });
  recoveryTimer = setInterval(() => void recoverRuns({ startup: false }).catch((e: Error) => console.error("[recover]", e)), 60_000);
  recoveryTimer.unref?.();
}
let worker: Worker | undefined, recoveryTimer: NodeJS.Timeout | undefined;
export async function stopJobs() { await stopScheduler().catch(() => {}); clearInterval(recoveryTimer); clearInterval(janitorTimer); janitorTimer = undefined; await worker?.close(); await closeQueue(); worker = undefined; }

/** Stores the run summary on the session (its state is kept by the run state machine) and tells watchers. */
async function publishState(sid: string, run?: RunSummary, runId?: string) {
  if (run) await db().query("UPDATE app_test_sessions SET run=$2, updated_at=now() WHERE id=$1", [sid, JSON.stringify(run)]);
  const st = (await db().query("SELECT state FROM app_test_sessions WHERE id=$1", [sid])).rows[0]?.state;
  if (!st) return;
  const e = { type: "state" as const, state: st };
  // Stored with the run's live events when the run is known, so a reconnecting browser replays it in order.
  const seq = runId ? await storeLiveEvent(runId, e).catch(() => undefined) : undefined;
  liveBus().publish(sid, e, seq ? eventId(runId!, seq) : undefined);
}
async function say(sid: string, text: string, extra: Record<string, unknown> = {}) {
  await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'system',$2)", [sid, JSON.stringify({ text, ...extra })]);
}
/** Ends a run that is still queued/running/retrying (worker gave up, or the run was found abandoned). */
async function endIfActive(runId: string, to: "failed" | "interrupted", error: string, kind: ErrorKind) {
  const r = await getRun(runId);
  if (!r || !isActive(r.state)) return;
  await transition(runId, to, { error: error.slice(0, 500), error_kind: kind, outcome: "failed", finished: true });
  await say(r.session_id, to === "interrupted"
    ? "The run was interrupted (the worker running it stopped). Press “Retry run” to run it again."
    : `Run failed: ${error.split("\n")[0].slice(0, 200)}. Press “Retry run” to run it again.`, { run: true });
  await publishState(r.session_id, undefined, runId);
}

/**
 * How long a run was really worked on: from its start to its last heartbeat. The hours in which the computer slept, or
 * Docker or the app was closed, do not count: such a run is started again, not given up (QA_RUN_MAX_RECOVERIES still ends one that keeps stopping).
 * After a day without a sign of life nobody expects it to start by itself any more: it ends as interrupted.
 */
const IDLE_MAX_MS = 24 * 3600_000;
export const workedMs = (r: Pick<RunRow, "started_at" | "heartbeat_at">) => r.started_at && r.heartbeat_at ? Math.max(0, new Date(r.heartbeat_at).getTime() - new Date(r.started_at).getTime()) : 0;

/**
 * Finds runs that nothing is executing and gets them moving again, or ends them:
 * - a queued or retrying run whose job is gone (no Redis job, or the in-memory queue died with its process) is delivered again;
 * - a running run whose worker stopped sending heartbeats is delivered again (processRun counts the recovery and ends it as
 *   interrupted after QA_RUN_MAX_RECOVERIES), unless Redis still shows its job active (BullMQ's stall check handles that)
 *   or the run was already worked on for longer than a run may take, or stopped more than a day ago, which ends it as interrupted;
 * - a session left "queued"/"running" from before run records existed is marked failed.
 */
export async function recoverRuns({ startup }: { startup: boolean }) {
  const RUN_MAX_MS = Number(process.env.QA_WEB_RUN_MAX_S ?? 2700) * 1000;
  const rows = (await db().query(`SELECT * FROM app_runs WHERE state IN ('queued','running','retrying')
     AND (state <> 'running' OR heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => $1))`, [STALE_MS / 1000])).rows as RunRow[];
  const inMemory = new Set(memoryQueued());
  for (const r of rows) {
    const jobState = process.env.REDIS_URL ? await (await runQueue().getJob(r.id))?.getState().catch(() => undefined) : (inMemory.has(r.id) ? "waiting" : undefined);
    if (jobState && ["waiting", "delayed", "prioritized", "waiting-children"].includes(jobState)) continue; // still queued
    if (jobState === "active") continue; // a worker holds it; BullMQ re-delivers it if that worker died
    if (!process.env.REDIS_URL && !startup) continue; // in-memory: only a fresh process can know its queue was lost
    const idle = r.state === "queued" ? 0 : Date.now() - new Date(r.heartbeat_at ?? r.created_at).getTime();
    if (idle > IDLE_MAX_MS) { await endIfActive(r.id, "interrupted", "the run stopped more than a day ago", "stalled"); continue; }
    if (workedMs(r) > RUN_MAX_MS) { await endIfActive(r.id, "interrupted", "the run was abandoned (its worker stopped) and had already used all its time", "stalled"); continue; }
    console.log(`[recover] ${r.id} (${r.state}) has no worker: delivering it again`);
    await deliver(r);
  }
  if (startup) {
    const legacy = (await db().query(`SELECT s.id FROM app_test_sessions s WHERE s.state IN ('queued','running')
       AND NOT EXISTS (SELECT 1 FROM app_runs r WHERE r.session_id = s.id AND r.state IN ('queued','running','retrying'))`)).rows as { id: string }[];
    for (const { id } of legacy) {
      await db().query("UPDATE app_test_sessions SET state='failed', updated_at=now() WHERE id=$1", [id]);
      await say(id, "This run was interrupted when the servers stopped. Type “rerun” to start it again.", { run: true });
    }
    if (legacy.length) console.log(`[recover] ${legacy.length} session(s) left running from before run tracking marked failed`);
  }
}

/**
 * Janitor: removes leftover sandboxes (containers, egress proxies, networks, volumes, ZAP scans) older than their maximum
 * runtime. Runs at start and every QA_JANITOR_MIN minutes (default 10); does nothing when Docker is not running.
 */
export function startJanitor() {
  if (janitorTimer || process.env.QA_JANITOR === "0") return;
  const sweep = async () => {
    const { sweepSandboxes } = await import("@qa/runner/isolation/janitor.ts");
    const r = await sweepSandboxes();
    const n = r.containers.length + r.networks.length + r.volumes.length;
    if (n) console.log(`[janitor] removed ${r.containers.length} container(s), ${r.networks.length} network(s), ${r.volumes.length} volume(s) left by stopped runs`);
    const events = await pruneLiveEvents(), ev = await sweepEvidence(), decisions = await pruneDecisions() + await pruneWorkflows();
    if (events || ev.objects || decisions) console.log(`[janitor] retention: ${events} stored live event(s), ${ev.objects} evidence object(s), ${decisions} cached AI decision(s) removed`);
    const days = Number(process.env.QA_RETAIN_TRACE_DAYS || NaN); // recordings of old runs: only when the owner set how long to keep them
    if (days >= 0) for (const r of await sweepRecordings(days)) console.log(`[janitor] recordings of ${r.sid} (${r.site}) removed: ${r.files.join(", ")}, ${Math.round(r.bytes / 1048576)} MB`);
  };
  void sweep().catch((e) => console.error("[janitor]", e));
  janitorTimer = setInterval(() => void sweep().catch((e) => console.error("[janitor]", e)), Number(process.env.QA_JANITOR_MIN ?? 10) * 60_000);
  janitorTimer.unref?.();
}
let janitorTimer: NodeJS.Timeout | undefined;

setLocalRunner((job) => processRun(job.runId)); // without Redis this process runs the in-memory queue

/**
 * Runs one run. Safe to deliver twice: a finished run is skipped, a run found "running" is a stalled execution picked up
 * again (ends as interrupted after QA_RUN_MAX_RECOVERIES). Throws RetryLater to be delivered again (busy project or a
 * retryable error with attempts left); every other error ends the run as failed.
 */
export async function processRun(runId: string): Promise<RunSummary | undefined> {
  let run = await getRun(runId);
  if (!run || !isActive(run.state)) return undefined; // cancelled, finished or unknown: nothing to do
  const row = (await db().query("SELECT id, workspace_id, target_url, state, intake FROM app_test_sessions WHERE id=$1", [run.session_id])).rows[0] as { id: string; workspace_id: string; target_url: string; state: string; intake: Intake & { cancel?: boolean } } | undefined;
  const sid = run.session_id;
  if (!row?.intake.plan) { await endIfActive(runId, "failed", "the session has no plan", "fatal"); return undefined; }
  if (row.intake.cancel && run.state !== "running") { await transition(runId, "cancelled", { outcome: "cancelled", error_kind: "cancelled", error: "cancelled before it started", finished: true }); await publishState(sid, undefined, runId); return undefined; }
  // Defence in depth: the site must still be on the workspace's allowed list (it may have been removed after queuing).
  if (!(await isAllowed(run.workspace_id, run.project))) { await endIfActive(runId, "failed", `${run.project} is no longer on the workspace's list of allowed sites`, "fatal"); return undefined; }
  // One run at a time per site (QA_PROJECT_CONCURRENCY): wait for a free slot without using up an attempt.
  if (run.state !== "running" && await runningOnProject(run.project, runId) >= PROJECT_LIMIT()) {
    await noteRun(runId, "waiting", { reason: "project busy", project: run.project });
    throw new RetryLater(10_000, "busy", `another run on ${run.project} is in progress`);
  }
  if (run.state === "running") { // picked up again after the worker that had it stopped
    if (run.recoveries >= MAX_RECOVERIES()) { await endIfActive(runId, "interrupted", "the run stalled too often", "stalled"); return undefined; }
    run = (await transition(runId, "running", { recoveries: run.recoveries + 1, restarted: true }, { recovered: true })).run;
    await say(sid, "The worker running this test stopped; another worker picked it up and starts it again.");
  } else {
    run = (await transition(runId, "running", { attempt: run.attempt + 1, started: true })).run;
  }
  const pulse = setInterval(() => void heartbeat(runId).catch(() => {}), HEARTBEAT_MS);
  try { return await execute(run, row); }
  catch (e) { // failed before or after the browser part (vault, files, database): end the run instead of leaving it "running"
    if (e instanceof RetryLater) throw e;
    console.error("[run]", runId, e);
    await endIfActive(runId, "failed", (e as Error).message ?? String(e), isRetryable(e) ? "retryable" : "fatal").catch(() => {});
    return undefined;
  } finally {
    clearInterval(pulse); forgetSecrets(runId);
    // a scheduled run that ended (in any way) may confirm or clear a problem: open or resolve alerts
    if (run.kind === "scheduled") await evaluateAlerts(runId).catch((e) => console.error("[alerts]", runId, e));
  }
}

async function execute(run: RunRow, row: { id: string; workspace_id: string; target_url: string; intake: Intake & { cancel?: boolean } }): Promise<RunSummary | undefined> {
  // Scheduled (monitoring) runs are read-only whatever the session planned: public pages and the passive baseline only.
  const sid = row.id, plan = run.kind === "scheduled" ? readOnlyPlan(row.intake.plan!) : row.intake.plan!, profile = await workspaceProfile(row.workspace_id);
  let credentials: { username: string; password: string; name?: string } | undefined;
  if (plan.credentials) {
    const sec = await revealForRun(row.workspace_id, [plan.credentials.usernameId, plan.credentials.passwordId]);
    const names = (await db().query("SELECT id, name FROM app_vault WHERE id = ANY($1)", [[plan.credentials.usernameId, plan.credentials.passwordId]])).rows as { id: string; name: string }[];
    const byId = Object.fromEntries(names.map((n) => [n.id, sec[n.name]]));
    if (byId[plan.credentials.usernameId] && byId[plan.credentials.passwordId]) credentials = { username: byId[plan.credentials.usernameId], password: byId[plan.credentials.passwordId] };
    else { await say(sid, "The test account in the plan is no longer in the vault; continuing without logging in."); }
  }
  // The second account (between-accounts check): read from the vault the same way, only when the first account is in use.
  let secondCredentials: { username: string; password: string } | undefined;
  if (plan.secondAccount && credentials) {
    const sa = plan.secondAccount, sec2 = await revealForRun(row.workspace_id, [sa.usernameId, sa.passwordId]);
    const names2 = (await db().query("SELECT id, name FROM app_vault WHERE id = ANY($1)", [[sa.usernameId, sa.passwordId]])).rows as { id: string; name: string }[];
    const by2 = Object.fromEntries(names2.map((n) => [n.id, sec2[n.name]]));
    if (by2[sa.usernameId] && by2[sa.passwordId]) secondCredentials = { username: by2[sa.usernameId], password: by2[sa.passwordId] };
    else await say(sid, "The second test account in the plan is no longer in the vault; the between-accounts check is skipped.");
  }
  // All saved test data of the workspace is available to the agent by name (values decrypted here, never sent to the model).
  // The database connection (Settings → Database) is never test data: it goes to the read-only integrity check only.
  const vaultRows = (await db().query("SELECT id, name, kind FROM app_vault WHERE workspace_id=$1", [row.workspace_id])).rows as { id: string; name: string; kind: TestDatum["kind"] }[];
  const items = vaultRows.filter((i) => i.name !== DATA_SECRET);
  const dataRow = vaultRows.find((i) => i.name === DATA_SECRET);
  const dataUrl = dataRow && checksFor(selectedModules(plan)).data ? (await revealForRun(row.workspace_id, [dataRow.id]))[DATA_SECRET] : undefined;
  const plain = await revealForRun(row.workspace_id, items.map((i) => i.id));
  const data: TestDatum[] = items.filter((i) => plain[i.name] !== undefined).map((i) => ({ name: i.name, kind: i.kind, value: plain[i.name] }));
  if (credentials && plan.credentials) { // "shop.username" -> "shop.name"
    const userItem = items.find((i) => i.id === plan.credentials!.usernameId), prefix = userItem?.name.replace(/\.[^.]+$/, "");
    const nm = prefix ? data.find((d) => d.name === `${prefix}.name`) : undefined;
    if (nm) credentials.name = nm.value;
  }
  const outDir = path.join(runsDir(), sid);
  fs.rmSync(outDir, { recursive: true, force: true });
  await publishState(sid, undefined, run.id);
  await say(sid, `Run started (${profile.name} profile, ${profile.width}×${profile.height}${run.attempt > 1 ? `, attempt ${run.attempt} of ${run.max_attempts}` : ""}).`);
  const bus = liveBus(), hintImages = new Map<string, ImageIn | undefined>();
  // Everything this run emits goes through its emitter (redacted, numbered, stored, then published), and its secrets are
  // known to the central redaction while it runs (AI calls, logs, uploads).
  const live = runEmitter(run);
  registerSecrets(run.id, [credentials?.username, credentials?.password, secondCredentials?.username, secondCredentials?.password, ...data.map((d) => d.value), dataUrl, ...(dataUrl ? secretsOfUrl(dataUrl) : [])]);
  let summary: RunSummary;
  const deadline = Date.now() + RUN_LIMIT_MS;
  // Time held back for the cross-browser grid, which runs after the test: without it the test (which explores until its
  // deadline) leaves the grid nothing, and every cell is skipped with "the run's time limit was reached".
  const gridOn = scanProfile(plan.scanProfile).grid && checksFor(selectedModules(plan)).grid && await gridSettings(row.workspace_id).then((g) => g.enabled && g.browsers.length > 0 && g.viewports.length > 0).catch(() => false);
  // About 75 s a page: a desktop cell took ~60 s a page on a docs site (QA_GRID_RESERVE_S overrides).
  const gridReserve = gridOn ? Math.min(RUN_LIMIT_MS / 4, Math.max(0, Number(process.env.QA_GRID_RESERVE_S ?? Math.max(300, scanProfile(plan.scanProfile).gridPages * 75))) * 1000) : 0;
  try {
    summary = await liveRun({
      target: row.target_url, plan, outDir, profile, credentials, secondCredentials, data, dataUrl, deadline: deadline - gridReserve, workspaceId: row.workspace_id,
      emit: (e) => live.emit(e),
      isCancelled: async () => !!(await db().query("SELECT (intake->>'cancel')::boolean AS c FROM app_test_sessions WHERE id=$1", [sid])).rows[0]?.c,
      hints: async () => {
        const h = (await db().query("SELECT intake->'hints' AS h FROM app_test_sessions WHERE id=$1", [sid])).rows[0]?.h;
        if (!Array.isArray(h)) return [];
        // Screenshots attached to a hint are read once and kept (the runner asks for hints every 1.5 s while the model works).
        return h.map((x: string | { text: string; attachments?: string[] }) => typeof x === "string" ? x
          : { text: String(x.text ?? ""), images: (x.attachments ?? []).flatMap((id) => { if (!hintImages.has(id)) hintImages.set(id, loadImages(sid, [id])[0]); const im = hintImages.get(id); return im ? [im] : []; }) });
      },
      queuedAt: row.intake.queuedAt,
      decisions: aiCacheOn() ? dbDecisionCache(row.workspace_id, run.project) : undefined, // the same situation on this site reuses the AI's decision
      workflows: aiCacheOn() ? dbWorkflowCache(row.workspace_id, run.project) : undefined, // a task finished before is replayed without the AI
      askInputs: async (req) => { await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text: req.text, inputRequest: { id: req.id, fields: req.fields.map(({ key, label, type, required, options }) => ({ key, label, type, required, options })) } })]); bus.publish(sid, { type: "chat" }); },
      inputAnswer: async (id) => { const r = (await db().query("SELECT intake->'inputAnswers'->$2 AS a, (intake->'inputAnswers') ? $2 AS has FROM app_test_sessions WHERE id=$1", [sid, id])).rows[0]; return r?.has ? (r.a as Record<string, string> | null) : undefined; },
      // The Cross-browser module: the grid runs in its place in the module order (between SEO and Database).
      crossBrowser: gridOn ? { reserveMs: gridReserve, run: (x) => crossBrowserGrid(row, outDir, live, x) } : undefined,
      ask: async (text) => { await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text, help: true })]); bus.publish(sid, { type: "chat" }); },
    });
    const crash = crashToRetry(summary, run);
    if (crash) throw crash; // the browser died during the run: run it again instead of ending it as failed
    if (summary.outcome === "failed" && isRetryable(new Error(summary.error ?? ""))) (summary as RunSummary & { errorKind?: ErrorKind }).errorKind = "retryable"; // the last attempt
  } catch (e) { // the browser could not even start, or it died during the run
    const msg = (e as Error).message?.split("\n")[0] ?? String(e);
    if (isRetryable(e) && run.attempt < run.max_attempts) {
      const delay = backoffMs(run.attempt);
      await transition(run.id, "retrying", { error: msg.slice(0, 500), error_kind: "retryable" }, { retryInMs: delay });
      await live.flush(); forgetSecrets(run.id);
      await publishState(sid, undefined, run.id);
      await say(sid, `Runner error, retrying in ${Math.round(delay / 1000)} s (attempt ${run.attempt + 1} of ${run.max_attempts}): ${msg}`);
      throw new RetryLater(delay, "retry", msg);
    }
    summary = { outcome: "failed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 0, pages: [], requests: 0, failedRequests: 0, defects: 0, steps: [], profile: profile.name, error: msg };
    (summary as RunSummary & { errorKind?: ErrorKind }).errorKind = isRetryable(e) ? "retryable" : "fatal";
  }
  await live.flush(); // every live event is stored before the run's final state
  // Index the results (idempotent), then end the run: finished runs pass whatever they found; crashes and cancels do not.
  await saveSteps(run.id, run.attempt, summary.steps).catch((e) => console.error("[steps]", run.id, e));
  if (summary.defects) {
    const defects = (() => { try { return JSON.parse(fs.readFileSync(path.join(outDir, "defects.json"), "utf8")) as Defect[]; } catch { return []; } })();
    await saveDefects(run, defects).catch((e) => console.error("[defects]", run.id, e));
  }
  // Defect registry: the run's raw findings, triaged and matched to the project's permanent defects (BUG-0001…).
  if (summary.outcome === "completed" || summary.outcome === "defect_detected") {
    try {
      const reg = await reconcileRun({ workspaceId: row.workspace_id, project: new URL(row.target_url).hostname, sessionId: sid, outDir, scanProfile: summary.scanProfile, modules: plan.modules });
      summary.registry = reg.counts;
      const t = reg.counts.thisRun, text = `Defect registry · ${reg.counts.active} active confirmed defect(s) (${Object.entries(reg.counts.bySeverity).filter(([, n]) => n).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(", ") || "none"}); this run: ${t.new} new, ${t.persistent} still present, ${t.reopened} reopened, ${t.resolved} resolved; ${reg.counts.needsVerification} need verification, ${reg.counts.informational} informational`;
      const st = { text, status: reg.counts.active ? "warn" : "pass", at: new Date().toISOString() }; summary.steps.push(st); live.emit({ type: "step", ...st } as never);
      writeSteady(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
      // Every count the screens and reports show must agree with the registry snapshot just written.
      const cc = checkConsistency(outDir);
      (summary as RunSummary & { consistency?: unknown }).consistency = cc;
      const ct = { text: cc.ok ? `Report consistency · ${cc.checks} checks passed: every finding belongs to one defect, counts agree everywhere` : `Report consistency · ${cc.failures.length} of ${cc.checks} checks failed: ${cc.failures.slice(0, 3).join("; ")}`, status: cc.ok ? "pass" : "warn", at: new Date().toISOString() };
      summary.steps.push(ct); live.emit({ type: "step", ...ct } as never);
      writeSteady(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
    } catch (e) { console.error("[registry]", sid, (e as Error).message); }
  }
  const errorKind = (summary as RunSummary & { errorKind?: ErrorKind }).errorKind ?? "fatal";
  await transition(run.id, summary.outcome === "cancelled" ? "cancelled" : summary.outcome === "failed" ? "failed" : "passed", {
    outcome: summary.outcome, finished: true,
    ...(summary.outcome === "failed" ? { error: (summary.error ?? "unknown error").slice(0, 500), error_kind: errorKind } : summary.outcome === "cancelled" ? { error_kind: "cancelled" as const } : {}),
  }, { defects: summary.defects, durationMs: summary.durationMs }, summary);
  await publishState(sid, summary, run.id);
  await say(sid, summary.outcome === "defect_detected" ? (summary.registry ? finishedText(summary.pages.length, summary.requests, summary.registry) : `Run finished with ${summary.defects} finding${summary.defects === 1 ? "" : "s"} across ${summary.pages.length} page(s) and ${summary.requests} requests.`)
    : summary.outcome === "completed" ? `Run finished with no defects across ${summary.pages.length} page(s) and ${summary.requests} requests.`
    : summary.outcome === "cancelled" ? "Run cancelled." : `Run failed: ${summary.error ?? "unknown error"}. Press “Retry run” to run it again.`, { run: true });
  const toApprove = summary.outcome === "completed" || summary.outcome === "defect_detected" ? approvalPrompt(outDir) : undefined;
  if (toApprove) await say(sid, toApprove);
  if (summary.unfollowed?.length) await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,'ai',$2)", [sid, JSON.stringify({ text: `${summary.unfollowed.length} of your message${summary.unfollowed.length === 1 ? "" : "s"} came in when the AI could no longer act, so ${summary.unfollowed.length === 1 ? "it was" : "they were"} not carried out. Type “rerun” to start a new run with the same plan that does ${summary.unfollowed.length === 1 ? "it" : "them"}.` })]);
  await audit(row.workspace_id, null, "session.run", { sid, outcome: summary.outcome, defects: summary.defects });
  // Evidence to object storage (when configured): text files redacted, size limits, retention.
  await uploadRunEvidence({ ...run, workspace_id: row.workspace_id }, outDir).catch((e) => console.error("[evidence]", sid, (e as Error).message));
  forgetSecrets(run.id);
  return summary;
}

/**
 * After the live run: the pages it visited in every browser and screen size the workspace chose, all at once, each
 * cell in its own sandbox (see packages/runner/src/grid-run.ts). Cells stream to the Live browser pane as they
 * change; their issues join the run's defects (and so its bug drafts and PDF).
 */
async function crossBrowserGrid(row: { id: string; workspace_id: string; target_url: string; intake: Intake & { cancel?: boolean } }, outDir: string, live: { emit: (e: import("@qa/core/events.ts").LiveEvent) => void },
  x: { pages: string[]; network: { method?: string; url: string; status?: number; failure?: string }[]; step: (text: string, status?: "info" | "pass" | "fail" | "warn") => void; deadline: number }): Promise<Defect[]> {
  const g = await gridSettings(row.workspace_id);
  if (!g.enabled || !g.browsers.length || !g.viewports.length) { x.step("Cross-browser grid · turned off in Settings"); return []; }
  const step = x.step;
  step(`Cross-browser grid · ${g.browsers.length} browser(s) x ${g.viewports.length} screen size(s), each cell isolated as strongly as this machine allows (reported when the grid ends)`);
  const host = new URL(row.target_url).hostname;
  // The site's own resources from other hosts (its API, fonts, payment script), as the main run loaded them: without
  // these, every browser in the grid reports the site's own requests as failed (blocked by the sandbox, not by the site).
  const loaded = x.network;
  const siteHosts = [...new Set(loaded.filter((n) => (n.status ?? 0) > 0 && (n.status ?? 0) < 400 && !n.failure).map((n) => { try { return new URL(n.url).hostname; } catch { return ""; } }).filter((h) => h && h !== host))].slice(0, 30);
  if (siteHosts.length) step(`Cross-browser grid · also allowing the hosts the site loaded its own resources from: ${siteHosts.join(", ")}`);
  const res = await runGrid({
    target: row.target_url, pages: x.pages, outDir, browsers: g.browsers, viewports: g.viewports, deadline: x.deadline, maxPages: Math.max(g.maxPages, x.pages.length), // the run picked its pages (changed first: core/page-rotation.ts)
    concurrency: g.concurrency, fitMemory: true, mainNetwork: loaded,
    scope: { allowedHosts: [host, ...siteHosts], allowPrivate: process.env.QA_ALLOW_PRIVATE === "1", authorizedBy: row.intake.plan?.authorizedBy ?? "workspace allowlist" },
    emit: (cell) => live.emit({ type: "grid", cell }),
    isCancelled: async () => !!(await db().query("SELECT (intake->>'cancel')::boolean AS c FROM app_test_sessions WHERE id=$1", [row.id])).rows[0]?.c,
  });
  const done = res.cells.filter((c) => c.status === "done").length, bad = res.cells.filter((c) => c.status === "error");
  step(`Cross-browser grid · ${done} of ${res.cells.length} cell(s) checked (${res.isolation === "local" ? "local processes, not sandboxed" : res.isolation === "microvm" ? "one microVM each" : "one hardened container each"}), ${res.defects.length} issue(s)${bad.length ? `; ${bad.length} could not run: ${bad[0].error}` : ""}; ${res.pagesChecked.length} of ${res.pagesTotal} page(s) finished in every browser${res.pagesChecked.length < res.pagesTotal - res.pagesSkipped.length ? " (the rest come first in the next run)" : ""}${res.pagesSkipped.length ? ` (page limit ${res.pagesTotal - res.pagesSkipped.length} in Settings; not checked: ${res.pagesSkipped.slice(0, 5).join(", ")}${res.pagesSkipped.length > 5 ? ", …" : ""})` : ""}`, res.defects.length ? "warn" : bad.length ? "fail" : "pass");
  return res.defects;
}
