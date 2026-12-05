"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, type DeadRun, type PerfReply, type PerfRun, type SessionRow } from "@/lib/api";
import { fmtMs } from "@/lib/format";
import { PasswordGate, StateBadge, TopBar, useMe } from "@/components/shell";
import { errorInfo, LoadError, Skeleton, type LoadErrorInfo } from "@/components/states";

const host = (u: string) => { try { return new URL(u).host; } catch { return u; } };
const median = (xs: number[]) => { if (!xs.length) return undefined; const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export default function History() {
  const { me, status, error, reload } = useMe();
  const [err, setErr] = useState<{ rows?: LoadErrorInfo; perf?: LoadErrorInfo }>({});
  const [rows, setRows] = useState<SessionRow[]>();
  const [perf, setPerf] = useState<{ runs: PerfRun[]; replies: PerfReply[] }>();
  const [dead, setDead] = useState<DeadRun[]>(); const [retryErr, setRetryErr] = useState<string>();
  const loadDead = () => api<DeadRun[]>("/runs/dead").then(setDead).catch(() => setDead([]));
  const retry = async (id: string) => { setRetryErr(undefined); try { await api(`/runs/${id}/retry`, { method: "POST" }); await loadDead(); api<SessionRow[]>("/sessions").then(setRows).catch(() => {}); } catch (e) { setRetryErr((e as Error).message); } };
  // A failed load shows its error in place (with a retry); the other sections keep working.
  const load = () => {
    setErr({}); setRows(undefined); setPerf(undefined);
    api<SessionRow[]>("/sessions").then(setRows).catch((e) => setErr((x) => ({ ...x, rows: errorInfo(e) })));
    api<{ runs: PerfRun[]; replies: PerfReply[] }>("/performance").then(setPerf).catch((e) => setErr((x) => ({ ...x, perf: errorInfo(e) })));
    void loadDead();
  };
  useEffect(() => { if (me) load(); }, [me]); // eslint-disable-line react-hooks/exhaustive-deps
  const answered = perf?.replies.filter((r) => r.timing?.totalMs !== undefined && !r.error) ?? [];
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[1180px] space-y-10 px-4 py-8 sm:px-6 sm:py-10">
          <section>
            <h1 className="display mb-2 text-3xl sm:text-4xl">Run history</h1>
            <p className="mb-4 text-sm text-muted">Every test session in this workspace. Open a run to see its requests in the network inspector, or download its HAR.</p>
            <div className="card overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead className="border-b border-line bg-sunken text-left text-xs uppercase tracking-wide text-muted">
                  <tr><th className="px-4 py-2">Target</th><th className="px-4 py-2">State</th><th className="px-4 py-2">Started by</th><th className="px-4 py-2">Created</th><th className="px-4 py-2">Updated</th><th /></tr>
                </thead>
                <tbody>
                  {rows?.map((r) => (
                    <tr key={r.id} className="border-b border-line last:border-0 hover:bg-sunken">
                      <td className="px-4 py-2 font-mono text-xs text-fg">{r.target_url}</td>
                      <td className="px-4 py-2"><StateBadge state={r.state} /></td>
                      <td className="px-4 py-2 text-muted">{r.created_by ?? "—"}</td>
                      <td className="px-4 py-2 text-muted">{new Date(r.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2 text-muted">{new Date(r.updated_at).toLocaleString()}</td>
                      <td className="px-4 py-2 text-right">{["completed", "defect_detected", "failed"].includes(r.state) && <a className="mr-3 text-muted hover:text-fg" href={`/api/sessions/${r.id}/har`}>HAR</a>}<Link className="text-blue-600 hover:text-blue-700" href={`/?s=${r.id}`}>Open</Link></td>
                    </tr>
                  ))}
                  {rows && !rows.length && <tr><td colSpan={6} className="px-4 py-8 text-center text-subtle">No sessions yet. Start one from the workspace.</td></tr>}
                  {err.rows && <tr><td colSpan={6} className="p-4"><LoadError what="the test sessions" error={err.rows} onRetry={load} compact /></td></tr>}
                  {!rows && !err.rows && <tr><td colSpan={6} className="p-4"><Skeleton rows={3} /></td></tr>}
                </tbody>
              </table>
            </div>
          </section>

          {dead && dead.some((d) => !d.retried) && (
            <section>
              <h2 className="mb-1 text-xl font-medium">Failed and interrupted runs</h2>
              <p className="mb-4 text-sm text-muted">Runs that ended without a result: the browser or a service failed after every retry, or the worker stopped while running them. Retry runs the same plan again.</p>
              {retryErr && <p role="alert" className="mb-3 rounded-sm border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{retryErr}</p>}
              <div className="card overflow-x-auto">
                <table className="w-full min-w-[720px] text-sm">
                  <thead className="border-b border-line bg-sunken text-left text-xs uppercase tracking-wide text-muted">
                    <tr><th className="px-4 py-2">Target</th><th className="px-4 py-2">Ended as</th><th className="px-4 py-2">Reason</th><th className="px-4 py-2">Attempts</th><th className="px-4 py-2">When</th><th /></tr>
                  </thead>
                  <tbody>
                    {dead.filter((d) => !d.retried).map((d) => (
                      <tr key={d.id} className="border-b border-line last:border-0 hover:bg-sunken">
                        <td className="px-4 py-2 font-mono text-xs text-fg">{host(d.target_url)}</td>
                        <td className="px-4 py-2"><span className={`badge ${d.state === "interrupted" ? "bg-amber-100 text-amber-700" : "bg-red-50 text-red-700"}`}>{d.state}</span></td>
                        <td className="max-w-md truncate px-4 py-2 text-muted" title={d.error ?? ""}>{d.error ?? "—"}</td>
                        <td className="px-4 py-2 text-muted">{d.attempt} / {d.max_attempts}</td>
                        <td className="px-4 py-2 text-muted">{d.finished_at ? new Date(d.finished_at).toLocaleString() : "—"}</td>
                        <td className="whitespace-nowrap px-4 py-2 text-right"><Link className="mr-3 text-muted hover:text-fg" href={`/?s=${d.session_id}`}>Open</Link><button className="text-blue-600 hover:text-blue-700" onClick={() => void retry(d.id)}>Retry</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section>
            <h2 className="mb-1 text-xl font-medium">Execution history</h2>
            <p className="mb-4 text-sm text-muted">How long runs and AI replies took, newest first, so you can see whether changes make things faster. Open a run and choose <b>Timing</b> for every stage.</p>
            {answered.length > 0 && (
              <div className="mb-4 flex flex-wrap gap-3">
                {[["Replies acknowledged in (median)", median(answered.map((r) => r.timing.ackMs))], ["First words after (median)", median(answered.filter((r) => r.timing.firstWordsMs !== undefined).map((r) => r.timing.firstWordsMs!))], ["Full answer after (median)", median(answered.map((r) => r.timing.totalMs!))]].map(([l, v]) => (
                  <div key={l as string} className="card px-4 py-2"><div className="text-[11px] uppercase tracking-wide text-subtle">{l}</div><div className="text-lg font-semibold text-fg">{fmtMs(v as number | undefined)}</div></div>
                ))}
              </div>
            )}
            <h3 className="mb-2 text-sm font-semibold text-fg">Test runs</h3>
            <div className="card mb-6 overflow-x-auto">
              <table className="w-full min-w-[860px] text-sm">
                <thead className="border-b border-line bg-sunken text-left text-xs uppercase tracking-wide text-muted">
                  <tr><th className="px-4 py-2">Started</th><th className="px-4 py-2">Site</th><th className="px-4 py-2">Outcome</th><th className="px-4 py-2 text-right">Total</th><th className="px-4 py-2 text-right">Queue wait</th><th className="px-4 py-2 text-right">AI calls</th><th className="px-4 py-2 text-right">AI average</th><th className="px-4 py-2">Slowest stage</th><th /></tr>
                </thead>
                <tbody>
                  {perf?.runs.map((r) => {
                    const slow = r.timing?.stages.filter((x) => !x.parallel).sort((a, b) => b.ms - a.ms)[0];
                    return (
                      <tr key={r.id} className="border-b border-line last:border-0 hover:bg-sunken">
                        <td className="px-4 py-2 text-muted">{new Date(r.created_at).toLocaleString()}</td>
                        <td className="px-4 py-2 font-mono text-xs text-fg">{host(r.target_url)}</td>
                        <td className="px-4 py-2"><StateBadge state={r.state} /></td>
                        <td className="px-4 py-2 text-right font-mono text-fg">{fmtMs(r.duration_ms)}</td>
                        <td className="px-4 py-2 text-right font-mono text-muted">{fmtMs(r.timing?.queuedMs)}</td>
                        <td className="px-4 py-2 text-right font-mono text-muted">{r.timing?.ai.calls ?? r.ai_calls ?? "—"}</td>
                        <td className="px-4 py-2 text-right font-mono text-muted">{r.timing?.ai.calls ? fmtMs(r.timing.ai.avgMs) : "—"}</td>
                        <td className="px-4 py-2 text-muted">{slow ? `${slow.name} (${fmtMs(slow.ms)})` : r.timing ? "—" : "not recorded (older run)"}</td>
                        <td className="px-4 py-2 text-right"><Link className="text-blue-600 hover:text-blue-700" href={`/?s=${r.id}`}>Open</Link></td>
                      </tr>
                    );
                  })}
                  {perf && !perf.runs.length && <tr><td colSpan={9} className="px-4 py-6 text-center text-subtle">No finished runs yet.</td></tr>}
                  {err.perf && <tr><td colSpan={9} className="p-4"><LoadError what="the run timings" error={err.perf} onRetry={load} compact /></td></tr>}
                  {!perf && !err.perf && <tr><td colSpan={9} className="p-4"><Skeleton rows={2} /></td></tr>}
                </tbody>
              </table>
            </div>
            <h3 className="mb-2 text-sm font-semibold text-fg">AI replies in the chat</h3>
            <div className="card overflow-x-auto">
              <table className="w-full min-w-[760px] text-sm">
                <thead className="border-b border-line bg-sunken text-left text-xs uppercase tracking-wide text-muted">
                  <tr><th className="px-4 py-2">Asked</th><th className="px-4 py-2">Site</th><th className="px-4 py-2 text-right">Acknowledged</th><th className="px-4 py-2 text-right">First words</th><th className="px-4 py-2 text-right">Total</th><th className="px-4 py-2 text-right">Images</th><th className="px-4 py-2">Result</th></tr>
                </thead>
                <tbody>
                  {perf?.replies.map((r) => (
                    <tr key={r.id} className="border-b border-line last:border-0 hover:bg-sunken">
                      <td className="px-4 py-2 text-muted">{new Date(r.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2 font-mono text-xs text-fg"><Link className="hover:text-blue-700" href={`/?s=${r.session_id}`}>{host(r.target_url)}</Link></td>
                      <td className="px-4 py-2 text-right font-mono text-fg">{fmtMs(r.timing?.ackMs)}</td>
                      <td className="px-4 py-2 text-right font-mono text-muted">{fmtMs(r.timing?.firstWordsMs)}</td>
                      <td className="px-4 py-2 text-right font-mono text-muted">{fmtMs(r.timing?.totalMs)}</td>
                      <td className="px-4 py-2 text-right font-mono text-muted">{r.timing?.images ?? 0}</td>
                      <td className="px-4 py-2 text-muted">{r.error ? <span className="text-red-700">failed</span> : r.cancelled ? "stopped" : r.model ?? "answered"}</td>
                    </tr>
                  ))}
                  {perf && !perf.replies.length && <tr><td colSpan={7} className="px-4 py-6 text-center text-subtle">No AI chat replies yet. Ask the AI something in a session's chat.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        </div></main>
      </div>
    </PasswordGate>
  );
}
