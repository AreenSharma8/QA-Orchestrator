"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { api, ApiError, type Me, type SessionState, type ReleaseVerdict } from "@/lib/api";
import { errorInfo, LoadError, Skeleton, type LoadErrorInfo } from "@/components/states";
import { Icon, type IconName } from "@/components/icons";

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
  idle: "bg-slate-100 text-slate-700", clarifying: "bg-amber-50 text-amber-800", ready: "bg-blue-50 text-blue-700",
  queued: "bg-blue-50 text-blue-700", running: "bg-blue-50 text-blue-700", defect_detected: "bg-slate-100 text-slate-700",
  completed: "bg-emerald-50 text-emerald-700", failed: "bg-red-50 text-red-700",
};
const STATE_LABEL: Record<SessionState, string> = { idle: "Idle", clarifying: "Setting up", ready: "Ready", queued: "Queued", running: "Running", defect_detected: "Finished", completed: "Completed", failed: "Failed" };
/** The launch decision of a finished run, in the words and colours every list and report uses. */
export const VERDICT: Record<ReleaseVerdict, { label: string; badge: string; box: string }> = {
  ready: { label: "Ready to launch", badge: "bg-emerald-50 text-emerald-700", box: "border-emerald-200 bg-emerald-50 text-emerald-800" },
  ready_fix_soon: { label: "OK to launch", badge: "bg-emerald-50 text-emerald-700", box: "border-emerald-200 bg-emerald-50 text-emerald-800" },
  check_first: { label: "Check first", badge: "bg-amber-50 text-amber-800", box: "border-amber-200 bg-amber-50 text-amber-900" },
  not_enough_tested: { label: "Not enough tested", badge: "bg-amber-50 text-amber-800", box: "border-amber-200 bg-amber-50 text-amber-900" },
  not_ready: { label: "Not ready", badge: "bg-red-50 text-red-700", box: "border-red-200 bg-red-50 text-red-800" },
};
export function StateBadge({ state, verdict }: { state: SessionState; verdict?: ReleaseVerdict | null }) {
  const v = verdict && (state === "defect_detected" || state === "completed") ? VERDICT[verdict] : undefined;
  if (v) return <span className={`badge ${v.badge}`}><span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />{v.label}</span>;
  return <span className={`badge ${STATE_STYLE[state]}`}><span className={`h-1.5 w-1.5 rounded-full bg-current ${state === "running" ? "animate-pulse" : ""}`} aria-hidden />{STATE_LABEL[state] ?? state}</span>;
}

/** The product mark: stacked layers with a check (tested, verified, reported). Our own drawing. */
export function Mark({ size = 26 }: { size?: number }) {
  return (
    <svg aria-hidden viewBox="0 0 32 32" width={size} height={size} className="shrink-0">
      <rect width="32" height="32" rx="8" fill="#4f46e5" />
      <path d="M16 23.5 8 19.3l2-1.1 6 3.1 6-3.1 2 1.1Z" fill="#a5b4fc" />
      <path d="M16 19.6 8 15.4l2-1.1 6 3.1 6-3.1 2 1.1Z" fill="#c7d2fe" />
      <path d="M16 15.6 8 11.4 16 7.2l8 4.2Z" fill="#fff" />
      <path d="m13 11.3 2.1 1.5 3.9-3" fill="none" stroke="#4f46e5" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
export function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2.5 text-fg">
      <Mark />
      <span className="text-[15px] font-semibold tracking-tight">QA Orchestrator</span>
    </Link>
  );
}

export const NAV: [string, string, IconName][] = [["/", "New test", "plus"], ["/defects", "Defects", "bug"], ["/history", "Run history", "history"], ["/exports", "Exported tickets", "ticket"], ["/knowledge", "Knowledge", "book"], ["/settings", "Settings", "settings"]];
function SideNav({ onNavigate }: { onNavigate?: () => void }) {
  const path = usePathname();
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {NAV.map(([href, label, icon]) => (
        <Link key={href} href={href} onClick={onNavigate} aria-current={path === href ? "page" : undefined} className="nav-item">
          <Icon name={icon} className="h-[18px] w-[18px]" />{label}
        </Link>
      ))}
    </nav>
  );
}

