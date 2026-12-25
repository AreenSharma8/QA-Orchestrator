"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, uploadImage, type Attachment, type InputField, type Option, type Question, type ReplyTiming, type TestSession, type VaultItem } from "@/lib/api";
import { clock, fmtMs } from "@/lib/format";
import { ErrorBoundary } from "@/components/error-boundary";
import type { Live } from "./live";

type Answers = Record<string, unknown>;

function CredentialField({ value, onChange }: { value: Answers; onChange: (v: Answers) => void }) {
  const [vault, setVault] = useState<VaultItem[]>([]);
  const [filling, setFilling] = useState(false);
  useEffect(() => { api<VaultItem[]>("/vault").then(setVault).catch(() => {}); }, []);
  const mode = (value.mode as string) ?? "new";
  const users = vault.filter((v) => v.kind === "username"), pws = vault.filter((v) => v.kind === "password");
  // Fill the new-account fields with realistic details from Faker (lazy-loaded on click). A test address on a safe
  // domain and a strong password the usual sign-up rules accept; the label keeps the site's test accounts recognisable.
  async function fillTestData() {
    setFilling(true);
    try {
      const { faker } = await import("@faker-js/faker");
      const first = faker.person.firstName(), last = faker.person.lastName();
      const password = `${faker.string.alpha({ length: 1, casing: "upper" })}${faker.internet.password({ length: 9 })}${faker.number.int({ min: 10, max: 99 })}!`;
      onChange({ ...value, mode, label: (value.label as string)?.trim() || "qa-test", name: `${first} ${last}`,
        username: faker.internet.email({ firstName: first, lastName: last, provider: "qa-test.example.com" }).toLowerCase(), password });
    } catch { /* leave the fields as they are */ } finally { setFilling(false); }
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <div role="radiogroup" aria-label="Test account" className="segmented">
          {[["new", "New test account"], ["vault", "From the vault"]].map(([m, l]) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} aria-selected={mode === m} onClick={() => onChange({ mode: m })} className="capsule">{l}</button>
          ))}
        </div>
        {mode === "new" && <button type="button" onClick={fillTestData} disabled={filling} className="btn-ghost ml-auto px-2.5 py-1 text-xs">{filling ? "Filling…" : "Fill with test data"}</button>}
      </div>
      {mode === "new" && (
        <div className="space-y-1.5">
          <input className="input" placeholder="Label (e.g. staging-admin)" value={(value.label as string) ?? ""} onChange={(e) => onChange({ ...value, mode, label: e.target.value })} />
          <input className="input" placeholder="Name (used if the site needs a sign-up)" autoComplete="off" value={(value.name as string) ?? ""} onChange={(e) => onChange({ ...value, mode, name: e.target.value })} />
          <input className="input" placeholder="Test email or user name" autoComplete="off" value={(value.username as string) ?? ""} onChange={(e) => onChange({ ...value, mode, username: e.target.value })} />
          <input className="input" type="password" placeholder="Test password" autoComplete="new-password" value={(value.password as string) ?? ""} onChange={(e) => onChange({ ...value, mode, password: e.target.value })} />
          <p className="text-[11px] text-subtle">Saved encrypted (AES-256-GCM) in this workspace's vault as label.name / label.username / label.password. Use a test account, never a real one.</p>
        </div>
      )}
      {mode === "vault" && (
        <div className="grid grid-cols-2 gap-1.5">
          <select className="input" value={(value.usernameId as string) ?? ""} onChange={(e) => onChange({ ...value, mode, usernameId: e.target.value })}>
            <option value="">User name…</option>{users.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.hint})</option>)}
          </select>
          <select className="input" value={(value.passwordId as string) ?? ""} onChange={(e) => onChange({ ...value, mode, passwordId: e.target.value })}>
            <option value="">Password…</option>{pws.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
          {!users.length && <p className="col-span-2 text-[11px] text-subtle">The vault has no user names yet.</p>}
        </div>
      )}
    </div>
  );
}

const ICONS = {
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-9 9h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z",
  layers: "m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5",
  flask: "M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.3 2h12.4a1.5 1.5 0 0 0 1.3-2L14 9V3M7.5 15h9",
  sliders: "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  bot: "M12 3v3M7 8h10a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3Zm2 5h.01M15 13h.01M9.5 16.5h5",
  chevron: "m6 9 6 6 6-6",
} as const;
function Icon({ d, className = "h-5 w-5" }: { d: keyof typeof ICONS; className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={ICONS[d]} /></svg>;
}

function OrchestratorHeader({ session, onNew }: { session?: TestSession; onNew: () => void }) {
  const live = session?.state === "running" || session?.state === "queued";
  return (
    <div className="flex items-start gap-3 border-b border-line px-4 pb-3 pt-4">
      <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon d="spark" /></span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold leading-none text-fg">AI Orchestrator</h2>
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${live ? "bg-[#eef2ff] text-[#3730a3] ring-[#c7d2fe]" : "bg-white text-muted ring-line"}`} role="status">
            <span className={`h-1.5 w-1.5 rounded-full ${live ? "animate-pulse bg-[#4f46e5]" : "bg-subtle"}`} />{live ? "Live" : "Ready"}
          </span>
        </div>
        <p className="mt-1 text-xs text-muted">Your AI QA engineer for website testing</p>
      </div>
      {session && <button className="btn-ghost shrink-0 px-2.5 py-1 text-xs" onClick={onNew}>+ New session</button>}
    </div>
  );
}

const STEPS = ["Setup", "Test", "Report", "Next"];
const stepOf = (s?: TestSession) => (!s || s.state === "clarifying" || s.state === "ready" ? 0 : s.state === "queued" || s.state === "running" ? 1 : 2);
/** Setup → Test → Report → Next: where this session is. */
function Stepper({ step }: { step: number }) {
  return (
    <ol className="flex items-start border-b border-line bg-surface px-5 py-3" aria-label="Progress">
      {STEPS.map((l, i) => {
        const done = i < step, cur = i === step;
        return (
          <li key={l} className={`flex items-start ${i < STEPS.length - 1 ? "flex-1" : ""}`} aria-current={cur ? "step" : undefined}>
            <div className="flex w-12 flex-col items-center gap-1">
              <span className={`grid h-7 w-7 place-items-center rounded-full font-mono text-xs font-semibold transition-colors ${cur ? "bg-accent-soft text-fg ring-1 ring-inset ring-blue-200 ring-4 ring-accent-soft" : done ? "bg-accent-soft text-accent-ink" : "bg-white text-subtle ring-1 ring-inset ring-line-strong"}`}>{done ? "✓" : i + 1}</span>
              <span className={`text-[11px] ${cur ? "font-semibold text-fg" : done ? "text-fg-2" : "text-subtle"}`}>{l}</span>
            </div>
            {i < STEPS.length - 1 && <span aria-hidden className={`mt-3.5 h-px flex-1 ${i < step ? "bg-accent" : "bg-line-strong"}`} />}
          </li>
        );
      })}
    </ol>
  );
}

function Greeting({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#eef2ff] text-[#3730a3] ring-1 ring-inset ring-[#c7d2fe]"><Icon d="bot" /></span>
      <div className="min-w-0 rounded-xl rounded-tl-sm border border-line bg-white px-3.5 py-2.5 text-sm leading-relaxed text-fg shadow-xs">{children}</div>
    </div>
  );
}

/** A setup card: a header that opens and closes it (or always open), with an optional summary badge. */
function SetupCard({ icon, title, hint, badge, open, onToggle, children }: { icon: keyof typeof ICONS; title: string; hint?: string; badge?: string; open: boolean; onToggle?: () => void; children: ReactNode }) {
  const id = useId();
  const head = (<>
    <span className="text-fg"><Icon d={icon} /></span>
    <span className="flex-1 text-[15px] font-semibold text-fg">{title}{hint && <span className="ml-1.5 text-xs font-normal text-subtle">{hint}</span>}</span>
    {badge && <span className="max-w-[45%] truncate rounded-full bg-[#eef2ff] px-2.5 py-0.5 text-xs font-medium text-[#3730a3] ring-1 ring-inset ring-[#c7d2fe]">{badge}</span>}
    {onToggle && <Icon d="chevron" className={`h-4 w-4 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />}
  </>);
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-white shadow-xs">
      {onToggle
        ? <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-sunken/60" aria-expanded={open} aria-controls={id} onClick={onToggle}>{head}</button>
        : <div className="flex items-center gap-3 px-4 py-3">{head}</div>}
      {open && <div id={id} className="space-y-3 border-t border-line px-4 py-3">{children}</div>}
    </section>
  );
}

