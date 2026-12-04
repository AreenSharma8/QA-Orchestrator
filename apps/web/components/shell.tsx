"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { api, ApiError, type Me, type SessionState } from "@/lib/api";

/** Loads the signed-in user; sends people to /login or the password-change screen when needed. */
export function useMe() {
  const [me, setMe] = useState<Me>();
  const reload = useCallback(() => api<Me>("/me").then(setMe).catch((e) => { if (e instanceof ApiError && e.status === 401) window.location.replace("/login"); }), []);
  useEffect(() => { reload(); }, [reload]);
  return { me, reload };
}

export const STATE_STYLE: Record<SessionState, string> = {
  idle: "bg-slate-700 text-slate-200", clarifying: "bg-amber-500/15 text-amber-300", ready: "bg-brand/20 text-blue-300",
  queued: "bg-indigo-500/20 text-indigo-300", running: "bg-emerald-500/15 text-emerald-300", defect_detected: "bg-crimson/20 text-red-300",
  completed: "bg-emerald-600/20 text-emerald-300", failed: "bg-crimson/20 text-red-300",
};
export function StateBadge({ state }: { state: SessionState }) {
  return <span className={`badge ${STATE_STYLE[state]}`}>{state.replace("_", " ")}</span>;
}

export function TopBar({ me, active, onWorkspaceChange }: { me?: Me; active?: { url: string; state: SessionState }; onWorkspaceChange?: () => void }) {
  const path = usePathname();
  const nav = [["/", "Workspace"], ["/history", "Run history"], ["/exports", "Exported tickets"], ["/settings", "Settings & vault"]];
  async function switchWs(id: string) { await api(`/workspaces/${id}/switch`, { method: "POST" }); onWorkspaceChange ? onWorkspaceChange() : window.location.reload(); }
  async function logout() { await api("/auth/logout", { method: "POST" }); window.location.replace("/login"); }
  return (
    <header className="flex h-12 shrink-0 items-center gap-4 border-b border-line bg-slate-950 px-4">
      <Link href="/" className="flex items-center gap-2 font-semibold text-slate-100">
        <span className="flex h-6 w-6 items-center justify-center rounded-sm bg-brand font-mono text-[10px] font-bold text-white">QA</span>AI QA Orchestrator
      </Link>
      <nav className="flex gap-1">
        {nav.map(([href, label]) => <Link key={href} href={href} className={`rounded-sm px-2.5 py-1 text-sm ${path === href ? "bg-panel text-slate-100" : "text-slate-400 hover:text-slate-200"}`}>{label}</Link>)}
      </nav>
      {active && (
        <div className="ml-2 flex min-w-0 items-center gap-2 text-sm text-slate-400">
          <span className="text-slate-600">|</span>Active session:<span className="truncate font-mono text-slate-200">{new URL(active.url).host}</span><StateBadge state={active.state} />
        </div>
      )}
      <div className="ml-auto flex items-center gap-3 text-sm">
        {me && me.workspaces.length > 0 && (
          <select aria-label="Workspace" className="rounded-sm border border-line bg-ink px-2 py-1 text-sm" value={me.workspaceId} onChange={(e) => switchWs(e.target.value)}>
            {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} ({w.role})</option>)}
          </select>
        )}
        {me && <span className="text-slate-400" title={me.user.email}>{me.user.name}</span>}
        <button className="text-slate-400 hover:text-slate-200" onClick={logout}>Sign out</button>
      </div>
    </header>
  );
}

/** Blocks the app until a temporary password is replaced. */
export function PasswordGate({ me, children }: { me?: Me; children: React.ReactNode }) {
  const [f, setF] = useState({ current: "", next: "" }); const [err, setErr] = useState("");
  if (!me) return <div className="flex h-screen items-center justify-center text-sm text-slate-500">Loading…</div>;
  if (!me.user.mustChangePassword) return <>{children}</>;
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    try { await api("/auth/password", { body: f }); window.location.reload(); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 p-6">
      <form onSubmit={save} className="card w-full max-w-sm space-y-3 p-5">
        <h1 className="font-semibold text-slate-100">Choose a new password</h1>
        <p className="text-sm text-slate-400">Your account was created with a temporary password.</p>
        <div><label className="label" htmlFor="cur">Temporary password</label><input id="cur" type="password" className="input" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></div>
        <div><label className="label" htmlFor="nx">New password</label><input id="nx" type="password" className="input" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required minLength={10} /></div>
        {err && <p role="alert" className="text-sm text-red-300">{err}</p>}
        <button className="btn-primary w-full">Save password</button>
      </form>
    </main>
  );
}
