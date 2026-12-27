import crypto from "node:crypto";
import { Queue, Worker } from "bullmq";
import { db, audit } from "./db.ts";
import { QUEUE, redisConn, enqueueRun } from "./runs.ts";
import { getRun, RunActive, type RunRow } from "./runstore.ts";
import { isAllowed } from "./allowlist.ts";
import { mailOn, sendMail } from "./mail.ts";
import { projectOf } from "@qa/core/runstate.ts";
import { atLeast, type AuthUser } from "@qa/core/roles.ts";
import { decideAlerts, defectKey, droppedByReadOnly, WINDOW, type RunProblems } from "@qa/core/monitor.ts";
import type { Intake } from "@qa/core/session.ts";

/**
 * Monitoring (Phase 8): schedules start read-only "scheduled" runs of a session; after each one, alerts are opened for
 * problems confirmed in 2 of the last 3 runs and resolved after 2 clean runs. The database is the source of truth: a
 * tick claims due schedules with one UPDATE, so two workers (or a restart) never start the same slot twice. With Redis
 * the tick is a BullMQ job scheduler (one tick per interval across all workers); without it, a timer in this process.
 */
export interface Schedule { id: string; workspace_id: string; session_id: string; every_minutes: number; enabled: boolean; next_due_at: string; last_run_id: string | null; last_note: string | null; created_by: string | null; created_at: string; target_url?: string }
export interface Alert { id: string; workspace_id: string; schedule_id: string; project: string; key: string; title: string; state: "open" | "resolved"; seen: number; runs: string[]; opened_at: string; resolved_at: string | null; resolved_by: string | null; notified: Record<string, unknown> }
const err = (status: number, m: string) => Object.assign(new Error(m), { status });
const newId = (p: string) => `${p}_${crypto.randomBytes(8).toString("hex")}`;

export async function createSchedule(u: AuthUser, sid: string, everyMinutes: number): Promise<{ schedule: Schedule; readOnly: string[] }> {
  if (!Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 10080) throw err(400, "everyMinutes: a whole number from 5 to 10080 (one week)");
  const s = (await db().query("SELECT id, target_url, intake FROM app_test_sessions WHERE id=$1 AND workspace_id=$2", [sid, u.workspaceId])).rows[0] as { id: string; target_url: string; intake: Intake } | undefined;
  if (!s) throw err(404, "session not found");
  if (!s.intake?.plan) throw err(409, "plan the session first: a schedule repeats its planned run");
  if (!(await isAllowed(u.workspaceId, projectOf(s.target_url)))) throw err(403, `${projectOf(s.target_url)} is not on the workspace's list of allowed sites`);
  const r = (await db().query(`INSERT INTO app_schedules(id, workspace_id, session_id, every_minutes, created_by) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (session_id) DO UPDATE SET every_minutes=EXCLUDED.every_minutes, enabled=true, next_due_at=now() RETURNING *`, [newId("sch"), u.workspaceId, sid, everyMinutes, u.id])).rows[0] as Schedule;
  await audit(u.workspaceId, u.id, "schedule.create", { schedule: r.id, session: sid, everyMinutes });
  return { schedule: r, readOnly: droppedByReadOnly(s.intake.plan) };
}
export async function listSchedules(ws: string): Promise<Schedule[]> {
  return (await db().query("SELECT sc.*, s.target_url FROM app_schedules sc JOIN app_test_sessions s ON s.id = sc.session_id WHERE sc.workspace_id=$1 ORDER BY sc.created_at", [ws])).rows;
}
export async function updateSchedule(u: AuthUser, id: string, patch: { enabled?: boolean; everyMinutes?: number }): Promise<Schedule> {
  if (patch.everyMinutes !== undefined && (!Number.isInteger(patch.everyMinutes) || patch.everyMinutes < 5 || patch.everyMinutes > 10080)) throw err(400, "everyMinutes: a whole number from 5 to 10080");
  const r = (await db().query(`UPDATE app_schedules SET enabled = COALESCE($3, enabled), every_minutes = COALESCE($4, every_minutes),
      next_due_at = CASE WHEN $3 = true AND NOT enabled THEN now() ELSE next_due_at END WHERE id=$1 AND workspace_id=$2 RETURNING *`,
    [id, u.workspaceId, patch.enabled ?? null, patch.everyMinutes ?? null])).rows[0] as Schedule | undefined;
  if (!r) throw err(404, "schedule not found");
  await audit(u.workspaceId, u.id, "schedule.update", { schedule: id, ...patch });
  return r;
}
export async function deleteSchedule(u: AuthUser, id: string) {
  const r = await db().query("DELETE FROM app_schedules WHERE id=$1 AND workspace_id=$2", [id, u.workspaceId]);
  if (!r.rowCount) throw err(404, "schedule not found");
  await audit(u.workspaceId, u.id, "schedule.delete", { schedule: id });
}