/** Step 1 without a session: the website and the permission to test it. */
function StartCard({ busy, err, onStart }: { busy: boolean; err: string; onStart: (url: string, authorized: boolean) => void }) {
  const [url, setUrl] = useState(""), [ok, setOk] = useState(false);
  return (
    <form className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" onSubmit={(e) => { e.preventDefault(); onStart(url.trim(), ok); }}>
      <Greeting>Hi! Let&apos;s set up a test for your website. I&apos;ll load it once, then you choose what to test and I run it step by step. 🚀</Greeting>
      <SetupCard icon="globe" title="Website & Permission" open>
        <label className="block text-sm font-medium text-fg-2" htmlFor="target">Website URL <span className="text-red-600">*</span></label>
        <div className="relative">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"><Icon d="link" className="h-4 w-4" /></span>
          <input id="target" className="input pl-9 font-mono" placeholder="https://staging.example.com" value={url} onChange={(e) => setUrl(e.target.value)} required inputMode="url" />
        </div>
        <label className="flex cursor-pointer items-start gap-2.5 text-sm text-fg-2">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#4f46e5]" checked={ok} onChange={(e) => setOk(e.target.checked)} required />
          <span>I own this website or have the owner&apos;s written permission to test it</span>
        </label>
      </SetupCard>
      {err && <p role="alert" className="rounded-sm border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}
      <button className="btn-primary w-full py-3 text-[15px]" disabled={busy || !ok || !url.trim()}>{busy ? "Checking the site…" : "Check the website"}</button>
      <p className="text-center text-[11px] text-subtle">One page load to see what the site has. Nothing runs until you press Run.</p>
    </form>
  );
}

/**
 * Before the run: the selected modules that will not run (or run only in part) with this scan depth or this
 * installation, why, and a one-click fix (another scan depth, or dropping the module). Nothing blocks Run: the
 * report still says what did not run, but the user knows it beforehand.
 */
function RunWarnings({ options, selected, depth, depthLabel, onProfile, onRemove }: { options: Option[]; selected: string[]; depth: string; depthLabel: (v: string) => string; onProfile: (v: string) => void; onRemove: (id: string) => void }) {
  const rows = selected.map((id) => ({ o: options.find((x) => x.value === id), r: options.find((x) => x.value === id)?.readiness?.[depth] }))
    .filter((x): x is { o: Option; r: NonNullable<Option["readiness"]>[string] } => !!x.o && !!x.r && x.r.runs !== "yes");
  if (!rows.length) return null;
  const no = rows.filter((x) => x.r.runs === "no"), part = rows.filter((x) => x.r.runs === "limited");
  const name = (o: Option) => o.label.replace(/ testing$/i, "");
  return (
    <div className="rounded-[12px] border border-amber-300 bg-amber-50 px-3 py-2.5 text-[12.5px] text-amber-950" role="status" aria-live="polite">
      <div className="mb-1.5 font-semibold">{no.length ? `${no.length} selected module${no.length === 1 ? "" : "s"} won't run` : "Some modules will run only in part"}</div>
      <ul className="space-y-2">
        {[...no, ...part].map(({ o, r }) => (
          <li key={o.value}>
            <div><b>{name(o)}</b> {r.runs === "no" ? "won't run" : "runs in part"}: {r.reason}.</div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {r.fix?.profile && r.fix.profile !== depth && <button type="button" className="rounded-md bg-white px-2 py-0.5 text-[11.5px] font-medium ring-1 ring-amber-300 hover:bg-amber-100" onClick={() => onProfile(r.fix!.profile!)}>Switch to {depthLabel(r.fix.profile)}</button>}
              {r.fix?.settings && !r.fix.settings.startsWith("QA_") && <a className="rounded-md bg-white px-2 py-0.5 text-[11.5px] font-medium ring-1 ring-amber-300 hover:bg-amber-100" href="/settings">Open Settings</a>}
              {r.runs === "no" && <button type="button" className="rounded-md bg-white px-2 py-0.5 text-[11.5px] font-medium ring-1 ring-amber-300 hover:bg-amber-100" onClick={() => onRemove(o.value)}>Remove it</button>}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11.5px] text-amber-900/80">You can still run: the report lists these as not run, with the reason.</p>
    </div>
  );
}

type AuthMode = "none" | "login" | "signup";
/**
 * Step 1 with a session: the intake's questions as setup cards (website and permission, authentication, scan depth,
 * testing modules, advanced options). Run sends the answers and starts the test in one step.
 */
/** "Public pages (load, links, …)" → ["Public pages", "load, links, …"]; "Yes: a gateway…" → ["Yes", "a gateway…"]. */
function splitLabel(l: string): [string, string] {
  const p = /^([^(:]{2,60}?)\s*\((.+)\)\s*$/.exec(l); if (p) return [p[1], p[2]];
  const c = /^([^:]{2,60}?):\s+(.+)$/.exec(l);
  if (c) {
    // "Yes: a payment gateway in test mode (only when …)" → ["Yes, a payment gateway in test mode", "only when …"]
    const sub = /^([^(]+?)\s*\((.+)\)(.*)$/.exec(c[2]);
    return !c[1].includes(" ") && sub ? [`${c[1]}, ${sub[1]}`, `${sub[2]}${sub[3]}`.trim()] : [c[1], c[2]];
  }
  const m = /^(.{2,48}?)\s*\((.+?)\)(.*)$/.exec(l); if (m) return [m[1], `${m[2]}${m[3]}`.trim()];
  return [l, ""];
}
/** One numbered section of the setup: heading, one line of help, the controls; an optional control on the right. */
function Step({ n, title, desc, right, children }: { n: number; title: string; desc?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-surface p-4 sm:p-5">
      <div className="mb-3 flex items-start gap-3">
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent-soft text-[12px] font-semibold text-accent-ink">{n}</span>
        <div className="min-w-0 flex-1"><h3 className="text-[14.5px] font-semibold text-fg">{title}</h3>{desc && <p className="text-[12.5px] text-subtle">{desc}</p>}</div>
        {right}
      </div>
      <div className="space-y-3 sm:pl-9">{children}</div>
    </section>
  );
}
/** Option cards in a row: a title, a short line, and an optional tag. */
function OptionRow({ name, value, options, onChange, cols = 3 }: { name: string; value: string; options: { value: string; label: string; hint?: string; tag?: string }[]; onChange: (v: string) => void; cols?: 2 | 3 }) {
  return (
    <div role="radiogroup" className={`grid gap-2 ${cols === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
      {options.map((o) => {
        const on = value === o.value;
        return (
          <label key={o.value} className={`relative flex cursor-pointer flex-col rounded-lg border p-3 transition-colors ${on ? "border-accent bg-accent-soft/60 ring-1 ring-accent" : "border-line bg-surface hover:border-line-strong hover:bg-sunken/50"}`}>
            <input type="radio" name={name} className="peer sr-only" checked={on} onChange={() => onChange(o.value)} />
            <span className="flex items-center gap-2">
              <span aria-hidden className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border peer-focus-visible:ring-2 peer-focus-visible:ring-accent ${on ? "border-accent bg-accent" : "border-line-strong bg-white"}`}>{on && <span className="h-1.5 w-1.5 rounded-full bg-white" />}</span>
              <span className="text-[13.5px] font-semibold text-fg">{o.label}</span>
              {o.tag && <span className="ml-auto rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent-ink">{o.tag}</span>}
            </span>
            {o.hint && <span className="mt-1 text-[12.5px] leading-snug text-muted">{o.hint}</span>}
          </label>
        );
      })}
    </div>
  );
}
const SUPPORT: Record<string, [string, string]> = {
  available: ["Full", "bg-emerald-50 text-emerald-700"], partial: ["Partial", "bg-sunken text-muted"],
  not_available: ["Not yet", "bg-sunken text-subtle"], requires_access: ["Needs access", "bg-amber-50 text-amber-800"],
};
/** The testing modules as tiles: name, what it covers, how much this version runs, and whether it runs with the chosen depth. */
function ModuleGrid({ options, value, depth, depthLabel, onChange }: { options: Option[]; value: string[]; depth: string; depthLabel: string; onChange: (v: string[]) => void }) {
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((o) => {
        const on = value.includes(o.value), [sup, supCls] = SUPPORT[o.badge ?? ""] ?? ["", ""], r = o.readiness?.[depth];
        return (
          // `relative` keeps the hidden checkbox inside its tile: without it, focusing the checkbox scrolls the whole page out of view.
          <label key={o.value} title={o.note} className={`relative flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors ${on ? "border-accent bg-accent-soft/50" : "border-line bg-surface hover:border-line-strong hover:bg-sunken/50"}`}>
            <input type="checkbox" className="peer sr-only" checked={on} onChange={() => toggle(o.value)} aria-describedby={`mod-${o.value}`} />
            <span aria-hidden className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border peer-focus-visible:ring-2 peer-focus-visible:ring-accent ${on ? "border-accent bg-accent text-white" : "border-line-strong bg-white"}`}>{on && <Icon2 />}</span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2"><span className="truncate text-[13.5px] font-semibold text-fg">{o.label.replace(/ testing$/i, "")}</span>{sup && <span className={`shrink-0 rounded px-1.5 py-px text-[10.5px] font-medium ${supCls}`}>{sup}</span>}</span>
              <span id={`mod-${o.value}`} className="mt-0.5 line-clamp-2 block text-[12.5px] leading-snug text-muted">{o.hint}</span>
              {on && r && r.runs !== "yes" && <span className={`mt-1 block text-[12px] font-medium ${r.runs === "no" ? "text-amber-800" : "text-subtle"}`}>{r.runs === "no" ? `Won't run: ${r.reason}` : `In a ${depthLabel}: runs in part`}</span>}
            </span>
          </label>
        );
      })}
    </div>
  );
}
const Icon2 = () => <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>;

