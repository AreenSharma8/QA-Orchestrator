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
  idle: "bg-slate-100 text-fg", clarifying: "bg-amber-100 text-amber-700", ready: "bg-brand-soft text-blue-700",
  queued: "bg-indigo-50 text-indigo-700", running: "bg-emerald-50 text-emerald-700", defect_detected: "bg-red-50 text-red-700",
  completed: "bg-emerald-50 text-emerald-700", failed: "bg-red-50 text-red-700",
};
export function StateBadge({ state }: { state: SessionState }) {
  return <span className={`badge ${STATE_STYLE[state]}`}>{state.replace("_", " ")}</span>;
}

/** The product mark: a blue gradient tile with a check, our own (no third-party logo). */
export function Mark({ size = 24 }: { size?: number }) {
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-[7px] text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.3)]"
      style={{ width: size, height: size, backgroundImage: "linear-gradient(135deg, #0b63e5, #1f7cf5 55%, #46b0ff)" }}>
      <svg viewBox="0 0 16 16" width={size * 0.58} height={size * 0.58} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-7" /></svg>
    </span>
  );
}
export function Brand() {
  return <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-fg"><Mark />QA Orchestrator</Link>;
}

export function TopBar({ me, active, onWorkspaceChange }: { me?: Me; active?: { url: string; state: SessionState }; onWorkspaceChange?: () => void }) {
  const path = usePathname();
  const nav = [["/", "Workspace"], ["/history", "Run history"], ["/exports", "Exported tickets"], ["/settings", "Settings"]];
  async function switchWs(id: string) { await api(`/workspaces/${id}/switch`, { method: "POST" }); onWorkspaceChange ? onWorkspaceChange() : window.location.reload(); }
  async function logout() { await api("/auth/logout", { method: "POST" }); window.location.replace("/login"); }
  return (
    <header className="relative z-10 grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-4 border-b border-line bg-canvas/90 px-5 backdrop-blur">
      <div className="flex min-w-0 items-center gap-3">
        <Brand />
        {active && (
          <span className="pill min-w-0 py-0.5 text-xs" title={`Active session: ${active.url}`}>
            <span className="truncate font-mono text-fg">{new URL(active.url).host}</span><StateBadge state={active.state} />
          </span>
        )}
      </div>
      <nav className="flex items-center gap-1" aria-label="Main">
        {nav.map(([href, label]) => (
          <Link key={href} href={href} aria-current={path === href ? "page" : undefined}
            className={`rounded-full px-3 py-1.5 text-sm font-medium transition ${path === href ? "bg-sunken text-fg shadow-[inset_0_0_0_1px_var(--color-line)]" : "text-fg-2 hover:text-fg"}`}>{label}</Link>
        ))}
      </nav>
      <div className="flex items-center justify-end gap-3 text-sm">
        {me && me.workspaces.length > 0 && (
          <select aria-label="Workspace" className="rounded-[10px] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg-2" value={me.workspaceId} onChange={(e) => switchWs(e.target.value)}>
            {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} ({w.role})</option>)}
          </select>
        )}
        {me && <span className="flex items-center gap-2 text-fg-2" title={me.user.email}><span className="flex h-7 w-7 items-center justify-center rounded-full bg-brand-soft text-xs font-semibold text-brand-deep">{me.user.name.slice(0, 1).toUpperCase()}</span><span className="hidden xl:inline">{me.user.name}</span></span>}
        <button className="btn-ghost py-1" onClick={logout}>Sign out</button>
      </div>
    </header>
  );
}

/** Blocks the app until a temporary password is replaced. */
export function PasswordGate({ me, children }: { me?: Me; children: React.ReactNode }) {
  const [f, setF] = useState({ current: "", next: "" }); const [err, setErr] = useState("");
  if (!me) return <div className="flex h-screen items-center justify-center text-sm text-subtle">Loading…</div>;
  if (!me.user.mustChangePassword) return <>{children}</>;
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    try { await api("/auth/password", { body: f }); window.location.reload(); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas p-6">
      <div aria-hidden className="bg-grid pointer-events-none fixed inset-0" />
      <form onSubmit={save} className="card relative w-full max-w-sm space-y-4 p-6">
        <h1 className="font-semibold text-fg">Choose a new password</h1>
        <p className="text-sm text-muted">Your account was created with a temporary password.</p>
        <div><label className="label" htmlFor="cur">Temporary password</label><input id="cur" type="password" className="input" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></div>
        <div><label className="label" htmlFor="nx">New password</label><input id="nx" type="password" className="input" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required minLength={10} /></div>
        {err && <p role="alert" className="text-sm text-red-700">{err}</p>}
        <button className="btn-primary w-full">Save password</button>
      </form>
    </main>
  );
}
