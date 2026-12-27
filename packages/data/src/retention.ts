import fs from "node:fs";
import path from "node:path";
import { ACTIVE } from "@qa/core/lifecycle.ts";
import { writeSteady } from "@qa/core/files.ts";
import { projectOf } from "@qa/core/runstate.ts";
import { db } from "./db.ts";
import { runsDir } from "./runs.ts";

/**
 * Recordings of old runs (docs/RETENTION_POLICY.md). A Playwright trace and the full HAR are 300 MB to 1.2 GB a run and
 * only help while a problem is being looked at; everything the reports need (JSON, screenshots, PDFs) is kept.
 * Never removed: the newest finished run of each site, runs that show a defect that is still open, runs with a ticket
 * exported to Jira, and runs still going. The worker does this only when QA_RETAIN_TRACE_DAYS is set.
 */
export const RECORDINGS = ["trace.zip", "network.har"];
export interface RunAge { sid: string; workspaceId: string; site: string; /** undefined: not finished */ finishedAt?: string; ok: boolean; openDefects: number; exported: number }
export type Kept = "running" | "newest run of its site" | "has an open defect" | "exported to Jira" | "recent";

/** Why a run's recordings stay, or undefined when they may go. */
export function keepReasons(runs: RunAge[], o: { days: number; now?: number }): Map<string, Kept | undefined> {
  const newest = new Map<string, RunAge>(), key = (r: RunAge) => `${r.workspaceId}|${r.site}`;
  // A finished run is the site's reference; a failed one only when there is no other.
  for (const r of runs) {
    if (!r.finishedAt) continue;
    const b = newest.get(key(r));
    if (!b || (r.ok && !b.ok) || (r.ok === b.ok && r.finishedAt > b.finishedAt!)) newest.set(key(r), r);
  }
  const before = (o.now ?? Date.now()) - o.days * 86_400_000;
  return new Map(runs.map((r) => [r.sid, !r.finishedAt ? "running" : newest.get(key(r)) === r ? "newest run of its site" : r.openDefects ? "has an open defect"
    : r.exported ? "exported to Jira" : Date.parse(r.finishedAt) > before ? "recent" : undefined]));
}

async function runAges(): Promise<RunAge[]> {
  const rows = (await db().query(`SELECT s.id, s.workspace_id, s.target_url, s.state, s.updated_at,
      (SELECT max(r.finished_at) FROM app_runs r WHERE r.session_id = s.id) AS finished_at,
      EXISTS (SELECT 1 FROM app_runs r WHERE r.session_id = s.id AND r.finished_at IS NULL) AS going,
      (SELECT count(*)::int FROM app_defect_registry d WHERE d.workspace_id = s.workspace_id AND d.last_session = s.id AND d.status = ANY($1)) AS open_defects,
      (SELECT count(*)::int FROM app_drafts d WHERE d.session_id = s.id AND d.status = 'exported') AS exported
    FROM app_test_sessions s`, [ACTIVE])).rows;
  return rows.map((r) => {
    const over = !r.going && ["completed", "defect_detected", "failed"].includes(r.state);
    return { sid: r.id, workspaceId: r.workspace_id, site: projectOf(r.target_url), finishedAt: over ? new Date(r.finished_at ?? r.updated_at).toISOString() : undefined,
      ok: r.state !== "failed", openDefects: r.open_defects, exported: r.exported };
  });
}

export interface RecordingRow { sid: string; site: string; finishedAt?: string; bytes: number; files: string[]; keep?: Kept }
/** Every run that has recordings on disk, with why they stay. A folder no session knows is left alone. */
export async function listRecordings(days: number): Promise<RecordingRow[]> {
  const runs = await runAges(), keep = keepReasons(runs, { days });
  return runs.flatMap((r) => {
    const dir = path.join(runsDir(), r.sid), files = RECORDINGS.filter((f) => fs.existsSync(path.join(dir, f)));
    return files.length ? [{ sid: r.sid, site: r.site, finishedAt: r.finishedAt, bytes: files.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0), files, keep: keep.get(r.sid) }] : [];
  });
}

/** Removes the recordings that may go, and the links to them. Returns what was removed. */
export async function sweepRecordings(days: number): Promise<RecordingRow[]> {
  const gone: RecordingRow[] = [], note = `removed after ${days} day(s) to save space (QA_RETAIN_TRACE_DAYS)`;
  for (const r of (await listRecordings(days)).filter((x) => !x.keep)) {
    const dir = path.join(runsDir(), r.sid), files = r.files.filter((f) => { try { fs.rmSync(path.join(dir, f)); return true; } catch { return false; } }); // a file someone has open goes next time
    if (!files.length) continue;
    const drop = [...(files.includes("trace.zip") ? ["trace"] : []), ...(files.includes("network.har") ? ["har"] : [])];
    await db().query("UPDATE app_test_sessions SET run = (run - $2::text[]) || $3::jsonb WHERE id=$1 AND run IS NOT NULL", [r.sid, drop, JSON.stringify(drop.includes("trace") ? { traceNote: note } : {})]);
    const f = path.join(dir, "summary.json");
    try { const s = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>; for (const k of drop) delete s[k]; if (drop.includes("trace")) s.traceNote = note; writeSteady(f, JSON.stringify(s, null, 2)); } catch { /* a run without a summary */ }
    gone.push({ ...r, files });
  }
  return gone;
}
