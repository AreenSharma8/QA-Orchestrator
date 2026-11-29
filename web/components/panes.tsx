"use client";
import { useState } from "react";
import type { TestSession } from "@/lib/api";

const STAGES = ["Intake", "Plan", "Act", "Verify", "Report"] as const;
function stageOf(s?: TestSession): number {
  if (!s) return -1;
  return { idle: 0, clarifying: 0, ready: 1, queued: 1, running: 2, defect_detected: 3, completed: 4, failed: 4 }[s.state];
}

export function ViewportPane({ session }: { session?: TestSession }) {
  const p = session?.intake.probe, stage = stageOf(session);
  const feats = p ? [["Login form", p.hasLogin], ["Sign-up", p.hasSignup], ["Cart", p.hasCart], ["Checkout", p.hasCheckout], ["Client-rendered", p.spa]] as const : [];
  return (
    <section className="flex min-h-0 flex-1 flex-col border-r border-line">
      <div className="pane-title"><span>2 · Live Browser Viewport</span>
        {session && <span className="badge bg-slate-700/60 normal-case tracking-normal text-slate-300">{STAGES.map((s, i) => <span key={s} className={i === stage ? "text-blue-300" : i < stage ? "text-slate-400" : "text-slate-600"}>{i ? " → " : ""}{s}</span>)}</span>}
      </div>
      <div className="flex items-center gap-2 border-b border-line bg-panel/60 px-3 py-1.5">
        <span className="font-mono text-xs text-slate-500">← → ⟳</span>
        <div className="flex-1 truncate rounded bg-ink px-2 py-1 font-mono text-xs text-slate-300">{p?.finalUrl ?? "about:blank"}</div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-100 p-6 text-slate-800">
        {!session ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="mb-3 rounded-full bg-slate-200 p-4 font-mono text-slate-500">▢</div>
            <p className="font-medium text-slate-700">No active session</p>
            <p className="mt-1 max-w-xs text-sm text-slate-500">Paste a URL in the chat. The browser runs here once the plan is confirmed.</p>
          </div>
        ) : (
          <div className="mx-auto max-w-lg space-y-4">
            <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Reachability probe</div>
              {p?.error ? <p className="mt-2 text-sm text-red-600">Could not load the site: {p.error}</p> : (
                <dl className="mt-2 grid grid-cols-3 gap-2 text-sm">
                  <div><dt className="text-xs text-slate-500">Status</dt><dd className={`font-mono font-semibold ${p!.status >= 400 ? "text-red-600" : "text-emerald-700"}`}>HTTP {p!.status}</dd></div>
                  <div><dt className="text-xs text-slate-500">Response</dt><dd className="font-mono">{p!.ms} ms</dd></div>
                  <div className="col-span-3 sm:col-span-1"><dt className="text-xs text-slate-500">Title</dt><dd className="truncate">{p!.title || "—"}</dd></div>
                </dl>
              )}
              {!p?.error && <div className="mt-3 flex flex-wrap gap-1.5">{feats.map(([l, on]) => <span key={l} className={`rounded px-2 py-0.5 text-xs ${on ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-400 line-through"}`}>{l}</span>)}
                {p!.payments.map((x) => <span key={x} className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">payments: {x}</span>)}</div>}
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
        )}
      </div>
    </section>
  );
}

export function NetworkPane() {
  const [filter, setFilter] = useState<"all" | "xhr" | "errors">("all");
  return (
    <section className="flex min-h-0 flex-1 flex-col border-b border-line">
      <div className="pane-title"><span>3A · Network Inspector</span>
        <div className="flex gap-1 normal-case tracking-normal">
          {([["all", "All"], ["xhr", "Fetch/XHR"], ["errors", "Errors"]] as const).map(([k, l]) => <button key={k} onClick={() => setFilter(k)} className={`rounded px-2 py-0.5 text-[11px] ${filter === k ? "bg-brand text-white" : "text-slate-400 hover:bg-panel"}`}>{l}</button>)}
        </div>
      </div>
      <div className="grid grid-cols-[52px_1fr_56px_56px] gap-2 border-b border-line px-4 py-1.5 font-mono text-[11px] text-slate-500"><span>Method</span><span>URL</span><span>Status</span><span>Time</span></div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4 text-center text-sm text-slate-500">Requests stream here during a run. Failing requests (4xx/5xx) are highlighted and open with their payload.</div>
    </section>
  );
}

export function JiraPane() {
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="pane-title"><span>3B · Jira Bug Report Draft</span></div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4 text-sm">
        <p className="text-slate-500">When a defect is detected, a draft appears here with summary, steps to reproduce, expected vs actual, the annotated screenshot and the HAR file. You review it before anything is sent.</p>
      </div>
      <div className="border-t border-line p-3"><button className="btn-primary w-full" disabled>Push to Jira</button></div>
    </section>
  );
}
