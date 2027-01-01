"use client";
import { useEffect, useState } from "react";
import { api, type Page, type SessionRow, type TestSession } from "@/lib/api";
import { StateBadge } from "@/components/shell";
import { Icon, type IconName } from "@/components/icons";

const STEPS: [IconName, string, string][] = [
  ["globe", "Check the site", "One page load to see what the site has: login, sign-up, cart, checkout."],
  ["layers", "Choose what to test", "Pick a scan depth and the testing modules. You see up front what won't run."],
  ["play", "Run and get the report", "Every page, control and journey tested; defects proven with screenshots and steps."],
];
const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

/**
 * The start of every test: the website and the permission to test it, then one page load (nothing runs until Run).
 * Below: how a test goes, and the latest runs to reopen.
 */
export function NewTest({ onSession }: { onSession: (s: TestSession, preAuthorized: boolean) => void }) {
  const [url, setUrl] = useState(""), [ok, setOk] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const [recent, setRecent] = useState<SessionRow[]>();
  useEffect(() => { api<Page<SessionRow>>("/sessions?limit=6").then((r) => setRecent(r.items)).catch(() => setRecent([])); }, []);
  async function start(e: React.FormEvent) {
    e.preventDefault(); if (!ok || !url.trim()) return;
    setBusy(true); setErr("");
    try { onSession(await api<TestSession>("/sessions", { body: { url: url.trim() } }), true); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  }
  const open = (id: string) => api<TestSession>(`/sessions/${id}`).then((s) => onSession(s, false)).catch((x) => setErr((x as Error).message));

  return (
    <div className="mx-auto w-full max-w-[880px] px-4 py-10 sm:px-8 sm:py-16">
      <div className="text-center">
        <span className="pill text-subtle"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />AI QA for sites you are authorized to test</span>
        <h1 className="display mt-4 text-3xl sm:text-[40px]">Test a website before it goes live</h1>
        <p className="mx-auto mt-3 max-w-xl text-[15px] text-muted">Functional, performance, API, security, accessibility, SEO and cross-browser checks in one run, with every defect proven.</p>
      </div>

      <form onSubmit={start} className="card mx-auto mt-8 max-w-[640px] p-2">
        <div className="flex flex-col gap-2 sm:flex-row">
          <label className="relative flex-1">
            <span className="sr-only">Website URL</span>
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle"><Icon name="globe" /></span>
            <input className="input h-11 border-transparent bg-transparent pl-9 font-mono text-[14px] shadow-none focus:border-transparent focus:shadow-none" placeholder="https://staging.example.com" value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" autoFocus required />
          </label>
          <button className="btn-primary h-11 px-5" disabled={busy || !ok || !url.trim()}>{busy ? "Checking…" : <>Check the website<Icon name="arrowRight" /></>}</button>
        </div>
        <label className="flex cursor-pointer items-start gap-2.5 border-t border-line px-3 pb-1.5 pt-2.5 text-[13px] text-fg-2">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#4f46e5]" checked={ok} onChange={(e) => setOk(e.target.checked)} required />
          <span>I own this website or have the owner&apos;s written permission to test it</span>
        </label>
      </form>
      {err && <p role="alert" className="mx-auto mt-3 max-w-[640px] rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}
      <p className="mt-3 text-center text-[12.5px] text-subtle">One page load to see what the site has. Nothing is tested until you press Run.</p>

      <ol className="mt-12 grid gap-3 sm:grid-cols-3">
        {STEPS.map(([icon, t, d], i) => (
          <li key={t} className="rounded-xl border border-line bg-surface p-4">
            <div className="flex items-center gap-2 text-[13px] font-medium text-subtle"><span className="grid h-7 w-7 place-items-center rounded-lg bg-accent-soft text-accent-ink"><Icon name={icon} /></span>Step {i + 1}</div>
            <div className="mt-3 text-[14px] font-semibold text-fg">{t}</div>
            <p className="mt-1 text-[13px] text-muted">{d}</p>
          </li>
        ))}
      </ol>

      <section className="mt-12">
        <div className="mb-3 flex items-baseline justify-between"><h2 className="text-[15px]">Recent runs</h2><a href="/history" className="text-[13px] font-medium text-accent-ink hover:underline">All runs</a></div>
        {!recent ? <div className="space-y-2">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-12" />)}</div>
          : !recent.length ? <p className="rounded-xl border border-dashed border-line-strong bg-surface px-4 py-6 text-center text-[13px] text-subtle">Your runs will appear here.</p>
          : (
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
              {recent.map((r) => (
                <li key={r.id}>
                  <button className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-sunken/60" onClick={() => void open(r.id)}>
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-sunken text-subtle"><Icon name="browser" /></span>
                    <span className="min-w-0 flex-1"><span className="block truncate font-mono text-[13px] text-fg">{new URL(r.target_url).host}</span><span className="block text-[12px] text-subtle">{ago(r.updated_at ?? r.created_at)}</span></span>
                    <StateBadge state={r.state} verdict={r.verdict} />
                    <Icon name="chevronRight" className="h-4 w-4 text-subtle" />
                  </button>
                </li>
              ))}
            </ul>
          )}
      </section>
    </div>
  );
}
