import { db } from "./db.ts";
import { liveBus } from "./bus.ts";
import type { LiveEvent } from "@qa/core/events.ts";
import { redactDeep } from "@qa/core/redaction.ts";

/**
 * A run's live events, numbered and stored so a browser that reconnects (or opens the session mid-run) gets what it
 * missed. Every event except screen frames is redacted, written to app_run_events (type "live", the run's next sequence
 * number) and then published with the id "<run>:<seq>". Writes happen one after another in emit order.
 *
 * Frames are not stored: they are capped at QA_SCREENCAST_FPS (default 4) per second, the newest frame wins (a frame
 * that arrives too early is held and sent when the interval ends, so the last state of the page is always shown).
 */
const FPS = () => Math.min(15, Math.max(1, Number(process.env.QA_SCREENCAST_FPS ?? 4)));
const BODY_CAP = 4096; // request/response bodies kept in the stored copy (the live copy and network.jsonl keep them whole)

export const eventId = (runId: string, seq: number) => `${runId}:${seq}`;
export function parseEventId(id: string | undefined): { runId: string; seq: number } | undefined {
  const m = /^(run_[0-9a-f]+):(\d+)$/.exec(String(id ?? "").trim());
  return m ? { runId: m[1], seq: Number(m[2]) } : undefined;
}

/** The stored copy of an event: net bodies cut to a few KB. */
function storable(e: LiveEvent): LiveEvent {
  if (e.type !== "net") return e;
  const cut = (b?: string) => (b && b.length > BODY_CAP ? `${b.slice(0, BODY_CAP)}… [${b.length - BODY_CAP} more characters in the run's network log]` : b);
  return { ...e, entry: { ...e.entry, requestBody: cut(e.entry.requestBody), responseBody: cut(e.entry.responseBody) } };
}

/** Writes one live event and returns its sequence number (one statement: the counter and the row move together). */
export async function storeLiveEvent(runId: string, e: LiveEvent): Promise<number> {
  const r = await db().query(`WITH s AS (UPDATE app_runs SET next_seq = next_seq + 1 WHERE id=$1 RETURNING next_seq - 1 AS seq)
    INSERT INTO app_run_events(run_id, seq, type, data) SELECT $1, seq, 'live', $2 FROM s RETURNING seq`, [runId, JSON.stringify(storable(e))]);
  if (!r.rows[0]) throw new Error(`run ${runId} not found`);
  return r.rows[0].seq as number;
}
/** Stored live events of a run after `afterSeq`, oldest first, with their ids. */
export async function liveEventsAfter(runId: string, afterSeq = 0): Promise<{ id: string; seq: number; event: LiveEvent }[]> {
  const rows = (await db().query("SELECT seq, data FROM app_run_events WHERE run_id=$1 AND type='live' AND seq > $2 ORDER BY seq", [runId, afterSeq])).rows;
  return rows.map((r) => ({ id: eventId(runId, r.seq), seq: r.seq as number, event: r.data as LiveEvent }));
}

export interface RunEmitter { emit(e: LiveEvent): void; flush(): Promise<void> }
/** The emit function for one run: redact → store → publish, frames throttled. flush() waits for every pending write. */
export function runEmitter(run: { id: string; session_id: string }): RunEmitter {
  const bus = liveBus(), sid = run.session_id;
  let chain: Promise<void> = Promise.resolve();
  let lastFrameAt = 0, held: LiveEvent | undefined, timer: NodeJS.Timeout | undefined;
  const sendFrame = (e: LiveEvent) => { lastFrameAt = Date.now(); bus.publish(sid, e); };
  return {
    emit(e) {
      if (e.type === "frame") {
        const gap = 1000 / FPS(), wait = lastFrameAt + gap - Date.now();
        if (wait <= 0 && !timer) return sendFrame(e);
        held = e; // newer frame replaces an older held one
        timer ??= setTimeout(() => { timer = undefined; if (held) { const h = held; held = undefined; sendFrame(h); } }, Math.max(0, wait));
        return;
      }
      const safe = redactDeep(e, run.id);
      chain = chain.then(async () => {
        try { const seq = await storeLiveEvent(run.id, safe); bus.publish(sid, safe, eventId(run.id, seq)); }
        catch (err) { console.error("[live]", run.id, (err as Error).message); bus.publish(sid, safe); } // never lose the live copy
      });
    },
    async flush() { await chain; if (timer) { clearTimeout(timer); timer = undefined; if (held) sendFrame(held); held = undefined; } },
  };
}

/** Deletes stored live events of runs that finished more than `days` ago (state transitions are kept). */
export async function pruneLiveEvents(days = Number(process.env.QA_EVENT_RETENTION_DAYS ?? 30)): Promise<number> {
  const r = await db().query(`DELETE FROM app_run_events e USING app_runs r WHERE e.run_id = r.id AND e.type = 'live'
    AND r.finished_at < now() - make_interval(days => $1)`, [days]);
  return r.rowCount ?? 0;
}
