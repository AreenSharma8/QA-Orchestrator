"use client";
import { useCallback, useEffect, useState } from "react";
import { api, type Member, type Role, type VaultItem } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";

function Section({ title, desc, children }: { title: string; desc: string; children: React.ReactNode }) {
  return (
    <section className="card p-5">
      <h2 className="font-semibold text-slate-100">{title}</h2>
      <p className="mb-4 mt-0.5 text-sm text-slate-400">{desc}</p>
      {children}
    </section>
  );
}
const Err = ({ m }: { m: string }) => (m ? <p role="alert" className="mt-2 text-sm text-red-300">{m}</p> : null);

function Vault() {
  const [items, setItems] = useState<VaultItem[]>([]); const [f, setF] = useState({ name: "", kind: "other", value: "" }); const [err, setErr] = useState("");
  const load = useCallback(() => api<VaultItem[]>("/vault").then(setItems).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  async function add(e: React.FormEvent) { e.preventDefault(); setErr(""); try { await api("/vault", { body: f }); setF({ ...f, name: "", value: "" }); load(); } catch (x) { setErr((x as Error).message); } }
  async function del(id: string) { if (!confirm("Delete this secret? Runs that use it will lose the value.")) return; try { await api(`/vault/${id}`, { method: "DELETE" }); load(); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section title="Test credentials & test data" desc="Name any value the tests need (address.pincode, phone.number, promo.code, admin.password). The AI agent can type each one by its name as {{name}} on any run in this workspace; it sees the names, never the values. Stored with AES-256-GCM; only a masked hint is shown again. Use test values only.">
      <table className="mb-4 w-full text-sm">
        <thead className="text-left text-xs uppercase tracking-wide text-slate-500"><tr><th className="py-1">Name</th><th>Kind</th><th>Hint</th><th /></tr></thead>
        <tbody>
          {items.map((v) => <tr key={v.id} className="border-t border-line/60"><td className="py-1.5 font-mono text-xs">{v.name} <span className="text-slate-500">→ {`{{${v.name}}}`}</span></td><td className="text-slate-400">{v.kind}</td><td className="font-mono text-xs text-slate-400">{v.hint}</td><td className="text-right"><button className="text-xs text-red-300 hover:text-red-200" onClick={() => del(v.id)}>Delete</button></td></tr>)}
          {!items.length && <tr><td colSpan={4} className="py-3 text-slate-500">Nothing stored yet.</td></tr>}
        </tbody>
      </table>
      <form onSubmit={add} className="grid grid-cols-[1fr_130px_1fr_auto] gap-2">
        <input className="input font-mono" placeholder="name (e.g. address.pincode)" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
        <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{([["other", "test data"], ["username", "username"], ["password", "password"], ["token", "token / code"]] as const).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <input className="input" type={f.kind === "password" || f.kind === "token" ? "password" : "text"} autoComplete="off" placeholder="value" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} required />
        <button className="btn-primary">Save</button>
      </form>
      <Err m={err} />
    </Section>
  );
}

function Members({ myRole, myId }: { myRole: Role; myId: string }) {
  const [rows, setRows] = useState<Member[]>([]); const [err, setErr] = useState("");
  const [f, setF] = useState({ email: "", name: "", role: "member" as Role, auth: "password", tempPassword: "" });
  const load = useCallback(() => api<Member[]>("/members").then(setRows).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const admin = myRole !== "member";
  const act = (fn: () => Promise<unknown>) => async () => { setErr(""); try { await fn(); load(); } catch (x) { setErr((x as Error).message); } };
  async function invite(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    try { await api("/members", { body: { email: f.email, name: f.name, role: f.role, tempPassword: f.auth === "password" ? f.tempPassword : undefined } }); setF({ ...f, email: "", name: "", tempPassword: "" }); load(); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <Section title="Members & roles" desc="Owners manage everything, admins manage members and settings, members run tests. Invite with a temporary password or as SSO-only.">
      <table className="mb-4 w-full text-sm">
        <thead className="text-left text-xs uppercase tracking-wide text-slate-500"><tr><th className="py-1">Person</th><th>Sign-in</th><th>Role</th><th /></tr></thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.id} className="border-t border-line/60">
              <td className="py-1.5"><div className="text-slate-200">{m.name}</div><div className="text-xs text-slate-500">{m.email}</div></td>
              <td className="text-xs text-slate-400">{[m.has_password && "password", m.sso && "SSO"].filter(Boolean).join(" + ") || "SSO (pending first sign-in)"}</td>
              <td>{admin && m.id !== myId ? (
                <select className="rounded-sm border border-line bg-ink px-1.5 py-0.5 text-sm" value={m.role} onChange={(e) => act(() => api(`/members/${m.id}`, { method: "PATCH", body: { role: e.target.value } }))()}>
                  {(["owner", "admin", "member"] as Role[]).map((r) => <option key={r}>{r}</option>)}
                </select>) : <span className="text-slate-300">{m.role}{m.id === myId ? " (you)" : ""}</span>}</td>
              <td className="text-right">{admin && m.id !== myId && <button className="text-xs text-red-300 hover:text-red-200" onClick={() => confirm(`Remove ${m.email} from this workspace?`) && act(() => api(`/members/${m.id}`, { method: "DELETE" }))()}>Remove</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {admin && (
        <form onSubmit={invite} className="space-y-2">
          <div className="grid grid-cols-[1fr_1fr_120px] gap-2">
            <input className="input" type="email" placeholder="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required />
            <input className="input" placeholder="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            <select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as Role })}>{(myRole === "owner" ? ["member", "admin", "owner"] : ["member", "admin"]).map((r) => <option key={r}>{r}</option>)}</select>
          </div>
          <div className="flex items-center gap-4 text-sm">
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.auth === "password"} onChange={() => setF({ ...f, auth: "password" })} />Temporary password</label>
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.auth === "sso"} onChange={() => setF({ ...f, auth: "sso" })} />SSO only</label>
            {f.auth === "password" && <input className="input max-w-xs" type="password" autoComplete="new-password" placeholder="temporary password (10+ chars)" value={f.tempPassword} onChange={(e) => setF({ ...f, tempPassword: e.target.value })} required minLength={10} />}
            <button className="btn-primary ml-auto">Invite</button>
          </div>
        </form>
      )}
      <Err m={err} />
    </Section>
  );
}

function Account({ sso }: { sso: boolean }) {
  const [f, setF] = useState({ current: "", next: "" }); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  async function save(e: React.FormEvent) { e.preventDefault(); setErr(""); setMsg(""); try { await api("/auth/password", { body: f }); setF({ current: "", next: "" }); setMsg("Password changed. Other sessions were signed out."); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section title="Your account" desc={sso ? "Linked to single sign-on. You can also keep a password for direct sign-in." : "Change your password. This signs out your other sessions."}>
      <form onSubmit={save} className="grid max-w-xl grid-cols-[1fr_1fr_auto] gap-2">
        <input className="input" type="password" autoComplete="current-password" placeholder="current password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} />
        <input className="input" type="password" autoComplete="new-password" placeholder="new password (10+ chars)" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required minLength={10} />
        <button className="btn-ghost">Change</button>
      </form>
      {msg && <p className="mt-2 text-sm text-emerald-300">{msg}</p>}<Err m={err} />
    </Section>
  );
}

function BrowserProfile({ canEdit }: { canEdit: boolean }) {
  const [data, setData] = useState<{ profile: string; profiles: { name: string; width: number; height: number; mobile: boolean }[] }>(); const [err, setErr] = useState("");
  useEffect(() => { api<typeof data>("/settings/browser").then(setData).catch((e) => setErr(e.message)); }, []);
  async function pick(profile: string) { setErr(""); try { await api("/settings/browser", { method: "PUT", body: { profile } }); setData((d) => d && { ...d, profile }); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section title="Browser / viewport profile" desc="The viewport every run in this workspace uses. Admins can change it.">
      <div className="flex flex-wrap gap-2">
        {data?.profiles.map((p) => (
          <label key={p.name} className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm ${data.profile === p.name ? "border-brand bg-brand/10 text-slate-100" : "border-line text-slate-400"}`}>
            <input type="radio" name="profile" checked={data.profile === p.name} disabled={!canEdit} onChange={() => pick(p.name)} />
            <span className="capitalize">{p.name}</span><span className="font-mono text-xs text-slate-500">{p.width}×{p.height}</span>
          </label>
        ))}
      </div>
      <Err m={err} />
    </Section>
  );
}

interface ScopeDomain { host: string; confirmed_by_email: string | null; confirmed_at: string; source: string }
/** The sites this workspace may test (scope allowlist). Owners and admins add or remove them; runs only start against these. */
function AllowedSites({ canEdit }: { canEdit: boolean }) {
  const [rows, setRows] = useState<ScopeDomain[]>(); const [host, setHost] = useState(""); const [ok, setOk] = useState(false); const [err, setErr] = useState("");
  const load = useCallback(() => { api<ScopeDomain[]>("/settings/domains").then(setRows).catch((e) => setErr(e.message)); }, []);
  useEffect(() => { load(); }, [load]);
  async function add(e: React.FormEvent) { e.preventDefault(); setErr(""); try { const r = await api<{ domains: ScopeDomain[] }>("/settings/domains", { body: { host, confirm: ok } }); setRows(r.domains); setHost(""); setOk(false); } catch (x) { setErr((x as Error).message); } }
  async function del(h: string) { if (!confirm(`Remove ${h}? Queued runs against it will not start.`)) return; setErr(""); try { setRows(await api<ScopeDomain[]>(`/settings/domains/${encodeURIComponent(h)}`, { method: "DELETE" })); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section title="Allowed sites" desc="Runs, including the OWASP ZAP security scan, only start against these sites. A site is added when an owner or admin confirms they own it or have the owner's written permission, here or in a session's first question.">
      <ul className="mb-3 divide-y divide-line/60 rounded-md border border-line">
        {rows?.map((d) => (
          <li key={d.host} className="flex items-center gap-3 px-3 py-2 text-sm">
            <span className="font-mono text-slate-200">{d.host}</span>
            <span className="text-xs text-slate-500">confirmed {d.confirmed_by_email ? `by ${d.confirmed_by_email} ` : ""}on {new Date(d.confirmed_at).toLocaleDateString()}{d.source === "backfill" ? " (from an earlier session)" : d.source === "intake" ? " (in a session)" : ""}</span>
            {canEdit && <button className="ml-auto text-xs text-slate-400 hover:text-red-300" onClick={() => del(d.host)}>Remove</button>}
          </li>
        ))}
        {rows && !rows.length && <li className="px-3 py-3 text-sm text-slate-500">No sites yet. The first owner or admin to confirm a site in a session adds it here.</li>}
      </ul>
      {canEdit && (
        <form onSubmit={add} className="space-y-2">
          <div className="flex gap-2"><input className="input" placeholder="shop.example.com" value={host} onChange={(e) => setHost(e.target.value)} aria-label="Site host name" /><button className="btn-primary shrink-0" disabled={!host.trim() || !ok}>Add site</button></div>
          <label className="flex items-center gap-2 text-xs text-slate-400"><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} />I own this site or have the owner's written permission to test it.</label>
        </form>
      )}
      <Err m={err} />
    </Section>
  );
}

interface JiraView { configured: boolean; baseUrl?: string; email?: string; projectKey?: string; issueType?: string; labels?: string[]; hasToken?: boolean; environmentName?: string }
function Jira({ canEdit }: { canEdit: boolean }) {
  const [v, setV] = useState<JiraView>(); const [f, setF] = useState({ baseUrl: "", email: "", token: "", projectKey: "", issueType: "Bug", labels: "qa-orchestrator", environmentName: "" });
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const load = useCallback(() => api<JiraView>("/settings/jira").then((x) => { setV(x); if (x.configured) setF((f) => ({ ...f, baseUrl: x.baseUrl ?? "", email: x.email ?? "", projectKey: x.projectKey ?? "", issueType: x.issueType ?? "Bug", labels: (x.labels ?? []).join(", "), environmentName: x.environmentName ?? "", token: "" })); }).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  async function save(e: React.FormEvent) { e.preventDefault(); setErr(""); setMsg(""); try { await api("/settings/jira", { method: "PUT", body: { ...f, labels: f.labels.split(",").map((x) => x.trim()).filter(Boolean), token: f.token || undefined } }); setMsg("Saved"); load(); } catch (x) { setErr((x as Error).message); } }
  async function testIt() { setErr(""); setMsg(""); try { const t = await api<{ user: string; project: string; issueTypeOk: boolean; issueTypes: string[] }>("/settings/jira/test", { method: "POST" }); setMsg(`Connected as ${t.user} to ${t.project}${t.issueTypeOk ? "" : ` — issue type not found (available: ${t.issueTypes.join(", ")})`}`); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section title="Jira" desc="Where bug reports are pushed (Jira Cloud REST API v3). The API token is encrypted and never shown again; it is kept apart from the test data, so the AI agent cannot use it. Admins can change this.">
      <form onSubmit={save} className="grid grid-cols-2 gap-2">
        <input className="input" placeholder="https://your-site.atlassian.net" value={f.baseUrl} disabled={!canEdit} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} required />
        <input className="input" type="email" placeholder="account email" value={f.email} disabled={!canEdit} onChange={(e) => setF({ ...f, email: e.target.value })} required />
        <input className="input" type="password" autoComplete="off" placeholder={v?.hasToken ? "API token set (leave empty to keep)" : "API token"} value={f.token} disabled={!canEdit} onChange={(e) => setF({ ...f, token: e.target.value })} />
        <div className="grid grid-cols-2 gap-2">
          <input className="input font-mono" placeholder="project key (QA)" value={f.projectKey} disabled={!canEdit} onChange={(e) => setF({ ...f, projectKey: e.target.value })} required />
          <input className="input" placeholder="issue type" value={f.issueType} disabled={!canEdit} onChange={(e) => setF({ ...f, issueType: e.target.value })} />
        </div>
        <input className="input" placeholder="labels, comma separated" value={f.labels} disabled={!canEdit} onChange={(e) => setF({ ...f, labels: e.target.value })} />
        <input className="input" placeholder="test environment name for reports (e.g. Production (beta), Staging)" value={f.environmentName} disabled={!canEdit} onChange={(e) => setF({ ...f, environmentName: e.target.value })} />
        {canEdit && <div className="col-span-2 flex gap-2"><button className="btn-primary">Save</button><button type="button" className="btn-ghost" disabled={!v?.configured} onClick={testIt}>Test connection</button></div>}
      </form>
      {msg && <p className="mt-2 text-sm text-emerald-300">{msg}</p>}<Err m={err} />
      <p className="mt-3 text-xs text-slate-500">No Jira yet? Run the mock: <code className="font-mono">npx tsx orchestrator/src/cli.ts mock-jira --port 8090</code> and use http://127.0.0.1:8090, qa-bot@example.test, token mock-jira-token, project QA (needs QA_ALLOW_PRIVATE=1 on the API).</p>
    </Section>
  );
}

function NewWorkspace() {
  const [name, setName] = useState(""); const [err, setErr] = useState("");
  async function create(e: React.FormEvent) { e.preventDefault(); try { await api("/workspaces", { body: { name } }); window.location.reload(); } catch (x) { setErr((x as Error).message); } }
  return (
    <Section title="Workspaces" desc="Each workspace has its own members, vault and sessions. Nothing is shared between workspaces.">
      <form onSubmit={create} className="flex max-w-md gap-2"><input className="input" placeholder="new workspace name" value={name} onChange={(e) => setName(e.target.value)} required /><button className="btn-ghost">Create</button></form>
      <Err m={err} />
    </Section>
  );
}

export default function Settings() {
  const { me } = useMe();
  return (
    <PasswordGate me={me}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto p-6">
          <div className="mx-auto max-w-4xl space-y-5">
            <h1 className="text-lg font-semibold text-slate-100">Settings &amp; vault</h1>
            <Vault />
            {me && <Members myRole={me.user.role} myId={me.user.id} />}
            {me && <AllowedSites canEdit={me.user.role !== "member"} />}
            {me && <BrowserProfile canEdit={me.user.role !== "member"} />}
            {me && <Jira canEdit={me.user.role !== "member"} />}
            {me && <Account sso={me.user.sso} />}
            <NewWorkspace />
          </div>
        </main>
      </div>
    </PasswordGate>
  );
}
