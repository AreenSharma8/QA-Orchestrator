"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";

interface ExportRow { id: string; jira_key: string; jira_url: string; summary: string; priority: string; exported_at: string; error: string | null; session_id: string; target_url: string; exported_by: string | null }

export default function Exports() {
  const { me } = useMe();
  const [rows, setRows] = useState<ExportRow[]>();
  useEffect(() => { if (me) api<ExportRow[]>("/exports").then(setRows).catch(() => setRows([])); }, [me]);
  return (
    <PasswordGate me={me}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto p-6">
          <h1 className="mb-1 text-lg font-semibold text-slate-100">Exported Jira tickets</h1>
          <p className="mb-4 text-sm text-slate-400">Every bug report pushed to Jira from this workspace.</p>
          <div className="card overflow-hidden">
            <table className="w-full text-sm">
              <thead className="border-b border-line bg-ink/60 text-left text-xs uppercase tracking-wide text-slate-400">
                <tr><th className="px-4 py-2">Ticket</th><th className="px-4 py-2">Summary</th><th className="px-4 py-2">Priority</th><th className="px-4 py-2">Target</th><th className="px-4 py-2">By</th><th className="px-4 py-2">When</th><th /></tr>
              </thead>
              <tbody>
                {rows?.map((r) => (
                  <tr key={r.id} className="border-b border-line/60 last:border-0 hover:bg-ink/40">
                    <td className="px-4 py-2 font-mono"><a className="text-blue-400 hover:text-blue-300" href={r.jira_url} target="_blank" rel="noreferrer">{r.jira_key}</a></td>
                    <td className="px-4 py-2 text-slate-200">{r.summary}{r.error && <div className="text-xs text-amber-300">{r.error}</div>}</td>
                    <td className="px-4 py-2 text-slate-400">{r.priority}</td>
                    <td className="px-4 py-2 font-mono text-xs text-slate-400">{r.target_url}</td>
                    <td className="px-4 py-2 text-slate-400">{r.exported_by ?? "—"}</td>
                    <td className="px-4 py-2 text-slate-400">{new Date(r.exported_at).toLocaleString()}</td>
                    <td className="px-4 py-2 text-right"><Link className="text-blue-400 hover:text-blue-300" href={`/?s=${r.session_id}`}>Run</Link></td>
                  </tr>
                ))}
                {rows && !rows.length && <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">Nothing exported yet. Push a draft from the workspace.</td></tr>}
                {!rows && <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">Loading…</td></tr>}
              </tbody>
            </table>
          </div>
        </main>
      </div>
    </PasswordGate>
  );
}
