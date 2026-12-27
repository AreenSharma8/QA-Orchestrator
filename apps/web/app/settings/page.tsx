"use client";
import { useState } from "react";
import Link from "next/link";
import { api, type GridSettings, type Member, type Me, type Role, type VaultItem } from "@/lib/api";
import { BrowserIcon } from "@/components/browser-icons";
import { browserLabel } from "@/components/grid-view";
import { PasswordGate, useMe, AppShell } from "@/components/shell";
import { Boundary, EmptyState, Load, useResource } from "@/components/states";

/**
 * Settings: every section loads on its own and always shows one clear state: a skeleton while loading, its content,
 * an empty state with the next step, or the error in place with a retry. A failing section never hides the others.
 */
const SECTIONS: [string, string][] = [["vault", "Test data"], ["members", "Members"], ["sites", "Allowed sites"], ["browser", "Browser"], ["database", "Database"], ["monitoring", "Monitoring"], ["jira", "Jira"], ["account", "Account"], ["workspaces", "Workspaces"]];

function Section({ id, title, desc, children }: { id: string; title: string; desc: string; children: React.ReactNode }) {
  return (
    <section id={id} className="card scroll-mt-32 p-5 sm:p-6">
      <h2 className="text-lg">{title}</h2>
      <p className="mb-5 mt-1 text-sm text-muted">{desc}</p>
      <Boundary what={title.toLowerCase()} compact>{children}</Boundary>
    </section>
  );
}
const Err = ({ m }: { m: string }) => (m ? <p role="alert" className="mt-3 rounded-[10px] border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{m}</p> : null);
const Ok = ({ m }: { m: string }) => (m ? <p role="status" className="mt-3 text-sm text-emerald-700">{m}</p> : null);
const th = "px-3 py-2 text-left text-[12px] font-medium text-subtle";

function Vault() {
  const r = useResource<VaultItem[]>("/vault");
  const [f, setF] = useState({ name: "", kind: "other", value: "" }); const [err, setErr] = useState("");
  async function add(e: React.FormEvent) { e.preventDefault(); setErr(""); try { await api("/vault", { body: f }); setF({ ...f, name: "", value: "" }); r.reload(); } catch (x) { setErr((x as Error).message); } }
  async function del(id: string) { if (!confirm("Delete this secret? Runs that use it will lose the value.")) return; try { await api(`/vault/${id}`, { method: "DELETE" }); r.reload(); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section id="vault" title="Test credentials & test data" desc="Name any value the tests need (address.pincode, phone.number, admin.password). The AI agent types each one by its name as {{name}}; it sees names, never values. Stored with AES-256-GCM; only a masked hint is shown again. Use test values only.">
      <Load r={r} what="the test data" empty={(d) => !d.length && <EmptyState title="Nothing stored yet">Add a test value below, for example <code className="font-mono">shop.password</code>, and use it in a session as <code className="font-mono">{"{{shop.password}}"}</code>.</EmptyState>}>
        {(items) => (
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[520px] text-sm"><thead className="bg-sunken"><tr><th className={th}>Name</th><th className={th}>Kind</th><th className={th}>Hint</th><th /></tr></thead>
              <tbody>{items.filter((v) => v.name !== "data.connection").map((v) => <tr key={v.id} className="border-t border-line"><td className="px-3 py-2 font-mono text-xs text-fg">{v.name} <span className="text-subtle">→ {`{{${v.name}}}`}</span></td><td className="px-3 text-muted">{v.kind}</td><td className="px-3 font-mono text-xs text-muted">{v.hint}</td><td className="px-3 text-right"><button className="text-xs font-semibold text-red-700 hover:underline" onClick={() => del(v.id)}>Delete</button></td></tr>)}</tbody>
            </table>
          </div>
        )}
      </Load>
      <form onSubmit={add} className="mt-4 grid gap-2 sm:grid-cols-[1fr_140px_1fr_auto]">
        <input className="input font-mono" placeholder="name (e.g. address.pincode)" aria-label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
        <select className="input" aria-label="Kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{([["other", "test data"], ["username", "username"], ["password", "password"], ["token", "token / code"]] as const).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <input className="input" aria-label="Value" type={f.kind === "password" || f.kind === "token" ? "password" : "text"} autoComplete="off" placeholder="value" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} required />
        <button className="btn-primary">Save</button>
      </form>
      <Err m={err} />
    </Section>
  );
}

function Members({ me }: { me: Me }) {
  const r = useResource<Member[]>("/members");
  const [f, setF] = useState({ email: "", name: "", role: "member" as Role, auth: "password", tempPassword: "" }); const [err, setErr] = useState("");
  const admin = me.user.role !== "member", myId = me.user.id;
  const act = (fn: () => Promise<unknown>) => async () => { setErr(""); try { await fn(); r.reload(); } catch (x) { setErr((x as Error).message); } };
  async function invite(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    try { await api("/members", { body: { email: f.email, name: f.name, role: f.role, tempPassword: f.auth === "password" ? f.tempPassword : undefined } }); setF({ ...f, email: "", name: "", tempPassword: "" }); r.reload(); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <Section id="members" title="Members & roles" desc="Owners manage everything, admins manage members and settings, members run tests. Invite with a temporary password or as SSO-only.">
      <Load r={r} what="the members">
        {(rows) => (
          <ul className="divide-y divide-line rounded-xl border border-line">
            {rows.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5 text-sm">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-bold text-brand-deep">{m.name.slice(0, 1).toUpperCase()}</span>
                <div className="min-w-0 flex-1"><div className="font-semibold text-fg">{m.name}{m.id === myId ? <span className="font-normal text-subtle"> (you)</span> : null}</div><div className="truncate text-xs text-subtle">{m.email} · {[m.has_password && "password", m.sso && "SSO"].filter(Boolean).join(" + ") || "SSO (pending first sign-in)"}</div></div>
                {admin && m.id !== myId ? (
                  <select aria-label={`Role of ${m.email}`} className="rounded-full border border-line-strong bg-surface px-3 py-1 text-sm" value={m.role} onChange={(e) => act(() => api(`/members/${m.id}`, { method: "PATCH", body: { role: e.target.value } }))()}>
                    {(["owner", "admin", "member"] as Role[]).map((x) => <option key={x}>{x}</option>)}
                  </select>) : <span className="badge bg-slate-100 text-fg-2">{m.role}</span>}
                {admin && m.id !== myId && <button className="text-xs font-semibold text-red-700 hover:underline" onClick={() => confirm(`Remove ${m.email} from this workspace?`) && act(() => api(`/members/${m.id}`, { method: "DELETE" }))()}>Remove</button>}
              </li>
            ))}
          </ul>
        )}
      </Load>
      {admin ? (
        <form onSubmit={invite} className="mt-4 space-y-3">
          <div className="grid gap-2 sm:grid-cols-[1fr_1fr_130px]">
            <input className="input" type="email" aria-label="Email" placeholder="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required />
            <input className="input" aria-label="Name" placeholder="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            <select className="input" aria-label="Role" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as Role })}>{(me.user.role === "owner" ? ["member", "admin", "owner"] : ["member", "admin"]).map((x) => <option key={x}>{x}</option>)}</select>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.auth === "password"} onChange={() => setF({ ...f, auth: "password" })} />Temporary password</label>
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.auth === "sso"} onChange={() => setF({ ...f, auth: "sso" })} />SSO only</label>
            {f.auth === "password" && <input className="input w-full sm:max-w-xs" type="password" aria-label="Temporary password" autoComplete="new-password" placeholder="temporary password (10+ chars)" value={f.tempPassword} onChange={(e) => setF({ ...f, tempPassword: e.target.value })} required minLength={10} />}
            <button className="btn-primary sm:ml-auto">Invite</button>
          </div>
        </form>
      ) : <p className="mt-4 text-sm text-muted">Only owners and admins can invite people.</p>}
      <Err m={err} />
    </Section>
  );
}

