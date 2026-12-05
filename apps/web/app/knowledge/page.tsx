"use client";
import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";
import { Boundary, EmptyState, Load, useResource } from "@/components/states";

/**
 * Knowledge: what the explore engine learnt about each site, and the place to correct it. A label set here is the
 * element's label from then on: later runs use it, never overwrite it, and the correction is kept in the log.
 */
type Source = "verified" | "human" | "llm_unverified";
interface Label { domain: string; elementKey: string; intent: string; confidence: number; source: Source; name: string; role: string; tag: string; hrefPath: string; region: string; verifiedRuns: number; lastVerifiedAt?: string; updatedAt: string; updatedBy?: string }
interface Site { domain: string; labels: number; human: number; verified: number; unverified: number; runs: number; lastRun?: string }
interface Correction { domain: string; elementKey: string; oldIntent?: string; intent: string; by: string; note?: string; at: string }

const SOURCE: Record<Source, { label: string; cls: string; help: string }> = {
  human: { label: "Set by a person", cls: "bg-blue-50 text-blue-700 ring-1 ring-blue-200", help: "Used by every run; never overwritten" },
  verified: { label: "Verified", cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200", help: "An action on it passed every check" },
  llm_unverified: { label: "Unverified", cls: "bg-slate-100 text-fg-2 ring-1 ring-line-strong", help: "The model's guess; not reused" },
};
const FILTERS: [string, string][] = [["all", "All"], ["human", "Set by people"], ["verified", "Verified"], ["llm_unverified", "Unverified"]];
const th = "px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-subtle";
const when = (s?: string) => (s ? new Date(s).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "—");

export default function Knowledge() {
  const { me, status, error, reload } = useMe();
  const sites = useResource<Site[]>(me ? "/knowledge/sites" : null);
  const [domain, setDomain] = useState<string>();
  useEffect(() => { if (!domain && sites.data?.length) setDomain(sites.data[0].domain); }, [sites.data, domain]);
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[1180px] px-4 py-8 sm:px-6 sm:py-10">
          <h1 className="display mb-2 text-3xl sm:text-4xl">Knowledge</h1>
          <p className="mb-6 max-w-3xl text-sm text-muted">What the explorer learnt about each site: the intent of every control it met. It reuses a label only when an action on that control passed every check, or when someone set it here. Fix a wrong label and every later run uses yours.</p>
          <Boundary what="the knowledge">
            <Load r={sites} what="the sites" rows={2} empty={(d) => !d.length && (
              <EmptyState title="Nothing learnt yet">
                Explore a site from the command line with this workspace, and what it learns shows up here:{" "}
                <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs">qa explore &lt;url&gt; --workspace {me?.workspaceId}</code>
              </EmptyState>)}>
              {(d) => (
                <>
                  <div className="mb-5 flex flex-wrap gap-2" role="tablist" aria-label="Sites">
                    {d.map((s) => (
                      <button key={s.domain} role="tab" aria-selected={s.domain === domain} onClick={() => setDomain(s.domain)}
                        className={`rounded-full border px-4 py-2 text-left text-sm transition ${s.domain === domain ? "border-blue-300 bg-blue-50 text-blue-800" : "border-line-strong bg-surface text-fg-2 hover:bg-sunken"}`}>
                        <span className="font-semibold">{s.domain}</span>
                        <span className="ml-2 text-xs text-muted">{s.labels} label{s.labels === 1 ? "" : "s"} · {s.human} by people · {s.runs} run{s.runs === 1 ? "" : "s"}</span>
                      </button>
                    ))}
                  </div>
                  {domain && <SiteLabels key={domain} domain={domain} onChanged={sites.reload} />}
                </>
              )}
            </Load>
          </Boundary>
        </div></main>
      </div>
    </PasswordGate>
  );
}

