"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api, type TestSession } from "@/lib/api";
import { shortUrl, type Live } from "./live";

export interface Draft {
  id: string; session_id: string; defect_id: string; summary: string; description: string; priority: string; labels: string[];
  attach_png: boolean; attach_har: boolean; status: "draft" | "exported" | "failed"; jira_key: string | null; jira_url: string | null; error: string | null; exported_at: string | null;
}
const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"];
const FINAL = ["completed", "defect_detected", "failed"];

/** 3B: the bug report draft for each defect; a person reviews and edits it, then pushes it to Jira. */
export function JiraPane({ session, live }: { session?: TestSession; live: Live }) {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [sel, setSel] = useState<string>();
  const [edit, setEdit] = useState<Partial<Draft>>({});
  const [jira, setJira] = useState<{ configured: boolean; projectKey?: string }>();
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState("");
  const done = !!session && FINAL.includes(session.state);
  const load = useCallback(async () => {
    if (!session || !done) { setDrafts([]); return; }
    let d = await api<Draft[]>(`/sessions/${session.id}/drafts`).catch(() => []);
    if (!d.length && (session.run?.defects ?? 0) > 0) d = await api<Draft[]>(`/sessions/${session.id}/drafts`, { method: "POST" }).catch(() => []);
    setDrafts(d); setSel((s) => (s && d.some((x) => x.id === s) ? s : d[0]?.id));
  }, [session, done]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api<{ configured: boolean; projectKey?: string }>("/settings/jira").then(setJira).catch(() => {}); }, []);
  const cur = drafts.find((d) => d.id === sel);
  useEffect(() => { setEdit(cur ? { summary: cur.summary, description: cur.description, priority: cur.priority, labels: cur.labels, attach_png: cur.attach_png, attach_har: cur.attach_har } : {}); setMsg(""); }, [cur?.id, cur?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const defect = cur ? live.defects.find((d) => d.id === cur.defect_id) : undefined;
  const dirty = !!cur && cur.status !== "exported" && JSON.stringify([edit.summary, edit.description, edit.priority, edit.labels, edit.attach_png, edit.attach_har]) !== JSON.stringify([cur.summary, cur.description, cur.priority, cur.labels, cur.attach_png, cur.attach_har]);

  async function save() { if (!cur) return; const d = await api<Draft>(`/drafts/${cur.id}`, { method: "PATCH", body: edit }); setDrafts((x) => x.map((y) => (y.id === d.id ? d : y))); return d; }
  async function push() {
    if (!cur) return; setBusy(true); setMsg("");
    try { if (dirty) await save(); const d = await api<Draft>(`/drafts/${cur.id}/push`, { method: "POST" }); setDrafts((x) => x.map((y) => (y.id === d.id ? d : y))); setMsg(`Created ${d.jira_key}`); }
    catch (e) { setMsg((e as Error).message); await load(); } finally { setBusy(false); }
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="pane-title"><span>3B · Jira Bug Report Draft</span>
        {live.defects.length > 0 && <span className="badge bg-crimson/80 normal-case tracking-normal text-white">{live.defects.length} defects</span>}
      </div>
      {!session || (!done && !live.defects.length) ? (
        <p className="p-4 text-sm text-slate-500">When a defect is detected, a draft appears here with summary, steps to reproduce, expected vs actual, the annotated screenshot and the HAR. You review and edit it before anything is sent.</p>
      ) : !done ? (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-sm">
          <p className="text-xs text-slate-500">Drafts are written when the run finishes.</p>
          {live.defects.map((d) => <div key={d.id} className="rounded border border-line bg-ink/60 p-2"><span className="badge mr-2 bg-crimson/80 text-white">{d.kind.replace("_", " ")}</span>{d.title}</div>)}
        </div>
      ) : !drafts.length ? (
        <p className="p-4 text-sm text-slate-500">No defects in this run, so there is nothing to report.</p>
      ) : (<>
        <div className="flex gap-1 overflow-x-auto border-b border-line px-2 py-1.5">
          {drafts.map((d) => (
            <button key={d.id} onClick={() => setSel(d.id)} className={`shrink-0 rounded px-2 py-1 text-[11px] ${sel === d.id ? "bg-brand text-white" : "text-slate-400 hover:bg-panel"}`}>
              {d.defect_id}{d.status === "exported" ? ` · ${d.jira_key}` : d.status === "failed" ? " · !" : ""}
            </button>
          ))}
        </div>
        {cur && (
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-xs">
            {cur.status === "exported" ? (
              <div className="rounded border border-emerald-500/40 bg-emerald-500/10 p-2 text-emerald-200">Exported as <a className="font-mono underline" href={cur.jira_url ?? "#"} target="_blank" rel="noreferrer">{cur.jira_key}</a>{cur.error ? ` — ${cur.error}` : ""}</div>
            ) : cur.status === "failed" && cur.error && <div role="alert" className="rounded border border-crimson/40 bg-crimson/10 p-2 text-red-300">Last push failed: {cur.error}</div>}
            <label className="label" htmlFor="jsum">Summary</label>
            <input id="jsum" className="input" value={edit.summary ?? ""} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, summary: e.target.value })} maxLength={250} />
            <div className="grid grid-cols-2 gap-2">
              <div><label className="label" htmlFor="jpri">Priority</label>
                <select id="jpri" className="input" value={edit.priority ?? ""} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, priority: e.target.value })}>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select></div>
              <div><label className="label" htmlFor="jlab">Labels</label>
                <input id="jlab" className="input" value={(edit.labels ?? []).join(", ")} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, labels: e.target.value.split(",").map((x) => x.trim()) })} /></div>
            </div>
            <label className="label" htmlFor="jdesc">Description (## headings, numbered steps)</label>
            <textarea id="jdesc" className="input min-h-[180px] font-mono text-[11px]" value={edit.description ?? ""} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
            <div className="label">Attachments</div>
            <label className="flex items-center gap-2"><input type="checkbox" checked={!!edit.attach_png} disabled={cur.status === "exported" || !defect?.screenshot} onChange={(e) => setEdit({ ...edit, attach_png: e.target.checked })} />Annotated screenshot{defect?.screenshot ? "" : " (none for this defect)"}</label>
            {defect?.screenshot && session && <img src={`/api/sessions/${session.id}/files/${defect.screenshot.split("/").pop()}`} alt="Annotated screenshot" className="max-h-32 rounded border border-line" />}
            <label className="flex items-center gap-2"><input type="checkbox" checked={!!edit.attach_har} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, attach_har: e.target.checked })} />HAR (network requests from the minute around the defect)</label>
            {defect && <p className="truncate font-mono text-[11px] text-slate-500">{shortUrl(defect.url)}</p>}
          </div>
        )}
        <div className="space-y-1 border-t border-line p-3">
          {msg && <p className={`text-xs ${/^Created/.test(msg) ? "text-emerald-300" : "text-red-300"}`}>{msg}</p>}
          {!jira?.configured ? <p className="text-xs text-amber-300">Jira is not set up for this workspace. <Link className="underline" href="/settings">Settings → Jira</Link></p> : null}
          <div className="flex gap-2">
            {dirty && <button className="btn-ghost" disabled={busy} onClick={() => save().then(() => setMsg("Saved")).catch((e) => setMsg(e.message))}>Save draft</button>}
            <button className="btn-primary flex-1" disabled={busy || !cur || cur.status === "exported" || !jira?.configured} onClick={push}>{busy ? "Pushing…" : cur?.status === "exported" ? `Pushed (${cur.jira_key})` : `Push to Jira${jira?.projectKey ? ` (${jira.projectKey})` : ""}`}</button>
          </div>
        </div>
      </>)}
    </section>
  );
}