function Account({ me, onWorkspaceChange }: { me?: Me; onWorkspaceChange?: () => void }) {
  async function switchWs(id: string) { await api(`/workspaces/${id}/switch`, { method: "POST" }); onWorkspaceChange ? onWorkspaceChange() : window.location.reload(); }
  async function logout() { await api("/auth/logout", { method: "POST" }); window.location.replace("/"); }
  if (!me) return null;
  return (
    <div className="space-y-2">
      {me.workspaces.length > 0 && (
        <label className="block">
          <span className="mb-1 block px-1 text-[11.5px] font-medium text-subtle">Workspace</span>
          <select aria-label="Workspace" className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-fg-2" value={me.workspaceId} onChange={(e) => switchWs(e.target.value)}>
            {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} ({w.role})</option>)}
          </select>
        </label>
      )}
      <div className="flex items-center gap-2.5 rounded-lg px-1 py-1">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[13px] font-semibold text-accent-ink" aria-hidden>{me.user.name.slice(0, 1).toUpperCase()}</span>
        <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium text-fg">{me.user.name}</span><span className="block truncate text-[11.5px] text-subtle">{me.user.email}</span></span>
        <button className="btn-quiet h-8 w-8 p-0" onClick={logout} aria-label="Sign out" title="Sign out"><Icon name="logout" /></button>
      </div>
    </div>
  );
}

/**
 * The signed-in layout: a sidebar (product, sections, workspace and account) beside the page. Below the large
 * breakpoint the sidebar is a drawer opened from a slim top bar. `fill` gives the page the full height without
 * scrolling (the workspace manages its own panes); other pages scroll.
 */
export function AppShell({ me, children, fill = false, onWorkspaceChange }: { me?: Me; children: React.ReactNode; fill?: boolean; onWorkspaceChange?: () => void }) {
  const [open, setOpen] = useState(false);
  const side = (
    <div className="flex h-full flex-col gap-6 px-3 py-4">
      <div className="px-1.5"><Brand /></div>
      <SideNav onNavigate={() => setOpen(false)} />
      <div className="mt-auto border-t border-line pt-3"><Account me={me} onWorkspaceChange={onWorkspaceChange} /></div>
    </div>
  );
  return (
    <div className="flex h-dvh overflow-hidden bg-canvas">
      <aside className="hidden w-60 shrink-0 border-r border-line bg-surface lg:block">{side}</aside>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <button className="absolute inset-0 bg-slate-900/30" aria-label="Close the menu" onClick={() => setOpen(false)} />
          <aside className="animate-fade-in relative h-full w-64 border-r border-line bg-surface shadow-[var(--shadow-pop)]">{side}</aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-3 lg:hidden">
          <button className="btn-quiet h-8 w-8 p-0" onClick={() => setOpen(true)} aria-label="Open the menu"><Icon name="menu" /></button>
          <Brand />
        </header>
        {/* clip, not hidden: a hidden box can still be scrolled by the browser when a control inside takes focus, which blanks the page. */}
        <main className={`min-h-0 flex-1 ${fill ? "flex flex-col overflow-clip" : "overflow-y-auto"}`}>{children}</main>
      </div>
    </div>
  );
}

/** A page's heading row: title, one line of description, and its actions on the right. */
export function PageHeader({ title, desc, actions }: { title: string; desc?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0"><h1 className="display text-2xl">{title}</h1>{desc && <p className="mt-1 max-w-2xl text-[13.5px] text-muted">{desc}</p>}</div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Kept for older imports: the sidebar now holds the navigation, so this renders nothing. */
export function TopBar(_: { me?: Me; active?: { url: string; state: SessionState }; onWorkspaceChange?: () => void }) { return null; }

/** A full-page panel for when the signed-in user cannot be loaded: the status in place of the page, with a retry. */
export function MeFailed({ error, onRetry }: { error?: LoadErrorInfo; onRetry: () => void }) {
  return (
    <main className="relative flex min-h-screen items-center justify-center bg-canvas p-6">
      <div className="relative w-full max-w-md"><LoadError what="your workspace" error={error} onRetry={onRetry} /></div>
    </main>
  );
}

/** Blocks the app until a temporary password is replaced. */
export function PasswordGate({ me, status = "loading", error, onRetry, children }: { me?: Me; status?: MeStatus; error?: LoadErrorInfo; onRetry?: () => void; children: React.ReactNode }) {
  const [f, setF] = useState({ current: "", next: "" }); const [err, setErr] = useState("");
  if (status === "error") return <MeFailed error={error} onRetry={onRetry ?? (() => window.location.reload())} />;
  if (!me) return <div className="flex h-screen"><div className="hidden w-60 border-r border-line bg-surface lg:block" /><div className="mx-auto w-full max-w-[1100px] px-6 py-10"><Skeleton rows={4} /></div></div>;
  if (!me.user.mustChangePassword) return <>{children}</>;
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    try { await api("/auth/password", { body: f }); window.location.reload(); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas p-6">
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
