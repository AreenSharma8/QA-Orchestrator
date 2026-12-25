"use client";
import { useEffect, useRef, useState } from "react";
import type { AgentsView, Defect, GridCell, NetEntry, Step, TestSession, WiceProgress } from "@/lib/api";

export type Phase = "plan" | "act" | "verify" | "report";
/** A streamed AI chat reply as it arrives (text so far, current status). */
export interface LiveReply { text: string; status?: string; done?: boolean }
/** The model call in progress during a run ("AI is thinking about step 3"). */
export interface LiveAi { label: string; since: number }
export interface Live { frame?: string; url?: string; steps: Step[]; network: NetEntry[]; defects: Defect[]; connected: boolean; flash?: Defect; phase?: Phase; replies: Record<number, LiveReply>; ai?: LiveAi; grid: Record<string, GridCell>; wice?: WiceProgress; agents?: AgentsView;
  /** The testing module running now ("Module 3 of 9 · Load & stress testing"), in the fixed module order. */ module?: LiveModule;
  /** Every module seen so far, with its latest numbers (the Testing modules list). */ modules: Record<string, LiveModule>;
  /** The run closed its browser: every module that uses it is done (only the report is still being written). */ browserClosed?: boolean }
export interface LiveModule { module: string; label: string; index: number; total: number; status: "running" | "done"; stats?: Record<string, string | number> }

/** Subscribes to the session's server-sent event stream (snapshot first, then live frames, requests, steps and defects). */
export function useLive(session: TestSession | undefined, onState: () => void): Live {
  const [live, setLive] = useState<Live>({ steps: [], network: [], defects: [], connected: false, replies: {}, grid: {}, modules: {} });
  const onStateRef = useRef(onState); onStateRef.current = onState;
  const stateRef = useRef(session?.state); stateRef.current = session?.state;
  const sid = session?.id; // every session listens: chat replies stream in any state, run events while it runs
  useEffect(() => {
    setLive({ steps: [], network: [], defects: [], connected: false, replies: {}, grid: {}, modules: {} });
    if (!sid) return;
    const es = new EventSource(`/api/sessions/${sid}/stream`);
    const on = <T,>(name: string, fn: (d: T) => void) => es.addEventListener(name, (ev) => fn(JSON.parse((ev as MessageEvent).data)));
    es.onopen = () => setLive((l) => ({ ...l, connected: true }));
    es.onerror = () => setLive((l) => ({ ...l, connected: false }));
    on<{ state: string; network: NetEntry[]; defects: Defect[]; live: boolean }>("snapshot", (d) => {
      // A snapshot is followed by the run's stored events from the start (steps included): start the step log over.
      // A reconnect with Last-Event-ID gets no snapshot, only the events it missed, so nothing is shown twice.
      setLive((l) => ({ ...l, steps: [], grid: {}, module: undefined, modules: {}, browserClosed: false, network: mergeNet(l.network, d.network), defects: mergeDefects(l.defects, d.defects) }));
      if (d.state !== stateRef.current) onStateRef.current(); // the state may have moved on before the stream connected
    });
    on<{ data: string }>("frame", (d) => setLive((l) => ({ ...l, frame: d.data })));
    on<{ url: string }>("nav", (d) => setLive((l) => ({ ...l, url: d.url })));
    on<Step>("step", (d) => setLive((l) => ({ ...l, steps: [...l.steps, d].slice(-300) })));
    on<{ entry: NetEntry }>("net", (d) => setLive((l) => ({ ...l, network: mergeNet(l.network, [d.entry]) })));
    on<{ defect: Defect }>("defect", (d) => setLive((l) => ({ ...l, defects: mergeDefects(l.defects, [d.defect]), flash: d.defect })));
    on<{ state: string }>("state", () => onStateRef.current());
    on<{ id?: number; delta?: string; status?: string; done?: boolean }>("chat", (d) => {
      if (d.id === undefined) return onStateRef.current(); // a new message (the AI agent asked for a hint)
      setLive((l) => { const r = l.replies[d.id!] ?? { text: "" }; return { ...l, replies: { ...l.replies, [d.id!]: { text: r.text + (d.delta ?? ""), status: d.status ?? r.status, done: d.done || r.done } } }; });
      if (d.done) onStateRef.current(); // the stored message now has the full answer and its timing
    });
    on<{ state: "start" | "end"; label: string }>("ai", (d) => setLive((l) => ({ ...l, ai: d.state === "start" ? { label: d.label, since: Date.now() } : undefined })));
    on<{ phase: Phase }>("phase", (d) => setLive((l) => ({ ...l, phase: d.phase })));
    // cross-browser grid: one event per cell change (queued, starting, running, done); the latest wins
    on<{ cell: GridCell }>("grid", (d) => setLive((l) => ({ ...l, grid: { ...l.grid, [d.cell.id]: { ...l.grid[d.cell.id], ...d.cell } } })));
    // WICE: the walk-through's counters and the manager's lanes (latest wins)
    on<{ progress: WiceProgress }>("wice", (d) => setLive((l) => ({ ...l, wice: d.progress })));
    on<{ agents: AgentsView }>("agents", (d) => setLive((l) => ({ ...l, agents: d.agents })));
    on<LiveModule>("module", (d) => setLive((l) => ({ ...l, module: d.status === "running" || !l.module || l.module.module === d.module ? d : l.module, modules: { ...l.modules, [d.module]: { ...l.modules[d.module], ...d } } })));
    on<{ state: "closed" }>("browser", () => setLive((l) => ({ ...l, browserClosed: true })));
    return () => es.close();
  }, [sid]);
  return live;
}
const mergeNet = (a: NetEntry[], b: NetEntry[]) => { const m = new Map(a.map((x) => [x.id, x])); for (const x of b) m.set(x.id, x); return [...m.values()].sort((x, y) => x.id - y.id).slice(-2000); };
const mergeDefects = (a: Defect[], b: Defect[]) => { const m = new Map(a.map((x) => [x.id, x])); for (const x of b) m.set(x.id, x); return [...m.values()]; };

export const statusClass = (s: number) => s >= 500 ? "bg-crimson text-white" : s >= 400 ? "bg-amber-100 text-amber-700" : s === 0 ? "bg-red-50 text-red-700" : s >= 300 ? "bg-slate-100 text-fg-2" : "bg-emerald-50 text-emerald-700";
export const shortUrl = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
