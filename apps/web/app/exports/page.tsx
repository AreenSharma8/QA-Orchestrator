"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";
import { errorInfo, LoadError, Skeleton, type LoadErrorInfo } from "@/components/states";

interface ExportRow { id: string; jira_key: string; jira_url: string; summary: string; priority: string; exported_at: string; error: string | null; session_id: string; target_url: string; exported_by: string | null }

export default function Exports() {
  const { me, status, error, reload } = useMe();
  const [rows, setRows] = useState<ExportRow[]>(); const [err, setErr] = useState<LoadErrorInfo>();
  const load = () => { setErr(undefined); setRows(undefined); api<ExportRow[]>("/exports").then(setRows).catch((e) => setErr(errorInfo(e))); };
  useEffect(() => { if (me) load(); }, [me]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[1180px] px-4 py-8 sm:px-6 sm:py-10">
          <h1 className="display mb-2 text-3xl sm:text-4xl">Exported Jira tickets</h1>
          <p className="mb-4 text-sm text-muted">Every bug report pushed to Jira from this workspace.</p>
          <div className="card overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead className="border-b border-line bg-sunken text-left text-xs uppercase tracking-wide text-muted">
                <tr><th className="px-4 py-2">Ticket</th><th className="px-4 py-2">Summary</th><th className="px-4 py-2">Priority</th><th className="px-4 py-2">Target</th><th className="px-4 py-2">By</th><th className="px-4 py-2">When</th><th /></tr>
              </thead>
              <tbody>
                {rows?.map((r) => (
                  <tr key={r.id} className="border-b border-line last:border-0 hover:bg-sunken">
                    <td className="px-4 py-2 font-mono"><a className="text-blue-600 hover:text-blue-700" href={r.jira_url} target="_blank" rel="noreferrer">{r.jira_key}</a></td>
                    <td className="px-4 py-2 text-fg">{r.summary}{r.error && <div className="text-xs text-amber-700">{r.error}</div>}</td>
                    <td className="px-4 py-2 text-muted">{r.priority}</td>
                    <td className="px-4 py-2 font-mono text-xs text-muted">{r.target_url}</td>
                    <td className="px-4 py-2 text-muted">{r.exported_by ?? "—"}</td>
                    <td className="px-4 py-2 text-muted">{new Date(r.exported_at).toLocaleString()}</td>
                    <td className="px-4 py-2 text-right"><Link className="text-blue-600 hover:text-blue-700" href={`/?s=${r.session_id}`}>Run</Link></td>
                  </tr>
                ))}
                {rows && !rows.length && <tr><td colSpan={7} className="px-4 py-8 text-center text-subtle">Nothing exported yet. Push a draft from the workspace.</td></tr>}
                {err && <tr><td colSpan={7} className="p-4"><LoadError what="the exported tickets" error={err} onRetry={load} compact /></td></tr>}
                {!rows && !err && <tr><td colSpan={7} className="p-4"><Skeleton rows={3} /></td></tr>}
              </tbody>
            </table>
          </div>
        </div></main>
      </div>
    </PasswordGate>
  );
}
