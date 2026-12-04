import test from "node:test";
import assert from "node:assert/strict";
import { MemoryQueue, RedisQueue } from "@qa/data/queue.ts";

const until = async (f: () => Promise<boolean>, ms = 8000) => { const e = Date.now() + ms; while (Date.now() < e) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error("timeout"); };

async function exercise(q: MemoryQueue<number> | RedisQueue<number>) {
  let flaky = 0;
  const w = q.work(async (j) => { if (j.id === "flaky" && ++flaky < 3) throw new Error("boom"); if (j.id === "dead") throw new Error("always"); return j.payload * 2; }, { maxAttempts: 3, backoffMs: 20 });
  await q.enqueue("ok", 21); await q.enqueue("flaky", 1); await q.enqueue("dead", 1);
  await until(async () => (await q.status("ok"))?.state === "done" && (await q.status("flaky"))?.state === "done" && (await q.status("dead"))?.state === "failed");
  assert.equal((await q.status("ok"))!.result, 42);
  assert.equal((await q.status("flaky"))!.attempts, 3);          // retried then succeeded
  const dead = (await q.status("dead"))!;                         // failure is visible, not swallowed
  assert.equal(dead.attempts, 3); assert.match(dead.error!, /always/);
  await w.stop(); await q.close();
}

test("memory queue: retries then succeeds; permanent failures are visible", async () => exercise(new MemoryQueue<number>()));
test("redis queue: same semantics (runs only when REDIS_URL is set)", { skip: !process.env.REDIS_URL }, async () => exercise(new RedisQueue<number>(process.env.REDIS_URL!, `qa-test-${Date.now()}`)));
