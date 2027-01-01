"use client";
import type { TestSession } from "@/lib/api";
import { Icon } from "@/components/icons";

/**
 * Beside the setup: what the one page load found (measured, not assumed), and what the choices mean for the run.
 * Features found are ticked; ones not found are listed as such, never hidden.
 */
export function SiteCheck({ session }: { session: TestSession }) {
  const p = session.intake.probe;
  const feats: [string, boolean][] = [["Login form", p.hasLogin], ["Sign-up", p.hasSignup], ["Cart", p.hasCart], ["Checkout", p.hasCheckout]];
  return (
    <aside className="min-h-0 space-y-4 overflow-y-auto bg-canvas p-4">
      <section className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-[13px] font-semibold text-fg">Site check</h2>
        <p className="mt-0.5 text-[12px] text-subtle">One page load, before anything is tested. {p.hasLogin || p.hasSignup ? "This site has a login: choose Sign in and add a test account to test the pages behind it." : "No login was found, so the test can run without signing in. The browser looks again when the run starts."}</p>
        {p.error ? <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">Could not load the site: {p.error}</p> : (<>
          <dl className="mt-3 grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-sunken px-3 py-2"><dt className="text-[11.5px] text-subtle">Status</dt><dd className={`font-mono text-[15px] font-semibold ${p.status >= 400 ? "text-red-700" : "text-emerald-700"}`}>HTTP {p.status}</dd></div>
            <div className="rounded-lg bg-sunken px-3 py-2"><dt className="text-[11.5px] text-subtle">First response</dt><dd className="font-mono text-[15px] font-semibold text-fg">{p.ms} ms</dd></div>
          </dl>
          {p.title && <p className="mt-3 truncate text-[13px] text-fg-2" title={p.title}><span className="text-subtle">Title </span>{p.title}</p>}
          <ul className="mt-3 space-y-1.5">
            {feats.map(([l, on]) => (
              <li key={l} className="flex items-center gap-2 text-[13px]">
                <span className={`grid h-5 w-5 place-items-center rounded-full ${on ? "bg-emerald-50 text-emerald-700" : "bg-sunken text-subtle"}`}><Icon name={on ? "check" : "x"} className="h-3 w-3" /></span>
                <span className={on ? "text-fg" : "text-subtle"}>{l}{on ? "" : " not found"}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {p.spa && <span className="pill text-[12px]">Built with JavaScript</span>}
            {p.payments.map((x) => <span key={x} className="pill border-amber-200 bg-amber-50 text-[12px] text-amber-800">Payments: {x}</span>)}
          </div>
        </>)}
      </section>
      <section className="rounded-xl border border-line bg-surface p-4 text-[13px] text-muted">
        <h2 className="text-[13px] font-semibold text-fg">Good to know</h2>
        <ul className="mt-2 space-y-2">
          <li className="flex gap-2"><Icon name="shield" className="mt-0.5 h-4 w-4 text-subtle" />Nothing is tested until you press Run. No real payment is ever made.</li>
          <li className="flex gap-2"><Icon name="layers" className="mt-0.5 h-4 w-4 text-subtle" />Runs are compared only with runs of the same scan depth and modules.</li>
          <li className="flex gap-2"><Icon name="alert" className="mt-0.5 h-4 w-4 text-subtle" />A module that can&apos;t run with your choices is flagged before you start.</li>
        </ul>
      </section>
    </aside>
  );
}
