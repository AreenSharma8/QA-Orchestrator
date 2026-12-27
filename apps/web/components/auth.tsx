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
export interface AuthStatus { setupNeeded: boolean; sso: { label: string } | null; signedIn: boolean; signup?: boolean; reset?: boolean }
export type AuthMode = "login" | "signup";

export function useAuthStatus() {
  const [status, setStatus] = useState<AuthStatus>(); const [error, setError] = useState("");
  useEffect(() => {
    const e = new URLSearchParams(window.location.search).get("error");
    if (e) setError(e);
    api<AuthStatus>("/auth/status").then(setStatus).catch((x) => setError(x instanceof ApiError && x.code === "db_unavailable" ? `${x.message.charAt(0).toUpperCase()}${x.message.slice(1)}.` : `Cannot reach the orchestrator API: ${(x as Error).message}`));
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
  const [forgot, setForgot] = useState<"" | "ask" | "sent">("");
  async function askReset(ev: React.FormEvent) {
    ev.preventDefault(); setBusy(true); setError("");
    try { await api("/auth/forgot", { body: { email: f.email } }); setForgot("sent"); } catch (x) { setError(x instanceof ApiError ? x.message : "Something went wrong. Try again."); } finally { setBusy(false); }
  }
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const [filling, setFilling] = useState(false);

  /** Fill the sign-up / owner form with realistic details from Faker (lazy-loaded so it stays out of the first bundle). */
  async function fillTestData() {
    setFilling(true);
    try {
      const { faker } = await import("@faker-js/faker");
      const first = faker.person.firstName(), last = faker.person.lastName();
      // A strong password that meets the sign-up rule (10+ chars, a letter and a digit) on any run.
      const password = `${faker.string.alpha({ length: 1, casing: "upper" })}${faker.internet.password({ length: 9, memorable: false })}${faker.number.int({ min: 10, max: 99 })}!`;
      setF({
        name: `${first} ${last}`,
        workspace: `${faker.company.name()} QA`,
        email: faker.internet.email({ firstName: first, lastName: last, provider: "qa-test.example.com" }).toLowerCase(),
        password,
      });
      setError("");
    } catch { setError("Could not load the test-data generator."); } finally { setFilling(false); }
  }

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

  if (forgot) return (
    <form onSubmit={askReset} className="w-full max-w-sm space-y-4 text-left" aria-label="Reset your password">
      <h2 className="text-2xl">Reset your password</h2>
      {forgot === "sent" ? <p role="status" className="text-sm text-fg-2">If {f.email} has an account with a password, a link is on its way. It works once, for an hour. Check your spam folder too.</p>
        : !status?.reset ? <p className="text-sm text-muted">This server cannot send e-mail yet. Ask the person who runs it for a reset link (<code className="font-mono text-xs">npm run reset:link</code>).</p>
        : (<>
          <p className="text-sm text-muted">Enter your email and we send you a link to choose a new password.</p>
          <div><label className="label" htmlFor="email">Email</label><input id="email" type="email" className="input" value={f.email} onChange={set("email")} required autoComplete="email" placeholder="you@company.com" /></div>
          {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <button className="btn-primary w-full py-2.5 text-[15px]" disabled={busy}>{busy ? "Please wait…" : "Send the link"}</button>
        </>)}
      <button type="button" className="btn-quiet text-[13px]" onClick={() => { setForgot(""); setError(""); }}>Back to sign in</button>
    </form>
  );

  return (
    <form onSubmit={submit} className="w-full max-w-sm space-y-4 text-left" aria-label={signup ? "Create an account" : "Sign in"}>
      {setup ? (
        <div><h2 className="text-xl">Create the owner account</h2><p className="mt-1 text-sm text-muted">This is a new installation. The first account owns the first workspace.</p></div>
      ) : (
        <>
          {canSignup && <div role="tablist" aria-label="Sign in or sign up" className="segmented flex w-full">{tab("login", "Sign in")}{tab("signup", "Sign up")}</div>}
          <div><h2 className="text-2xl">{signup ? "Create your account" : "Welcome back"}</h2><p className="mt-1 text-sm text-muted">{signup ? "You get your own workspace. Invite your team later." : "Sign in to your workspace."}</p></div>
        </>
      )}
      {signup && (<>
        <div className="flex items-center justify-between">
          <span className="text-xs text-subtle">Just trying it out?</span>
          <button type="button" onClick={fillTestData} disabled={filling} className="btn-ghost px-2.5 py-1 text-xs">{filling ? "Filling…" : "Fill with test data"}</button>
        </div>
        <div><label className="label" htmlFor="name">Your name</label><input id="name" className="input" value={f.name} onChange={set("name")} required autoComplete="name" placeholder="Ada Lovelace" /></div>
        <div><label className="label" htmlFor="ws">Workspace name <span className="text-subtle">(optional)</span></label><input id="ws" className="input" value={f.workspace} onChange={set("workspace")} placeholder="QA team" /></div>
      </>)}
      <div><label className="label" htmlFor="email">Email</label><input id="email" type="email" className="input" value={f.email} onChange={set("email")} required autoComplete="email" placeholder="you@company.com" /></div>
      <div><label className="label" htmlFor="pw">Password</label><input id="pw" type="password" className="input" value={f.password} onChange={set("password")} required minLength={signup ? 10 : 1} autoComplete={signup ? "new-password" : "current-password"} />
        {signup && <p className="mt-1.5 text-xs text-subtle">At least 10 characters with a letter and a digit.</p>}</div>
      {!signup && !setup && <button type="button" className="btn-quiet text-[13px]" onClick={() => { setForgot("ask"); setError(""); }}>Forgot your password?</button>}
      {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <button className="btn-primary w-full py-2.5 text-[15px]" disabled={busy || !status}>{busy ? "Please wait…" : setup ? "Create owner account" : signup ? "Create account" : "Sign in"}</button>
      {status?.sso && !signup && (<>
        <div className="flex items-center gap-3 text-xs text-subtle"><span className="h-px flex-1 bg-line" />or<span className="h-px flex-1 bg-line" /></div>
        <a href="/api/auth/sso/start" className="btn-ghost w-full py-2.5">Continue with {status.sso.label}</a>
      </>)}
      {!setup && !canSignup && <p className="text-center text-xs text-subtle">No account? Ask a workspace admin to invite you.</p>}
    </form>
  );
}

/** The header for visitors: brand, and sign-in / sign-up links. */
export function PublicHeader({ mode }: { mode?: AuthMode }) {
  return (
    <header className="border-b border-line bg-surface">
      <div className="mx-auto flex h-14 max-w-[1120px] items-center justify-between px-4 sm:px-8">
        <Brand />
        <nav aria-label="Account" className="segmented">
          <Link href="/login" aria-current={mode === "login" ? "page" : undefined} className="capsule">Sign in</Link>
          <Link href="/signup" aria-current={mode === "signup" ? "page" : undefined} className="capsule">Sign up</Link>
        </nav>
      </div>
    </header>
  );
}

const ENGINES: BrowserName[] = ["Chromium", "Firefox", "WebKit", "Chrome", "Edge"];
const HOW: [string, string][] = [
  ["Discover", "Sitemap, links and menus: every page mapped once."],
  ["Test", "Functional, performance, API, security, accessibility and SEO checks."],
  ["Verify", "Each finding re-run in a fresh browser before it counts."],
  ["Report", "One permanent ID per defect, with screenshots and steps."],
];
/**
 * The visitor page (home, /login and /signup): the product on the left, the sign-in / sign-up form on the right.
 * On small screens the form comes first.
 */
export function AuthPage({ initial, mode }: { initial: AuthMode; mode?: AuthMode }) {
  const { status, error } = useAuthStatus();
  useEffect(() => { if (status?.signedIn) window.location.replace("/"); }, [status]);
  return (
    <div className="grid min-h-dvh bg-surface lg:grid-cols-[1.1fr_1fr]">
      <section className="order-2 flex flex-col justify-between gap-10 border-t border-line bg-canvas px-6 py-10 sm:px-12 lg:order-1 lg:border-r lg:border-t-0 lg:py-12">
        <Brand />
        <div className="max-w-lg">
          <span className="pill text-subtle"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />For sites you are authorized to test</span>
          <h1 className="display mt-5 text-3xl sm:text-[44px]">Test every flow.<br /><span className="text-accent">Prove every bug.</span></h1>
          <p className="mt-4 text-[15px] leading-relaxed text-muted">Point it at a site, choose what to test and watch the run live. Every defect is re-checked in a fresh browser, keeps one permanent ID across runs, and comes with its screenshot, console and network evidence.</p>
          <ol className="mt-8 grid gap-3 sm:grid-cols-2">
            {HOW.map(([t, d], i) => (
              <li key={t} className="rounded-xl border border-line bg-surface p-4">
                <div className="font-mono text-[11.5px] text-accent">0{i + 1}</div>
                <div className="mt-1 text-[14px] font-semibold text-fg">{t}</div>
                <p className="mt-0.5 text-[13px] text-muted">{d}</p>
              </li>
            ))}
          </ol>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-subtle">
          <span>Checked in</span>{ENGINES.map((e) => <span key={e} className="pill gap-1.5 text-fg-2"><BrowserIcon name={e} size={14} />{e}</span>)}
        </div>
      </section>
      <main className="order-1 flex items-center justify-center px-6 py-12 lg:order-2">
        <div className="w-full max-w-sm"><div className="mb-8 lg:hidden"><Brand /></div><AuthCard initial={initial} status={status} error={error} linkTabs={!!mode} /></div>
      </main>
    </div>
  );
}
