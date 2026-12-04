import { EventEmitter } from "node:events";
import { Redis } from "ioredis";

/** Live telemetry from a run to the browsers watching it. Redis pub/sub when REDIS_URL is set (worker may be another process), else in-process. */
export interface NetEntry {
  id: number; method: string; url: string; status: number; type: string; ms: number; failure?: string; startedAt: string;
  requestHeaders?: Record<string, string>; requestBody?: string; responseHeaders?: Record<string, string>; responseBody?: string; mime?: string;
  initiator?: string; // script (file:line) that made the request, from the DevTools protocol
}
export interface Defect { id: string; kind: "http_5xx" | "http_4xx" | "request_failed" | "console_error" | "page_error" | "check_failed" | "ui_error" | "expectation_failed"; title: string; detail: string; url: string; at: string; screenshot?: string; consoleShot?: string; networkShot?: string; highlighted?: boolean; requestId?: number; step?: string; source?: "rules" | "ai" }
export type LiveEvent =
  | { type: "frame"; data: string }
  | { type: "nav"; url: string }
  | { type: "step"; text: string; status: "info" | "pass" | "fail" | "warn"; at: string }
  | { type: "net"; entry: NetEntry }
  | { type: "defect"; defect: Defect }
  | { type: "state"; state: string }
  | { type: "phase"; phase: "plan" | "act" | "verify" | "report" }
  | { type: "chat"; id?: number; delta?: string; status?: string; done?: boolean } // chat: a new message, or a streamed AI reply (piece / status / done)
  | { type: "ai"; state: "start" | "end"; label: string; at: string; ms?: number; ok?: boolean }; // a model call started / ended ("AI is thinking")

const chan = (sid: string) => `qa:live:${sid}`;
const frameKey = (sid: string) => `qa:frame:${sid}`;

interface Bus { publish(sid: string, e: LiveEvent): void; subscribe(sid: string, fn: (e: LiveEvent) => void): Promise<() => void>; lastFrame(sid: string): Promise<string | undefined>; close(): Promise<void> }

class MemoryBus implements Bus {
  private em = new EventEmitter().setMaxListeners(0); private frames = new Map<string, string>();
  publish(sid: string, e: LiveEvent) { if (e.type === "frame") this.frames.set(sid, e.data); this.em.emit(sid, e); }
  async subscribe(sid: string, fn: (e: LiveEvent) => void) { this.em.on(sid, fn); return () => { this.em.off(sid, fn); }; }
  async lastFrame(sid: string) { return this.frames.get(sid); }
  async close() {}
}
class RedisBus implements Bus {
  private pub: Redis; private sub: Redis; private em = new EventEmitter().setMaxListeners(0); private counts = new Map<string, number>();
  constructor(url: string) {
    this.pub = new Redis(url, { maxRetriesPerRequest: 2 }); this.sub = new Redis(url, { maxRetriesPerRequest: 2 });
    this.sub.on("message", (ch: string, msg: string) => { try { this.em.emit(ch, JSON.parse(msg)); } catch { /* ignore malformed */ } });
  }
  publish(sid: string, e: LiveEvent) {
    const m = JSON.stringify(e);
    this.pub.publish(chan(sid), m).catch(() => {});
    if (e.type === "frame") this.pub.set(frameKey(sid), e.data, "EX", 3600).catch(() => {});
  }
  async subscribe(sid: string, fn: (e: LiveEvent) => void) {
    const c = chan(sid), n = (this.counts.get(c) ?? 0) + 1; this.counts.set(c, n);
    if (n === 1) await this.sub.subscribe(c);
    this.em.on(c, fn);
    return () => { this.em.off(c, fn); const k = (this.counts.get(c) ?? 1) - 1; this.counts.set(c, k); if (k === 0) this.sub.unsubscribe(c).catch(() => {}); };
  }
  async lastFrame(sid: string) { return (await this.pub.get(frameKey(sid))) ?? undefined; }
  async close() { this.pub.disconnect(); this.sub.disconnect(); }
}

let bus: Bus | undefined;
export function liveBus(): Bus { return (bus ??= process.env.REDIS_URL ? new RedisBus(process.env.REDIS_URL) : new MemoryBus()); }
export async function closeBus() { await bus?.close(); bus = undefined; }