interface LoadForm { mode: "load" | "stress" | "spike" | "soak"; users: number; rps: number; durationSeconds: number; stopErrorRatePct: number; stopP95Ms: string; approver: string; environment: "staging" | "production"; paths: string; confirmed: boolean }
const LOAD_DEFAULT: LoadForm = { mode: "load", users: 10, rps: 5, durationSeconds: 60, stopErrorRatePct: 5, stopP95Ms: "3000", approver: "", environment: "staging", paths: "/", confirmed: false };
const LOAD_MODES: { value: LoadForm["mode"]; label: string; hint: string }[] = [
  { value: "load", label: "Load", hint: "Steady users for the whole time" },
  { value: "stress", label: "Stress", hint: "Ramps up to the maximum to find the limit" },
  { value: "spike", label: "Spike", hint: "Few users, then all at once" },
  { value: "soak", label: "Soak", hint: "Steady users for a long time" },
];
/** The owner's approval for a load test, with its limits (the server caps them: 200 users, 100 requests/s, 30 min). */
function LoadApproval({ value: v, onChange }: { value: LoadForm; onChange: (v: LoadForm) => void }) {
  const set = <K extends keyof LoadForm>(k: K, x: LoadForm[K]) => onChange({ ...v, [k]: x });
  const num = (k: "users" | "rps" | "durationSeconds" | "stopErrorRatePct", label: string, min: number, max: number, unit: string) => (
    <label className="block"><span className="label">{label}</span>
      <span className="relative block"><input type="number" className="input pr-14 tabular-nums" min={min} max={max} value={v[k]} onChange={(e) => set(k, Number(e.target.value))} /><span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-subtle">{unit}</span></span>
    </label>
  );
  return (
    <div className="space-y-4">
      <div role="radiogroup" aria-label="Load shape" className="grid gap-2 sm:grid-cols-4">
        {LOAD_MODES.map((m) => (
          <button type="button" role="radio" aria-checked={v.mode === m.value} key={m.value} onClick={() => set("mode", m.value)} className={`rounded-lg border p-2.5 text-left ${v.mode === m.value ? "border-accent bg-accent-soft/60 ring-1 ring-accent" : "border-line hover:bg-sunken/50"}`}>
            <span className="block text-[13px] font-semibold text-fg">{m.label}</span><span className="block text-[11.5px] leading-snug text-muted">{m.hint}</span>
          </button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        {num("users", "Virtual users", 1, 200, "users")}
        {num("rps", "Requests per second", 1, 100, "req/s")}
        {num("durationSeconds", "Duration", 10, 1800, "s")}
        {num("stopErrorRatePct", "Stop at error rate", 1, 50, "%")}
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
        <label className="block"><span className="label">Pages to load (paths on this site)</span><input className="input font-mono" value={v.paths} onChange={(e) => set("paths", e.target.value)} placeholder="/, /products, /search?q=test" /></label>
        <label className="block"><span className="label">Stop at p95 above</span><span className="relative block"><input type="number" className="input pr-10 tabular-nums" min={100} max={60000} value={v.stopP95Ms} onChange={(e) => set("stopP95Ms", e.target.value)} placeholder="optional" /><span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-subtle">ms</span></span></label>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
        <label className="block"><span className="label">Approved by</span><input className="input" value={v.approver} onChange={(e) => set("approver", e.target.value)} placeholder="Name and role of the site's owner" /></label>
        <label className="block"><span className="label">Environment</span><select className="input" value={v.environment} onChange={(e) => set("environment", e.target.value as LoadForm["environment"])}><option value="staging">Staging / test</option><option value="production">Production</option></select></label>
      </div>
      {v.environment === "production" && <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900">Load on a production site affects real users. Keep the limits low and agree a time window with the owner.</p>}
      <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px] ${v.confirmed ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-line text-fg-2"}`}>
        <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#4f46e5]" checked={v.confirmed} onChange={(e) => set("confirmed", e.target.checked)} />
        <span>The site&apos;s owner approved this load test in writing, with these limits</span>
      </label>
    </div>
  );
}

function SetupForm({ session, questions, preAuthorized, busy, onRun }: { session: TestSession; questions: Question[]; preAuthorized: boolean; busy: boolean; onRun: (a: Answers) => void }) {
  const q = (id: string) => questions.find((x) => x.id === id);
  const [a, setA] = useState<Answers>(() => Object.fromEntries(questions.flatMap((x): [string, unknown][] =>
    x.kind === "choice" && x.default ? [[x.id, x.default]] : x.kind === "multi" ? [[x.id, x.default ?? []]] : x.kind === "confirm" && x.id === "authorized" && preAuthorized ? [[x.id, true]] : [])));
  const set = (id: string, v: unknown) => setA((x) => ({ ...x, [id]: v }));
  const [auth, setAuth] = useState<AuthMode>("none"), [cred, setCred] = useState<Answers>({ mode: "new" });
  const [two, setTwo] = useState(false), [second, setSecond] = useState<Answers>({ mode: "new" });
  const [advanced, setAdvanced] = useState(false);
  const [problem, setProblem] = useState("");
  const modQ = q("modules"), depthQ = q("scanProfile"), flowsQ = q("flows"), orderQ = q("placeOrder"), textQ = q("expected");
  const known = new Set(["authorized", "credentials", "secondAccount", "signup", "modules", "scanProfile", "flows", "placeOrder", "expected", "apiSpec", "repository", "pullRequest", "apiHosts", "load"]);
  const others = questions.filter((x) => !known.has(x.id));
  const optsOf = (x?: Question): Option[] => (x && "options" in x ? x.options : []);
  const specQ = q("apiSpec"), repoQ = q("repository"), prQ = q("pullRequest"), hostsQ = q("apiHosts"), loadQ = q("load");
  const [lf, setLf] = useState<LoadForm>(LOAD_DEFAULT);
  const mods = (a.modules as string[] | undefined) ?? [], allMods = optsOf(modQ).map((o) => o.value);
  const depth = String(a.scanProfile ?? (depthQ && "default" in depthQ ? depthQ.default : "") ?? "");
  const depthLabel = (v: string) => optsOf(depthQ).find((o) => o.value === v)?.label.split(": ")[0] ?? v;
  const runLabel = !modQ ? "Run test" : `Run ${mods.length} testing module${mods.length === 1 ? "" : "s"}`;
  const flows = (a.flows as string[] | undefined) ?? [];
  let n = 0;

  function submit() {
    const out: Answers = { ...a };
    if (q("credentials")) out.credentials = auth === "none" ? { mode: "skip" } : cred;
    if (q("secondAccount")) out.secondAccount = auth === "none" || !two ? { mode: "skip" } : second;
    if (q("signup")) out.signup = auth === "signup" ? "first" : "no";
    const withLoad = !!loadQ && mods.includes("load");
    if (withLoad) out.load = JSON.stringify(lf); else delete out.load;
    if (!mods.includes("api") || !String(out.apiSpec ?? "").trim()) delete out.apiSpec;
    if (!mods.includes("api") || !String(out.pullRequest ?? "").trim()) delete out.pullRequest;
    if (!(mods.includes("api") || mods.includes("security")) || !String(out.repository ?? "").trim()) delete out.repository;
    if (!String(out.apiHosts ?? "").trim()) delete out.apiHosts;
    const missing = withLoad && (!lf.approver.trim() || !lf.confirmed) ? "Fill in the load test approval (who approved it, and confirm the written approval), or remove Load & stress testing." : q("authorized") && out.authorized !== true ? "Confirm that you own the website or have permission to test it."
      : auth !== "none" && cred.mode === "new" && (!String(cred.username ?? "").trim() || !String(cred.password ?? "").trim()) ? "Enter the test account's email or user name and password, or choose No login."
      : auth !== "none" && cred.mode === "vault" && (!cred.usernameId || !cred.passwordId) ? "Pick the user name and the password from the vault."
      : auth !== "none" && two && second.mode === "new" && (!String(second.username ?? "").trim() || !String(second.password ?? "").trim()) ? "Enter the second test account's user name and password, or untick the second account."
      : auth !== "none" && two && second.mode === "vault" && (!second.usernameId || !second.passwordId) ? "Pick the second account's user name and password from the vault."
      : auth !== "none" && two && second.mode === "vault" && cred.mode === "vault" && second.usernameId === cred.usernameId ? "The second account must be a different account from the first."
      : auth !== "none" && two && second.mode === "new" && cred.mode === "new" && String(second.username ?? "").trim() === String(cred.username ?? "").trim() ? "The second account must be a different account from the first."
      : modQ && !mods.length ? "Choose at least one testing module." : flowsQ && !flows.length ? "Choose at least one part of the site in Advanced options." : "";
    if (missing) { setProblem(missing); if (/Advanced/.test(missing)) setAdvanced(true); return; }
    setProblem("");
    onRun(Object.fromEntries(Object.entries(out).filter(([k]) => questions.some((x) => x.id === k))));
  }

  const choice = (x: Question) => x.kind === "choice" ? x.options.map((o) => { const [label, hint] = splitLabel(o.label); return { value: o.value, label, hint }; }) : [];
  return (
    <div className="space-y-4">
      {q("authorized") && (
        <Step n={++n} title="Website" desc="The site to test, and your permission to test it.">
          <div className="flex items-center gap-2 rounded-lg border border-line bg-sunken px-3 py-2 font-mono text-[13px] text-fg"><Icon d="link" className="h-4 w-4 text-subtle" /><span className="truncate">{session.intake.probe.finalUrl || session.target_url}</span></div>
          <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px] ${a.authorized === true ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-amber-300 bg-amber-50 text-amber-950"}`}>
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#4f46e5]" checked={a.authorized === true} onChange={(e) => set("authorized", e.target.checked ? true : undefined)} />
            <span>I own this website or have the owner&apos;s written permission to test it</span>
          </label>
        </Step>
      )}
      {q("credentials") && (
        <Step n={++n} title="Sign-in" desc="Should the test sign in? Use a test account, never a real one.">
          <OptionRow name="auth" value={auth} onChange={(v) => setAuth(v as AuthMode)} options={[
            { value: "none", label: "No sign-in", hint: "Public pages only" },
            { value: "login", label: "Sign in", hint: "With an existing test account" },
            { value: "signup", label: "Sign up, then sign in", hint: "Creates the account first" },
          ]} />
          {auth !== "none" && <CredentialField value={cred} onChange={setCred} />}
          {auth !== "none" && q("secondAccount") && (
            <div className="space-y-2 rounded-lg border border-line bg-sunken p-3">
              <label className="flex cursor-pointer items-start gap-2.5 text-[13px]">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#4f46e5]" checked={two} onChange={(e) => setTwo(e.target.checked)} />
                <span>Add a second test account. I will check that the first account cannot see the second account&apos;s details on its pages (for example, its account page).</span>
              </label>
              {two && <CredentialField value={second} onChange={setSecond} />}
            </div>
          )}
        </Step>
      )}
      {depthQ && depthQ.kind === "choice" && (
        <Step n={++n} title="Scan depth" desc="How much of the site to cover. Runs are compared only with runs of the same depth.">
          <OptionRow name="depth" value={depth} onChange={(v) => set("scanProfile", v)}
            options={depthQ.options.map((o) => { const [label, ...rest] = o.label.split(": "); return { value: o.value, label: label.replace(/ scan$/i, ""), hint: rest.join(": ").replace(/\.$/, ""), tag: o.value === "standard" ? "Recommended" : undefined }; })} />
        </Step>
      )}
      {modQ && modQ.kind === "multi" && (
        <Step n={++n} title="Testing modules" desc={`${mods.length} of ${allMods.length} selected. Hover a module to see exactly what it runs.`}
          right={<button type="button" className="btn-quiet shrink-0 text-[12.5px]" onClick={() => set("modules", mods.length === allMods.length ? [] : allMods)}>{mods.length === allMods.length ? "Clear all" : "Select all"}</button>}>
          <ModuleGrid options={modQ.options} value={mods} depth={depth} depthLabel={depthLabel(depth)} onChange={(v) => set("modules", v)} />
        </Step>
      )}
      {repoQ && (mods.includes("api") || mods.includes("security")) && (
        <Step n={++n} title="Code repository" desc="Optional. The site's code on GitHub, read only: its dependencies are checked against the OSV vulnerability database, the code is scanned for committed keys, and the API routes it defines are tested on the site (plain GET requests only).">
          <input className="input font-mono" placeholder={repoQ.kind === "text" ? repoQ.placeholder : ""} value={(a.repository as string) ?? ""} onChange={(e) => set("repository", e.target.value)} aria-label="Code repository link" />
          <p className="text-[12px] text-subtle">A public repository works as is; a private one needs a GitHub token (QA_GITHUB_TOKEN). Findings go to the Security and API &amp; backend chapters of the report.</p>
        </Step>
      )}
      {(specQ || hostsQ) && mods.includes("api") && (
        <Step n={++n} title="API description and pull request" desc="Optional. Each API call the run captures is checked against it: documented status codes, response schema, media type, and that secured calls refuse a request without credentials.">
          <input className="input font-mono" placeholder={specQ?.kind === "text" ? specQ.placeholder : ""} value={(a.apiSpec as string) ?? ""} onChange={(e) => set("apiSpec", e.target.value)} aria-label="API description URL" />
          <p className="text-[12px] text-subtle">An OpenAPI 3 or Swagger 2 URL. Left empty, the run looks at the usual places (/openapi.json, /swagger.json, /v3/api-docs, …) on the site and its backend, and reports it as not tested if none is published.</p>
          {prQ && <label className="block pt-1"><span className="label">Pull request <span className="font-normal text-subtle">(optional)</span></span>
            <input className="input font-mono" placeholder={prQ.kind === "text" ? prQ.placeholder : ""} value={(a.pullRequest as string) ?? ""} onChange={(e) => set("pullRequest", e.target.value)} aria-label="Pull request link" />
            <span className="mt-1 block text-[12px] text-subtle">A GitHub pull request link. Its changed files are read from GitHub and matched to the pages and API endpoints they affect; the report lists each affected endpoint with what the run saw. To test the PR&apos;s own build, use its preview deployment as the site URL. Private repositories need a GitHub token (QA_GITHUB_TOKEN).</span></label>}
          {hostsQ && <label className="block pt-1"><span className="label">Backend address <span className="font-normal text-subtle">(optional)</span></span>
            <input className="input font-mono" placeholder={hostsQ.kind === "text" ? hostsQ.placeholder : ""} value={(a.apiHosts as string) ?? ""} onChange={(e) => set("apiHosts", e.target.value)} />
            <span className="mt-1 block text-[12px] text-subtle">If the site&apos;s API is on another domain. A backend that shares the site&apos;s name (shop-frontend / shop-backend) is recognised by itself.</span></label>}
        </Step>
      )}
      {loadQ && mods.includes("load") && <Step n={++n} title="Load test approval" desc="Required for Load & stress testing. The run sends only GET requests to the pages below, stops at the thresholds, and the approval lasts 24 hours for this site only."><LoadApproval value={lf} onChange={setLf} /></Step>}
      {(flowsQ || orderQ || textQ || others.length > 0) && (
        <section className="rounded-xl border border-line bg-surface">
          <button type="button" className="flex w-full items-center gap-3 px-4 py-3.5 text-left sm:px-5" aria-expanded={advanced} onClick={() => setAdvanced((v) => !v)}>
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-sunken text-subtle"><Icon d="sliders" className="h-3.5 w-3.5" /></span>
            <span className="min-w-0 flex-1"><span className="block text-[14.5px] font-semibold text-fg">Advanced options</span>
              <span className="block truncate text-[12.5px] text-subtle">{[flowsQ ? `${flows.length} part${flows.length === 1 ? "" : "s"} of the site` : "", orderQ ? (a.placeOrder === "no" || !a.placeOrder ? "no test orders" : "test orders allowed") : "", a.expected ? "a success rule" : ""].filter(Boolean).join(" · ")}</span></span>
            <Icon d="chevron" className={`h-4 w-4 text-subtle transition-transform ${advanced ? "rotate-180" : ""}`} />
          </button>
          {advanced && (
            <div className="space-y-5 border-t border-line px-4 py-4 sm:px-5">
              {[flowsQ, orderQ, ...others, textQ].filter((x): x is Question => !!x).map((x) => (
                <fieldset key={x.id}>
                  <legend className="mb-2 text-[13px] font-semibold text-fg">{x.prompt}</legend>
                  {x.kind === "multi" && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      {x.options.map((o) => { const cur = (a[x.id] as string[]) ?? [], on = cur.includes(o.value), [t, h] = splitLabel(o.label); return (
                        <label key={o.value} className={`flex cursor-pointer gap-2.5 rounded-lg border p-3 ${on ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50"}`}>
                          <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-[#4f46e5]" checked={on} onChange={(e) => set(x.id, e.target.checked ? [...cur, o.value] : cur.filter((v) => v !== o.value))} />
                          <span className="min-w-0"><span className="block text-[13px] font-semibold text-fg">{t}</span>{h && <span className="block text-[12px] leading-snug text-muted">{h}</span>}</span>
                        </label>); })}
                    </div>
                  )}
                  {x.kind === "choice" && <OptionRow name={x.id} value={String(a[x.id] ?? "")} cols={x.options.length === 3 ? 3 : 2} onChange={(v) => set(x.id, v)} options={choice(x)} />}
                  {x.kind === "text" && <textarea className="input min-h-[64px]" placeholder={x.placeholder} value={(a[x.id] as string) ?? ""} onChange={(e) => set(x.id, e.target.value)} />}
                  {x.kind === "confirm" && <label className="flex items-start gap-2 text-[13px] text-fg-2"><input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#4f46e5]" checked={a[x.id] === true} onChange={(e) => set(x.id, e.target.checked ? true : undefined)} />Yes, I confirm</label>}
                </fieldset>
              ))}
            </div>
          )}
        </section>
      )}
      {modQ && <RunWarnings options={optsOf(modQ)} selected={mods} depth={depth} depthLabel={depthLabel} onProfile={(v) => set("scanProfile", v)} onRemove={(id) => set("modules", mods.filter((m) => m !== id))} />}
      <div className="sticky bottom-0 z-10 -mx-4 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur sm:-mx-0 sm:rounded-xl sm:border sm:shadow-[var(--shadow-pop)]">
        {problem && <p role="alert" className="mb-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] text-amber-900">{problem}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1 text-[12.5px] text-muted">
            <span className="font-medium text-fg">{depthLabel(depth) || "Standard scan"}</span> · {mods.length} module{mods.length === 1 ? "" : "s"} · {auth === "none" ? "no sign-in" : auth === "login" ? "signs in" : "signs up and in"}
            {a.authorized !== true && <span className="ml-1 text-amber-800">· permission not confirmed</span>}
          </div>
          <button type="button" className="btn-primary px-5 py-2.5 text-[14px]" disabled={busy} onClick={submit}>
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden><path d="M8 5v14l11-7z" /></svg>{busy ? "Starting…" : runLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// Image size drives the local vision model's time (measured on qwen3.5:4b, GTX 1650 Ti: first words after 43 s at
// 1280 px, 28 s at 1024 px, 16 s at 768 px). 1024 px keeps UI text readable.
const ACCEPT = ["image/png", "image/jpeg", "image/webp"], MAX_FILES = 4, MAX_SOURCE_BYTES = 25 * 1024 * 1024, MAX_SIDE = 1024;
let warmedAt = 0;
/** Asks the server to load the AI model while the tester is still typing (at most once a minute). */
const warm = () => { if (Date.now() - warmedAt > 60_000) { warmedAt = Date.now(); void api("/ai/warm", { method: "POST" }).catch(() => {}); } };
interface Pending { key: string; name: string; preview: string; state: "preparing" | "uploading" | "ready" | "error"; att?: Attachment; error?: string }

/**
 * Makes an image ready for the model: WEBP (and anything over MAX_SIDE px or 3 MB) is redrawn as JPEG, so the server only
 * gets PNG/JPEG and the local vision model gets a sensible size. Small PNG/JPEG files are sent as they are.
 */
async function prepareImage(file: File): Promise<Blob> {
  if (!ACCEPT.includes(file.type)) throw new Error("Only PNG, JPG/JPEG and WEBP images can be attached.");
  if (file.size > MAX_SOURCE_BYTES) throw new Error("The image is larger than 25 MB.");
  const bmp = await createImageBitmap(file).catch(() => { throw new Error("This image could not be read."); });
  const big = Math.max(bmp.width, bmp.height) > MAX_SIDE;
  if (!big && file.type !== "image/webp" && file.size <= 3 * 1024 * 1024) { bmp.close(); return file; }
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * k); canvas.height = Math.round(bmp.height * k);
  const g = canvas.getContext("2d")!; g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height); g.drawImage(bmp, 0, 0, canvas.width, canvas.height); bmp.close();
  return await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("This image could not be converted."))), "image/jpeg", 0.88));
}

/** Ticks once a second while something is in progress, for elapsed-time counters. */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!active) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [active]);
  return now;
}

