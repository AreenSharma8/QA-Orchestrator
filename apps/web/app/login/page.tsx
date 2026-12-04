"use client";
import { useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";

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
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 p-6">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-brand font-mono text-sm font-bold text-white">QA</div>
          <h1 className="text-lg font-semibold text-slate-100">AI QA Orchestrator</h1>
          <p className="mt-1 text-sm text-slate-400">{setup ? "Create the owner account and first workspace" : "Sign in to your workspace"}</p>
        </div>
        <form onSubmit={submit} className="card space-y-3 p-5">
          {setup && (<>
            <div><label className="label" htmlFor="name">Your name</label><input id="name" className="input" value={f.name} onChange={set("name")} required autoComplete="name" /></div>
            <div><label className="label" htmlFor="ws">Workspace name</label><input id="ws" className="input" value={f.workspace} onChange={set("workspace")} placeholder="QA team" /></div>
          </>)}
          <div><label className="label" htmlFor="email">Email</label><input id="email" type="email" className="input" value={f.email} onChange={set("email")} required autoComplete="email" /></div>
          <div><label className="label" htmlFor="pw">Password</label><input id="pw" type="password" className="input" value={f.password} onChange={set("password")} required minLength={setup ? 10 : 1} autoComplete={setup ? "new-password" : "current-password"} />
            {setup && <p className="mt-1 text-xs text-slate-500">At least 10 characters with a letter and a digit.</p>}</div>
          {error && <p role="alert" className="rounded-sm border border-crimson/40 bg-crimson/10 px-3 py-2 text-sm text-red-300">{error}</p>}
          <button className="btn-primary w-full" disabled={busy || !status}>{busy ? "Please wait…" : setup ? "Create account" : "Sign in"}</button>
          {status?.sso && !setup && (<>
            <div className="flex items-center gap-2 text-xs text-slate-500"><span className="h-px flex-1 bg-line" />or<span className="h-px flex-1 bg-line" /></div>
            <a href="/api/auth/sso/start" className="btn-ghost w-full">Continue with {status.sso.label}</a>
          </>)}
        </form>
        {!setup && <p className="mt-4 text-center text-xs text-slate-500">No account? Ask a workspace admin to invite you.</p>}
      </div>
    </main>
  );
}
