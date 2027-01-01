import crypto from "node:crypto";
import type pg from "pg";
import { db } from "./db.ts";
import { canTransition, InvalidTransition, projectOf, sessionStateFor, ACTIVE_STATES, DEAD_STATES, type ErrorKind, type RunKind, type RunOutcome, type RunState } from "@qa/core/runstate.ts";
import type { Defect } from "@qa/core/events.ts";
import type { TimelineEvent } from "@qa/core/timeline.ts";

export interface RunRow {
  id: string; session_id: string; workspace_id: string; project: string; kind: RunKind; state: RunState; outcome: RunOutcome | null;
  attempt: number; max_attempts: number; recoveries: number; error: string | null; error_kind: ErrorKind | null; retry_of: string | null;
  created_by: string | null; heartbeat_at: string | null; created_at: string; started_at: string | null; finished_at: string | null;
}
export interface RunEvent { run_id: string; seq: number; at: string; type: string; from_state: RunState | null; to_state: RunState | null; data: Record<string, unknown> }

/** A session already has a queued, running or retrying run. */
export class RunActive extends Error { status = 409; constructor(public runId: string) { super("a run of this session is already queued or running"); } }

const ACTIVE = ACTIVE_STATES as string[];
const tx = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
  const c = await db().connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
};
async function event(c: pg.PoolClient, runId: string, type: string, from: RunState | null, to: RunState | null, data: Record<string, unknown> = {}) {
  const seq = (await c.query("UPDATE app_runs SET next_seq = next_seq + 1 WHERE id=$1 RETURNING next_seq - 1 AS seq", [runId])).rows[0].seq as number;
  await c.query("INSERT INTO app_run_events(run_id, seq, type, from_state, to_state, data) VALUES ($1,$2,$3,$4,$5,$6)", [runId, seq, type, from, to, JSON.stringify(data)]);
  return seq;
}

/**
 * Creates a queued run for a session. Refuses (RunActive) when the session already has an active run; the session row is
 * locked meanwhile, so two clicks on Start cannot queue two runs.
 */
export async function createRun(opts: { sessionId: string; kind?: RunKind; createdBy?: string | null; retryOf?: string | null; maxAttempts?: number }): Promise<RunRow> {
  return tx(async (c) => {
    const s = (await c.query("SELECT id, workspace_id, target_url FROM app_test_sessions WHERE id=$1 FOR UPDATE", [opts.sessionId])).rows[0];
    if (!s) throw Object.assign(new Error("session not found"), { status: 404 });
    const active = (await c.query("SELECT id FROM app_runs WHERE session_id=$1 AND state = ANY($2) LIMIT 1", [s.id, ACTIVE])).rows[0];
    if (active) throw new RunActive(active.id);
    const id = `run_${crypto.randomBytes(10).toString("hex")}`;
    const run = (await c.query(`INSERT INTO app_runs(id, session_id, workspace_id, project, kind, state, max_attempts, retry_of, created_by)
      VALUES ($1,$2,$3,$4,$5,'queued',$6,$7,$8) RETURNING *`,
      [id, s.id, s.workspace_id, projectOf(s.target_url), opts.kind ?? "interactive", opts.maxAttempts ?? Number(process.env.QA_RUN_ATTEMPTS ?? 3), opts.retryOf ?? null, opts.createdBy ?? null])).rows[0] as RunRow;
    await event(c, id, "transition", null, "queued", { kind: run.kind, ...(opts.retryOf ? { retryOf: opts.retryOf } : {}) });
    await c.query("UPDATE app_test_sessions SET state='queued', updated_at=now() WHERE id=$1", [s.id]);
    return run;
  });
}

type Patch = Partial<Pick<RunRow, "outcome" | "error" | "error_kind">> & { attempt?: number; recoveries?: number; started?: boolean; /** picked up again from the beginning: its time counts from now */ restarted?: boolean; finished?: boolean };
/**
 * Moves a run to `to` if the lifecycle allows it (InvalidTransition otherwise), writes the event, and keeps the session's
 * state in step. Returns the run after the change and the event's sequence number.
 */
