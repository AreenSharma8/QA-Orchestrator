"use client";
import { useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { Brand } from "@/components/shell";

interface Status { setupNeeded: boolean; sso: { label: string } | null; signedIn: boolean }

export default function LoginPage() {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ email: "", password: "", name: "", workspace: "" });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  useEffect(() => {
    const e = new URLSearchParams(window.location.search).get("error");
    if (e) setError(e);
    api<Status>("/auth/status").then((s) => (s.signedIn ? window.location.replace("/") : setStatus(s))).catch((x) => setError(`Cannot reach the orchestrator API: ${(x as Error).message}`));
  }, []);

  async function submit(ev: React.FormEvent) {
    ev.preventDefault(); setBusy(true); setError("");
    try {
      if (status?.setupNeeded) await api("/auth/bootstrap", { body: f });
      else await api("/auth/login", { body: { email: f.email, password: f.password } });
      window.location.replace("/");
    } catch (x) { setError(x instanceof ApiError ? x.message : "Sign-in failed"); } finally { setBusy(false); }
  }

  const setup = status?.setupNeeded;
  const engines = ["Chromium", "Firefox", "WebKit", "Chrome", "Edge"];
  return (
    <main className="relative min-h-screen overflow-hidden bg-canvas">
      <div aria-hidden className="bg-grid pointer-events-none absolute inset-0" />
      <div className="rails flex min-h-screen flex-col">
        <header className="flex h-16 items-center justify-between border-b border-line px-6">
          <Brand />
          <span className="text-sm text-muted">{setup ? "First-time setup" : "Sign in"}</span>
        </header>

        <section className="relative flex flex-1 flex-col items-center px-6 pb-16 pt-14 text-center">
          <span className="pill mb-7"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />Evidence-first QA for sites you are authorized to test</span>
          <h1 className="display max-w-3xl text-[44px] sm:text-6xl">Every user flow, tested<br className="hidden sm:block" /> with proof attached.</h1>
          <p className="mt-5 max-w-xl text-[17px] leading-relaxed text-muted">Describe the site, approve the plan, watch the run live. Every defect comes with its screenshot, console and network evidence.</p>

          <form onSubmit={submit} className="card mt-10 w-full max-w-sm space-y-4 p-6 text-left shadow-[var(--shadow-pop)]">
            <div>
              <h2 className="text-lg font-medium">{setup ? "Create the owner account" : "Sign in to your workspace"}</h2>
              {setup && <p className="mt-1 text-sm text-muted">This also creates the first workspace.</p>}
            </div>
            {setup && (<>
              <div><label className="label" htmlFor="name">Your name</label><input id="name" className="input" value={f.name} onChange={set("name")} required autoComplete="name" /></div>
              <div><label className="label" htmlFor="ws">Workspace name</label><input id="ws" className="input" value={f.workspace} onChange={set("workspace")} placeholder="QA team" /></div>
            </>)}
            <div><label className="label" htmlFor="email">Email</label><input id="email" type="email" className="input" value={f.email} onChange={set("email")} required autoComplete="email" placeholder="you@company.com" /></div>
            <div><label className="label" htmlFor="pw">Password</label><input id="pw" type="password" className="input" value={f.password} onChange={set("password")} required minLength={setup ? 10 : 1} autoComplete={setup ? "new-password" : "current-password"} />
              {setup && <p className="mt-1.5 text-xs text-subtle">At least 10 characters with a letter and a digit.</p>}</div>
            {error && <p role="alert" className="rounded-[10px] border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
            <button className="btn-primary w-full py-2.5 text-[15px]" disabled={busy || !status}>{busy ? "Please wait…" : setup ? "Create account" : "Sign in"}</button>
            {status?.sso && !setup && (<>
              <div className="flex items-center gap-3 text-xs text-subtle"><span className="h-px flex-1 bg-line" />or<span className="h-px flex-1 bg-line" /></div>
              <a href="/api/auth/sso/start" className="btn-ghost w-full py-2.5">Continue with {status.sso.label}</a>
            </>)}
            {!setup && <p className="text-center text-xs text-subtle">No account? Ask a workspace admin to invite you.</p>}
          </form>
        </section>

        <footer className="flex flex-wrap items-center justify-center gap-2 border-t border-line px-6 py-5 text-sm text-muted">
          <span className="pill"><span className="flex h-4 w-4 items-center justify-center rounded-full bg-brand-deep text-[9px] text-white">✓</span><span className="text-fg">Every page and flow</span></span>
          <span>checked in</span>
          {engines.map((e) => <span key={e} className="pill text-fg">{e}</span>)}
        </footer>
      </div>
    </main>
  );
}