function Thumbs({ sid, items }: { sid: string; items: Attachment[] }) {
  return (
    <div className="mb-1.5 flex flex-wrap gap-1.5">
      {items.map((a) => (
        <a key={a.id} href={`/api/sessions/${sid}/uploads/${a.id}`} target="_blank" rel="noreferrer" title={a.name ?? "Attached image"}>
          <img src={`/api/sessions/${sid}/uploads/${a.id}`} alt={a.name ?? "Attached image"} className="h-16 w-16 rounded-sm border border-white/20 object-cover" />
        </a>
      ))}
    </div>
  );
}

function ReplyTimingLine({ t }: { t: ReplyTiming }) {
  return (
    <details className="mt-1.5 text-[10px] text-subtle">
      <summary className="cursor-pointer select-none">⏱ acknowledged in {fmtMs(t.ackMs)} · first words {fmtMs(t.firstWordsMs)} · total {fmtMs(t.totalMs)}</summary>
      <ol className="mt-1 space-y-0.5 pl-3">
        {t.stages.map((s, i) => <li key={i} className="flex justify-between gap-3"><span>{s.name}</span><span className="font-mono">{fmtMs(s.ms)}</span></li>)}
        <li className="flex justify-between gap-3 border-t border-line pt-0.5 text-muted"><span>Request received → answer complete</span><span className="font-mono">{fmtMs(t.totalMs)}</span></li>
      </ol>
    </details>
  );
}