function SiteLabels({ domain, onChanged }: { domain: string; onChanged: () => void }) {
  const labels = useResource<Label[]>(`/knowledge/labels?domain=${encodeURIComponent(domain)}`);
  const intents = useResource<{ intents: string[] }>("/knowledge/intents");
  const log = useResource<Correction[]>(`/knowledge/corrections?domain=${encodeURIComponent(domain)}`);
  const [filter, setFilter] = useState("all"), [q, setQ] = useState("");
  const [edit, setEdit] = useState<Record<string, { intent: string; note: string }>>({});
  const [busy, setBusy] = useState<string>(), [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const rows = useMemo(() => (labels.data ?? []).filter((l) => (filter === "all" || l.source === filter) && (!q || `${l.name} ${l.intent} ${l.role} ${l.elementKey}`.toLowerCase().includes(q.toLowerCase()))), [labels.data, filter, q]);
  const refresh = () => { labels.reload(); log.reload(); onChanged(); };
  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setMsg(undefined);
    try { await fn(); setEdit(({ [key]: _, ...rest }) => rest); setMsg({ ok: true, text: done }); refresh(); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(undefined); }
  };
  return (
    <div className="space-y-6">
      <section className="card p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Which labels">
            {FILTERS.map(([k, l]) => <button key={k} role="tab" aria-selected={filter === k} onClick={() => setFilter(k)} className={`rounded-full px-3 py-1 text-sm ${filter === k ? "bg-fg text-white" : "bg-sunken text-fg-2 hover:bg-line"}`}>{l}</button>)}
          </div>
          <input className="input min-w-[200px] flex-1" placeholder="Search by name or intent" aria-label="Search labels" value={q} onChange={(e) => setQ(e.target.value)} />
          <a className="btn-ghost" href={`/api/knowledge/export?domain=${encodeURIComponent(domain)}`} download>Download dataset (JSONL)</a>
        </div>
        {msg && <p role={msg.ok ? "status" : "alert"} className={`mb-3 rounded-[10px] px-3 py-2 text-sm ${msg.ok ? "bg-emerald-50 text-emerald-700" : "border border-red-200 bg-red-50 text-red-700"}`}>{msg.text}</p>}
        <Load r={labels} what="the labels" rows={5} empty={(d) => !d.length && <EmptyState title="No labels for this site yet" />}>
          {() => (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] text-sm">
                <thead className="border-b border-line"><tr><th className={th}>Element</th><th className={th}>Intent</th><th className={th}>Source</th><th className={th}>Evidence</th><th className={th} /></tr></thead>
                <tbody>
                  {rows.map((l) => {
                    const e = edit[l.elementKey], changed = !!e && e.intent !== l.intent;
                    return (
                      <tr key={l.elementKey} className="border-b border-line align-top last:border-0">
                        <td className="px-3 py-2.5">
                          <div className="font-semibold text-fg">{l.name || <span className="text-subtle">(no name)</span>}</div>
                          <div className="text-xs text-muted">{l.role}{l.tag && l.tag !== l.role ? ` · <${l.tag}>` : ""}{l.hrefPath ? ` · ${l.hrefPath}` : ""}{l.region ? ` · ${l.region}` : ""}</div>
                          <div className="mt-0.5 break-all font-mono text-[11px] text-subtle">{l.elementKey}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          <select className="input py-1.5" aria-label={`Intent of ${l.name || l.elementKey}`} value={e?.intent ?? l.intent}
                            onChange={(ev) => setEdit((s) => ({ ...s, [l.elementKey]: { intent: ev.target.value, note: s[l.elementKey]?.note ?? "" } }))}>
                            {(intents.data?.intents ?? [l.intent]).map((i) => <option key={i} value={i}>{i}</option>)}
                          </select>
                          {changed && <input className="input mt-2 py-1.5 text-xs" placeholder="Why (optional)" aria-label="Reason for the correction" value={e.note} onChange={(ev) => setEdit((s) => ({ ...s, [l.elementKey]: { ...e, note: ev.target.value } }))} />}
                        </td>
                        <td className="px-3 py-2.5"><span className={`badge ${SOURCE[l.source].cls}`} title={SOURCE[l.source].help}>{SOURCE[l.source].label}</span></td>
                        <td className="px-3 py-2.5 text-xs text-muted">
                          {l.source === "human" ? <>by {l.updatedBy}, {when(l.updatedAt)}</> : l.source === "verified" ? <>passed on {l.verifiedRuns} run{l.verifiedRuns === 1 ? "" : "s"}, last {when(l.lastVerifiedAt)}</> : <>model, {Math.round(l.confidence * 100)}% sure</>}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right">
                          {changed && <button className="btn-primary px-3 py-1.5 text-xs" disabled={busy === l.elementKey}
                            onClick={() => act(l.elementKey, () => api("/knowledge/labels", { method: "PUT", body: { domain, key: l.elementKey, intent: e.intent, note: e.note } }), `"${l.name || l.elementKey}" is now ${e.intent}. Every later run uses it.`)}>{busy === l.elementKey ? "Saving…" : "Save"}</button>}
                          {changed && <button className="btn-ghost ml-2 px-3 py-1.5 text-xs" onClick={() => setEdit(({ [l.elementKey]: _, ...rest }) => rest)}>Cancel</button>}
                          {!changed && l.source === "human" && <button className="btn-ghost px-3 py-1.5 text-xs" disabled={busy === l.elementKey}
                            onClick={() => act(l.elementKey, () => api(`/knowledge/labels?domain=${encodeURIComponent(domain)}&key=${encodeURIComponent(l.elementKey)}`, { method: "DELETE" }), `Correction removed: runs learn "${l.name || l.elementKey}" again.`)}>Undo correction</button>}
                        </td>
                      </tr>
                    );
                  })}
                  {!rows.length && <tr><td colSpan={5} className="px-3 py-6 text-center text-subtle">No labels match.</td></tr>}
                </tbody>
              </table>
            </div>
          )}
        </Load>
      </section>
      <section className="card p-4 sm:p-5">
        <h2 className="text-lg">Corrections</h2>
        <p className="mb-4 mt-1 text-sm text-muted">Every label someone set or removed on {domain}, newest first.</p>
        <Load r={log} what="the corrections" rows={2} empty={(d) => !d.length && <p className="text-sm text-subtle">No corrections yet.</p>}>
          {(d) => (
            <ul className="divide-y divide-line text-sm">
              {d.map((c, i) => (
                <li key={i} className="flex flex-wrap gap-x-3 gap-y-1 py-2">
                  <span className="text-muted">{new Date(c.at).toLocaleString()}</span>
                  <span className="font-mono text-xs text-fg-2">{c.elementKey}</span>
                  <span>{c.oldIntent ?? "(none)"} → <b>{c.intent}</b></span>
                  <span className="text-muted">by {c.by}{c.note ? `: ${c.note}` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </Load>
      </section>
    </div>
  );
}
