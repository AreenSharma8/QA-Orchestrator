import fs from "node:fs";

/**
 * File writes that outlast a lock. On Windows another program (a sync client such as OneDrive, a virus scanner, an open
 * editor) can hold a file for a moment, and a plain write then throws EBUSY or EPERM. One such error must never end a
 * test run: the write is tried again briefly, then in the background with the data kept in memory.
 * Every other error (no such folder, disk full) is thrown as usual.
 */
const LOCKED = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);
export const isLocked = (e: unknown) => LOCKED.has(String((e as NodeJS.ErrnoException)?.code));
type Data = string | Uint8Array;
interface Waiting { whole?: Data; tail: Data[]; since: number; timer?: NodeJS.Timeout }
const waiting = new Map<string, Waiting>();
const GIVE_UP_MS = 5 * 60_000;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function flush(file: string): boolean {
  const w = waiting.get(file); if (!w) return true;
  try {
    if (w.whole !== undefined) { fs.writeFileSync(file, w.whole); w.whole = undefined; }
    while (w.tail.length) { fs.appendFileSync(file, w.tail[0]); w.tail.shift(); }
    clearTimeout(w.timer); waiting.delete(file); return true;
  } catch (e) { if (!isLocked(e)) { clearTimeout(w.timer); waiting.delete(file); throw e; } return false; }
}
function later(file: string) {
  const w = waiting.get(file)!; if (w.timer) return;
  w.timer = setTimeout(() => {
    w.timer = undefined;
    let done = false; try { done = flush(file); } catch (e) { console.error(`[files] could not write ${file}: ${(e as Error).message}`); return; }
    if (done) return;
    if (Date.now() - w.since > GIVE_UP_MS) { waiting.delete(file); console.error(`[files] gave up on ${file}: another program kept it locked for 5 minutes`); } else later(file);
  }, 250);
}
/** Like fs.writeFileSync, but a locked file is retried (up to a second here, then in the background). */
export function writeSteady(file: string, data: Data) {
  waiting.set(file, { ...(waiting.get(file) ?? { since: Date.now() }), whole: data, tail: [] });
  for (const ms of [0, 20, 50, 100, 200, 300, 330]) { if (ms) pause(ms); if (flush(file)) return; }
  console.warn(`[files] ${file} is locked by another program; it is written as soon as it is free`);
  later(file);
}
/** Like fs.appendFileSync, without ever waiting: lines for a locked file are kept, in order, until it is free. */
export function appendSteady(file: string, data: Data) {
  const w = waiting.get(file) ?? { tail: [], since: Date.now() }; w.tail.push(data); waiting.set(file, w);
  if (!flush(file)) later(file);
}