/** The AI's request for form values: one input per field, or Skip. Values can also be typed in the chat, comma-separated. */
function InputRequestForm({ fields, open, busy, onSend }: { fields: InputField[]; open: boolean; busy: boolean; onSend: (values: Record<string, string> | null) => void }) {
  const [v, setV] = useState<Record<string, string>>({});
  if (!open) return <p className="mt-1 text-[11px] text-muted">Answered.</p>;
  return (
    <form className="mt-2 space-y-2 rounded-md border border-line bg-sunken p-2" onSubmit={(e) => { e.preventDefault(); onSend(v); }}>
      {fields.map((f) => (
        <label key={f.key} className="block text-[11px] text-fg-2">{f.label}{f.required && <span className="text-red-700"> *</span>}
          {f.type === "select" && f.options?.length ? (
            <select className="input mt-0.5" value={v[f.key] ?? ""} onChange={(e) => setV({ ...v, [f.key]: e.target.value })}><option value="">Choose…</option>{f.options.map((o) => <option key={o} value={o}>{o}</option>)}</select>
          ) : f.type === "textarea" ? (
            <textarea className="input mt-0.5 min-h-[44px]" autoComplete="off" value={v[f.key] ?? ""} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} />
          ) : (
            <input className="input mt-0.5" autoComplete="off" type={["email", "tel", "number", "url", "date"].includes(f.type) ? f.type : "text"} value={v[f.key] ?? ""} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} />
          )}
        </label>
      ))}
      <div className="flex gap-2">
        <button className="btn-primary flex-1" disabled={busy || !Object.values(v).some((x) => x.trim())}>Fill these</button>
        <button type="button" className="btn border border-line px-3 text-fg-2 hover:text-fg" disabled={busy} onClick={() => onSend(null)}>Skip</button>
      </div>
    </form>
  );
}

