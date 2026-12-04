import { Redis } from "ioredis";

export interface Job<T = unknown> { id: string; payload: T; attempts: number; }
export interface JobStatus { id: string; state: "queued" | "running" | "done" | "failed" | "retrying"; attempts: number; error?: string; result?: unknown; updated: string; }

export interface Queue<T = unknown> {
  enqueue(id: string, payload: T): Promise<void>;
  status(id: string): Promise<JobStatus | undefined>;
  /** Starts a consumer loop. handler throws => retry up to maxAttempts, then dead-letter (state=failed). */
  work(handler: (job: Job<T>) => Promise<unknown>, opts?: { maxAttempts?: number; backoffMs?: number }): { stop(): Promise<void> };
  close(): Promise<void>;
}

const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MemoryQueue<T> implements Queue<T> {
  private q: Job<T>[] = []; private st = new Map<string, JobStatus>();
  async enqueue(id: string, payload: T) { this.q.push({ id, payload, attempts: 0 }); this.st.set(id, { id, state: "queued", attempts: 0, updated: now() }); }
  async status(id: string) { return this.st.get(id); }
  work(handler: (j: Job<T>) => Promise<unknown>, o: { maxAttempts?: number; backoffMs?: number } = {}) {
    let stopped = false; const max = o.maxAttempts ?? 3;
    const loop = (async () => {
      while (!stopped) {
        const job = this.q.shift(); if (!job) { await sleep(100); continue; }
        job.attempts++; this.st.set(job.id, { id: job.id, state: "running", attempts: job.attempts, updated: now() });
        try { const result = await handler(job); this.st.set(job.id, { id: job.id, state: "done", attempts: job.attempts, result, updated: now() }); }
        catch (e) {
          const error = String((e as Error).message ?? e);
          if (job.attempts < max) { this.st.set(job.id, { id: job.id, state: "retrying", attempts: job.attempts, error, updated: now() }); await sleep(o.backoffMs ?? 500); this.q.push(job); }
          else this.st.set(job.id, { id: job.id, state: "failed", attempts: job.attempts, error, updated: now() });
        }
      }
    })();
    return { stop: async () => { stopped = true; await loop; } };
  }
  async close() {}
}

/** Redis list queue with a processing list (BLMOVE) so a crashed worker's job can be recovered by `recover()`. */
export class RedisQueue<T> implements Queue<T> {
  private r: Redis; private sub: Redis;
  constructor(url: string, private ns = "qa") { this.r = new Redis(url, { maxRetriesPerRequest: null }); this.sub = new Redis(url, { maxRetriesPerRequest: null }); }
  private k = (s: string) => `${this.ns}:${s}`;
  private async setStatus(s: JobStatus) { await this.r.set(this.k(`status:${s.id}`), JSON.stringify(s), "EX", 7 * 86400); }
  async enqueue(id: string, payload: T) {
    await this.r.set(this.k(`job:${id}`), JSON.stringify({ id, payload, attempts: 0 }), "EX", 7 * 86400);
    await this.setStatus({ id, state: "queued", attempts: 0, updated: now() });
    await this.r.lpush(this.k("queue"), id);
  }
  async status(id: string) { const s = await this.r.get(this.k(`status:${id}`)); return s ? (JSON.parse(s) as JobStatus) : undefined; }
  /** Move jobs stuck in `processing` (worker crashed) back to the queue. */
  async recover() { let n = 0; while (await this.r.lmove(this.k("processing"), this.k("queue"), "RIGHT", "LEFT")) n++; return n; }
  work(handler: (j: Job<T>) => Promise<unknown>, o: { maxAttempts?: number; backoffMs?: number } = {}) {
    let stopped = false; const max = o.maxAttempts ?? 3;
    const loop = (async () => {
      while (!stopped) {
        const id = await this.sub.blmove(this.k("queue"), this.k("processing"), "RIGHT", "LEFT", 1);
        if (!id) continue;
        const raw = await this.r.get(this.k(`job:${id}`)); if (!raw) { await this.r.lrem(this.k("processing"), 1, id); continue; }
        const job = JSON.parse(raw) as Job<T>; job.attempts++;
        await this.r.set(this.k(`job:${id}`), JSON.stringify(job), "EX", 7 * 86400);
        await this.setStatus({ id, state: "running", attempts: job.attempts, updated: now() });
        try { const result = await handler(job); await this.setStatus({ id, state: "done", attempts: job.attempts, result, updated: now() }); await this.r.lrem(this.k("processing"), 1, id); }
        catch (e) {
          const error = String((e as Error).message ?? e);
          await this.r.lrem(this.k("processing"), 1, id);
          if (job.attempts < max) { await this.setStatus({ id, state: "retrying", attempts: job.attempts, error, updated: now() }); await sleep(o.backoffMs ?? 500); await this.r.lpush(this.k("queue"), id); }
          else await this.setStatus({ id, state: "failed", attempts: job.attempts, error, updated: now() });
        }
      }
    })();
    return { stop: async () => { stopped = true; await loop.catch(() => {}); } };
  }
  async close() { this.r.disconnect(); this.sub.disconnect(); }
}

export function openQueue<T>(): Queue<T> { return process.env.REDIS_URL ? new RedisQueue<T>(process.env.REDIS_URL) : new MemoryQueue<T>(); }
