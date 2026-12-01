"use client";
import { useEffect, useRef, useState } from "react";
import { api, type Question, type TestSession, type VaultItem } from "@/lib/api";

type Answers = Record<string, unknown>;

function Checklist({ s }: { s?: TestSession }) {
  const a = s?.intake.answers ?? {}, p = s?.intake.probe;
  const cred = a.credentials as { mode?: string } | undefined;
  const items: [string, "done" | "todo" | "active" | "fail" | "skip"][] = [
    ["URL validated", !p ? "todo" : p.error || p.status >= 400 ? "fail" : "done"],
    ["Authorization confirmed", a.authorized ? "done" : "todo"],
    ["Credentials set", !s?.intake.questions.some((q) => q.id === "credentials") ? "skip" : cred?.mode === "vault" ? "done" : cred?.mode === "skip" ? "skip" : "todo"],
    ["Scope chosen", a.flows ? "done" : "todo"],
    ["Browser active", s?.state === "running" ? "active" : ["completed", "defect_detected"].includes(s?.state ?? "") ? "done" : "todo"],
  ];
  const icon = { done: ["✓", "text-emerald-400"], todo: ["○", "text-slate-600"], active: ["◐", "text-amber-300 animate-pulse"], fail: ["✕", "text-red-400"], skip: ["–", "text-slate-500"] } as const;
  return (
    <ul className="grid grid-cols-2 gap-x-3 gap-y-1 border-b border-line px-4 py-2.5 text-xs">
      {items.map(([label, st]) => <li key={label} className="flex items-center gap-1.5"><span className={`w-3 text-center font-mono ${icon[st][1]}`}>{icon[st][0]}</span><span className={st === "todo" ? "text-slate-500" : "text-slate-300"}>{label}</span></li>)}
    </ul>
  );
}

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
          <p className="text-[11px] text-slate-500">Saved encrypted (AES-256-GCM) in this workspace's vault as label.name / label.username / label.password. Use a test account, never a real one.</p>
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
          {!users.length && <p className="col-span-2 text-[11px] text-slate-500">The vault has no user names yet.</p>}
        </div>
      )}
    </div>
  );
}

function QuestionForm({ questions, onSubmit, busy }: { questions: Question[]; onSubmit: (a: Answers) => void; busy: boolean }) {
  const [a, setA] = useState<Answers>(() => Object.fromEntries(questions.flatMap((q): [string, unknown][] =>
    q.kind === "choice" && q.default ? [[q.id, q.default]] : q.kind === "multi" ? [[q.id, q.default ?? []]] : q.kind === "credential" ? [[q.id, { mode: "new" }]] : [])));
  const set = (id: string, v: unknown) => setA((x) => ({ ...x, [id]: v }));
  return (
    <form className="mt-2 space-y-3 rounded-md border border-line bg-ink/60 p-3" onSubmit={(e) => { e.preventDefault(); onSubmit(a); }}>
      {questions.map((q) => (
        <fieldset key={q.id} className="space-y-1.5">
          <legend className="mb-1 text-xs font-medium text-slate-300">{q.prompt}{q.required && q.kind !== "confirm" && <span className="text-red-400"> *</span>}</legend>
          {q.kind === "confirm" && <label className="flex items-start gap-2 text-xs text-slate-300"><input type="checkbox" className="mt-0.5" checked={a[q.id] === true} onChange={(e) => set(q.id, e.target.checked ? true : undefined)} />Yes, I confirm</label>}
          {q.kind === "choice" && q.options.map((o) => <label key={o.value} className="flex items-center gap-2 text-xs"><input type="radio" name={q.id} checked={a[q.id] === o.value} onChange={() => set(q.id, o.value)} />{o.label}</label>)}
          {q.kind === "multi" && q.options.map((o) => {
            const cur = (a[q.id] as string[]) ?? [];
            return <label key={o.value} className="flex items-center gap-2 text-xs"><input type="checkbox" checked={cur.includes(o.value)} onChange={(e) => set(q.id, e.target.checked ? [...cur, o.value] : cur.filter((x) => x !== o.value))} />{o.label}</label>;
          })}
          {q.kind === "text" && <textarea className="input min-h-[52px]" placeholder={q.placeholder} value={(a[q.id] as string) ?? ""} onChange={(e) => set(q.id, e.target.value)} />}
          {q.kind === "credential" && <CredentialField value={(a[q.id] as Answers) ?? {}} onChange={(v) => set(q.id, v)} />}
        </fieldset>
      ))}
      <button className="btn-primary w-full" disabled={busy}>{busy ? "Saving…" : "Send answers"}</button>
    </form>
  );
}

