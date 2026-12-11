"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, ApiError } from "@/lib/api";
import { Brand } from "@/components/shell";
import { BrowserIcon, type BrowserName } from "@/components/browser-icons";

/**
 * Sign-in and sign-up, one component everywhere: the home page (for visitors), /login and /signup. Capsule tabs
 * switch between the two forms; the very first visit to a new installation shows "create the owner account".
 */
export interface AuthStatus { setupNeeded: boolean; sso: { label: string } | null; signedIn: boolean; signup?: boolean }
export type AuthMode = "login" | "signup";

export function useAuthStatus() {
  const [status, setStatus] = useState<AuthStatus>(); const [error, setError] = useState("");
  useEffect(() => {
    const e = new URLSearchParams(window.location.search).get("error");
    if (e) setError(e);
    api<AuthStatus>("/auth/status").then(setStatus).catch((x) => setError(`Cannot reach the orchestrator API: ${(x as Error).message}`));
  }, []);
  return { status, error };
}

export function AuthCard({ initial = "login", status, error: initialError = "", onDone, linkTabs = false }: { initial?: AuthMode; status?: AuthStatus; error?: string; onDone?: () => void; linkTabs?: boolean }) {
  const setup = !!status?.setupNeeded;
  const canSignup = setup || status?.signup !== false;
  const [mode, setMode] = useState<AuthMode>(initial);
  const [f, setF] = useState({ email: "", password: "", name: "", workspace: "" });
  const [busy, setBusy] = useState(false); const [error, setError] = useState(initialError);
  useEffect(() => setError(initialError), [initialError]);
  useEffect(() => { if (setup) setMode("signup"); }, [setup]);
  const signup = mode === "signup";
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  async function submit(ev: React.FormEvent) {
    ev.preventDefault(); setBusy(true); setError("");
    try {
      if (setup) await api("/auth/bootstrap", { body: f });
      else if (signup) await api("/auth/signup", { body: f });
      else await api("/auth/login", { body: { email: f.email, password: f.password } });
      onDone ? onDone() : window.location.replace("/");
    } catch (x) { setError(x instanceof ApiError ? x.message : "Something went wrong. Try again."); } finally { setBusy(false); }
  }

  const tab = (m: AuthMode, label: string) => linkTabs
    ? <Link href={m === "login" ? "/login" : "/signup"} role="tab" aria-selected={mode === m} className="capsule flex-1 justify-center">{label}</Link>
    : <button type="button" role="tab" aria-selected={mode === m} onClick={() => { setMode(m); setError(""); }} className="capsule flex-1 justify-center">{label}</button>;

  return (
    <form onSubmit={submit} className="card w-full max-w-sm space-y-4 bg-white/80 p-6 text-left shadow-[var(--shadow-pop)] backdrop-blur-xl" aria-label={signup ? "Create an account" : "Sign in"}>
      {setup ? (
        <div><h2 className="text-xl">Create the owner account</h2><p className="mt-1 text-sm text-muted">This is a new installation. The first account owns the first workspace.</p></div>
      ) : (
        <>
          {canSignup && <div role="tablist" aria-label="Sign in or sign up" className="flex gap-1 rounded-[12px] bg-sunken p-1 shadow-[inset_0_0_0_1px_var(--color-line)]">{tab("login", "Sign in")}{tab("signup", "Sign up")}</div>}
          <div><h2 className="text-xl">{signup ? "Create your account" : "Welcome back"}</h2><p className="mt-1 text-sm text-muted">{signup ? "You get your own workspace. Invite your team later." : "Sign in to your workspace."}</p></div>
        </>
      )}
      {signup && (<>
        <div><label className="label" htmlFor="name">Your name</label><input id="name" className="input" value={f.name} onChange={set("name")} required autoComplete="name" placeholder="Ada Lovelace" /></div>
        <div><label className="label" htmlFor="ws">Workspace name <span className="text-subtle">(optional)</span></label><input id="ws" className="input" value={f.workspace} onChange={set("workspace")} placeholder="QA team" /></div>
      </>)}
      <div><label className="label" htmlFor="email">Email</label><input id="email" type="email" className="input" value={f.email} onChange={set("email")} required autoComplete="email" placeholder="you@company.com" /></div>
      <div><label className="label" htmlFor="pw">Password</label><input id="pw" type="password" className="input" value={f.password} onChange={set("password")} required minLength={signup ? 10 : 1} autoComplete={signup ? "new-password" : "current-password"} />
        {signup && <p className="mt-1.5 text-xs text-subtle">At least 10 characters with a letter and a digit.</p>}</div>
      {error && <p role="alert" className="rounded-[10px] border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <button className="btn-primary w-full py-2.5 text-[15px]" disabled={busy || !status}>{busy ? "Please wait…" : setup ? "Create owner account" : signup ? "Create account" : "Sign in"}</button>
      {status?.sso && !signup && (<>
        <div className="flex items-center gap-3 text-xs text-subtle"><span className="h-px flex-1 bg-line" />or<span className="h-px flex-1 bg-line" /></div>
        <a href="/api/auth/sso/start" className="btn-ghost w-full py-2.5">Continue with {status.sso.label}</a>
      </>)}
      {!setup && !canSignup && <p className="text-center text-xs text-subtle">No account? Ask a workspace admin to invite you.</p>}
    </form>
  );
}

/** The glass header for visitors: brand, and sign-in / sign-up capsules. */
export function PublicHeader({ mode }: { mode?: AuthMode }) {
  return (
    <header className="glass sticky top-0 z-30">
      <div className="mx-auto flex h-14 max-w-[1180px] items-center justify-between px-4 sm:px-6">
        <Brand />
        <nav aria-label="Account" className="flex items-center gap-1">
          <Link href="/login" aria-current={mode === "login" ? "page" : undefined} className="capsule">Sign in</Link>
          <Link href="/signup" aria-current={mode === "signup" ? "page" : undefined} className="capsule">Sign up</Link>
        </nav>
      </div>
    </header>
  );
}

const ENGINES: BrowserName[] = ["Chromium", "Firefox", "WebKit", "Chrome", "Edge"];
/** The visitor page: glass header, hero, and the sign-in / sign-up card. Home, /login and /signup all use it. */
export function AuthPage({ initial, mode }: { initial: AuthMode; mode?: AuthMode }) {
  const { status, error } = useAuthStatus();
  useEffect(() => { if (status?.signedIn) window.location.replace("/"); }, [status]);
  return (
    <div className="relative min-h-screen overflow-x-hidden bg-canvas">
      <div aria-hidden className="bg-grid pointer-events-none absolute inset-0" />
      <PublicHeader mode={mode} />
      <main className="relative mx-auto grid max-w-[1180px] items-center gap-10 px-5 pb-10 pt-10 sm:px-6 lg:grid-cols-[1.25fr_1fr] lg:gap-14 lg:pt-20">
        <section className="text-center lg:text-left">
          <span className="eyebrow mb-5"><span className="h-1.5 w-1.5 rounded-full bg-brand" />{"// evidence-first QA for sites you are authorized to test"}</span>
          <h1 className="display text-[52px] sm:text-[84px]">Test every flow.<br /><span className="mark-lime">Prove</span> every bug.</h1>
          <p className="mx-auto mt-6 max-w-xl text-[17px] leading-relaxed text-muted lg:mx-0">Point it at a site, approve the plan, watch the run live. Every defect is re-checked in a fresh browser, keeps one permanent ID across runs, and comes with its screenshot, console and network evidence.</p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-2 text-sm text-muted lg:justify-start">
            <span className="font-mono text-[11px] tracking-[0.12em] uppercase">Checked in</span>{ENGINES.map((e) => <span key={e} className="pill gap-2 text-fg"><BrowserIcon name={e} />{e}</span>)}
          </div>
        </section>
        <div className="flex justify-center lg:justify-end"><AuthCard initial={initial} status={status} error={error} linkTabs={!!mode} /></div>
      </main>
      <section aria-label="How it works" className="relative mx-auto max-w-[1180px] px-5 pb-16 sm:px-6">
        <div className="card-dark grid gap-px overflow-hidden sm:grid-cols-4">
          {([["01", "Discover", "Sitemap, links and menus: every page mapped once, in parallel lanes."], ["02", "Test", "Rule-based checks, accessibility, Lighthouse and the site's own journeys."], ["03", "Verify", "Each finding re-run in a fresh browser; only reproduced ones count."], ["04", "Track", "One permanent BUG ID per defect: new, resolved and reopened across runs."]] as const).map(([n, t, d]) => (
            <div key={n} className="bg-night p-5">
              <div className="font-mono text-[11px] tracking-[0.14em] text-lime">{n}</div>
              <div className="mt-2 font-display text-xl font-black uppercase text-[#eef3ea]" style={{ fontStretch: "85%" }}>{t}</div>
              <p className="mt-1.5 text-sm leading-relaxed text-[#b9c6b4]">{d}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