/** Starts the runs of every due schedule. Claiming (moving next_due_at on) and starting are separate: a failed start is noted, not retried this slot. */
export async function tick(now = new Date()): Promise<{ started: string[]; skipped: { schedule: string; why: string }[] }> {
  const due = (await db().query(`UPDATE app_schedules sc SET next_due_at = $1::timestamptz + make_interval(mins => sc.every_minutes)
      FROM app_test_sessions s WHERE s.id = sc.session_id AND sc.enabled AND sc.next_due_at <= $1 RETURNING sc.*, s.target_url`, [now])).rows as Schedule[];
  const started: string[] = [], skipped: { schedule: string; why: string }[] = [];
  for (const sc of due) {
    let note: string | null = null;
    try {
      if (!(await isAllowed(sc.workspace_id, projectOf(sc.target_url!)))) note = `${projectOf(sc.target_url!)} is no longer on the list of allowed sites`;
      else { const run = await enqueueRun(sc.session_id, { kind: "scheduled" }); started.push(run.id); await db().query("UPDATE app_schedules SET last_run_id=$2 WHERE id=$1", [sc.id, run.id]); }
    } catch (e) { note = e instanceof RunActive ? "skipped: the previous run of this session is still queued or running" : `could not start: ${(e as Error).message}`; }
    if (note) skipped.push({ schedule: sc.id, why: note });
    await db().query("UPDATE app_schedules SET last_note=$2 WHERE id=$1", [sc.id, note]);
  }
  return { started, skipped };
}

const FINISHED = ["passed", "failed", "interrupted"];
/** After a scheduled run ends: open alerts for confirmed problems, resolve the ones that went away. */
export async function evaluateAlerts(runId: string): Promise<{ opened: Alert[]; resolved: Alert[]; flakes: string[] }> {
  const run = await getRun(runId);
  const none = { opened: [], resolved: [], flakes: [] };
  if (!run || run.kind !== "scheduled" || !FINISHED.includes(run.state)) return none;
  const sc = (await db().query("SELECT * FROM app_schedules WHERE session_id=$1", [run.session_id])).rows[0] as Schedule | undefined;
  if (!sc) return none;
  const runs = (await db().query(`SELECT * FROM app_runs WHERE session_id=$1 AND kind='scheduled' AND state = ANY($2) ORDER BY finished_at DESC NULLS LAST, created_at DESC LIMIT $3`, [run.session_id, FINISHED, WINDOW])).rows as RunRow[];
  const problems: RunProblems[] = [];
  for (const r of runs) {
    const keys = new Map<string, string>();
    for (const d of (await db().query("SELECT kind, title FROM app_defects WHERE run_id=$1", [r.id])).rows as { kind: string; title: string }[]) keys.set(defectKey(d.kind, d.title), d.title);
    if (r.state !== "passed") keys.set("run:failed", `The scheduled run did not finish: ${r.error ?? r.state}`.slice(0, 300));
    problems.push({ runId: r.id, keys });
  }
  const open = (await db().query("SELECT * FROM app_alerts WHERE schedule_id=$1 AND state='open'", [sc.id])).rows as Alert[];
  const d = decideAlerts(problems, new Set(open.map((a) => a.key)));
  const opened: Alert[] = [], resolved: Alert[] = [];
  for (const o of d.open) {
    const a = (await db().query(`INSERT INTO app_alerts(id, workspace_id, schedule_id, project, key, title, state, seen, runs) VALUES ($1,$2,$3,$4,$5,$6,'open',$7,$8)
      ON CONFLICT (schedule_id, key) WHERE state='open' DO NOTHING RETURNING *`, [newId("alr"), sc.workspace_id, sc.id, run.project, o.key, o.title, o.seen, o.runs])).rows[0] as Alert | undefined;
    if (a) opened.push(await notify(a, "alert.opened"));
  }
  for (const key of d.resolve) {
    const a = (await db().query("UPDATE app_alerts SET state='resolved', resolved_at=now(), resolved_by=$3 WHERE schedule_id=$1 AND key=$2 AND state='open' RETURNING *", [sc.id, key, run.id])).rows[0] as Alert | undefined;
    if (a) resolved.push(await notify(a, "alert.resolved"));
  }
  return { opened, resolved, flakes: d.flakes };
}

