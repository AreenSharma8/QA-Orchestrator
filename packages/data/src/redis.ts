import { Redis } from "ioredis";

/**
 * One Redis connection for short questions (rate limits, health). Commands fail fast instead of waiting for a Redis that
 * is away, so a request is never held up by it; callers decide what to do then. Undefined without REDIS_URL.
 */
let client: Redis | undefined, warnedAt = 0;
export function quickRedis(): Redis | undefined {
  if (!process.env.REDIS_URL) return undefined;
  if (!client) {
    client = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 1000 });
    client.on("error", (e: Error) => { if (Date.now() - warnedAt > 60_000) { warnedAt = Date.now(); console.error("[redis] not reachable:", e.message || (e as { code?: string }).code); } });
    client.on("connect", () => { (client as unknown as { stream?: { unref?: () => void } })?.stream?.unref?.(); }); // never the reason a process stays open
  }
  return client;
}
export async function closeQuickRedis() { client?.disconnect(); client = undefined; }
