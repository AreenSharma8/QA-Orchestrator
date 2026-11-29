"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, type SessionRow } from "@/lib/api";
import { PasswordGate, StateBadge, TopBar, useMe } from "@/components/shell";

export default function History() {
  const { me } = useMe();
  const [rows, setRows] = useState<SessionRow[]>();
  useEffect(() => { if (me) api<SessionRow[]>("/sessions").then(setRows).catch(() => setRows([])); }, [me]);
  return (
    <PasswordGate me={me}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto p-6">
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
        </main>
      </div>
    </PasswordGate>
  );
}
