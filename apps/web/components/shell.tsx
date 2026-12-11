"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { api, ApiError, type Me, type SessionState } from "@/lib/api";
import { errorInfo, LoadError, Skeleton, type LoadErrorInfo } from "@/components/states";

/**
 * Loads the signed-in user. status: loading, ready, signed-out (401) or error (the API failed or could not be
 * reached). With redirect (the default) a signed-out visitor is sent to /login; the home page passes false and shows
 * its sign-in forms instead.
 */
export type MeStatus = "loading" | "ready" | "signed-out" | "error";
export function useMe(opts: { redirect?: boolean } = {}) {
  const redirect = opts.redirect ?? true;
  const [me, setMe] = useState<Me>(); const [status, setStatus] = useState<MeStatus>("loading"); const [error, setError] = useState<LoadErrorInfo>();
  const reload = useCallback(() => {
    setStatus((s) => (s === "ready" ? s : "loading"));
    return api<Me>("/me").then((m) => { setMe(m); setStatus("ready"); setError(undefined); }).catch((e) => {
      if (e instanceof ApiError && e.status === 401) { setStatus("signed-out"); if (redirect) window.location.replace("/login"); }
      else { setError(errorInfo(e)); setStatus("error"); }
    });
  }, [redirect]);
  useEffect(() => { reload(); }, [reload]);
  return { me, status, error, reload };
}

export const STATE_STYLE: Record<SessionState, string> = {
  idle: "bg-slate-100 text-fg", clarifying: "bg-amber-100 text-amber-700", ready: "bg-brand-soft text-blue-700",
  queued: "bg-indigo-50 text-indigo-700", running: "bg-emerald-50 text-emerald-700", defect_detected: "bg-red-50 text-red-700",
  completed: "bg-emerald-50 text-emerald-700", failed: "bg-red-50 text-red-700",
};
export function StateBadge({ state }: { state: SessionState }) {
  return <span className={`badge ${STATE_STYLE[state]}`}>{state.replace("_", " ")}</span>;
}

/** The product mark: three stacked layers (tested, verified, reported) with a check on top. Our own drawing. */
export function Mark({ size = 26 }: { size?: number }) {
  return (
    <svg aria-hidden viewBox="0 0 32 32" width={size} height={size} className="shrink-0">
      <path d="M16 25.5 4 19.2l3.1-1.6L16 22.2l8.9-4.6 3.1 1.6Z" fill="#a9c93a" />
      <path d="M16 21 4 14.7l3.1-1.6L16 17.7l8.9-4.6 3.1 1.6Z" fill="#13231c" />
      <path d="M16 16.4 4 10.1 16 3.8l12 6.3Z" fill="#d3f15d" stroke="#13231c" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="m11.6 10 3 2.2 5.6-4.4" fill="none" stroke="#13231c" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
export function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 text-fg">
      <Mark />
      <span className="font-display text-[17px] font-black uppercase leading-none tracking-tight" style={{ fontStretch: "82%" }}>QA<span className="text-brand-deep">/</span>Orchestrator</span>
    </Link>
  );
}

export const NAV: [string, string][] = [["/", "Workspace"], ["/defects", "Defects"], ["/history", "Run history"], ["/exports", "Exported tickets"], ["/knowledge", "Knowledge"], ["/settings", "Settings"]];
/** The main navigation as capsule tags (white-to-blue gradient on hover; the current page outlined). */
export function CapsuleNav({ className = "" }: { className?: string }) {
  const path = usePathname();
  return (
    <nav aria-label="Main" className={`flex items-center gap-1 ${className}`}>
      {NAV.map(([href, label]) => <Link key={href} href={href} aria-current={path === href ? "page" : undefined} className="capsule">{label}</Link>)}
    </nav>
  );
}

