"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { PublicHeader } from "@/components/auth";

/** Choose a new password, from the link in the reset e-mail (/reset#token=…). */
export default function ResetPage() {
  const [token, setToken] = useState<string>();
  const [pw, setPw] = useState(""), [again, setAgain] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [done, setDone] = useState(false);
  useEffect(() => {
    const t = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (t) window.history.replaceState(null, "", "/reset"); // the token does not stay in the address bar or the history
    setToken((had) => t || had || ""); // React may run this twice: the second time the address is already clean
  }, []);
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setError("");
    if (pw !== again) { setError("The two passwords are different."); return; }
    setBusy(true);
    try { await api("/auth/reset", { body: { token, next: pw } }); setDone(true); } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="min-h-dvh bg-canvas">
      <PublicHeader />
      <main className="mx-auto w-full max-w-sm space-y-4 px-6 py-16">
        <h1 className="text-2xl">Choose a new password</h1>
        {done ? (
          <><p role="status" className="text-sm text-fg-2">Your password is changed. You were signed out on every device.</p><Link href="/login" className="btn-primary w-full py-2.5">Sign in</Link></>
        ) : token === "" ? (
          <><p className="text-sm text-muted">Open this page from the link in your reset e-mail. If the link no longer works, ask for a new one on the sign-in page.</p><Link href="/login" className="btn-ghost w-full py-2.5">Go to sign in</Link></>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <div><label className="label" htmlFor="pw">New password</label><input id="pw" type="password" className="input" value={pw} onChange={(e) => setPw(e.target.value)} required minLength={10} autoComplete="new-password" />
              <p className="mt-1.5 text-xs text-subtle">At least 10 characters with a letter and a digit.</p></div>
            <div><label className="label" htmlFor="again">New password again</label><input id="again" type="password" className="input" value={again} onChange={(e) => setAgain(e.target.value)} required autoComplete="new-password" /></div>
            {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
            <button className="btn-primary w-full py-2.5" disabled={busy || !token}>{busy ? "Please wait…" : "Change password"}</button>
          </form>
        )}
      </main>
    </div>
  );
}
