"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentReport, Defect, NetEntry, TestSession } from "@/lib/api";
import { shortUrl, statusClass, type Live } from "./live";

const STAGES = ["Intake", "Plan", "Act", "Verify", "Report"] as const;
function stageOf(s?: TestSession, phase?: string): number {
  if (!s) return -1;
  if (s.state === "running" && phase) return { plan: 1, act: 2, verify: 3, report: 4 }[phase] ?? 2;
  return { idle: 0, clarifying: 0, ready: 1, queued: 1, running: 2, defect_detected: 4, completed: 4, failed: 4 }[s.state];
}
const STEP_ICON = { pass: ["✓", "text-emerald-400"], fail: ["✕", "text-red-400"], warn: ["!", "text-amber-300"], info: ["•", "text-slate-500"] } as const;

function ProbeCard({ session }: { session: TestSession }) {
  const p = session.intake.probe;
  const feats = [["Login form", p.hasLogin], ["Sign-up", p.hasSignup], ["Cart", p.hasCart], ["Checkout", p.hasCheckout], ["Client-rendered", p.spa]] as const;
  return (
    <div className="mx-auto max-w-lg space-y-4">
      <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Reachability probe</div>
        {p.error ? <p className="mt-2 text-sm text-red-600">Could not load the site: {p.error}</p> : (<>
          <dl className="mt-2 grid grid-cols-3 gap-2 text-sm">
            <div><dt className="text-xs text-slate-500">Status</dt><dd className={`font-mono font-semibold ${p.status >= 400 ? "text-red-600" : "text-emerald-700"}`}>HTTP {p.status}</dd></div>
            <div><dt className="text-xs text-slate-500">Response</dt><dd className="font-mono">{p.ms} ms</dd></div>
            <div><dt className="text-xs text-slate-500">Title</dt><dd className="truncate">{p.title || "—"}</dd></div>
          </dl>
          <div className="mt-3 flex flex-wrap gap-1.5">{feats.map(([l, on]) => <span key={l} className={`rounded px-2 py-0.5 text-xs ${on ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-400 line-through"}`}>{l}</span>)}
            {p.payments.map((x) => <span key={x} className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">payments: {x}</span>)}</div>
        </>)}
      </div>
      {session.intake.plan && (
        <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm shadow-sm">
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Confirmed plan</div>
          <ul className="mt-2 list-disc space-y-0.5 pl-5">
            {session.intake.plan.flows.map((f) => <li key={f}>{{ public: "Public pages", auth: "Sign-up and login", journey: "Shopping journey" }[f] ?? f}</li>)}
            <li>{session.intake.plan.allowPlaceOrder ? "May place a Cash on Delivery order" : "Stops before placing any order"}</li>
            {session.intake.plan.expected && <li>Also checks: {session.intake.plan.expected}</li>}
          </ul>
        </div>
      )}
      {session.state === "queued" && <p className="text-center text-sm text-slate-500">Queued. Live frames appear here when a runner picks up the job.</p>}
    </div>
  );
}

export function ViewportPane({ session, live }: { session?: TestSession; live: Live }) {
  const stage = stageOf(session, live.phase), run = session?.run;
  const [tab, setTab] = useState<"steps" | "agent">("steps");
  const steps = live.steps.length ? live.steps : run?.steps ?? [];
  const running = session?.state === "running";
  const [flash, setFlash] = useState<Defect>();
  useEffect(() => { if (!live.flash) return; setFlash(live.flash); const t = setTimeout(() => setFlash(undefined), 4000); return () => clearTimeout(t); }, [live.flash]);
  const stepsEnd = useRef<HTMLDivElement>(null);
  useEffect(() => { stepsEnd.current?.scrollIntoView({ block: "nearest" }); }, [steps.length]);
  const img = running && live.frame ? `data:image/jpeg;base64,${live.frame}` : run?.final ? `/api/sessions/${session!.id}/files/final.png` : live.frame ? `data:image/jpeg;base64,${live.frame}` : undefined;
  const showRun = !!session && (running || !!run);
  return (
    <section className="flex min-h-0 flex-1 flex-col border-r border-line">
      <div className="pane-title"><span>2 · Live Browser Viewport</span>
        {session && <span className="badge bg-slate-700/60 normal-case tracking-normal text-slate-300">{STAGES.map((s, i) => <span key={s} className={i === stage ? "text-blue-300" : i < stage ? "text-slate-400" : "text-slate-600"}>{i ? " → " : ""}{s}</span>)}</span>}
      </div>
      <div className="flex items-center gap-2 border-b border-line bg-panel/60 px-3 py-1.5">
        <span className="font-mono text-xs text-slate-500">← → ⟳</span>
        <div className="flex-1 truncate rounded bg-ink px-2 py-1 font-mono text-xs text-slate-300">{live.url ?? run?.pages.at(-1) ?? session?.intake.probe.finalUrl ?? "about:blank"}</div>
        {running && <span className="badge bg-emerald-500/15 text-emerald-300"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />LIVE</span>}
      </div>
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center bg-slate-100 text-center text-slate-800">
          <div className="mb-3 rounded-full bg-slate-200 p-4 font-mono text-slate-500">▢</div>
          <p className="font-medium text-slate-700">No active session</p>
          <p className="mt-1 max-w-xs text-sm text-slate-500">Paste a URL in the chat. The browser runs here once the plan is confirmed.</p>
        </div>
      ) : !showRun ? (
        <div className="min-h-0 flex-1 overflow-y-auto bg-slate-100 p-6 text-slate-800"><ProbeCard session={session} /></div>
      ) : (<>
        <div className="relative flex min-h-0 flex-[3] items-center justify-center overflow-hidden bg-slate-200">
          {img ? <img src={img} alt="Live view of the browser under test" className="max-h-full max-w-full object-contain shadow" /> : <p className="text-sm text-slate-500">Waiting for the first frame…</p>}
          {flash && (
            <div className="absolute left-3 right-3 top-3 rounded-md border-2 border-crimson bg-white/95 p-2 text-sm text-slate-800 shadow-lg">
              <span className="badge mr-2 bg-crimson text-white">Screenshot captured</span>{flash.title}
            </div>
          )}
          {run && !running && (
            <div className="absolute bottom-3 left-3 right-3 flex items-center gap-3 rounded-md bg-ink/90 px-3 py-2 text-xs text-slate-200">
              <span className={`badge ${run.outcome === "completed" ? "bg-emerald-500/20 text-emerald-300" : "bg-crimson/80 text-white"}`}>{run.outcome.replace("_", " ")}</span>
              <span>{run.pages.length} pages · {run.requests} requests · {run.defects} defects · {(run.durationMs / 1000).toFixed(0)} s · {run.profile}</span>
              {run.har && <a className="ml-auto text-blue-300 hover:text-blue-200" href={`/api/sessions/${session.id}/har`}>Download HAR</a>}
            </div>
          )}
        </div>
        <div className="flex border-t border-line bg-panel/60 text-[11px]">
          {([["steps", "Steps"], ["agent", "AI agent"]] as const).map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 ${tab === k ? "border-b-2 border-brand text-slate-100" : "text-slate-400 hover:text-slate-200"}`}>{l}</button>)}
        </div>
        {tab === "steps" ? (
          <div className="min-h-0 flex-[2] overflow-y-auto bg-ink px-3 py-2 font-mono text-[11px]">
            {steps.map((s, i) => <div key={i} className="flex gap-2 py-0.5"><span className="text-slate-600">{new Date(s.at).toLocaleTimeString()}</span><span className={STEP_ICON[s.status][1]}>{STEP_ICON[s.status][0]}</span><span className={s.text.startsWith("AI") ? "text-violet-300" : "text-slate-300"}>{s.text}</span></div>)}
            {!steps.length && <p className="text-slate-500">Steps appear here as the run proceeds.</p>}
            <div ref={stepsEnd} />
          </div>
        ) : <AgentPanel agent={run?.agent} running={running} steps={steps} />}
      </>)}
    </section>
  );
}

const OUTCOME: Record<string, string> = { pass: "bg-emerald-500/15 text-emerald-300", done: "bg-emerald-500/15 text-emerald-300", fail: "bg-crimson text-white", unclear: "bg-amber-500/20 text-amber-300", gave_up: "bg-amber-500/20 text-amber-300", error: "bg-red-900/40 text-red-300" };
function AgentPanel({ agent, running, steps }: { agent?: AgentReport; running: boolean; steps: { text: string }[] }) {
  if (!agent) {
    const live = steps.filter((s) => s.text.startsWith("AI"));
    return (
      <div className="min-h-0 flex-[2] space-y-1 overflow-y-auto bg-ink px-3 py-2 text-[11px] text-slate-400">
        {running ? (live.length ? live.map((s, i) => <div key={i} className="font-mono text-violet-300">{s.text}</div>) : <p>The agent's plan, actions and verdicts appear here.</p>) : <p>No AI agent data for this run.</p>}
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-[2] space-y-3 overflow-y-auto bg-ink px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-slate-400">
        <span className="badge bg-violet-500/20 text-violet-300">{agent.model ?? "no model"}</span>
        <span>{agent.used ? `${agent.calls} model calls` : agent.note ?? "not used"}</span>
        {agent.used && agent.note && <span className="text-amber-300">{agent.note}</span>}
      </div>
      {agent.summary && <div className="rounded border border-line bg-panel/60 p-2 text-slate-200"><div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Summary · {agent.summarySource === "ai" ? "written by the model, checked by guardrails" : "rules-based (model text was not used)"}</div>{agent.summary}</div>}
      {agent.plannedChecks.length > 0 && <div><div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Planned checks</div><ul className="list-disc pl-4 text-slate-300">{agent.plannedChecks.map((c) => <li key={c}>{c}</li>)}</ul></div>}
      {agent.goals.map((g) => (
        <details key={g.goal.id} className="rounded border border-line bg-panel/40 p-2" open={g.outcome === "fail"}>
          <summary className="flex cursor-pointer items-start gap-2">
            <span className={`badge shrink-0 ${OUTCOME[g.outcome] ?? "bg-slate-700 text-slate-300"}`}>{g.outcome.replace("_", " ")}</span>
            <span className="text-slate-200">{g.goal.kind === "task" ? "Task" : g.goal.origin === "user" ? "Your check" : "AI check"}: {g.goal.text}</span>
          </summary>
          <p className="mt-1 text-slate-400">{g.reason}</p>
          <ol className="mt-1 space-y-0.5 font-mono text-[11px]">
            {g.steps.map((s) => <li key={s.n} className={s.ok ? "text-slate-300" : "text-amber-300"}>{s.n}. {s.action}{s.note ? ` — ${s.note}` : ""}{s.reason ? <span className="text-slate-500"> · {s.reason}</span> : null} <span className="text-slate-600">({(s.ms / 1000).toFixed(1)} s)</span></li>)}
          </ol>
        </details>
      ))}
      {agent.dropped.length > 0 && <div><div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Dropped by guardrails</div><ul className="list-disc pl-4 text-slate-500">{agent.dropped.map((d, i) => <li key={i}>{d}</li>)}</ul></div>}
    </div>
  );
}

function Pre({ label, text }: { label: string; text?: string }) {
  if (!text) return null;
  let pretty = text; try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* not JSON */ }
  return (<div><div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{label}</div><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-ink p-2 font-mono text-[11px] text-slate-300">{pretty}</pre></div>);
}
function Headers({ label, h }: { label: string; h?: Record<string, string> }) {
  if (!h) return null;
  return <Pre label={label} text={Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\n")} />;
}

export function NetworkPane({ session, live }: { session?: TestSession; live: Live }) {
  const [filter, setFilter] = useState<"all" | "xhr" | "errors">("all");
  const [sel, setSel] = useState<number>();
  const rows = useMemo(() => live.network.filter((n) => filter === "all" || (filter === "xhr" ? n.type === "xhr" || n.type === "fetch" : n.status >= 400 || n.status === 0)), [live.network, filter]);
  // Progressive disclosure: bodies stay collapsed until a request is clicked; the first server error is opened automatically.
  useEffect(() => { if (sel === undefined) { const e = live.network.find((n) => n.status >= 500); if (e) setSel(e.id); } }, [live.network, sel]);
  useEffect(() => { setSel(undefined); }, [session?.id]);
  const cur = live.network.find((n) => n.id === sel);
  const errors = live.network.filter((n) => n.status >= 400 || n.status === 0).length;
  return (
    <section className="flex min-h-0 flex-1 flex-col border-b border-line">
      <div className="pane-title"><span>3A · Network Inspector {live.network.length > 0 && <span className="ml-1 normal-case tracking-normal text-slate-500">{live.network.length} requests{errors ? `, ${errors} failing` : ""}</span>}</span>
        <div className="flex gap-1 normal-case tracking-normal">
          {([["all", "All"], ["xhr", "Fetch/XHR"], ["errors", "Errors"]] as const).map(([k, l]) => <button key={k} onClick={() => setFilter(k)} className={`rounded px-2 py-0.5 text-[11px] ${filter === k ? "bg-brand text-white" : "text-slate-400 hover:bg-panel"}`}>{l}</button>)}
        </div>
      </div>
      <div className="grid grid-cols-[48px_1fr_48px_52px] gap-2 border-b border-line px-3 py-1.5 font-mono text-[11px] text-slate-500"><span>Method</span><span>URL</span><span>Status</span><span className="text-right">Time</span></div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {rows.map((n) => (
          <button key={n.id} onClick={() => setSel(sel === n.id ? undefined : n.id)} className={`grid w-full grid-cols-[48px_1fr_48px_52px] gap-2 border-b border-line/40 px-3 py-1 text-left font-mono text-[11px] hover:bg-panel ${sel === n.id ? "bg-panel" : ""}`}>
            <span className="text-slate-400">{n.method}</span><span className="truncate text-slate-300" title={n.url}>{shortUrl(n.url)}</span>
            <span><span className={`badge ${statusClass(n.status)}`}>{n.status || "ERR"}</span></span><span className="text-right text-slate-500">{n.ms} ms</span>
          </button>
        ))}
        {!rows.length && <p className="p-4 text-center text-sm text-slate-500">{session?.state === "running" ? "Waiting for requests…" : "Requests stream here during a run. Failing requests (4xx/5xx) are highlighted and open with their payload."}</p>}
      </div>
      {cur && (
        <div className="max-h-[45%] space-y-2 overflow-y-auto border-t border-line bg-panel/60 p-3 text-xs">
          <div className="flex items-start gap-2"><span className={`badge ${statusClass(cur.status)}`}>{cur.status || "ERR"}</span><span className="break-all font-mono text-slate-200">{cur.method} {cur.url}</span><button className="ml-auto text-slate-500 hover:text-slate-300" onClick={() => setSel(undefined)} aria-label="Close details">✕</button></div>
          {cur.failure && <p className="text-red-300">{cur.failure}</p>}
          <Pre label="Response body" text={cur.responseBody} /><Pre label="Request payload" text={cur.requestBody} />
          <Headers label="Response headers" h={cur.responseHeaders} /><Headers label="Request headers" h={cur.requestHeaders} />
          {!cur.responseBody && !cur.requestBody && !cur.responseHeaders && <p className="text-slate-500">Payloads are kept for Fetch/XHR and failing requests; the full trace is in the HAR.</p>}
        </div>
      )}
    </section>
  );
}

export function JiraPane({ session, live }: { session?: TestSession; live: Live }) {
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="pane-title"><span>3B · Jira Bug Report Draft</span>{live.defects.length > 0 && <span className="badge bg-crimson/80 normal-case tracking-normal text-white">{live.defects.length} defects</span>}</div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-sm">
        {!live.defects.length && <p className="text-slate-500">When a defect is detected it appears here with its screenshot. Jira drafts (summary, steps to reproduce, expected vs actual, PNG + HAR) are written from these in Week 4.</p>}
        {live.defects.map((d) => (
          <div key={d.id} className="rounded-md border border-line bg-ink/60 p-2">
            <div className="flex items-start gap-2">
              <span className={`badge shrink-0 ${d.kind === "http_5xx" || d.kind === "ui_error" ? "bg-crimson text-white" : d.kind === "expectation_failed" ? "bg-violet-500/30 text-violet-200" : "bg-amber-500/20 text-amber-300"}`}>{d.kind.replace("_", " ")}</span>
              <span className="text-slate-200">{d.title}</span>
            </div>
            <div className="mt-1 flex gap-1.5">
              {d.source === "ai" && <span className="badge bg-violet-500/20 text-violet-300">AI verdict · review</span>}
              {d.highlighted && <span className="badge bg-crimson/20 text-red-300">element highlighted</span>}
            </div>
            <div className="mt-1 truncate font-mono text-[11px] text-slate-500">{shortUrl(d.url)}</div>
            {d.screenshot && session && <a href={`/api/sessions/${session.id}/files/${d.screenshot.split("/").pop()}`} target="_blank" rel="noreferrer"><img src={`/api/sessions/${session.id}/files/${d.screenshot.split("/").pop()}`} alt={`Screenshot for ${d.title}`} className="mt-2 max-h-28 rounded border border-line" /></a>}
          </div>
        ))}
      </div>
      <div className="border-t border-line p-3"><button className="btn-primary w-full" disabled title="Arrives in Week 4">Push to Jira</button></div>
    </section>
  );
}

export type { NetEntry };