/** Apple-style glass header, sticky at the top. Below the large breakpoint the capsules move to their own scrolling row. */
export function TopBar({ me, active, onWorkspaceChange }: { me?: Me; active?: { url: string; state: SessionState }; onWorkspaceChange?: () => void }) {
  async function switchWs(id: string) { await api(`/workspaces/${id}/switch`, { method: "POST" }); onWorkspaceChange ? onWorkspaceChange() : window.location.reload(); }
  async function logout() { await api("/auth/logout", { method: "POST" }); window.location.replace("/"); }
  return (
    <header className="glass sticky top-0 z-30 shrink-0">
      <div className="flex h-14 items-center gap-3 px-4 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Brand />
          {active && (
            <span className="pill hidden min-w-0 py-0.5 text-xs md:inline-flex" title={`Active session: ${active.url}`}>
              <span className="truncate font-mono text-fg">{new URL(active.url).host}</span><StateBadge state={active.state} />
            </span>
          )}
        </div>
        <CapsuleNav className="hidden lg:flex" />
        <div className="flex flex-1 items-center justify-end gap-2 text-sm sm:gap-3">
          {me && me.workspaces.length > 0 && (
            <select aria-label="Workspace" className="hidden max-w-[11rem] rounded-[10px] border border-line-strong bg-white/70 px-3 py-1.5 text-sm text-fg-2 sm:block" value={me.workspaceId} onChange={(e) => switchWs(e.target.value)}>
              {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} ({w.role})</option>)}
            </select>
          )}
          {me && <span className="flex items-center gap-2 text-fg-2" title={me.user.email}><span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-night font-mono text-xs font-bold text-lime">{me.user.name.slice(0, 1).toUpperCase()}</span><span className="hidden font-semibold xl:inline">{me.user.name}</span></span>}
          <button className="btn-ghost py-1.5" onClick={logout}>Sign out</button>
        </div>
      </div>
      <div className="no-scrollbar -mt-1 overflow-x-auto px-3 pb-2 lg:hidden"><CapsuleNav /></div>
    </header>
  );
}

/** A full-page panel for when the signed-in user cannot be loaded: the status in place of the page, with a retry. */
export function MeFailed({ error, onRetry }: { error?: LoadErrorInfo; onRetry: () => void }) {
  return (
    <main className="relative flex min-h-screen items-center justify-center bg-canvas p-6">
      <div aria-hidden className="bg-grid pointer-events-none fixed inset-0" />
      <div className="relative w-full max-w-md"><LoadError what="your workspace" error={error} onRetry={onRetry} /></div>
    </main>
  );
}

/** Blocks the app until a temporary password is replaced. */
export function PasswordGate({ me, status = "loading", error, onRetry, children }: { me?: Me; status?: MeStatus; error?: LoadErrorInfo; onRetry?: () => void; children: React.ReactNode }) {
  const [f, setF] = useState({ current: "", next: "" }); const [err, setErr] = useState("");
  if (status === "error") return <MeFailed error={error} onRetry={onRetry ?? (() => window.location.reload())} />;
  if (!me) return <div className="flex h-screen flex-col"><div className="glass h-14" /><div className="mx-auto w-full max-w-[1180px] px-6 py-10"><Skeleton rows={4} /></div></div>;
  if (!me.user.mustChangePassword) return <>{children}</>;
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    try { await api("/auth/password", { body: f }); window.location.reload(); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas p-6">
      <div aria-hidden className="bg-grid pointer-events-none fixed inset-0" />
      <form onSubmit={save} className="card relative w-full max-w-sm space-y-4 p-6">
        <h1 className="text-xl">Choose a new password</h1>
        <p className="text-sm text-muted">Your account was created with a temporary password.</p>
        <div><label className="label" htmlFor="cur">Temporary password</label><input id="cur" type="password" className="input" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></div>
        <div><label className="label" htmlFor="nx">New password</label><input id="nx" type="password" className="input" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required minLength={10} /></div>
        {err && <p role="alert" className="text-sm text-red-700">{err}</p>}
        <button className="btn-primary w-full">Save password</button>
      </form>
    </main>
  );
}
