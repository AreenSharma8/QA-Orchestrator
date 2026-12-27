import { quickRedis } from "./redis.ts";

/**
 * Counters for rate limits: a fixed window per key, in Redis so that every API server counts together and a restart
 * forgets nothing. Without Redis, or while it is away, this process counts for itself: a limit gets looser, never absent.
 *
 * QA_RATE_LIMIT: 0 turns the request limits off; another number multiplies them (2 = twice as generous). The limit on
 * wrong passwords always applies.
 */
const PREFIX = () => `qa:rl:${process.env.QA_WEB_QUEUE ?? "qa-web-runs"}:`; // apart per installation, like the run queue
const BUMP = `local n = redis.call('INCR', KEYS[1])
if n == 1 or ARGV[2] == '1' then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('TTL', KEYS[1])}`;

export interface Count { n: number; /** seconds until the window ends */ ttl: number }
const local = new Map<string, { n: number; until: number }>();
function bumpLocal(key: string, windowS: number, extend: boolean): Count {
  const now = Date.now();
  if (local.size > 10_000) for (const [k, v] of local) if (v.until <= now) local.delete(k);
  const cur = local.get(key), live = cur && cur.until > now ? cur : { n: 0, until: now + windowS * 1000 };
  live.n++; if (extend) live.until = now + windowS * 1000;
  local.set(key, live);
  return { n: live.n, ttl: Math.ceil((live.until - now) / 1000) };
}

/** Adds one to `key` and returns the count in the current window. `extend` restarts the window on every call. */
export async function bump(key: string, windowS: number, extend = false): Promise<Count> {
  const r = quickRedis();
  if (r) try {
    const [n, ttl] = (await r.eval(BUMP, 1, PREFIX() + key, windowS, extend ? "1" : "0")) as [number, number];
    return { n, ttl: ttl > 0 ? ttl : windowS };
  } catch { /* Redis is away: count here */ }
  return bumpLocal(key, windowS, extend);
}
export async function countOf(key: string): Promise<number> {
  const cur = local.get(key), here = cur && cur.until > Date.now() ? cur.n : 0;
  const r = quickRedis();
  if (r) try { return Math.max(here, Number(await r.get(PREFIX() + key)) || 0); } catch { /* Redis is away */ }
  return here;
}
export async function clearCount(key: string) { local.delete(key); await quickRedis()?.del(PREFIX() + key).catch(() => {}); }

/** The multiplier from QA_RATE_LIMIT; 0 = off. */
export function rateScale(): number { const v = process.env.QA_RATE_LIMIT; if (v === undefined || v === "") return 1; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 1; }
/** Counts a request against a limit. Undefined = allowed; otherwise the seconds to wait. */
export async function overLimit(key: string, limit: number, windowS: number): Promise<number | undefined> {
  const scale = rateScale(); if (!scale) return undefined;
  const c = await bump(key, windowS);
  return c.n > Math.max(1, Math.round(limit * scale)) ? c.ttl : undefined;
}
