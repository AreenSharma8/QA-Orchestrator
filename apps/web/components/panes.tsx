"use client";
import { VERDICT } from "@/components/shell";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentReport, Defect, NetEntry, RunTiming, TestSession } from "@/lib/api";
import { clock, fmtMs } from "@/lib/format";
import { shortUrl, statusClass, type Live } from "./live";
import { GridPreview, GridView, type Visual } from "./grid-view";
import { useResource } from "./states";
import { PDF_DOT, usePdfReady } from "@/lib/pdf-ready";
import { AgentsPanel, CoveragePanel } from "./wice-pane";
import type { GridSettings } from "@/lib/api";

const STAGES = ["Intake", "Plan", "Act", "Verify", "Report"] as const;
function stageOf(s?: TestSession, phase?: string): number {
  if (!s) return -1;
  if (s.state === "running" && phase) return { plan: 1, act: 2, verify: 3, report: 4 }[phase] ?? 2;
  return { idle: 0, clarifying: 0, ready: 1, queued: 1, running: 2, defect_detected: 4, completed: 4, failed: 4 }[s.state];
}
const STEP_ICON = { pass: ["✓", "text-emerald-600"], fail: ["✕", "text-red-600"], warn: ["!", "text-amber-700"], info: ["•", "text-subtle"] } as const;

function ProbeCard({ session }: { session: TestSession }) {
  const p = session.intake.probe;
  // What the first page load found (measured, not assumed): shown as chips, crossed out when absent.
  const feats = [["reachable", !p.error && p.status < 400], ["login form", p.hasLogin], ["sign-up", p.hasSignup], ["cart", p.hasCart], ["checkout", p.hasCheckout], ["client-rendered", p.spa]] as const;
  return (
    <div className="mx-auto max-w-xl space-y-4">
      <div className="rounded-[14px] border border-line bg-white p-5 shadow-xs">
        <div className="text-sm font-semibold text-fg">Reachability probe</div>
        {p.error ? <p className="mt-2 text-sm text-red-700">Could not load the site: {p.error}</p> : (<>
          <dl className="mt-3 grid grid-cols-[auto_auto_1fr] gap-x-8 gap-y-1">
            <dt className="text-xs text-subtle">Status</dt><dt className="text-xs text-subtle">Response</dt><dt className="text-xs text-subtle">Title</dt>
            <dd className={`font-mono text-lg font-semibold ${p.status >= 400 ? "text-red-700" : "text-emerald-700"}`}>HTTP {p.status}</dd>
            <dd className="font-mono text-lg text-fg">{p.ms} ms</dd>
            <dd className="truncate text-[15px] text-fg" title={p.title}>{p.title ? `“${p.title}”` : "—"}</dd>
          </dl>
          <div className="mt-4 flex flex-wrap gap-1.5">
            {feats.map(([l, on]) => <span key={l} className={`rounded-full px-2.5 py-1 text-xs ring-1 ring-inset ${on ? "bg-[#eef2ff] text-[#3730a3] ring-[#c7d2fe]" : "bg-sunken text-subtle line-through ring-line"}`}>{l}</span>)}
            {p.payments.map((x) => <span key={x} className="rounded-full bg-amber-50 px-2.5 py-1 text-xs text-amber-800 ring-1 ring-inset ring-amber-200">payments: {x}</span>)}
          </div>
        </>)}
      </div>
      {session.intake.plan && (
        <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm shadow-xs">
          <div className="text-xs font-semibold text-subtle">Confirmed plan</div>
          <ul className="mt-2 list-disc space-y-0.5 pl-5">
            {session.intake.plan.flows.map((f) => <li key={f}>{{ public: "Public pages", auth: "Sign-up and login", journey: "Shopping journey" }[f] ?? f}</li>)}
            <li>{session.intake.plan.allowPlaceOrder ? "May place a Cash on Delivery order" : "Stops before placing any order"}</li>
            {session.intake.plan.expected && <li>Also checks: {session.intake.plan.expected}</li>}
          </ul>
        </div>
      )}
      {session.state === "queued" && <p className="text-center text-sm text-subtle">Queued. Live frames appear here when a runner picks up the job.</p>}
    </div>
  );
}