/** The workspace's alert delivery, set by an admin: a webhook URL (JSON POST), e-mail addresses, or both. Alerts are always kept in app_alerts too. */
export interface AlertSettings { webhook?: string; emails?: string[] }
export async function getAlertSettings(ws: string): Promise<AlertSettings> {
  return (await db().query("SELECT value FROM app_settings WHERE workspace_id=$1 AND key='alerts'", [ws])).rows[0]?.value ?? {};
}
/** Changes what is given; a webhook of null or an empty list of addresses turns that way off. */
export async function setAlertSettings(u: AuthUser, p: { webhook?: string | null; emails?: string[] }) {
  const cur = await getAlertSettings(u.workspaceId), webhook = p.webhook === undefined ? cur.webhook : p.webhook, emails = p.emails ?? cur.emails;
  if (!atLeast(u.role, "admin")) throw err(403, "only an admin can change where alerts go");
  if (webhook) { let url: URL; try { url = new URL(webhook); } catch { throw err(400, "webhook: a full http(s) URL"); } if (!/^https?:$/.test(url.protocol)) throw err(400, "webhook: http or https only"); }
  await db().query(`INSERT INTO app_settings(workspace_id, key, value) VALUES ($1,'alerts',$2) ON CONFLICT (workspace_id, key) DO UPDATE SET value=EXCLUDED.value`, [u.workspaceId, JSON.stringify({ ...(webhook ? { webhook } : {}), ...(emails?.length ? { emails } : {}) })]);
  await audit(u.workspaceId, u.id, "alerts.settings", { webhook: webhook ? new URL(webhook).host : null, emails: emails?.length ?? 0 });
}
export async function notify(a: Alert, event: "alert.opened" | "alert.resolved"): Promise<Alert> {
  const { webhook, emails } = await getAlertSettings(a.workspace_id);
  console.log(`[alert] ${event} ${a.project}: ${a.title}`);
  const sent: Record<string, unknown> = {};
  if (emails?.length && mailOn()) {
    const open = event === "alert.opened";
    try {
      await sendMail({ to: emails, subject: `${open ? "Problem" : "Resolved"} on ${a.project}: ${a.title}`,
        text: `${open ? `The same problem was found in ${a.seen} of the last scheduled runs` : "The scheduled runs no longer find this problem"} on ${a.project}:\n\n${a.title}\n\nAlerts: ${(process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "")}/settings#monitoring\n` });
      sent[`${event}.email`] = "sent";
    } catch (e) { sent[`${event}.email`] = `error: ${(e as Error).message}`.slice(0, 200); }
  }
  if (webhook) try {
    const r = await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ event, alert: { id: a.id, project: a.project, title: a.title, state: a.state, seen: a.seen, runs: a.runs, openedAt: a.opened_at, resolvedAt: a.resolved_at } }) });
    sent[event] = r.status;
  } catch (e) { sent[event] = `error: ${(e as Error).message}`.slice(0, 200); }
  if (!Object.keys(sent).length) return a;
  return (await db().query("UPDATE app_alerts SET notified = notified || $2::jsonb WHERE id=$1 RETURNING *", [a.id, JSON.stringify(sent)])).rows[0];
}
export async function listAlerts(ws: string, state?: "open" | "resolved"): Promise<(Alert & { target_url: string })[]> {
  return (await db().query(`SELECT a.*, s.target_url FROM app_alerts a JOIN app_schedules sc ON sc.id = a.schedule_id JOIN app_test_sessions s ON s.id = sc.session_id
    WHERE a.workspace_id=$1 AND ($2::text IS NULL OR a.state=$2) ORDER BY a.opened_at DESC LIMIT 200`, [ws, state ?? null])).rows;
}

// ---- the scheduler ----
const TICK_MS = () => Number(process.env.QA_SCHEDULE_TICK_S ?? 60) * 1000;
let timer: NodeJS.Timeout | undefined, tickQueue: Queue | undefined, tickWorker: Worker | undefined;
const runTick = () => tick().then((r) => { if (r.started.length || r.skipped.length) console.log(`[schedule] started ${r.started.length} run(s)${r.skipped.length ? `, skipped ${r.skipped.length}` : ""}`); }).catch((e) => console.error("[schedule]", e));
export async function startScheduler() {
  if (timer || tickWorker || process.env.QA_SCHEDULER === "0") return;
  if (process.env.REDIS_URL) {
    const name = `${QUEUE}-schedules`;
    tickQueue = new Queue(name, { connection: redisConn() });
    await tickQueue.upsertJobScheduler("tick", { every: TICK_MS() }, { name: "tick", opts: { removeOnComplete: 10, removeOnFail: 50 } });
    tickWorker = new Worker(name, async () => { await runTick(); }, { connection: redisConn(), concurrency: 1 });
  } else {
    timer = setInterval(() => void runTick(), TICK_MS()); timer.unref?.();
  }
}
export async function stopScheduler() {
  clearInterval(timer); timer = undefined;
  await tickWorker?.close(); await tickQueue?.close(); tickWorker = undefined; tickQueue = undefined;
}
