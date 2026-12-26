import crypto from "node:crypto";
import { db } from "./db.ts";

/**
 * Idempotency keys: a request that reaches the server twice (a double click, a retry after a lost connection) does its
 * work once. The client sends the same Idempotency-Key with each try; repeats get the first try's result.
 */
const fail = (status: number, message: string, code: string) => Object.assign(new Error(message), { status, code });
const STALE_S = 330; // longer than any request may take: the server that held this key has gone

export async function once<T>(o: { userId: string; key: string | undefined; request: unknown; work: () => Promise<T>; ref: (r: T) => string; load: (ref: string) => Promise<T> }): Promise<T> {
  if (o.key === undefined) return o.work();
  if (!/^[\w-]{8,100}$/.test(o.key)) throw fail(400, "Idempotency-Key must be 8 to 100 letters, digits, - or _", "bad_idempotency_key");
  const request = crypto.createHash("sha256").update(JSON.stringify(o.request)).digest("hex"), who = [o.userId, o.key];
  const claimed = await db().query(`INSERT INTO app_idempotency(user_id, key, request) VALUES ($1,$2,$3)
    ON CONFLICT (user_id, key) DO UPDATE SET created_at=now()
      WHERE app_idempotency.ref IS NULL AND app_idempotency.request=$3 AND app_idempotency.created_at < now() - make_interval(secs => $4)
    RETURNING created_at::text AS mine`, [...who, request, STALE_S]);
  if (!claimed.rowCount) {
    const have = (await db().query("SELECT request, ref FROM app_idempotency WHERE user_id=$1 AND key=$2", who)).rows[0] as { request: string; ref: string | null } | undefined;
    if (have && have.request !== request) throw fail(422, "this Idempotency-Key was already used for a different request", "idempotency_mismatch");
    if (!have?.ref) throw fail(409, "this request is already being processed", "in_progress");
    return o.load(have.ref);
  }
  let out: T;
  try { out = await o.work(); }
  catch (e) { // nothing to repeat: the same key may try again
    await db().query("DELETE FROM app_idempotency WHERE user_id=$1 AND key=$2 AND ref IS NULL AND created_at=$3::timestamptz", [...who, claimed.rows[0].mine]).catch(() => {});
    throw e;
  }
  await db().query("UPDATE app_idempotency SET ref=$3 WHERE user_id=$1 AND key=$2", [...who, o.ref(out)]);
  return out;
}
/** Keys are kept for a day. */
export async function sweepIdempotency() { await db().query("DELETE FROM app_idempotency WHERE created_at < now() - interval '1 day'"); }