export function ViewportPane({ session, live, visual, review = 0 }: { session?: TestSession; live: Live; visual?: Visual; /** Goes up each time the tester asks to review the screenshots. */ review?: number }) {
  const stage = stageOf(session, live.phase), run = session?.run;
  const [tab, setTab] = useState<"steps" | "agent" | "timing" | "coverage" | "agents">("steps");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!live.ai) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live.ai]);
  const steps = live.steps.length ? live.steps : run?.steps ?? [];
  const running = session?.state === "running";
  const [flash, setFlash] = useState<Defect>();
  useEffect(() => { if (!live.flash) return; setFlash(live.flash); const t = setTimeout(() => setFlash(undefined), 4000); return () => clearTimeout(t); }, [live.flash]);
  const stepsEnd = useRef<HTMLDivElement>(null);
  useEffect(() => { stepsEnd.current?.scrollIntoView({ block: "nearest" }); }, [steps.length]);
  // Live (the run's own browser) or Grid (every browser x screen size at once, each in its own sandbox).
  const cells = Object.values(live.grid);
  const [view, setView] = useState<"live" | "grid">("live"); const [picked, setPicked] = useState(false);
  useEffect(() => { setView("live"); setPicked(false); }, [session?.id]);
  useEffect(() => { if (cells.length && !picked) setView("grid"); }, [cells.length, picked]);
  const gridSettings = useResource<GridSettings>(session ? null : "/settings/grid");
  const img = running && live.frame ? `data:image/jpeg;base64,${live.frame}` : run?.final ? `/api/sessions/${session!.id}/files/final.png` : live.frame ? `data:image/jpeg;base64,${live.frame}` : undefined;
  const showRun = !!session && (running || !!run);
  useEffect(() => {
    if (!review) return;
    setView("grid"); setPicked(true);
    const t = setTimeout(() => document.getElementById("visual-baselines")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    return () => clearTimeout(t);
  }, [review]);
  const { ready: pdfReady, markDownloaded: markPdf } = usePdfReady(session?.id, !!run && !running);
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="pane-title"><span className="flex items-center gap-2">Live browser</span>
        {session && cells.length > 0 && (
          <span role="tablist" aria-label="Browser view" className="flex gap-1 rounded-full bg-sunken p-0.5 shadow-[inset_0_0_0_1px_var(--color-line)]">
            <button role="tab" aria-selected={view === "live"} onClick={() => { setView("live"); setPicked(true); }} className="capsule px-3 py-1 text-xs">Live</button>
            <button role="tab" aria-selected={view === "grid"} onClick={() => { setView("grid"); setPicked(true); }} className="capsule px-3 py-1 text-xs">Grid · {cells.length}</button>
          </span>
        )}
        {session && <span className="badge hidden bg-slate-100 normal-case tracking-normal text-fg-2 2xl:inline-flex">{STAGES.map((s, i) => <span key={s} className={i === stage ? "text-blue-700" : i < stage ? "text-muted" : "text-subtle"}>{i ? " → " : ""}{s}</span>)}</span>}
      </div>
      <div className="flex items-center gap-2 border-b border-line bg-sunken px-3 py-1.5">
        <span className="font-mono text-xs text-subtle">← → ⟳</span>
        <div className="flex-1 truncate rounded-sm bg-sunken px-2 py-1 font-mono text-xs text-fg-2">{live.url ?? run?.pages.at(-1) ?? session?.intake.probe.finalUrl ?? "about:blank"}</div>
        {running && !live.browserClosed && <span className="badge bg-emerald-50 text-emerald-700"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />LIVE</span>}
        {running && live.browserClosed && <span className="badge bg-slate-100 text-fg-2">Browser closed</span>}
      </div>
      {running && (live.module || live.browserClosed) && (
        <div className="flex items-center gap-2 border-b border-line bg-surface px-3 py-1.5 text-xs" role="status" aria-live="polite">
          {live.browserClosed ? <span className="text-fg-2">All {live.module?.total ?? ""} testing modules are done. The browser is closed; the report is being written.</span> : live.module && (<>
            <span className="badge bg-blue-50 text-blue-700">Module {live.module.index} of {live.module.total}</span>
            <span className="font-medium text-fg">{live.module.label}</span>
            <span className="ml-auto flex gap-0.5" aria-hidden>{Array.from({ length: live.module.total }, (_, i) => <span key={i} className={`h-1.5 w-4 rounded-full ${i + 1 < live.module!.index || (i + 1 === live.module!.index && live.module!.status === "done") ? "bg-emerald-400" : i + 1 === live.module!.index ? "animate-pulse bg-blue-500" : "bg-slate-200"}`} />)}</span>
          </>)}
        </div>
      )}
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center bg-sunken text-center text-fg-2">
          <div className="mb-3 rounded-full bg-slate-200 p-4 font-mono text-subtle">▢</div>
          <p className="font-medium text-slate-700">No active session</p>
          <p className="mt-1 max-w-xs text-sm text-subtle">Enter your website on the left. The browser runs here once you press Run.</p>
          <GridPreview g={gridSettings.data} />
        </div>
      ) : view === "grid" && cells.length ? (
        <GridView cells={cells} sid={session.id} visual={run && !running ? visual : undefined} />
      ) : !showRun ? (
        <div className="min-h-0 flex-1 overflow-y-auto bg-sunken p-6 text-fg-2"><ProbeCard session={session} /></div>
      ) : (<>
        <div className="relative flex min-h-0 flex-3 items-center justify-center overflow-hidden bg-sunken p-3">
          {img ? <img src={img} alt="Live view of the browser under test" className="max-h-full max-w-full rounded-lg object-contain shadow-[var(--shadow-pop)] ring-1 ring-line" /> : <p className="text-sm text-subtle">Waiting for the first frame…</p>}
          {flash && (
            <div className="absolute left-3 right-3 top-3 rounded-md border-2 border-crimson bg-white/95 p-2 text-sm text-slate-800 shadow-lg">
              <span className="badge mr-2 bg-crimson text-white">Screenshot captured</span>{flash.title}
            </div>
          )}
          {run && !running && (
            <div className="absolute bottom-3 left-3 right-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-surface/95 px-3 py-2 text-xs text-fg-2 shadow-[var(--shadow-pop)]">
              {run.registry?.release ? <span className={`badge ${VERDICT[run.registry.release.verdict].badge}`}>{VERDICT[run.registry.release.verdict].label}</span>
                : <span className={`badge ${["completed", "defect_detected"].includes(run.outcome) ? "bg-emerald-50 text-emerald-700" : "bg-crimson/80 text-white"}`}>{run.outcome === "defect_detected" ? "finished" : run.outcome.replace("_", " ")}</span>}
              <span>{run.pages.length} pages · {run.requests} requests · {run.registry ? `${run.registry.active} confirmed defect${run.registry.active === 1 ? "" : "s"}` : `${run.defects} findings`} · {(run.durationMs / 1000).toFixed(0)} s · {run.profile}</span>
              <a className="relative ml-auto pr-1 text-blue-700 hover:text-blue-700" href={`/api/sessions/${session.id}/report.pdf`} onClick={markPdf} title={pdfReady ? "The report is ready to download" : undefined}>
                Full report (PDF){pdfReady && <span className={PDF_DOT} role="status" aria-label="The report is ready to download" />}
              </a>
              <a className="text-blue-700 hover:text-blue-700" href={`/api/sessions/${session.id}/assessment.pdf`} title="Customer report: verified defects from the registry, coverage, performance, history">Assessment (PDF)</a>
              {run.har && <a className="text-blue-700 hover:text-blue-700" href={`/api/sessions/${session.id}/har`}>Download HAR</a>}
            </div>
          )}
        </div>
        <div className="flex border-t border-line bg-sunken text-[11px]">
          {([["steps", "Steps"], ["coverage", "Coverage"], ["agents", "Agents"], ["agent", "AI agent"], ["timing", "Timing"]] as const).map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 ${tab === k ? "border-b-2 border-brand text-fg" : "text-muted hover:text-fg"}`}>{l}</button>)}
          {running && live.ai && <span className="ml-auto flex items-center gap-1.5 px-3 text-violet-700" role="status"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />AI thinking · {live.ai.label} · <span className="font-mono">{clock(now - live.ai.since)}</span></span>}
        </div>
        {tab === "steps" ? (
          <div className="min-h-0 flex-2 overflow-y-auto bg-sunken px-3 py-2 font-mono text-[11px]">
            {steps.map((s, i) => <div key={i} className="flex gap-2 py-0.5"><span className="text-subtle">{new Date(s.at).toLocaleTimeString()}</span><span className={STEP_ICON[s.status][1]}>{STEP_ICON[s.status][0]}</span><span className={s.text.startsWith("AI") ? "text-violet-700" : "text-fg-2"}>{s.text}</span></div>)}
            {!steps.length && <p className="text-subtle">Steps appear here as the run proceeds.</p>}
            <div ref={stepsEnd} />
          </div>
        ) : tab === "coverage" ? <CoveragePanel session={session} live={live} running={running} /> : tab === "agents" ? <AgentsPanel live={live} /> : tab === "agent" ? <AgentPanel agent={run?.agent} running={running} steps={steps} /> : <TimingPanel timing={run?.timing} total={run?.durationMs} running={running} />}
      </>)}
    </section>
  );
}

/** How long each stage took (bars to scale), work done in parallel, and the model calls. */
function TimingPanel({ timing, total, running }: { timing?: RunTiming; total?: number; running: boolean }) {
  if (!timing) return <div className="min-h-0 flex-2 overflow-y-auto bg-sunken px-3 py-2 text-[11px] text-muted">{running ? "Stage times appear here when the run ends. The step log shows times as it goes." : "No timing for this run (runs before this feature have none)."}</div>;
  const max = Math.max(1, ...timing.stages.map((x) => x.ms)), ai = timing.ai;
  return (
    <div className="min-h-0 flex-2 space-y-3 overflow-y-auto bg-sunken px-3 py-2 text-xs">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
        <span>Total <b className="text-fg">{fmtMs(total)}</b></span>
        {timing.queuedMs !== undefined && <span>Waited in the queue <b className="text-fg">{fmtMs(timing.queuedMs)}</b></span>}
        {timing.warmUpMs !== undefined && <span>AI model loaded in <b className="text-fg">{fmtMs(timing.warmUpMs)}</b> (in the background)</span>}
      </div>
      <table className="w-full">
        <tbody>
          {timing.stages.map((x, i) => (
            <tr key={i} className={x.parallel ? "text-muted" : "text-fg"}>
              <td className="w-[46%] py-0.5 pr-2">{x.parallel ? <span className="text-subtle">∥ </span> : null}{x.name}</td>
              <td className="py-0.5"><div className={`h-2 rounded-sm ${x.parallel ? "bg-violet-500/50" : "bg-brand/80"}`} style={{ width: `${Math.max(2, (x.ms / max) * 100)}%` }} /></td>
              <td className="w-20 py-0.5 text-right font-mono">{fmtMs(x.ms)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-[10px] text-subtle">∥ ran at the same time as the other stages, so it does not add to the total.</p>
      <div className="rounded-sm border border-line bg-panel/50 p-2 text-fg-2">
        <div className="mb-1 text-[10px] text-subtle">AI model calls</div>
        {ai.calls ? <>
          <p>{ai.calls} calls · {fmtMs(ai.totalMs)} in total · average {fmtMs(ai.avgMs)}</p>
          <p className="text-muted">{ai.textOnly} text only, {ai.withImage} with a screenshot{ai.interrupted ? ` · ${ai.interrupted} restarted by your hints` : ""}</p>
          {ai.slowest && <p className="text-muted">Slowest: {ai.slowest.kind} ({fmtMs(ai.slowest.ms)})</p>}
        </> : <p className="text-muted">No model calls in this run.</p>}
      </div>
    </div>
  );
}

const OUTCOME: Record<string, string> = { pass: "bg-emerald-50 text-emerald-700", done: "bg-emerald-50 text-emerald-700", fail: "bg-crimson text-white", unclear: "bg-amber-100 text-amber-700", gave_up: "bg-amber-100 text-amber-700", error: "bg-red-50 text-red-700", replaced: "bg-blue-500/20 text-blue-700" };
function AgentPanel({ agent, running, steps }: { agent?: AgentReport; running: boolean; steps: { text: string }[] }) {
  if (!agent) {
    const live = steps.filter((s) => s.text.startsWith("AI"));
    return (
      <div className="min-h-0 flex-2 space-y-1 overflow-y-auto bg-sunken px-3 py-2 text-[11px] text-muted">
        {running ? (live.length ? live.map((s, i) => <div key={i} className="font-mono text-violet-700">{s.text}</div>) : <p>The agent's plan, actions and verdicts appear here.</p>) : <p>No AI agent data for this run.</p>}
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-2 space-y-3 overflow-y-auto bg-sunken px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-muted">
        <span className="badge bg-violet-500/20 text-violet-700">{agent.model ?? "no model"}</span>
        <span>{agent.used ? `${agent.calls} model calls` : agent.note ?? "not used"}</span>
        {agent.used && agent.note && <span className="text-amber-700">{agent.note}</span>}
      </div>
      {agent.summary && <div className="rounded-sm border border-line bg-sunken p-2 text-fg"><div className="mb-1 text-[10px] text-subtle">Summary · {agent.summarySource === "ai" ? "written by the model, checked by guardrails" : "rules-based (model text was not used)"}</div>{agent.summary}</div>}
      {agent.plannedChecks.length > 0 && <div><div className="mb-1 text-[10px] text-subtle">Planned checks</div><ul className="list-disc pl-4 text-fg-2">{agent.plannedChecks.map((c) => <li key={c}>{c}</li>)}</ul></div>}
      {agent.goals.map((g) => (
        <details key={g.goal.id} className="rounded-sm border border-line bg-sunken/60 p-2" open={g.outcome === "fail"}>
          <summary className="flex cursor-pointer items-start gap-2">
            <span className={`badge shrink-0 ${OUTCOME[g.outcome] ?? "bg-slate-100 text-fg-2"}`}>{g.outcome.replace("_", " ")}</span>
            <span className="text-fg">{g.goal.kind === "task" ? "Task" : g.goal.origin === "user" ? "Your check" : "AI check"}: {g.goal.text}</span>
          </summary>
          <p className="mt-1 text-muted">{g.reason}</p>
          <ol className="mt-1 space-y-0.5 font-mono text-[11px]">
            {g.steps.map((s) => <li key={s.n} className={s.ok ? "text-fg-2" : "text-amber-700"}>{s.n}. {s.action}{s.note ? ` — ${s.note}` : ""}{s.reason ? <span className="text-subtle"> · {s.reason}</span> : null} <span className="text-subtle">({(s.ms / 1000).toFixed(1)} s)</span></li>)}
          </ol>
        </details>
      ))}
      {agent.dropped.length > 0 && <div><div className="mb-1 text-[10px] text-subtle">Dropped by guardrails</div><ul className="list-disc pl-4 text-subtle">{agent.dropped.map((d, i) => <li key={i}>{d}</li>)}</ul></div>}
    </div>
  );
}

function Pre({ label, text }: { label: string; text?: string }) {
  if (!text) return null;
  let pretty = text; try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* not JSON */ }
  return (<div><div className="mb-0.5 text-[10px] font-semibold text-subtle">{label}</div><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-sunken p-2 font-mono text-[11px] text-fg-2">{pretty}</pre></div>);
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
      <div className="pane-title"><span className="flex items-center gap-2">Network inspector {live.network.length > 0 && <span className="ml-1 normal-case tracking-normal text-subtle">{live.network.length} requests{errors ? `, ${errors} failing` : ""}</span>}</span>
        <div className="flex gap-1 normal-case tracking-normal">
          {([["all", "All"], ["xhr", "Fetch/XHR"], ["errors", "Errors"]] as const).map(([k, l]) => <button key={k} onClick={() => setFilter(k)} className={`rounded-sm px-2 py-0.5 text-[11px] ${filter === k ? "bg-brand-deep text-white" : "text-muted hover:bg-sunken"}`}>{l}</button>)}
        </div>
      </div>
      <div className="grid grid-cols-[48px_1fr_48px_52px] gap-2 border-b border-line px-3 py-1.5 font-mono text-[11px] text-subtle"><span>Method</span><span>URL</span><span>Status</span><span className="text-right">Time</span></div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {rows.map((n) => (
          <button key={n.id} onClick={() => setSel(sel === n.id ? undefined : n.id)} className={`grid w-full grid-cols-[48px_1fr_48px_52px] gap-2 border-b border-line/40 px-3 py-1 text-left font-mono text-[11px] hover:bg-sunken ${sel === n.id ? "bg-sunken" : ""}`}>
            <span className="text-muted">{n.method}</span><span className="truncate text-fg-2" title={n.url}>{shortUrl(n.url)}</span>
            <span><span className={`badge ${statusClass(n.status)}`}>{n.status || "ERR"}</span></span><span className="text-right text-subtle">{n.ms} ms</span>
          </button>
        ))}
        {!rows.length && <p className="p-4 text-center text-sm text-subtle">{session?.state === "running" ? "Waiting for requests…" : "Requests stream here during a run. Failing requests (4xx/5xx) are highlighted and open with their payload."}</p>}
      </div>
      {cur && (
        <div className="max-h-[45%] space-y-2 overflow-y-auto border-t border-line bg-sunken p-3 text-xs">
          <div className="flex items-start gap-2"><span className={`badge ${statusClass(cur.status)}`}>{cur.status || "ERR"}</span><span className="break-all font-mono text-fg">{cur.method} {cur.url}</span><button className="ml-auto text-subtle hover:text-fg-2" onClick={() => setSel(undefined)} aria-label="Close details">✕</button></div>
          {cur.failure && <p className="text-red-700">{cur.failure}</p>}
          <Pre label="Response body" text={cur.responseBody} /><Pre label="Request payload" text={cur.requestBody} />
          <Headers label="Response headers" h={cur.responseHeaders} /><Headers label="Request headers" h={cur.requestHeaders} />
          {!cur.responseBody && !cur.requestBody && !cur.responseHeaders && <p className="text-subtle">Payloads are kept for Fetch/XHR and failing requests; the full trace is in the HAR.</p>}
        </div>
      )}
    </section>
  );
}

export type { NetEntry };
