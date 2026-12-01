"use client";
import { useEffect, useRef, useState } from "react";
import type { Defect, NetEntry, Step, TestSession } from "@/lib/api";

export type Phase = "plan" | "act" | "verify" | "report";
export interface Live { frame?: string; url?: string; steps: Step[]; network: NetEntry[]; defects: Defect[]; connected: boolean; flash?: Defect; phase?: Phase }

/** Subscribes to the session's server-sent event stream (snapshot first, then live frames, requests, steps and defects). */
export function useLive(session: TestSession | undefined, onState: () => void): Live {
  const [live, setLive] = useState<Live>({ steps: [], network: [], defects: [], connected: false });
  const onStateRef = useRef(onState); onStateRef.current = onState;
  const stateRef = useRef(session?.state); stateRef.current = session?.state;
  const sid = session?.id, hasRun = !!session && ["queued", "running", "completed", "defect_detected", "failed"].includes(session.state);
  useEffect(() => {
    setLive({ steps: [], network: [], defects: [], connected: false });
    if (!sid || !hasRun) return;
    const es = new EventSource(`/api/sessions/${sid}/stream`);
    const on = <T,>(name: string, fn: (d: T) => void) => es.addEventListener(name, (ev) => fn(JSON.parse((ev as MessageEvent).data)));
    es.onopen = () => setLive((l) => ({ ...l, connected: true }));
    es.onerror = () => setLive((l) => ({ ...l, connected: false }));
    on<{ state: string; network: NetEntry[]; defects: Defect[]; live: boolean }>("snapshot", (d) => {
      setLive((l) => ({ ...l, network: mergeNet(l.network, d.network), defects: mergeDefects(l.defects, d.defects) }));
      if (d.state !== stateRef.current) onStateRef.current(); // the state may have moved on before the stream connected
    });
    on<{ data: string }>("frame", (d) => setLive((l) => ({ ...l, frame: d.data })));
    on<{ url: string }>("nav", (d) => setLive((l) => ({ ...l, url: d.url })));
    on<Step>("step", (d) => setLive((l) => ({ ...l, steps: [...l.steps, d].slice(-300) })));
    on<{ entry: NetEntry }>("net", (d) => setLive((l) => ({ ...l, network: mergeNet(l.network, [d.entry]) })));
    on<{ defect: Defect }>("defect", (d) => setLive((l) => ({ ...l, defects: mergeDefects(l.defects, [d.defect]), flash: d.defect })));
    on<{ state: string }>("state", () => onStateRef.current());
    on("chat", () => onStateRef.current()); // the AI agent asked for a hint
    on<{ phase: Phase }>("phase", (d) => setLive((l) => ({ ...l, phase: d.phase })));
    return () => es.close();
  }, [sid, hasRun]);
  return live;
}
const mergeNet = (a: NetEntry[], b: NetEntry[]) => { const m = new Map(a.map((x) => [x.id, x])); for (const x of b) m.set(x.id, x); return [...m.values()].sort((x, y) => x.id - y.id).slice(-2000); };
const mergeDefects = (a: Defect[], b: Defect[]) => { const m = new Map(a.map((x) => [x.id, x])); for (const x of b) m.set(x.id, x); return [...m.values()]; };

export const statusClass = (s: number) => s >= 500 ? "bg-crimson text-white" : s >= 400 ? "bg-amber-500/20 text-amber-300" : s === 0 ? "bg-red-900/40 text-red-300" : s >= 300 ? "bg-slate-600/40 text-slate-300" : "bg-emerald-500/15 text-emerald-300";
export const shortUrl = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