export function ChatPane({ session, live, onSession, onNew, preAuthorized = false }: { session?: TestSession; live: Live; onSession: (s: TestSession) => void; onNew: () => void; preAuthorized?: boolean }) {
  const [text, setText] = useState(""); const [preAuth, setPreAuth] = useState(preAuthorized);
  useEffect(() => { setPreAuth(preAuthorized); }, [preAuthorized, session?.id]);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const [files, setFiles] = useState<Pending[]>([]); const [drag, setDrag] = useState(false);
  const [sending, setSending] = useState<{ text: string; files: Pending[] } | undefined>(); // shown at once, before the server answers
  const end = useRef<HTMLDivElement>(null), picker = useRef<HTMLInputElement>(null), replaceKey = useRef<string | undefined>(undefined);
  // The transcript follows new messages; during setup the panel stays at the top (the cards are read from the top).
  const settingUp = session?.state === "clarifying";
  useEffect(() => { if (!settingUp) end.current?.scrollIntoView({ behavior: "smooth" }); }, [settingUp, session?.messages.length, sending, Object.values(live.replies).map((r) => r.text.length).join()]);
  useEffect(() => { setFiles([]); setSending(undefined); }, [session?.id]);

  async function run(fn: () => Promise<TestSession>) {
    setBusy(true); setErr("");
    try { onSession(await fn()); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  const pending = session ? session.intake.questions.filter((q) => session.intake.answers[q.id] === undefined) : [];
  const setup = session?.state === "clarifying" && pending.length > 0;
  const firstAi = session?.messages.find((m) => m.role === "ai");
  /** Run: the answers, then the start, in one step (the permission was confirmed in the form). */
  async function runSetup(answers: Answers) {
    if (!session) return;
    setBusy(true); setErr("");
    try {
      let s = await api<TestSession>(`/sessions/${session.id}/answers`, { body: { answers } });
      if (s.state === "ready") s = await api<TestSession>(`/sessions/${s.id}/start`, { method: "POST" });
      onSession(s);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  const lastAsk = session ? [...session.messages].reverse().find((m) => m.role === "ai") : undefined;
  const running = session?.state === "queued" || session?.state === "running";
  const stuck = running && !!lastAsk?.body.help && session!.messages.at(-1) === lastAsk; // the AI's question is the newest message
  const writing = !!session?.messages.some((m) => m.body.pending);
  const openInputs = running ? [...(session?.messages ?? [])].reverse().find((m) => m.body.inputRequest && !m.body.answered) : undefined;
  const now = useNow(writing || !!live.ai);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (stuck || openInputs) input.current?.focus(); }, [stuck, openInputs?.id]);
  const sendInputs = (values: Record<string, string> | null) => { if (session) void run(() => api<TestSession>(`/sessions/${session.id}/messages`, { body: values ? { text: "", inputs: values } : { text: "skip" } })); };

  /** Adds images (picker, drop or paste): each is prepared and uploaded at once, so Send is instant. */
  function addFiles(list: File[]) {
    if (!session) return;
    warm();
    const sid = session.id, room = MAX_FILES - files.length + (replaceKey.current ? 1 : 0);
    if (list.length > room) setErr(`At most ${MAX_FILES} images per message.`);
    for (const f of list.slice(0, Math.max(0, room))) {
      const key = `${Date.now()}-${Math.random()}`, name = f.name || "screenshot.png", preview = URL.createObjectURL(f), replacing = replaceKey.current;
      replaceKey.current = undefined;
      setFiles((fs) => {
        const item: Pending = { key, name, preview, state: "preparing" };
        if (replacing) return fs.map((x) => (x.key === replacing ? (URL.revokeObjectURL(x.preview), item) : x));
        return [...fs, item];
      });
      const set = (patch: Partial<Pending>) => setFiles((fs) => fs.map((x) => (x.key === key ? { ...x, ...patch } : x)));
      prepareImage(f)
        .then((blob) => { set({ state: "uploading" }); return uploadImage(sid, blob, blob === f ? name : name.replace(/\.\w+$/, "") + ".jpg"); })
        .then((att) => set({ state: "ready", att }))
        .catch((e: Error) => set({ state: "error", error: e.message }));
    }
  }
  function remove(key: string) { setFiles((fs) => fs.filter((x) => { if (x.key === key) URL.revokeObjectURL(x.preview); return x.key !== key; })); }
  const uploading = files.some((f) => f.state === "preparing" || f.state === "uploading");
  const ready = files.filter((f) => f.state === "ready");
  const canSend = !!session && !busy && !uploading && (!!text.trim() || ready.length > 0);

  async function send() {
    if (!session || !canSend) return;
    const t = text.trim(), atts = ready.map((f) => ({ id: f.att!.id, name: f.name }));
    setSending({ text: t, files: ready }); setText(""); setFiles((fs) => fs.filter((f) => f.state === "error"));
    setBusy(true); setErr("");
    try {
      const s = await api<TestSession>(`/sessions/${session.id}/messages`, { body: { text: t, attachments: atts } });
      const next = s.messages.at(-1)?.body.newSession; // "rerun" started a new session: switch to it
      onSession(next ? await api<TestSession>(`/sessions/${next}`) : s);
    }
    catch (e) { setErr((e as Error).message); setText(t); }
    finally { setBusy(false); setSending(undefined); }
  }
  const stop = (mid: number) => { if (session) void api(`/sessions/${session.id}/messages/${mid}/cancel`, { method: "POST" }).catch(() => {}); };

  return (
    <section className="relative flex min-h-0 flex-1 flex-col bg-canvas"
      onDragOver={(e) => { if (session && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDrag(false); }}
      onDrop={(e) => { if (!session) return; e.preventDefault(); setDrag(false); addFiles(Array.from(e.dataTransfer.files)); }}>
      {drag && <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-brand bg-accent-soft/90 text-sm text-accent-ink">Drop images to attach (PNG, JPG, WEBP)</div>}
      {!session && <OrchestratorHeader session={session} onNew={onNew} />}
      <Stepper step={stepOf(session)} />
      {!session ? (
        <StartCard busy={busy} err={err} onStart={(u, ok) => { setPreAuth(ok); void run(() => api<TestSession>("/sessions", { body: { url: u } })); }} />
      ) : (<>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {setup && <div className="mx-auto w-full max-w-3xl space-y-4">
            <div><h2 className="text-xl">Set up the test</h2><p className="mt-1 text-[13.5px] text-muted">{firstAi?.body.text ?? "I checked the site. Choose what to test, then press Run."}</p></div>
            <ErrorBoundary label="The setup form" resetKeys={[session.id, pending.map((q) => q.id).join()]}>
              <SetupForm key={pending.map((q) => q.id).join()} session={session} questions={pending} preAuthorized={preAuth} busy={busy} onRun={(a) => void runSetup(a)} />
            </ErrorBoundary>
          </div>}
          {session.messages.filter((m) => !(setup && m.id <= (firstAi?.id ?? -1)) && !(setup && m.role === "ai" && m.body.questions)).map((m) => {
            const lr = live.replies[m.id], streamed = m.body.pending && lr && lr.text.length > (m.body.text ?? "").length ? lr.text : m.body.text;
            const status = m.body.pending ? lr?.status ?? m.body.status : undefined, since = m.body.timing ? Date.parse(m.body.timing.receivedAt) : undefined;
            return (
              <div key={m.id} className={m.role === "user" ? "flex justify-end" : ""}>
                <div className={`max-w-[92%] rounded-lg px-3 py-2 text-sm ${m.role === "user" ? "bg-accent-soft text-fg ring-1 ring-inset ring-blue-200" : m.role === "system" ? "w-full border border-dashed border-line text-xs text-muted" : m.body.help ? "border border-amber-300 bg-amber-50 text-amber-950" : "bg-sunken text-fg"}`}>
                  {m.role === "ai" && <div className={`mb-0.5 text-[10px] font-semibold ${m.body.help ? "text-amber-700" : "text-blue-700"}`}>{m.body.help ? "AI needs a hint" : "AI"}</div>}
                  {m.body.hint && <div className="mb-0.5 text-[10px] font-semibold text-accent-ink/80">Hint for the AI</div>}
                  {m.body.attachments?.length ? <Thumbs sid={session.id} items={m.body.attachments} /> : null}
                  {streamed && <p className="whitespace-pre-wrap">{streamed}{m.body.pending && <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-accent align-middle" />}</p>}
                  {m.body.pending && (
                    <div className="mt-1 flex items-center gap-2 text-xs text-blue-700" role="status" aria-live="polite">
                      <span className="h-2 w-2 animate-ping rounded-full bg-accent" />
                      <span>{status ?? "Working…"}</span>
                      {since !== undefined && <span className="font-mono text-muted">{clock(now - since)}</span>}
                      <button className="ml-auto rounded-sm border border-line px-1.5 py-0.5 text-[10px] text-fg-2 hover:border-red-400 hover:text-red-700" onClick={() => stop(m.id)}>Stop</button>
                    </div>
                  )}
                  {m.body.cancelled && <p className="mt-1 text-xs text-muted">{m.body.superseded ? "Stopped: you sent a new message, answered below." : "Stopped."}</p>}
                  {m.body.error && <p className="mt-1 text-xs text-red-700">{m.body.error}</p>}
                  {m.body.timing && !m.body.pending && <ReplyTimingLine t={m.body.timing} />}
                  {m.body.newSession && <button className="mt-1.5 text-xs text-blue-700 hover:text-blue-700" onClick={() => void api<TestSession>(`/sessions/${m.body.newSession}`).then(onSession)}>Open the new run →</button>}
                  {m.body.inputRequest && <InputRequestForm fields={m.body.inputRequest.fields} open={!m.body.answered && running} busy={busy} onSend={sendInputs} />}
                </div>
              </div>
            );
          })}
          {sending && (
            <div className="flex justify-end">
              <div className="max-w-[92%] rounded-lg bg-accent-soft/70 px-3 py-2 text-sm text-fg ring-1 ring-inset ring-blue-200">
                {sending.files.length > 0 && <div className="mb-1.5 flex flex-wrap gap-1.5">{sending.files.map((f) => <img key={f.key} src={f.preview} alt={f.name} className="h-16 w-16 rounded-sm object-cover opacity-80" />)}</div>}
                {sending.text && <p className="whitespace-pre-wrap">{sending.text}</p>}
                <p className="mt-0.5 text-[10px] text-accent-ink/80">Sending…</p>
              </div>
            </div>
          )}
          {(session.state === "queued" || session.state === "running") && <button className="btn-danger w-full" disabled={busy} onClick={() => run(() => api<TestSession>(`/sessions/${session.id}/cancel`, { method: "POST" }))}>Cancel run</button>}
          {session.state === "ready" && <button className="btn-primary w-full" disabled={busy} onClick={() => run(() => api<TestSession>(`/sessions/${session.id}/start`, { method: "POST" }))}>Start run</button>}
          {session.state === "failed" && session.latestRun && ["failed", "interrupted"].includes(session.latestRun.state) && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted">The run {session.latestRun.state === "interrupted" ? "was interrupted" : "failed"}{session.latestRun.error ? `: ${session.latestRun.error}` : "."}{session.latestRun.attempt > 1 ? ` (${session.latestRun.attempt} attempts)` : ""}</p>
              <button className="btn-primary w-full" disabled={busy} onClick={() => run(() => api<TestSession>(`/runs/${session.latestRun!.id}/retry`, { method: "POST" }))}>Retry run</button>
            </div>
          )}
          {err && <p role="alert" className="rounded-sm border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}
          <div ref={end} />
        </div>
        <form className={`border-t p-3 ${stuck || openInputs ? "border-amber-300 bg-amber-50" : "border-line"}`} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          {running && live.ai && <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-violet-700" role="status"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />AI is thinking · {live.ai.label} · <span className="font-mono">{clock(now - live.ai.since)}</span></p>}
          {openInputs && <p className="mb-1.5 text-[11px] text-amber-800">The AI is waiting for form values: use the form above, or type them separated by commas in this order: {openInputs.body.inputRequest!.fields.map((f) => f.label).join(", ")}. Type “skip” to let it choose.</p>}
          {running && !openInputs && <p className="mb-1.5 text-[11px] text-muted">{stuck ? "The AI is waiting for your answer." : "AI confused or slow? Tell it what to do. It stops its current task and does yours next."}</p>}
          {files.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {files.map((f) => (
                <div key={f.key} className="relative">
                  <button type="button" title="Replace this image" onClick={() => { replaceKey.current = f.key; picker.current?.click(); }} className="block">
                    <img src={f.preview} alt={f.name} className={`h-14 w-14 rounded-sm border object-cover ${f.state === "error" ? "border-red-400 opacity-50" : "border-line"} ${f.state === "ready" ? "" : "opacity-70"}`} />
                  </button>
                  {(f.state === "preparing" || f.state === "uploading") && <span className="absolute inset-0 flex items-center justify-center rounded-sm bg-white/70 text-[9px] text-fg">{f.state === "preparing" ? "preparing…" : "uploading…"}</span>}
                  <button type="button" aria-label={`Remove ${f.name}`} onClick={() => remove(f.key)} className="absolute -right-1.5 -top-1.5 h-5 w-5 rounded-full bg-slate-100 text-[11px] leading-5 text-white hover:bg-crimson">×</button>
                  {f.error && <p className="mt-0.5 max-w-28 text-[9px] leading-tight text-red-700">{f.error}</p>}
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <input ref={picker} type="file" accept={ACCEPT.join(",")} multiple className="hidden" onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
            <button type="button" className="btn shrink-0 border border-line px-2 text-fg-2 hover:text-fg" aria-label="Attach images" title="Attach images (PNG, JPG, WEBP), or drop or paste them here" disabled={files.length >= MAX_FILES} onClick={() => { replaceKey.current = undefined; picker.current?.click(); }}>📎</button>
            <input ref={input} className="input" aria-label={running ? "Hint for the AI agent" : "Message"} placeholder={openInputs ? openInputs.body.inputRequest!.fields.map((f) => f.label).join(", ") : running ? "Tell the AI what to do, e.g. open a product and add it to the cart…" : "Ask the AI or change settings…"} value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} onFocus={warm}
              onPaste={(e) => { const imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/")); if (imgs.length) { e.preventDefault(); addFiles(imgs); } }} />
            <button className="btn-primary" disabled={!canSend} aria-label={running ? "Send hint" : "Send"} title={uploading ? "Waiting for the images to upload" : undefined}>→</button>
          </div>
        </form>
      </>)}
    </section>
  );
}