export async function transition(runId: string, to: RunState, patch: Patch = {}, data: Record<string, unknown> = {}, summary?: unknown): Promise<{ run: RunRow; seq: number; from: RunState }> {
  return tx(async (c) => {
    const cur = (await c.query("SELECT * FROM app_runs WHERE id=$1 FOR UPDATE", [runId])).rows[0] as RunRow | undefined;
    if (!cur) throw Object.assign(new Error("run not found"), { status: 404 });
    if (!canTransition(cur.state, to)) throw new InvalidTransition(cur.state, to);
    const run = (await c.query(`UPDATE app_runs SET state=$2,
        outcome = COALESCE($3, outcome), error = CASE WHEN $4::boolean THEN $5 ELSE error END, error_kind = CASE WHEN $4::boolean THEN $6 ELSE error_kind END,
        attempt = COALESCE($7, attempt), recoveries = COALESCE($8, recoveries),
        started_at = CASE WHEN $11::boolean THEN now() WHEN $9::boolean AND started_at IS NULL THEN now() ELSE started_at END,
        heartbeat_at = CASE WHEN $2 = 'running' THEN now() ELSE heartbeat_at END,
        finished_at = CASE WHEN $10::boolean THEN now() ELSE finished_at END
      WHERE id=$1 RETURNING *`,
      [runId, to, patch.outcome ?? null, "error" in patch || "error_kind" in patch, patch.error ?? null, patch.error_kind ?? null,
        patch.attempt ?? null, patch.recoveries ?? null, !!patch.started, !!patch.finished, !!patch.restarted])).rows[0] as RunRow;
    const seq = await event(c, runId, "transition", cur.state, to, { ...data, ...(patch.error ? { error: patch.error, errorKind: patch.error_kind } : {}), ...(patch.attempt ? { attempt: patch.attempt } : {}) });
    // The session mirrors its latest run (an older run finishing late must not overwrite a newer one's state).
    // The results go in with the final state, so nobody sees (and no crash leaves) a finished run without them.
    await c.query(`UPDATE app_test_sessions SET state=$2, run=COALESCE($4::jsonb, run), updated_at=now() WHERE id=$1
      AND NOT EXISTS (SELECT 1 FROM app_runs r, app_runs me WHERE me.id=$3 AND r.session_id=$1 AND r.id<>me.id AND r.created_at > me.created_at)`,
      [run.session_id, sessionStateFor(to, run.outcome), run.id, summary === undefined ? null : JSON.stringify(summary)]); // compared in SQL: JS dates drop the microseconds
    return { run, seq, from: cur.state };
  });
}

/** A run-level event without a state change (e.g. "waiting for a free slot on this project"). */
export async function noteRun(runId: string, type: string, data: Record<string, unknown> = {}) { return tx((c) => event(c, runId, type, null, null, data)); }
export async function heartbeat(runId: string) { await db().query("UPDATE app_runs SET heartbeat_at=now() WHERE id=$1 AND state='running'", [runId]); }

export const getRun = async (id: string) => (await db().query("SELECT * FROM app_runs WHERE id=$1", [id])).rows[0] as RunRow | undefined;
export const runsOf = async (sessionId: string) => (await db().query("SELECT * FROM app_runs WHERE session_id=$1 ORDER BY created_at DESC", [sessionId])).rows as RunRow[];
export const activeRunOf = async (sessionId: string) => (await db().query("SELECT * FROM app_runs WHERE session_id=$1 AND state = ANY($2) ORDER BY created_at DESC LIMIT 1", [sessionId, ACTIVE])).rows[0] as RunRow | undefined;
export const eventsOf = async (runId: string, afterSeq = 0) => (await db().query("SELECT * FROM app_run_events WHERE run_id=$1 AND seq > $2 ORDER BY seq", [runId, afterSeq])).rows as RunEvent[];
/** Runs that ended without a result (failed or interrupted), newest first: the dead-letter list. */
export async function deadRuns(workspaceId: string, limit = 50) {
  return (await db().query(`SELECT r.*, s.target_url, (SELECT count(*) FROM app_runs n WHERE n.retry_of = r.id)::int AS retried
      FROM app_runs r JOIN app_test_sessions s ON s.id = r.session_id
     WHERE r.workspace_id=$1 AND r.state = ANY($2) ORDER BY r.finished_at DESC NULLS LAST LIMIT $3`, [workspaceId, DEAD_STATES as string[], limit])).rows as (RunRow & { target_url: string; retried: number })[];
}
/** Running runs on a project other than `exceptRun` (for the per-project limit). */
export async function runningOnProject(project: string, exceptRun: string) {
  return Number((await db().query("SELECT count(*) FROM app_runs WHERE project=$1 AND state='running' AND id<>$2", [project, exceptRun])).rows[0].count);
}

