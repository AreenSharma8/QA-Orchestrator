import crypto from "node:crypto";
import { Redis } from "ioredis";

/**
 * Keeps model calls under a provider's free-tier limits (Gemini: requests per minute, input tokens per minute, requests
 * per day; per Google project, the day resetting at midnight Pacific time).
 *
 * Settings per tier (vision: QA_LLM_*, fast: QA_LLM_FAST_*): _RPM, _TPM, _RPD. Unset or 0 means no limit (a local model).
 * The counts are shared by every process that calls the model (API chat replies and worker runs) through Redis when
 * REDIS_URL is set, otherwise kept in this process. Minutes are a rolling 60-second window: a call that would go over
 * waits for room. The day is counted per Pacific date: once it is used up, calls are refused until midnight Pacific.
 */
export interface QuotaLimits { rpm: number; tpm: number; rpd: number }
export type QuotaResult = { ok: true } | { ok: false; daily: true; resetAt: Date; used: number; limit: number };

const WINDOW_MS = () => Number(process.env.QA_LLM_QUOTA_WINDOW_S ?? 60) * 1000; // 60 s (shorter only in tests)

/** Today's date in Pacific time (the day the provider counts) and the moment the next one starts. */
export function pacificDay(now = new Date()): { day: string; resetAt: Date } {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, x.value]));
  const sinceMidnight = (Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second)) * 1000 + now.getMilliseconds();
  return { day: `${p.year}-${p.month}-${p.day}`, resetAt: new Date(now.getTime() - sinceMidnight + 86_400_000) };
}

/** A rough count of the input tokens of a request: text at ~4 characters a token, each image at ~1,100. */
export function estimateTokens(messages: { content: unknown }[]): number {
  let chars = 0, images = 0;
  for (const m of messages) {
    if (typeof m.content === "string") chars += m.content.length;
    else if (Array.isArray(m.content)) for (const part of m.content as { type: string; text?: string }[]) part.type === "text" ? (chars += part.text?.length ?? 0) : images++;
  }
  return Math.ceil(chars / 4) + images * 1100;
}

// ---- shared counter (Redis): one Lua script checks and reserves atomically ----
const SCRIPT = `
local z, d = KEYS[1], KEYS[2]
local now, win, rpm, tpm, rpd, tokens, member = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6]), ARGV[7]
redis.call('ZREMRANGEBYSCORE', z, '-inf', now - win)
local used = tonumber(redis.call('GET', d) or '0')
if rpd > 0 and used >= rpd then return {2, used, 0} end
local entries = redis.call('ZRANGE', z, 0, -1, 'WITHSCORES')
local count, sum, oldest = 0, 0, -1
for i = 1, #entries, 2 do
  count = count + 1
  sum = sum + tonumber(string.match(entries[i], '(%d+)$'))
  if oldest < 0 then oldest = tonumber(entries[i + 1]) end
end
if (rpm > 0 and count >= rpm) or (tpm > 0 and count > 0 and sum + tokens > tpm) then return {1, used, oldest + win - now} end
redis.call('ZADD', z, now, member); redis.call('PEXPIRE', z, win * 2)
redis.call('INCR', d); redis.call('EXPIRE', d, 172800)
return {0, used + 1, 0}`;
let redis: Redis | undefined;
const shared = () => (process.env.REDIS_URL ? (redis ??= new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false })) : undefined);
export async function closeQuota() { redis?.disconnect(); redis = undefined; local.clear(); }

// ---- in-process counter (no Redis) ----
const local = new Map<string, { calls: { at: number; tokens: number }[]; day: string; used: number }>();
function localTry(key: string, l: QuotaLimits, tokens: number, day: string, now: number): [number, number, number] {
  const s = local.get(key) ?? { calls: [], day, used: 0 };
  if (s.day !== day) { s.day = day; s.used = 0; }
  s.calls = s.calls.filter((c) => c.at > now - WINDOW_MS());
  local.set(key, s);
  if (l.rpd > 0 && s.used >= l.rpd) return [2, s.used, 0];
  const sum = s.calls.reduce((a, c) => a + c.tokens, 0);
  if ((l.rpm > 0 && s.calls.length >= l.rpm) || (l.tpm > 0 && s.calls.length > 0 && sum + tokens > l.tpm)) return [1, s.used, s.calls[0].at + WINDOW_MS() - now];
  s.calls.push({ at: now, tokens }); s.used++;
  return [0, s.used, 0];
}

/**
 * Reserves one call of `tokens` input tokens for `key` (provider + model). Waits while the minute is full (the wait ends
 * early with the signal); returns { ok: false, daily } when the day's requests are used up.
 */
export async function reserve(key: string, l: QuotaLimits, tokens: number, wait: (ms: number) => Promise<void>): Promise<QuotaResult> {
  if (!(l.rpm > 0 || l.tpm > 0 || l.rpd > 0)) return { ok: true };
  for (;;) {
    const now = Date.now(), { day, resetAt } = pacificDay(new Date(now));
    const r = shared();
    const [status, used, waitMs] = r
      ? ((await r.eval(SCRIPT, 2, `qa:ai:quota:${key}:min`, `qa:ai:quota:${key}:day:${day}`, now, WINDOW_MS(), l.rpm, l.tpm, l.rpd, tokens, `${now}-${crypto.randomBytes(4).toString("hex")}-${tokens}`)) as number[])
      : localTry(key, l, tokens, day, now);
    if (status === 0) return { ok: true };
    if (status === 2) return { ok: false, daily: true, resetAt, used, limit: l.rpd };
    await wait(Math.max(50, Number(waitMs) + 50));
  }
}

/** Calls and tokens in the current minute and requests today, for `npm run ai:check`. */
export async function usage(key: string): Promise<{ minuteCalls: number; minuteTokens: number; today: number }> {
  const now = Date.now(), { day } = pacificDay(new Date(now)), r = shared();
  if (r) {
    await r.zremrangebyscore(`qa:ai:quota:${key}:min`, "-inf", now - WINDOW_MS());
    const m = await r.zrange(`qa:ai:quota:${key}:min`, 0, -1);
    return { minuteCalls: m.length, minuteTokens: m.reduce((a, x) => a + Number(/(\d+)$/.exec(x)?.[1] ?? 0), 0), today: Number((await r.get(`qa:ai:quota:${key}:day:${day}`)) ?? 0) };
  }
  const s = local.get(key), calls = (s?.calls ?? []).filter((c) => c.at > now - WINDOW_MS());
  return { minuteCalls: calls.length, minuteTokens: calls.reduce((a, c) => a + c.tokens, 0), today: s?.day === day ? s.used : 0 };
}
