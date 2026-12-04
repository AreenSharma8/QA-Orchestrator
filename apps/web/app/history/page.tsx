"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, type DeadRun, type PerfReply, type PerfRun, type SessionRow } from "@/lib/api";
import { fmtMs } from "@/lib/format";
import { PasswordGate, StateBadge, TopBar, useMe } from "@/components/shell";

const host = (u: string) => { try { return new URL(u).host; } catch { return u; } };
const median = (xs: number[]) => { if (!xs.length) return undefined; const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export default function History() {
  const { me } = useMe();
  const [rows, setRows] = useState<SessionRow[]>();
  const [perf, setPerf] = useState<{ runs: PerfRun[]; replies: PerfReply[] }>();
  const [dead, setDead] = useState<DeadRun[]>(); const [retryErr, setRetryErr] = useState<string>();
  const loadDead = () => api<DeadRun[]>("/runs/dead").then(setDead).catch(() => setDead([]));
  const retry = async (id: string) => { setRetryErr(undefined); try { await api(`/runs/${id}/retry`, { method: "POST" }); await loadDead(); api<SessionRow[]>("/sessions").then(setRows).catch(() => {}); } catch (e) { setRetryErr((e as Error).message); } };
  useEffect(() => {
    if (!me) return;
    api<SessionRow[]>("/sessions").then(setRows).catch(() => setRows([]));
    api<{ runs: PerfRun[]; replies: PerfReply[] }>("/performance").then(setPerf).catch(() => setPerf({ runs: [], replies: [] }));
    void loadDead();
  }, [me]);
  const answered = perf?.replies.filter((r) => r.timing?.totalMs !== undefined && !r.error) ?? [];
  return (
    <PasswordGate me={me}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 space-y-8 overflow-y-auto p-6">
          <section>
            <h1 className="mb-1 text-lg font-semibold text-slate-100">Run history</h1>
            <p className="mb-4 text-sm text-slate-400">Every test session in this workspace. Open a run to see its requests in the network inspector, or download its HAR.</p>
            <div className="card overflow-hidden">
              <table className="w-full text-sm">
                <thead className="border-b border-line bg-ink/60 text-left text-xs uppercase tracking-wide text-slate-400">
                  <tr><th className="px-4 py-2">Target</th><th className="px-4 py-2">State</th><th className="px-4 py-2">Started by</th><th className="px-4 py-2">Created</th><th className="px-4 py-2">Updated</th><th /></tr>
                </thead>
                <tbody>
                  {rows?.map((r) => (
                    <tr key={r.id} className="border-b border-line/60 last:border-0 hover:bg-ink/40">
                      <td className="px-4 py-2 font-mono text-xs text-slate-200">{r.target_url}</td>
                      <td className="px-4 py-2"><StateBadge state={r.state} /></td>
                      <td className="px-4 py-2 text-slate-400">{r.created_by ?? "—"}</td>
                      <td className="px-4 py-2 text-slate-400">{new Date(r.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2 text-slate-400">{new Date(r.updated_at).toLocaleString()}</td>
                      <td className="px-4 py-2 text-right">{["completed", "defect_detected", "failed"].includes(r.state) && <a className="mr-3 text-slate-400 hover:text-slate-200" href={`/api/sessions/${r.id}/har`}>HAR</a>}<Link className="text-blue-400 hover:text-blue-300" href={`/?s=${r.id}`}>Open</Link></td>
                    </tr>
                  ))}
                  {rows && !rows.length && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-500">No sessions yet. Start one from the workspace.</td></tr>}
                  {!rows && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-500">Loading…</td></tr>}
                </tbody>
              </table>
            </div>
          </section>

          {dead && dead.some((d) => !d.retried) && (
            <section>
              <h2 className="mb-1 text-lg font-semibold text-slate-100">Failed and interrupted runs</h2>
              <p className="mb-4 text-sm text-slate-400">Runs that ended without a result: the browser or a service failed after every retry, or the worker stopped while running them. Retry runs the same plan again.</p>
              {retryErr && <p role="alert" className="mb-3 rounded-sm border border-crimson/40 bg-crimson/10 px-3 py-2 text-sm text-red-300">{retryErr}</p>}
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead className="border-b border-line bg-ink/60 text-left text-xs uppercase tracking-wide text-slate-400">
                    <tr><th className="px-4 py-2">Target</th><th className="px-4 py-2">Ended as</th><th className="px-4 py-2">Reason</th><th className="px-4 py-2">Attempts</th><th className="px-4 py-2">When</th><th /></tr>
                  </thead>
                  <tbody>
                    {dead.filter((d) => !d.retried).map((d) => (
                      <tr key={d.id} className="border-b border-line/60 last:border-0 hover:bg-ink/40">
                        <td className="px-4 py-2 font-mono text-xs text-slate-200">{host(d.target_url)}</td>
                        <td className="px-4 py-2"><span className={`badge ${d.state === "interrupted" ? "bg-amber-500/20 text-amber-300" : "bg-crimson/20 text-red-300"}`}>{d.state}</span></td>
                        <td className="max-w-md truncate px-4 py-2 text-slate-400" title={d.error ?? ""}>{d.error ?? "—"}</td>
                        <td className="px-4 py-2 text-slate-400">{d.attempt} / {d.max_attempts}</td>
                        <td className="px-4 py-2 text-slate-400">{d.finished_at ? new Date(d.finished_at).toLocaleString() : "—"}</td>
                        <td className="whitespace-nowrap px-4 py-2 text-right"><Link className="mr-3 text-slate-400 hover:text-slate-200" href={`/?s=${d.session_id}`}>Open</Link><button className="text-blue-400 hover:text-blue-300" onClick={() => void retry(d.id)}>Retry</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section>
            <h2 className="mb-1 text-lg font-semibold text-slate-100">Execution history</h2>
            <p className="mb-4 text-sm text-slate-400">How long runs and AI replies took, newest first, so you can see whether changes make things faster. Open a run and choose <b>Timing</b> for every stage.</p>
            {answered.length > 0 && (
              <div className="mb-4 flex flex-wrap gap-3">
                {[["Replies acknowledged in (median)", median(answered.map((r) => r.timing.ackMs))], ["First words after (median)", median(answered.filter((r) => r.timing.firstWordsMs !== undefined).map((r) => r.timing.firstWordsMs!))], ["Full answer after (median)", median(answered.map((r) => r.timing.totalMs!))]].map(([l, v]) => (
                  <div key={l as string} className="card px-4 py-2"><div className="text-[11px] uppercase tracking-wide text-slate-500">{l}</div><div className="text-lg font-semibold text-slate-100">{fmtMs(v as number | undefined)}</div></div>
                ))}
              </div>
            )}
            <h3 className="mb-2 text-sm font-semibold text-slate-200">Test runs</h3>
            <div className="card mb-6 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-line bg-ink/60 text-left text-xs uppercase tracking-wide text-slate-400">
                  <tr><th className="px-4 py-2">Started</th><th className="px-4 py-2">Site</th><th className="px-4 py-2">Outcome</th><th className="px-4 py-2 text-right">Total</th><th className="px-4 py-2 text-right">Queue wait</th><th className="px-4 py-2 text-right">AI calls</th><th className="px-4 py-2 text-right">AI average</th><th className="px-4 py-2">Slowest stage</th><th /></tr>
                </thead>
                <tbody>
                  {perf?.runs.map((r) => {
                    const slow = r.timing?.stages.filter((x) => !x.parallel).sort((a, b) => b.ms - a.ms)[0];
                    return (
                      <tr key={r.id} className="border-b border-line/60 last:border-0 hover:bg-ink/40">
                        <td className="px-4 py-2 text-slate-400">{new Date(r.created_at).toLocaleString()}</td>
                        <td className="px-4 py-2 font-mono text-xs text-slate-200">{host(r.target_url)}</td>
                        <td className="px-4 py-2"><StateBadge state={r.state} /></td>
                        <td className="px-4 py-2 text-right font-mono text-slate-200">{fmtMs(r.duration_ms)}</td>
                        <td className="px-4 py-2 text-right font-mono text-slate-400">{fmtMs(r.timing?.queuedMs)}</td>
                        <td className="px-4 py-2 text-right font-mono text-slate-400">{r.timing?.ai.calls ?? r.ai_calls ?? "—"}</td>
                        <td className="px-4 py-2 text-right font-mono text-slate-400">{r.timing?.ai.calls ? fmtMs(r.timing.ai.avgMs) : "—"}</td>
                        <td className="px-4 py-2 text-slate-400">{slow ? `${slow.name} (${fmtMs(slow.ms)})` : r.timing ? "—" : "not recorded (older run)"}</td>
                        <td className="px-4 py-2 text-right"><Link className="text-blue-400 hover:text-blue-300" href={`/?s=${r.id}`}>Open</Link></td>
                      </tr>
                    );
                  })}
                  {perf && !perf.runs.length && <tr><td colSpan={9} className="px-4 py-6 text-center text-slate-500">No finished runs yet.</td></tr>}
                  {!perf && <tr><td colSpan={9} className="px-4 py-6 text-center text-slate-500">Loading…</td></tr>}
                </tbody>
              </table>
            </div>
            <h3 className="mb-2 text-sm font-semibold text-slate-200">AI replies in the chat</h3>
            <div className="card overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-line bg-ink/60 text-left text-xs uppercase tracking-wide text-slate-400">
                  <tr><th className="px-4 py-2">Asked</th><th className="px-4 py-2">Site</th><th className="px-4 py-2 text-right">Acknowledged</th><th className="px-4 py-2 text-right">First words</th><th className="px-4 py-2 text-right">Total</th><th className="px-4 py-2 text-right">Images</th><th className="px-4 py-2">Result</th></tr>
                </thead>
                <tbody>
                  {perf?.replies.map((r) => (
                    <tr key={r.id} className="border-b border-line/60 last:border-0 hover:bg-ink/40">
                      <td className="px-4 py-2 text-slate-400">{new Date(r.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2 font-mono text-xs text-slate-200"><Link className="hover:text-blue-300" href={`/?s=${r.session_id}`}>{host(r.target_url)}</Link></td>
                      <td className="px-4 py-2 text-right font-mono text-slate-200">{fmtMs(r.timing?.ackMs)}</td>
                      <td className="px-4 py-2 text-right font-mono text-slate-400">{fmtMs(r.timing?.firstWordsMs)}</td>
                      <td className="px-4 py-2 text-right font-mono text-slate-400">{fmtMs(r.timing?.totalMs)}</td>
                      <td className="px-4 py-2 text-right font-mono text-slate-400">{r.timing?.images ?? 0}</td>
                      <td className="px-4 py-2 text-slate-400">{r.error ? <span className="text-red-300">failed</span> : r.cancelled ? "stopped" : r.model ?? "answered"}</td>
                    </tr>
                  ))}
                  {perf && !perf.replies.length && <tr><td colSpan={7} className="px-4 py-6 text-center text-slate-500">No AI chat replies yet. Ask the AI something in a session's chat.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        </main>
      </div>
    </PasswordGate>
  );
}