/** Steps are keyed by position: writing the same run's steps again (a retry, a recovery) updates rows instead of adding. */
export async function saveSteps(runId: string, attempt: number, steps: { text: string; status: string; at: string }[]) {
  if (!steps.length) return;
  await db().query(`INSERT INTO app_run_steps(run_id, step_id, attempt, text, status, at)
    SELECT $1, 's' || lpad(i::text, 4, '0'), $2, s->>'text', s->>'status', (s->>'at')::timestamptz FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS t(s, i)
    ON CONFLICT (run_id, step_id) DO UPDATE SET attempt=EXCLUDED.attempt, text=EXCLUDED.text, status=EXCLUDED.status, at=EXCLUDED.at`, [runId, attempt, JSON.stringify(steps)]);
  // a shorter re-run leaves no stale tail
  await db().query("DELETE FROM app_run_steps WHERE run_id=$1 AND step_id > 's' || lpad($2::text, 4, '0')", [runId, steps.length]);
}
export async function saveDefects(run: Pick<RunRow, "id" | "session_id" | "workspace_id" | "project">, defects: Defect[]) {
  for (const d of defects) {
    await db().query(`INSERT INTO app_defects(run_id, defect_id, session_id, workspace_id, project, kind, title, url, source, found_at, evidence)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (run_id, defect_id) DO UPDATE SET kind=EXCLUDED.kind, title=EXCLUDED.title, url=EXCLUDED.url, source=EXCLUDED.source, evidence=EXCLUDED.evidence`,
      [run.id, d.id, run.session_id, run.workspace_id, run.project, d.kind, d.title.slice(0, 500), d.url ?? null, d.source ?? null, d.at,
        JSON.stringify({ screenshot: d.screenshot, consoleShot: d.consoleShot, networkShot: d.networkShot, step: d.step })]);
  }
}

/**
 * A run's timeline from app_run_events (state changes, attempts, errors, notes) and app_run_steps (what the test did).
 * Each state lasts until the next state change, so "running" carries how long the execution took.
 */
export async function runTimeline(runId: string): Promise<TimelineEvent[]> {
  const evs = await eventsOf(runId);
  const steps = (await db().query("SELECT text, status, at FROM app_run_steps WHERE run_id=$1 ORDER BY step_id", [runId])).rows as { text: string; status: TimelineEvent["status"]; at: Date }[];
  const iso = (d: Date | string) => new Date(d).toISOString();
  const states = evs.filter((e) => e.type === "transition");
  const out: TimelineEvent[] = evs.map((e) => {
    if (e.type === "transition") {
      const next = states[states.indexOf(e) + 1];
      const to = e.to_state ?? "?";
      const d = e.data ?? {};
      const why = [d.attempt ? `attempt ${d.attempt}` : "", d.recovered ? "picked up again after a stall" : "", d.retryInMs ? `retry in ${Math.round(Number(d.retryInMs) / 1000)} s` : "", d.error ? String(d.error).slice(0, 140) : "", d.reason ? String(d.reason).slice(0, 140) : ""].filter(Boolean).join("; ");
      return { at: iso(e.at), kind: "state", label: `${e.from_state ?? "new"} → ${to}${why ? ` (${why})` : ""}`, status: to === "passed" ? "pass" : to === "failed" || to === "interrupted" ? "fail" : to === "retrying" ? "warn" : "info", ms: next ? Date.parse(iso(next.at)) - Date.parse(iso(e.at)) : undefined };
    }
    const kind = (["attempt", "error", "note"] as const).find((k) => k === e.type) ?? "note";
    const text = `${e.type === kind ? "" : `${e.type}: `}${String(e.data?.message ?? e.data?.error ?? e.data?.reason ?? e.data?.text ?? (Object.keys(e.data ?? {}).length ? JSON.stringify(e.data).slice(0, 160) : ""))}`;
    return { at: iso(e.at), kind, label: kind === "attempt" ? `attempt ${e.data?.attempt ?? ""}`.trim() : text, status: kind === "error" ? "fail" : "info" };
  });
  for (const s of steps) out.push({ at: iso(s.at), kind: "step", label: s.text.slice(0, 200), status: s.status ?? "info" });
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
