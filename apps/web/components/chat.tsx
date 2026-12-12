"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, uploadImage, type Attachment, type InputField, type Option, type Question, type ReplyTiming, type TestSession, type VaultItem } from "@/lib/api";
import { clock, fmtMs } from "@/lib/format";
import type { Live } from "./live";

type Answers = Record<string, unknown>;

function CredentialField({ value, onChange }: { value: Answers; onChange: (v: Answers) => void }) {
  const [vault, setVault] = useState<VaultItem[]>([]);
  useEffect(() => { api<VaultItem[]>("/vault").then(setVault).catch(() => {}); }, []);
  const mode = (value.mode as string) ?? "new";
  const users = vault.filter((v) => v.kind === "username"), pws = vault.filter((v) => v.kind === "password");
  return (
    <div className="space-y-2">
      <div className="flex gap-3 text-xs">
        {[["new", "Add account"], ["vault", "From vault"], ["skip", "Skip"]].map(([m, l]) => (
          <label key={m} className="flex items-center gap-1"><input type="radio" checked={mode === m} onChange={() => onChange({ mode: m })} />{l}</label>
        ))}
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

const BADGE: Record<string, [string, string]> = {
  available: ["runs", "bg-[#e8f3c4] text-[#3e5110] ring-[#c2de63]"], partial: ["partly", "bg-sunken text-fg-2 ring-line-strong"],
  not_available: ["not yet", "bg-white text-subtle ring-line"], requires_access: ["needs access", "bg-white text-subtle ring-line"],
};
/** Testing modules: the kinds of testing for this run, with what this version can do for each. */
function ModulePicker({ options, value, onChange }: { options: Option[]; value: string[]; onChange: (v: string[]) => void }) {
  const all = options.map((o) => o.value), pct = Math.round((value.length / Math.max(1, all.length)) * 100);
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  return (
    <div className="overflow-hidden rounded-[12px] border border-line bg-white">
      <div className="flex items-center justify-between gap-3 px-3 pt-3">
        <div><div className="font-display text-sm font-black uppercase" style={{ fontStretch: "85%" }}>Testing modules</div>
          <div className="font-mono text-[11px] text-subtle">{value.length} of {all.length} modules selected</div></div>
        <button type="button" className="btn-ghost text-xs" onClick={() => onChange(value.length === all.length ? [] : all)}>{value.length === all.length ? "Clear" : "Select all"}</button>
      </div>
      <div className="mx-3 mt-2 h-1.5 overflow-hidden rounded-full bg-sunken" role="progressbar" aria-valuenow={value.length} aria-valuemin={0} aria-valuemax={all.length} aria-label="Modules selected"><div className="h-full rounded-full bg-brand transition-all" style={{ width: `${pct}%` }} /></div>
      <ul className="mt-2 divide-y divide-line">
        {options.map((o) => {
          const on = value.includes(o.value), [b, cls] = BADGE[o.badge ?? ""] ?? ["", ""];
          return (
            <li key={o.value}>
              <label className={`relative flex cursor-pointer items-start gap-3 px-3 py-2.5 hover:bg-sunken ${on ? "" : "opacity-80"}`} title={o.note}>
                <input type="checkbox" className="peer sr-only" checked={on} onChange={() => toggle(o.value)} aria-label={o.label} aria-describedby={`mod-${o.value}`} />
                <span aria-hidden className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border text-[10px] font-bold peer-focus-visible:ring-2 peer-focus-visible:ring-brand ${on ? "border-fg bg-fg text-lime" : "border-line-strong bg-white"}`}>{on ? "✓" : ""}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-fg">{o.label}{b && <span className={`rounded px-1.5 py-px font-mono text-[9.5px] font-medium uppercase tracking-wide ring-1 ring-inset ${cls}`}>{b}</span>}</span>
                  {o.hint && <span id={`mod-${o.value}`} className="block text-[11.5px] text-muted">{o.hint}</span>}
                  {on && o.note && <span className="mt-0.5 block font-mono text-[10.5px] text-subtle">{o.note}</span>}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------- the orchestrator panel: header, progress, setup cards ----------------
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
      <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[12px] bg-night text-lime shadow-[0_8px_18px_-10px_rgba(14,26,21,.7)]"><Icon d="spark" /></span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-display text-xl font-black uppercase leading-none text-fg" style={{ fontStretch: "82%" }}>AI Orchestrator</h2>
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${live ? "bg-[#e8f3c4] text-[#3e5110] ring-[#c2de63]" : "bg-white text-muted ring-line"}`} role="status">
            <span className={`h-1.5 w-1.5 rounded-full ${live ? "animate-pulse bg-[#6a8419]" : "bg-subtle"}`} />{live ? "Live" : "Ready"}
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
    <ol className="flex items-start border-b border-line px-5 py-3" aria-label="Progress">
      {STEPS.map((l, i) => {
        const done = i < step, cur = i === step;
        return (
          <li key={l} className={`flex items-start ${i < STEPS.length - 1 ? "flex-1" : ""}`} aria-current={cur ? "step" : undefined}>
            <div className="flex w-12 flex-col items-center gap-1">
              <span className={`grid h-7 w-7 place-items-center rounded-full font-mono text-xs font-semibold transition-colors ${cur ? "bg-night text-lime ring-4 ring-lime/60" : done ? "bg-brand text-night" : "bg-white text-subtle ring-1 ring-inset ring-line-strong"}`}>{done ? "✓" : i + 1}</span>
              <span className={`text-[11px] ${cur ? "font-semibold text-fg" : done ? "text-fg-2" : "text-subtle"}`}>{l}</span>
            </div>
            {i < STEPS.length - 1 && <span aria-hidden className={`mt-3.5 h-px flex-1 ${i < step ? "bg-brand" : "bg-line-strong"}`} />}
          </li>
        );
      })}
    </ol>
  );
}

function Greeting({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#e8f3c4] text-[#3e5110] ring-1 ring-inset ring-[#c2de63]"><Icon d="bot" /></span>
      <div className="min-w-0 rounded-[14px] rounded-tl-sm border border-line bg-white px-3.5 py-2.5 text-sm leading-relaxed text-fg shadow-xs">{children}</div>
    </div>
  );
}

/** A setup card: a header that opens and closes it (or always open), with an optional summary badge. */
function SetupCard({ icon, title, hint, badge, open, onToggle, children }: { icon: keyof typeof ICONS; title: string; hint?: string; badge?: string; open: boolean; onToggle?: () => void; children: ReactNode }) {
  const id = useId();
  const head = (<>
    <span className="text-fg"><Icon d={icon} /></span>
    <span className="flex-1 text-[15px] font-semibold text-fg">{title}{hint && <span className="ml-1.5 text-xs font-normal text-subtle">{hint}</span>}</span>
    {badge && <span className="max-w-[45%] truncate rounded-full bg-[#e8f3c4] px-2.5 py-0.5 text-xs font-medium text-[#3e5110] ring-1 ring-inset ring-[#c2de63]">{badge}</span>}
    {onToggle && <Icon d="chevron" className={`h-4 w-4 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />}
  </>);
  return (
    <section className="overflow-hidden rounded-[14px] border border-line bg-white shadow-xs">
      {onToggle
        ? <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-sunken/60" aria-expanded={open} aria-controls={id} onClick={onToggle}>{head}</button>
        : <div className="flex items-center gap-3 px-4 py-3">{head}</div>}
      {open && <div id={id} className="space-y-3 border-t border-line px-4 py-3">{children}</div>}
    </section>
  );
}

/** Radio cards (one choice, shown as cards). */
function ChoiceCards({ name, value, options, onChange, cols = 3 }: { name: string; value: string; options: { value: string; label: string; hint?: string }[]; onChange: (v: string) => void; cols?: number }) {
  return (
    <div role="radiogroup" className={`grid gap-2 ${cols === 3 ? "sm:grid-cols-3" : "sm:grid-cols-1"}`}>
      {options.map((o) => {
        const on = value === o.value;
        return (
          <label key={o.value} className={`relative flex cursor-pointer gap-2.5 rounded-[12px] p-3 ring-1 ring-inset transition-colors ${on ? "bg-[#f4f9e4] ring-2 ring-[#6a8419]" : "bg-white ring-line hover:bg-sunken/60"}`}>
            <input type="radio" name={name} className="peer sr-only" checked={on} onChange={() => onChange(o.value)} aria-label={o.hint ? `${o.label}: ${o.hint}` : o.label} />
            <span aria-hidden className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full ring-1 ring-inset peer-focus-visible:ring-2 peer-focus-visible:ring-brand ${on ? "bg-night ring-night" : "bg-white ring-line-strong"}`}>{on && <span className="h-1.5 w-1.5 rounded-full bg-lime" />}</span>
            <span className="min-w-0"><span className={`block text-sm font-semibold ${on ? "text-fg" : "text-fg-2"}`}>{o.label}</span>{o.hint && <span className="mt-0.5 block text-[11.5px] leading-snug text-muted">{o.hint}</span>}</span>
          </label>
        );
      })}
    </div>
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
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#3e5a0c]" checked={ok} onChange={(e) => setOk(e.target.checked)} required />
          <span>I own this website or have the owner&apos;s written permission to test it</span>
        </label>
      </SetupCard>
      {err && <p role="alert" className="rounded-sm border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}
      <button className="btn-primary w-full py-3 text-[15px]" disabled={busy || !ok || !url.trim()}>{busy ? "Checking the site…" : "Check the website"}</button>
      <p className="text-center text-[11px] text-subtle">One page load to see what the site has. Nothing runs until you press Run.</p>
    </form>
  );
}

type AuthMode = "none" | "login" | "signup";
/**
 * Step 1 with a session: the intake's questions as setup cards (website and permission, authentication, scan depth,
 * testing modules, advanced options). Run sends the answers and starts the test in one step.
 */
function SetupForm({ session, questions, preAuthorized, busy, onRun }: { session: TestSession; questions: Question[]; preAuthorized: boolean; busy: boolean; onRun: (a: Answers) => void }) {
  const q = (id: string) => questions.find((x) => x.id === id);
  const [a, setA] = useState<Answers>(() => Object.fromEntries(questions.flatMap((x): [string, unknown][] =>
    x.kind === "choice" && x.default ? [[x.id, x.default]] : x.kind === "multi" ? [[x.id, x.default ?? []]] : x.kind === "confirm" && x.id === "authorized" && preAuthorized ? [[x.id, true]] : [])));
  const set = (id: string, v: unknown) => setA((x) => ({ ...x, [id]: v }));
  const [auth, setAuth] = useState<AuthMode>("none"), [cred, setCred] = useState<Answers>({ mode: "new" });
  const [open, setOpen] = useState<Record<string, boolean>>({ website: !preAuthorized, auth: true, depth: false, modules: false, advanced: false });
  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const [problem, setProblem] = useState("");
  const modQ = q("modules"), depthQ = q("scanProfile"), flowsQ = q("flows"), orderQ = q("placeOrder"), textQ = q("expected");
  const known = new Set(["authorized", "credentials", "signup", "modules", "scanProfile", "flows", "placeOrder", "expected"]);
  const others = questions.filter((x) => !known.has(x.id));
  const optsOf = (x?: Question): Option[] => (x && "options" in x ? x.options : []);
  const mods = (a.modules as string[] | undefined) ?? [], modLabel = (id: string) => optsOf(modQ).find((o) => o.value === id)?.label ?? id;
  const depth = String(a.scanProfile ?? (depthQ && "default" in depthQ ? depthQ.default : "") ?? "");
  const runLabel = !modQ ? "Run test" : mods.length === 1 ? `Run ${modLabel(mods[0])}` : `Run ${mods.length} testing modules`;

  function submit() {
    const out: Answers = { ...a };
    if (q("credentials")) out.credentials = auth === "none" ? { mode: "skip" } : cred;
    if (q("signup")) out.signup = auth === "signup" ? "first" : "no";
    const missing = q("authorized") && out.authorized !== true ? "Confirm that you own the website or have permission to test it."
      : auth !== "none" && cred.mode === "new" && (!String(cred.username ?? "").trim() || !String(cred.password ?? "").trim()) ? "Enter the test account's email or user name and password, or choose No login."
      : auth !== "none" && cred.mode === "vault" && (!cred.usernameId || !cred.passwordId) ? "Pick the user name and the password from the vault."
      : modQ && !mods.length ? "Choose at least one testing module." : flowsQ && !((out.flows as string[]) ?? []).length ? "Choose at least one part of the site in Advanced options." : "";
    if (missing) { setProblem(missing); if (/permission/.test(missing)) setOpen((o) => ({ ...o, website: true })); if (/module/.test(missing)) setOpen((o) => ({ ...o, modules: true })); if (/Advanced/.test(missing)) setOpen((o) => ({ ...o, advanced: true })); return; }
    setProblem("");
    onRun(Object.fromEntries(Object.entries(out).filter(([k]) => questions.some((x) => x.id === k))));
  }

  return (
    <div className="space-y-3">
      {q("authorized") && (
        <SetupCard icon="globe" title="Website & Permission" badge={a.authorized === true ? "Permission confirmed" : undefined} open={open.website} onToggle={() => toggle("website")}>
          <label className="block text-sm font-medium text-fg-2">Website URL</label>
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"><Icon d="link" className="h-4 w-4" /></span>
            <input className="input pl-9 font-mono" value={session.intake.probe.finalUrl || session.target_url} readOnly aria-label="Website URL" />
          </div>
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-fg-2">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#3e5a0c]" checked={a.authorized === true} onChange={(e) => set("authorized", e.target.checked ? true : undefined)} />
            <span>I own this website or have the owner&apos;s written permission to test it</span>
          </label>
        </SetupCard>
      )}
      {q("credentials") && (
        <SetupCard icon="lock" title="Authentication" hint="(optional)" open={open.auth} onToggle={() => toggle("auth")} badge={auth === "none" ? "No login" : auth === "login" ? "Login only" : "Sign up + login"}>
          <ChoiceCards name="auth" value={auth} onChange={(v) => setAuth(v as AuthMode)} options={[
            { value: "none", label: "No login", hint: "Direct access, no credentials" },
            { value: "login", label: "Login only", hint: "With a test account" },
            { value: "signup", label: "Sign up + login", hint: "Creates it first" },
          ]} />
          {auth !== "none" && <CredentialField value={cred} onChange={setCred} />}
        </SetupCard>
      )}
      {depthQ && depthQ.kind === "choice" && (
        <SetupCard icon="layers" title="Scan depth" badge={depth ? depth[0].toUpperCase() + depth.slice(1) : undefined} open={open.depth} onToggle={() => toggle("depth")}>
          <ChoiceCards name="depth" cols={1} value={depth} onChange={(v) => set("scanProfile", v)}
            options={depthQ.options.map((o) => { const [label, ...rest] = o.label.split(": "); return { value: o.value, label, hint: rest.join(": ") }; })} />
        </SetupCard>
      )}
      {modQ && modQ.kind === "multi" && (
        <SetupCard icon="flask" title="Testing modules" badge={mods.length === 1 ? modLabel(mods[0]).replace(/ testing$/i, "") : `${mods.length} selected`} open={open.modules} onToggle={() => toggle("modules")}>
          <ModulePicker options={modQ.options} value={mods} onChange={(v) => set("modules", v)} />
        </SetupCard>
      )}
      {(flowsQ || orderQ || textQ || others.length > 0) && (
        <SetupCard icon="sliders" title="Advanced options" open={open.advanced} onToggle={() => toggle("advanced")}>
          {[flowsQ, orderQ, ...others, textQ].filter((x): x is Question => !!x).map((x) => (
            <fieldset key={x.id} className="space-y-1.5">
              <legend className="mb-1 text-xs font-medium text-fg-2">{x.prompt}</legend>
              {x.kind === "choice" && x.options.map((o) => <label key={o.value} className="flex items-start gap-2 text-xs text-fg-2"><input type="radio" className="mt-0.5 accent-[#3e5a0c]" name={x.id} checked={a[x.id] === o.value} onChange={() => set(x.id, o.value)} />{o.label}</label>)}
              {x.kind === "multi" && x.options.map((o) => { const cur = (a[x.id] as string[]) ?? []; return <label key={o.value} className="flex items-start gap-2 text-xs text-fg-2"><input type="checkbox" className="mt-0.5 accent-[#3e5a0c]" checked={cur.includes(o.value)} onChange={(e) => set(x.id, e.target.checked ? [...cur, o.value] : cur.filter((y) => y !== o.value))} />{o.label}</label>; })}
              {x.kind === "text" && <textarea className="input min-h-[52px]" placeholder={x.placeholder} value={(a[x.id] as string) ?? ""} onChange={(e) => set(x.id, e.target.value)} />}
              {x.kind === "confirm" && <label className="flex items-start gap-2 text-xs text-fg-2"><input type="checkbox" className="mt-0.5" checked={a[x.id] === true} onChange={(e) => set(x.id, e.target.checked ? true : undefined)} />Yes, I confirm</label>}
            </fieldset>
          ))}
        </SetupCard>
      )}
      {problem && <p role="alert" className="rounded-sm border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{problem}</p>}
      <button type="button" className="btn-primary flex w-full items-center justify-center gap-2 py-3 text-[15px]" disabled={busy} onClick={submit}>
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden><path d="M8 5v14l11-7z" /></svg>{busy ? "Starting…" : runLabel}
      </button>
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

export function ChatPane({ session, live, onSession, onNew }: { session?: TestSession; live: Live; onSession: (s: TestSession) => void; onNew: () => void }) {
  const [text, setText] = useState(""); const [preAuth, setPreAuth] = useState(false);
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
    <section className="relative flex min-h-0 flex-1 flex-col border-r border-line bg-[#fbfcf8]"
      onDragOver={(e) => { if (session && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDrag(false); }}
      onDrop={(e) => { if (!session) return; e.preventDefault(); setDrag(false); addFiles(Array.from(e.dataTransfer.files)); }}>
      {drag && <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-brand bg-ink/80 text-sm text-blue-700">Drop images to attach (PNG, JPG, WEBP)</div>}
      <OrchestratorHeader session={session} onNew={onNew} />
      <Stepper step={stepOf(session)} />
      {!session ? (
        <StartCard busy={busy} err={err} onStart={(u, ok) => { setPreAuth(ok); void run(() => api<TestSession>("/sessions", { body: { url: u } })); }} />
      ) : (<>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {setup && <Greeting>{firstAi?.body.text ?? "I checked the site. Choose what to test, then press Run."}</Greeting>}
          {setup && <SetupForm key={pending.map((q) => q.id).join()} session={session} questions={pending} preAuthorized={preAuth} busy={busy} onRun={(a) => void runSetup(a)} />}
          {session.messages.filter((m) => !(setup && m.id <= (firstAi?.id ?? -1)) && !(setup && m.role === "ai" && m.body.questions)).map((m) => {
            const lr = live.replies[m.id], streamed = m.body.pending && lr && lr.text.length > (m.body.text ?? "").length ? lr.text : m.body.text;
            const status = m.body.pending ? lr?.status ?? m.body.status : undefined, since = m.body.timing ? Date.parse(m.body.timing.receivedAt) : undefined;
            return (
              <div key={m.id} className={m.role === "user" ? "flex justify-end" : ""}>
                <div className={`max-w-[92%] rounded-lg px-3 py-2 text-sm ${m.role === "user" ? "bg-night text-[#eef3ea]" : m.role === "system" ? "w-full border border-dashed border-line text-xs text-muted" : m.body.help ? "border border-amber-400/60 bg-amber-500/10 text-amber-100" : "bg-sunken text-fg"}`}>
                  {m.role === "ai" && <div className={`mb-0.5 text-[10px] font-semibold uppercase tracking-wider ${m.body.help ? "text-amber-700" : "text-blue-700"}`}>{m.body.help ? "AI needs a hint" : "AI"}</div>}
                  {m.body.hint && <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-blue-100/80">Hint for the AI</div>}
                  {m.body.attachments?.length ? <Thumbs sid={session.id} items={m.body.attachments} /> : null}
                  {streamed && <p className="whitespace-pre-wrap">{streamed}{m.body.pending && <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-blue-300 align-middle" />}</p>}
                  {m.body.pending && (
                    <div className="mt-1 flex items-center gap-2 text-xs text-blue-200/90" role="status" aria-live="polite">
                      <span className="h-2 w-2 animate-ping rounded-full bg-blue-300" />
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
              <div className="max-w-[92%] rounded-lg bg-night/80 px-3 py-2 text-sm text-[#eef3ea]">
                {sending.files.length > 0 && <div className="mb-1.5 flex flex-wrap gap-1.5">{sending.files.map((f) => <img key={f.key} src={f.preview} alt={f.name} className="h-16 w-16 rounded-sm object-cover opacity-80" />)}</div>}
                {sending.text && <p className="whitespace-pre-wrap">{sending.text}</p>}
                <p className="mt-0.5 text-[10px] text-blue-100/80">Sending…</p>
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
        <form className={`border-t p-3 ${stuck || openInputs ? "border-amber-400/60 bg-amber-500/5" : "border-line"}`} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          {running && live.ai && <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-violet-700" role="status"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />AI is thinking · {live.ai.label} · <span className="font-mono">{clock(now - live.ai.since)}</span></p>}
          {openInputs && <p className="mb-1.5 text-[11px] text-amber-200">The AI is waiting for form values: use the form above, or type them separated by commas in this order: {openInputs.body.inputRequest!.fields.map((f) => f.label).join(", ")}. Type “skip” to let it choose.</p>}
          {running && !openInputs && <p className="mb-1.5 text-[11px] text-muted">{stuck ? "The AI is waiting for your answer." : "AI confused or slow? Tell it what to do. It stops its current task and does yours next."}</p>}
          {files.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {files.map((f) => (
                <div key={f.key} className="relative">
                  <button type="button" title="Replace this image" onClick={() => { replaceKey.current = f.key; picker.current?.click(); }} className="block">
                    <img src={f.preview} alt={f.name} className={`h-14 w-14 rounded-sm border object-cover ${f.state === "error" ? "border-red-400 opacity-50" : "border-line"} ${f.state === "ready" ? "" : "opacity-70"}`} />
                  </button>
                  {(f.state === "preparing" || f.state === "uploading") && <span className="absolute inset-0 flex items-center justify-center rounded-sm bg-ink/50 text-[9px] text-fg">{f.state === "preparing" ? "preparing…" : "uploading…"}</span>}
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