interface ScopeDomain { host: string; confirmed_by_email: string | null; confirmed_at: string; source: string }
function AllowedSites({ canEdit }: { canEdit: boolean }) {
  const r = useResource<ScopeDomain[]>("/settings/domains");
  const [host, setHost] = useState(""); const [ok, setOk] = useState(false); const [err, setErr] = useState("");
  async function add(e: React.FormEvent) { e.preventDefault(); setErr(""); try { await api("/settings/domains", { body: { host, confirm: ok } }); setHost(""); setOk(false); r.reload(); } catch (x) { setErr((x as Error).message); } }
  async function del(h: string) { if (!confirm(`Remove ${h}? Queued runs against it will not start.`)) return; setErr(""); try { await api(`/settings/domains/${encodeURIComponent(h)}`, { method: "DELETE" }); r.reload(); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section id="sites" title="Allowed sites" desc="Runs, including the OWASP ZAP security scan, only start against these sites. A site is added when an owner or admin confirms they own it or have the owner's written permission, here or in a session's first question.">
      <Load r={r} what="the allowed sites" empty={(d) => !d.length && <EmptyState title="No sites yet">{canEdit ? "Add a site you own below, or confirm one in a session's first question." : "An owner or admin adds sites here or in a session."}</EmptyState>}>
        {(rows) => (
          <ul className="divide-y divide-line rounded-xl border border-line">
            {rows.map((d) => (
              <li key={d.host} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
                <span className="font-mono font-semibold text-fg">{d.host}</span>
                <span className="text-xs text-subtle">confirmed {d.confirmed_by_email ? `by ${d.confirmed_by_email} ` : ""}on {new Date(d.confirmed_at).toLocaleDateString()}{d.source === "backfill" ? " (from an earlier session)" : d.source === "intake" ? " (in a session)" : ""}</span>
                {canEdit && <button className="ml-auto text-xs font-semibold text-muted hover:text-red-700" onClick={() => del(d.host)}>Remove</button>}
              </li>
            ))}
          </ul>
        )}
      </Load>
      {canEdit && (
        <form onSubmit={add} className="mt-4 space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row"><input className="input" placeholder="shop.example.com" value={host} onChange={(e) => setHost(e.target.value)} aria-label="Site host name" /><button className="btn-primary shrink-0" disabled={!host.trim() || !ok}>Add site</button></div>
          <label className="flex items-start gap-2 text-xs text-muted"><input type="checkbox" className="mt-0.5" checked={ok} onChange={(e) => setOk(e.target.checked)} />I own this site or have the owner's written permission to test it.</label>
        </form>
      )}
      <Err m={err} />
    </Section>
  );
}

type Profiles = { profile: string; profiles: { name: string; width: number; height: number; mobile: boolean }[] };
function BrowserProfile({ canEdit }: { canEdit: boolean }) {
  const r = useResource<Profiles>("/settings/browser"); const [err, setErr] = useState("");
  async function pick(profile: string) { setErr(""); try { await api("/settings/browser", { method: "PUT", body: { profile } }); r.reload(); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section id="browser" title="Browsers & screen sizes" desc="The screen size of the main run, and the cross-browser grid that checks the same pages in other browsers and sizes. Admins can change these.">
      <Load r={r} what="the browser profiles" rows={2}>
        {(data) => (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="Viewport profile">
            {data.profiles.map((p) => (
              <label key={p.name} className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-sm transition ${data.profile === p.name ? "border-brand bg-gradient-to-b from-white to-brand-soft text-fg shadow-[inset_0_0_0_1px_var(--color-brand)]" : "border-line text-fg-2 hover:bg-sunken"} ${!canEdit ? "cursor-default" : ""}`}>
                <input type="radio" name="profile" checked={data.profile === p.name} disabled={!canEdit} onChange={() => pick(p.name)} />
                <span className="font-semibold capitalize">{p.name}</span><span className="ml-auto font-mono text-xs text-fg-2">{p.width}×{p.height}</span>
              </label>
            ))}
          </div>
        )}
      </Load>
      <Err m={err} />
      <CrossBrowserGrid canEdit={canEdit} />
    </Section>
  );
}

/** The cross-browser grid: which browsers and screen sizes every run also checks, each in its own sandbox. */
function CrossBrowserGrid({ canEdit }: { canEdit: boolean }) {
  const r = useResource<GridSettings>("/settings/grid"); const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  async function save(patch: Partial<GridSettings>) { setErr(""); setMsg(""); try { await api("/settings/grid", { method: "PUT", body: patch }); setMsg("Saved"); r.reload(); } catch (x) { setErr((x as Error).message); } }
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  return (
    <div className="mt-6 border-t border-line pt-5">
      <h3 className="text-sm">Cross-browser grid</h3>
      <p className="mb-3 mt-1 text-sm text-muted">After each run, the pages it visited are opened in every browser and screen size chosen here, at the same time. Each one runs in its own sandbox, so nothing one browser does can affect another. Issues found there are added to the run.</p>
      <Load r={r} what="the grid settings" rows={2}>
        {(g) => (
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={g.enabled} disabled={!canEdit} onChange={(e) => save({ enabled: e.target.checked })} /><span className="font-semibold text-fg">Run the grid after every run</span></label>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Browsers">
              {g.options.browsers.map((b) => (
                <label key={b} className={`relative flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition ${g.browsers.includes(b) ? "border-brand bg-gradient-to-b from-white to-brand-soft text-fg" : "border-line text-fg-2 hover:bg-sunken"}`}>
                  <input type="checkbox" className="sr-only" checked={g.browsers.includes(b)} disabled={!canEdit || !g.enabled} onChange={() => save({ browsers: toggle(g.browsers, b) })} />
                  <BrowserIcon name={browserLabel(b) as never} size={16} />{browserLabel(b)}
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Screen sizes">
              {(g.options.viewports as GridSettings["viewports"]).map((v) => (
                <label key={v} className={`relative flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm capitalize transition ${g.viewports.includes(v) ? "border-brand bg-gradient-to-b from-white to-brand-soft text-fg" : "border-line text-fg-2 hover:bg-sunken"}`}>
                  <input type="checkbox" className="sr-only" checked={g.viewports.includes(v)} disabled={!canEdit || !g.enabled} onChange={() => save({ viewports: toggle(g.viewports, v) })} />{v}
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <label className="flex items-center gap-2">At the same time <select className="rounded-full border border-line-strong bg-surface px-2.5 py-1" value={g.concurrency} disabled={!canEdit || !g.enabled} onChange={(e) => save({ concurrency: Number(e.target.value) })}>{[1, 2, 3, 4, 6].map((n) => <option key={n}>{n}</option>)}</select></label>
              <label className="flex items-center gap-2">Pages per run <select className="rounded-full border border-line-strong bg-surface px-2.5 py-1" value={g.maxPages} disabled={!canEdit || !g.enabled} onChange={(e) => save({ maxPages: Number(e.target.value) })}>{[1, 2, 4, 6, 10].map((n) => <option key={n}>{n}</option>)}</select></label>
              <span className="text-muted">{g.browsers.length * g.viewports.length} cell(s) per run</span>
            </div>
            <p className={`rounded-xl px-3 py-2 text-sm ${g.isolation.tier === "local" ? "bg-amber-100 text-amber-700" : "bg-brand-soft text-brand-deep"}`}>
              Isolation on this machine: <b className="font-semibold">{g.isolation.tier === "microvm" ? "one microVM per cell" : g.isolation.tier === "docker" ? "one hardened container per cell" : "one local process per cell (not sandboxed)"}</b>.
              {g.isolation.tier === "docker" ? " A microVM per cell needs a Linux host with KVM; containers give each cell its own network, egress proxy, profile and limits." : g.isolation.tier === "local" ? ` ${g.isolation.note ?? ""}` : ""}
            </p>
          </div>
        )}
      </Load>
      <Ok m={msg} /><Err m={err} />
    </div>
  );
}

interface Schedule { id: string; session_id: string; every_minutes: number; enabled: boolean; next_due_at: string; last_note: string | null; target_url?: string }
interface Alert { id: string; title: string; state: "open" | "resolved"; project: string; seen: number; opened_at: string }
/** Monitoring (scheduled read-only runs and alerts on confirmed failures): see what runs on a schedule and where alerts go. */
function Monitoring({ canEdit }: { canEdit: boolean }) {
  const sch = useResource<Schedule[]>("/schedules"), al = useResource<Alert[]>("/alerts?state=open"), hook = useResource<{ webhook?: string; emails?: string[]; mail?: boolean }>("/settings/alerts");
  const [mails, setMails] = useState<string>();
  const [url, setUrl] = useState<string>(); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const act = (fn: () => Promise<unknown>) => async () => { setErr(""); setMsg(""); try { await fn(); sch.reload(); } catch (x) { setErr((x as Error).message); } };
  async function saveHook(e: React.FormEvent) { e.preventDefault(); setErr(""); setMsg(""); try { await api("/settings/alerts", { body: { webhook: (url ?? hook.data?.webhook ?? "").trim() || null } }); setMsg("Saved"); hook.reload(); } catch (x) { setErr((x as Error).message); } }
  async function saveMails(e: React.FormEvent) { e.preventDefault(); setErr(""); setMsg(""); try { await api("/settings/alerts", { body: { emails: (mails ?? hook.data?.emails?.join(", ") ?? "").split(/[\s,;]+/).filter(Boolean) } }); setMsg("Saved"); setMails(undefined); hook.reload(); } catch (x) { setErr((x as Error).message); } }
  async function testMail() { setErr(""); setMsg(""); try { const r = await api<{ sent: number }>("/settings/alerts/test", { method: "POST" }); setMsg(`Test sent to ${r.sent} address${r.sent === 1 ? "" : "es"}`); } catch (x) { setErr((x as Error).message); } }
  const host = (u?: string) => { try { return u ? new URL(u).host : "?"; } catch { return u; } };
  return (
    <Section id="monitoring" title="Monitoring" desc="Scheduled runs repeat a planned session as read-only checks (public pages only: no login, sign-up, cart or order). An alert opens only when the same problem shows up in 2 of the last 3 runs, and closes after 2 clean runs.">
      <h3 className="mb-2 text-sm">Schedules</h3>
      <Load r={sch} what="the schedules" rows={2} empty={(d) => !d.length && <EmptyState title="No schedules yet" action={<Link href="/" className="btn-ghost">Open the workspace</Link>}>Plan a session in the workspace, then schedule it through the API (<code className="font-mono">POST /api/schedules</code>).</EmptyState>}>
        {(rows) => (
          <ul className="divide-y divide-line rounded-xl border border-line">
            {rows.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
                <span className="font-mono font-semibold text-fg">{host(s.target_url)}</span>
                <span className="badge bg-slate-100 text-fg-2">every {s.every_minutes >= 60 ? `${Math.round(s.every_minutes / 60)} h` : `${s.every_minutes} min`}</span>
                <span className={`badge ${s.enabled ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-muted"}`}>{s.enabled ? "on" : "paused"}</span>
                <span className="text-xs text-subtle">{s.enabled ? `next ${new Date(s.next_due_at).toLocaleString()}` : ""}{s.last_note ? ` · ${s.last_note}` : ""}</span>
                <span className="ml-auto flex gap-3">
                  <button className="text-xs font-semibold text-blue-700 hover:underline" onClick={act(() => api(`/schedules/${s.id}`, { body: { enabled: !s.enabled } }))}>{s.enabled ? "Pause" : "Resume"}</button>
                  <button className="text-xs font-semibold text-red-700 hover:underline" onClick={() => confirm("Delete this schedule?") && act(() => api(`/schedules/${s.id}`, { method: "DELETE" }))()}>Delete</button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Load>
      <h3 className="mb-2 mt-6 text-sm">Open alerts</h3>
      <Load r={al} what="the alerts" rows={1} empty={(d) => !d.length && <p className="rounded-xl border border-line px-3 py-3 text-sm text-muted">No open alerts. Nothing has failed twice in a row.</p>}>
        {(rows) => <ul className="divide-y divide-line rounded-xl border border-red-100">{rows.map((a) => <li key={a.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-sm"><span className="badge bg-red-50 text-red-700">open</span><span className="font-semibold text-fg">{a.title}</span><span className="text-xs text-subtle">{a.project} · seen in {a.seen} of 3 runs · since {new Date(a.opened_at).toLocaleString()}</span></li>)}</ul>}
      </Load>
      <h3 className="mb-2 mt-6 text-sm">Where alerts go</h3>
      <Load r={hook} what="the alert settings" rows={1}>
        {(h) => (<div className="space-y-2">
          <form onSubmit={saveMails} className="flex flex-col gap-2 sm:flex-row">
            <input className="input" aria-label="Alert e-mail addresses" placeholder="qa@example.com, dev@example.com" value={mails ?? h.emails?.join(", ") ?? ""} disabled={!canEdit} onChange={(e) => setMails(e.target.value)} />
            {canEdit && <button className="btn-primary shrink-0">Save</button>}
            {canEdit && h.mail && !!h.emails?.length && <button type="button" className="btn-ghost shrink-0" onClick={testMail}>Send a test</button>}
          </form>
          {!h.mail && <p className="text-xs text-amber-800">E-mail is not set up on this server yet: add QA_SMTP_URL to its settings. Addresses saved here are used from then on.</p>}
          <form onSubmit={saveHook} className="flex flex-col gap-2 sm:flex-row">
            <input className="input" type="url" aria-label="Alert webhook URL" placeholder="https://hooks.example.com/qa-alerts (empty: alerts are only listed here)" value={url ?? h.webhook ?? ""} disabled={!canEdit} onChange={(e) => setUrl(e.target.value)} />
            {canEdit && <button className="btn-primary shrink-0">Save</button>}
          </form>
        </div>)}
      </Load>
      <Ok m={msg} /><Err m={err} />
    </Section>
  );
}

interface DataView { connected: boolean; hint?: string; env: boolean }
interface DataCheck { ran: boolean; note: string; database?: string; schemas: string[]; tables: number; findings: number }
/**
 * Database & data integrity: a read-only connection to a TEST or REPLICA database (PostgreSQL). Stored encrypted in the
 * vault, never shown again, never offered to the AI agent; runs read it inside a READ ONLY transaction.
 */
function DataConnection({ canEdit }: { canEdit: boolean }) {
  const r = useResource<DataView>("/settings/data");
  const [url, setUrl] = useState(""), [msg, setMsg] = useState(""), [err, setErr] = useState(""), [busy, setBusy] = useState(false), [check, setCheck] = useState<DataCheck>();
  const go = async (fn: () => Promise<unknown>, ok: string) => { setErr(""); setMsg(""); setBusy(true); try { await fn(); setMsg(ok); r.reload(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); } };
  return (
    <Section id="database" title="Database" desc="For Database & data integrity testing: a read-only connection to a test or replica database (PostgreSQL). Tests only read, inside a READ ONLY transaction: tables without a primary key, unvalidated constraints, foreign keys without an index, duplicates, sequences near their limit. Never connect a production primary.">
      <Load r={r} what="the database connection" rows={1}>
        {(d) => (<>
          <div className={`flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5 text-sm ${d.connected || d.env ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-line bg-sunken text-muted"}`}>
            <span className={`h-2 w-2 rounded-full ${d.connected || d.env ? "bg-emerald-500" : "bg-slate-400"}`} aria-hidden />
            <span className="flex-1">{d.connected ? <>Connected <span className="font-mono text-xs">({d.hint})</span></> : d.env ? "Connected through the server's QA_DATA_DATABASE_URL" : "No database connected: the module is reported as requires access."}</span>
            {canEdit && (d.connected || d.env) && <button className="btn-ghost py-1 text-xs" disabled={busy} onClick={() => go(async () => setCheck(await api<DataCheck>("/settings/data/check", { method: "POST" })), "")}>{busy ? "Checking…" : "Check connection"}</button>}
            {canEdit && d.connected && <button className="btn-danger py-1 text-xs" disabled={busy} onClick={() => confirm("Remove the database connection?") && go(() => api("/settings/data", { method: "DELETE" }), "Connection removed.")}>Remove</button>}
          </div>
          {check && <p role="status" className={`mt-3 rounded-lg border px-3 py-2 text-sm ${check.ran ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-300 bg-amber-50 text-amber-900"}`}>{check.ran ? `Works: ${check.database ?? "database"} · ${check.tables} table(s) in ${check.schemas.join(", ") || "no schema"} · ${check.findings} finding(s) a run would report.` : `Could not check: ${check.note}`}</p>}
          {canEdit && (
            <form onSubmit={(e) => { e.preventDefault(); void go(async () => { await api("/settings/data", { body: { url } }); setUrl(""); }, "Saved. Runs with Database & data integrity selected now use it."); }} className="mt-4 flex flex-col gap-2 sm:flex-row">
              <input className="input font-mono" type="password" autoComplete="off" aria-label="Connection URL" placeholder={d.connected ? "Replace with a new connection URL" : "postgres://readonly_user:password@host:5432/database"} value={url} onChange={(e) => setUrl(e.target.value)} required />
              <button className="btn-primary shrink-0" disabled={busy}>Save connection</button>
            </form>
          )}
          <p className="mt-2 text-xs text-subtle">Use a database user with read-only rights. The connection is encrypted (AES-256-GCM) and only a masked hint of it is shown again.</p>
        </>)}
      </Load>
      <Ok m={msg} /><Err m={err} />
    </Section>
  );
}

interface JiraView { configured: boolean; baseUrl?: string; email?: string; projectKey?: string; issueType?: string; labels?: string[]; hasToken?: boolean; environmentName?: string }
function JiraForm({ v, canEdit, reload }: { v: JiraView; canEdit: boolean; reload: () => void }) {
  const [f, setF] = useState({ baseUrl: v.baseUrl ?? "", email: v.email ?? "", token: "", projectKey: v.projectKey ?? "", issueType: v.issueType ?? "Bug", labels: (v.labels ?? ["qa-orchestrator"]).join(", "), environmentName: v.environmentName ?? "" });
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  async function save(e: React.FormEvent) { e.preventDefault(); setErr(""); setMsg(""); try { await api("/settings/jira", { method: "PUT", body: { ...f, labels: f.labels.split(",").map((x) => x.trim()).filter(Boolean), token: f.token || undefined } }); setMsg("Saved"); reload(); } catch (x) { setErr((x as Error).message); } }
  async function testIt() { setErr(""); setMsg(""); try { const t = await api<{ user: string; project: string; issueTypeOk: boolean; issueTypes: string[] }>("/settings/jira/test", { method: "POST" }); setMsg(`Connected as ${t.user} to ${t.project}${t.issueTypeOk ? "" : ` — issue type not found (available: ${t.issueTypes.join(", ")})`}`); } catch (x) { setErr((x as Error).message); } }
  return (
    <>
      {!v.configured && <p className="mb-4 rounded-xl bg-brand-soft px-3 py-2.5 text-sm text-brand-deep">Not connected yet. {canEdit ? "Fill in your Jira Cloud site below and save." : "An admin can connect Jira here."}</p>}
      <form onSubmit={save} className="grid gap-2 sm:grid-cols-2">
        <input className="input" aria-label="Jira site" placeholder="https://your-site.atlassian.net" value={f.baseUrl} disabled={!canEdit} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} required />
        <input className="input" aria-label="Account email" type="email" placeholder="account email" value={f.email} disabled={!canEdit} onChange={(e) => setF({ ...f, email: e.target.value })} required />
        <input className="input" aria-label="API token" type="password" autoComplete="off" placeholder={v.hasToken ? "API token set (leave empty to keep)" : "API token"} value={f.token} disabled={!canEdit} onChange={(e) => setF({ ...f, token: e.target.value })} />
        <div className="grid grid-cols-2 gap-2">
          <input className="input font-mono" aria-label="Project key" placeholder="project key (QA)" value={f.projectKey} disabled={!canEdit} onChange={(e) => setF({ ...f, projectKey: e.target.value })} required />
          <input className="input" aria-label="Issue type" placeholder="issue type" value={f.issueType} disabled={!canEdit} onChange={(e) => setF({ ...f, issueType: e.target.value })} />
        </div>
        <input className="input" aria-label="Labels" placeholder="labels, comma separated" value={f.labels} disabled={!canEdit} onChange={(e) => setF({ ...f, labels: e.target.value })} />
        <input className="input" aria-label="Environment name" placeholder="environment name for reports (e.g. Staging)" value={f.environmentName} disabled={!canEdit} onChange={(e) => setF({ ...f, environmentName: e.target.value })} />
        {canEdit && <div className="flex flex-wrap gap-2 sm:col-span-2"><button className="btn-primary">Save</button><button type="button" className="btn-ghost" disabled={!v.configured} onClick={testIt}>Test connection</button></div>}
      </form>
      <Ok m={msg} /><Err m={err} />
    </>
  );
}
function Jira({ canEdit }: { canEdit: boolean }) {
  const r = useResource<JiraView>("/settings/jira");
  return (
    <Section id="jira" title="Jira" desc="Where bug reports are pushed (Jira Cloud REST API v3). The API token is encrypted and never shown again; it is kept apart from the test data, so the AI agent cannot use it.">
      <Load r={r} what="the Jira settings" rows={3}>{(v) => <JiraForm key={`${v.baseUrl}${v.projectKey}`} v={v} canEdit={canEdit} reload={r.reload} />}</Load>
    </Section>
  );
}

function Account({ me }: { me: Me }) {
  const [f, setF] = useState({ current: "", next: "" }); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  async function save(e: React.FormEvent) { e.preventDefault(); setErr(""); setMsg(""); try { await api("/auth/password", { body: f }); setF({ current: "", next: "" }); setMsg("Password changed. Other sessions were signed out."); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section id="account" title="Your account" desc={me.user.sso ? "Linked to single sign-on. You can also keep a password for direct sign-in." : "Change your password. This signs out your other sessions."}>
      <div className="mb-4 flex items-center gap-3"><span className="flex h-10 w-10 items-center justify-center rounded-[10px] bg-accent-soft font-semibold text-accent-ink">{me.user.name.slice(0, 1).toUpperCase()}</span><div><div className="font-bold text-fg">{me.user.name}</div><div className="text-sm text-muted">{me.user.email} · {me.user.role}</div></div></div>
      <form onSubmit={save} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <input className="input" type="password" aria-label="Current password" autoComplete="current-password" placeholder="current password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} />
        <input className="input" type="password" aria-label="New password" autoComplete="new-password" placeholder="new password (10+ chars)" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required minLength={10} />
        <button className="btn-ghost">Change</button>
      </form>
      <Ok m={msg} /><Err m={err} />
    </Section>
  );
}

function Workspaces({ me }: { me: Me }) {
  const [name, setName] = useState(""); const [err, setErr] = useState("");
  async function create(e: React.FormEvent) { e.preventDefault(); try { await api("/workspaces", { body: { name } }); window.location.reload(); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section id="workspaces" title="Workspaces" desc="Each workspace has its own members, vault and sessions. Nothing is shared between workspaces.">
      <ul className="mb-4 flex flex-wrap gap-2">{me.workspaces.map((w) => <li key={w.id} className={`pill ${w.id === me.workspaceId ? "border-brand text-fg" : ""}`}><span className="font-semibold">{w.name}</span><span className="text-xs text-subtle">{w.role}{w.id === me.workspaceId ? " · current" : ""}</span></li>)}</ul>
      <form onSubmit={create} className="flex max-w-md flex-col gap-2 sm:flex-row"><input className="input" aria-label="New workspace name" placeholder="new workspace name" value={name} onChange={(e) => setName(e.target.value)} required /><button className="btn-ghost shrink-0">Create</button></form>
      <Err m={err} />
    </Section>
  );
}

export default function Settings() {
  const { me, status, error, reload } = useMe();
  const canEdit = me?.user.role !== "member";
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <AppShell me={me}>
        <div>
          <div className="mx-auto max-w-[1120px] px-4 py-6 sm:px-8 sm:py-8">
            <h1 className="display text-2xl">Settings</h1>
            <p className="mt-1 text-[13.5px] text-muted">Test data, people, allowed sites, the browser profile, monitoring and integrations for <b className="font-semibold text-fg">{me?.workspaces.find((w) => w.id === me.workspaceId)?.name ?? "this workspace"}</b>.</p>
            <div className="mt-8 grid gap-8 lg:grid-cols-[200px_1fr]">
              <nav aria-label="Settings sections" className="no-scrollbar -mx-4 flex gap-1 overflow-x-auto border-b border-line bg-surface px-4 py-2 lg:sticky lg:top-4 lg:mx-0 lg:flex-col lg:self-start lg:rounded-xl lg:border lg:border-line lg:p-2">
                {SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`} className="capsule justify-start">{label}</a>)}
              </nav>
              <div className="min-w-0 space-y-6">
                {me && (<>
                  <Vault />
                  <Members me={me} />
                  <AllowedSites canEdit={canEdit} />
                  <BrowserProfile canEdit={canEdit} />
                  <DataConnection canEdit={canEdit} />
                  <Monitoring canEdit={canEdit} />
                  <Jira canEdit={canEdit} />
                  <Account me={me} />
                  <Workspaces me={me} />
                </>)}
              </div>
            </div>
          </div>
        </div>
      </AppShell>
    </PasswordGate>
  );
}
