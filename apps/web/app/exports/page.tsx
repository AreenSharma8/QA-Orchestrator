"use client";
import { useEffect } from "react";
import Link from "next/link";
import { usePages } from "@/lib/use-pages";
import { PasswordGate, useMe, AppShell } from "@/components/shell";
import { LoadError, LoadMore, Skeleton } from "@/components/states";

interface ExportRow { id: string; jira_key: string; jira_url: string; summary: string; priority: string; exported_at: string; error: string | null; session_id: string; target_url: string; exported_by: string | null }

export default function Exports() {
  const { me, status, error, reload } = useMe();
  const { rows, load: loadPages, error: err, ...older } = usePages<ExportRow>("/exports"); const load = () => void loadPages();
  useEffect(() => { if (me) load(); }, [me]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <AppShell me={me}>
        <div><div className="mx-auto max-w-[1120px] px-4 py-6 sm:px-8 sm:py-8">
          <h1 className="display text-2xl">Exported Jira tickets</h1>
          <p className="mb-6 mt-1 max-w-2xl text-[13.5px] text-muted">Every bug report pushed to Jira from this workspace.</p>
          <div className="card overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead className="border-b border-line bg-sunken text-left text-xs text-muted">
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
          <LoadMore shown={rows?.length ?? 0} hasMore={older.hasMore} busy={older.busy} error={older.moreError} onMore={() => void older.more()} />
        </div></div>
      </AppShell>
    </PasswordGate>
  );
}