export function ChatPane({ session, onSession, onNew }: { session?: TestSession; onSession: (s: TestSession) => void; onNew: () => void }) {
  const [url, setUrl] = useState(""); const [text, setText] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ behavior: "smooth" }); }, [session?.messages.length]);

  async function run(fn: () => Promise<TestSession>) {
    setBusy(true); setErr("");
    try { onSession(await fn()); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  const pending = session ? session.intake.questions.filter((q) => session.intake.answers[q.id] === undefined) : [];
  const lastAsk = session ? [...session.messages].reverse().find((m) => m.role === "ai") : undefined;
  const running = session?.state === "queued" || session?.state === "running";
  const stuck = running && !!lastAsk?.body.help && session!.messages.at(-1) === lastAsk; // the AI's question is the newest message
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (stuck) input.current?.focus(); }, [stuck]);

  return (
    <section className="flex min-h-0 flex-1 flex-col border-r border-line bg-panel/40">
      <div className="pane-title"><span>1 · AI Orchestrator &amp; Intake</span>{session && <button className="normal-case tracking-normal text-blue-400 hover:text-blue-300" onClick={onNew}>+ New session</button>}</div>
      {!session ? (
        <form className="space-y-3 p-4" onSubmit={(e) => { e.preventDefault(); run(() => api<TestSession>("/sessions", { body: { url } })); }}>
          <label className="label" htmlFor="target">Target URL</label>
          <input id="target" className="input font-mono" placeholder="https://staging.example.com" value={url} onChange={(e) => setUrl(e.target.value)} required />
          <p className="text-xs text-slate-500">Only test sites you own or have written permission to test. I will load the page once and ask a few questions before anything runs.</p>
          {err && <p role="alert" className="text-sm text-red-300">{err}</p>}
          <button className="btn-primary w-full" disabled={busy}>{busy ? "Checking the site…" : "Start intake"}</button>
        </form>
      ) : (<>
        <Checklist s={session} />
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {session.messages.map((m) => (
            <div key={m.id} className={m.role === "user" ? "flex justify-end" : ""}>
              <div className={`max-w-[92%] rounded-lg px-3 py-2 text-sm ${m.role === "user" ? "bg-brand/90 text-white" : m.role === "system" ? "w-full border border-dashed border-line text-xs text-slate-400" : m.body.help ? "border border-amber-400/60 bg-amber-500/10 text-amber-100" : "bg-panel text-slate-200"}`}>
                {m.role === "ai" && <div className={`mb-0.5 text-[10px] font-semibold uppercase tracking-wider ${m.body.help ? "text-amber-300" : "text-blue-300"}`}>{m.body.help ? "AI needs a hint" : "AI"}</div>}
                {m.body.hint && <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-blue-100/80">Hint for the AI</div>}
                <p className="whitespace-pre-wrap">{m.body.text}</p>
                {m === lastAsk && session.state === "clarifying" && pending.length > 0 && (
                  <QuestionForm key={pending.map((q) => q.id).join()} questions={pending} busy={busy} onSubmit={(a) => run(() => api<TestSession>(`/sessions/${session.id}/answers`, { body: { answers: a } }))} />
                )}
              </div>
            </div>
          ))}
          {(session.state === "queued" || session.state === "running") && <button className="btn-danger w-full" disabled={busy} onClick={() => run(() => api<TestSession>(`/sessions/${session.id}/cancel`, { method: "POST" }))}>Cancel run</button>}
          {session.state === "ready" && <button className="btn-primary w-full" disabled={busy} onClick={() => run(() => api<TestSession>(`/sessions/${session.id}/start`, { method: "POST" }))}>Start run</button>}
          {err && <p role="alert" className="rounded border border-crimson/40 bg-crimson/10 px-3 py-2 text-sm text-red-300">{err}</p>}
          <div ref={end} />
        </div>
        <form className={`border-t p-3 ${stuck ? "border-amber-400/60 bg-amber-500/5" : "border-line"}`} onSubmit={(e) => { e.preventDefault(); if (text.trim()) run(() => api<TestSession>(`/sessions/${session.id}/messages`, { body: { text } })).then(() => setText("")); }}>
          {running && <p className="mb-1.5 text-[11px] text-slate-400">{stuck ? "The AI is waiting for your hint." : "AI confused? Tell it what to do next. It reads your hint before its next step."}</p>}
          <div className="flex gap-2">
            <input ref={input} className="input" aria-label={running ? "Hint for the AI agent" : "Message"} placeholder={running ? "Hint for the AI, e.g. click “Login Here” first…" : "Message the orchestrator…"} value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} />
            <button className="btn-primary" disabled={busy || !text.trim()} aria-label={running ? "Send hint" : "Send"}>→</button>
          </div>
        </form>
      </>)}
    </section>
  );
}
