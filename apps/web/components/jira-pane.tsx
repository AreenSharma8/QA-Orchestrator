"use client";
import { VERDICT } from "@/components/shell";
import { ModuleProgress } from "@/components/module-progress";
import { RunRegistry } from "@/components/registry";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api, type TestSession } from "@/lib/api";
import { shortUrl, type Live } from "./live";
import { PDF_DOT, usePdfReady } from "@/lib/pdf-ready";

export interface Draft {
  id: string; session_id: string; defect_id: string; /** Its number and severity in the defect registry; earlier: open since an earlier run. */ bug?: string; severity?: string; earlier?: boolean; /** seen once, not counted */ toCheck?: boolean; summary: string; description: string; priority: string; labels: string[];
  attach_png: boolean; attach_har: boolean; pdf_at?: string | null; status: "draft" | "exported" | "failed"; jira_key: string | null; jira_url: string | null; error: string | null; exported_at: string | null;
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
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  /** Saves pending edits first, so the PDF has exactly what is on screen. */
  async function downloadPdf() {
    if (!cur) return; setBusy(true); setMsg("");
    try { if (dirty) await save(); window.location.href = `/api/drafts/${cur.id}/pdf`; setTimeout(() => load(), 4000); }
    catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }
  /** One PDF with every defect, the security findings and the UI review; pending edits are saved first. */
  async function downloadRunPdf() {
    if (!session) return; setBusy(true); setMsg("");
    try { if (dirty) await save(); markDownloaded(); window.location.href = `/api/sessions/${session.id}/report.pdf`; setTimeout(() => load(), 6000); }
    catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }
  async function analyse() {
    if (!cur) return; setBusy(true); setMsg("");
    try { const d = await api<Draft>(`/drafts/${cur.id}/ai`, { method: "POST" }); setDrafts((x) => x.map((y) => (y.id === d.id ? d : y))); setEdit((e) => ({ ...e, description: d.description })); setMsg("Root cause and fix rewritten by the AI (review them)"); }
    catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }
  const done = !!session && FINAL.includes(session.state);
  const { ready: pdfReady, markDownloaded } = usePdfReady(session?.id, done);
  const load = useCallback(async () => {
    if (!session || !done) { setDrafts([]); return; }
    let d = await api<Draft[]>(`/sessions/${session.id}/drafts`).catch(() => []);
    // One draft per confirmed defect: the missing ones are written now.
    if (d.length < (session.run?.registry?.active ?? 0) || (!d.length && !session.run?.registry && (session.run?.defects ?? 0) > 0)) d = await api<Draft[]>(`/sessions/${session.id}/drafts`, { method: "POST" }).catch(() => []);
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
      <div className="pane-title"><span className="flex items-center gap-2">Report and bug tickets</span>
        {done && session?.run?.registry ? <span className={`badge normal-case tracking-normal ${session.run.registry.release ? VERDICT[session.run.registry.release.verdict].badge : "bg-sunken text-fg-2"}`}>{session.run.registry.active} confirmed defect{session.run.registry.active === 1 ? "" : "s"}</span>
          : live.defects.length > 0 && <span className="badge bg-crimson/80 normal-case tracking-normal text-white" title="Not sorted yet: duplicates and false alarms are taken out when the run ends">{live.defects.length} found so far</span>}
      </div>
      {session && done && <RunRegistry sessionId={session.id} />}
      {session && !done && !live.defects.length && Object.keys(live.modules).length > 0 && <div className="p-3"><ModuleProgress session={session} live={live} compact /></div>}
      {!session || (!done && !live.defects.length) ? (
        <p className="p-4 text-sm text-subtle">When a defect is detected, a draft appears here with summary, steps to reproduce, expected vs actual, the annotated screenshot and the HAR. You review and edit it before anything is sent.</p>
      ) : !done ? (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-sm">
          <ModuleProgress session={session} live={live} compact />
          <p className="text-xs text-subtle">Drafts are written when you open this tab after the run finishes.</p>
          {live.defects.map((d) => <div key={d.id} className="rounded-sm border border-line bg-sunken p-2"><span className="badge mr-2 bg-crimson/80 text-white">{d.kind.replace("_", " ")}</span>{d.title}</div>)}
        </div>
      ) : !drafts.length ? (
        <p className="p-4 text-sm text-subtle">No defects in this run, so there is nothing to report.</p>
      ) : (<>
        <div className="flex gap-1 overflow-x-auto border-b border-line px-2 py-1.5">
          {drafts.map((d) => (
            <button key={d.id} onClick={() => setSel(d.id)} className={`shrink-0 rounded-sm px-2 py-1 text-[11px] ${sel === d.id ? "bg-brand-deep text-white" : "text-muted hover:bg-sunken"}`}>
              {(d.bug ?? d.defect_id).replace(/^BUG-0*/, "BUG-")}{d.status === "exported" ? ` · ${d.jira_key}` : d.status === "failed" ? " · !" : ""}
              {d.severity && <span className={`ml-1 ${sel === d.id ? "text-white/80" : /CRITICAL|HIGH/.test(d.severity) ? "text-crimson" : d.severity === "MEDIUM" ? "text-amber-700" : "text-subtle"}`} title={d.earlier ? "Found in an earlier run, not checked again in this one" : undefined}>{d.severity.toLowerCase()}{d.toCheck ? " · seen once, not counted" : d.earlier ? " · earlier run" : ""}</span>}
            </button>
          ))}
        </div>
        {cur && (
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-xs">
            {cur.status === "exported" ? (
              <div className="rounded-sm border border-emerald-200 bg-emerald-50 p-2 text-emerald-800">Exported as <a className="font-mono underline" href={cur.jira_url ?? "#"} target="_blank" rel="noreferrer">{cur.jira_key}</a>{cur.error ? ` — ${cur.error}` : ""}</div>
            ) : cur.status === "failed" && cur.error && <div role="alert" className="rounded-sm border border-red-200 bg-red-50 p-2 text-red-700">Last push failed: {cur.error}</div>}
            <label className="label" htmlFor="jsum">Summary</label>
            <input id="jsum" className="input" value={edit.summary ?? ""} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, summary: e.target.value })} maxLength={250} />
            <div className="grid grid-cols-2 gap-2">
              <div><label className="label" htmlFor="jpri">Priority</label>
                <select id="jpri" className="input" value={edit.priority ?? ""} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, priority: e.target.value })}>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select></div>
              <div><label className="label" htmlFor="jlab">Labels</label>
                <input id="jlab" className="input" value={(edit.labels ?? []).join(", ")} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, labels: e.target.value.split(",").map((x) => x.trim()) })} /></div>
            </div>
            <div className="flex items-center gap-2">
              <span className="label mb-0">Report</span>
              <div className="ml-auto flex gap-1">
                {(["preview", "edit"] as const).map((m) => <button key={m} onClick={() => setMode(m)} className={`rounded-sm px-2 py-0.5 text-[11px] ${mode === m ? "bg-brand-deep text-white" : "text-muted hover:bg-sunken"}`}>{m === "preview" ? "Preview" : "Edit text"}</button>)}
              </div>
            </div>
            {mode === "edit"
              ? <textarea aria-label="Report text" className="input min-h-[320px] font-mono text-[11px] leading-5" value={edit.description ?? ""} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
              : <ReportPreview text={edit.description ?? ""} priority={edit.priority ?? cur.priority} images={session && defect ? shots(session.id, defect) : []} />}
            <div className="label">Attachments</div>
            <label className="flex items-center gap-2"><input type="checkbox" checked={!!edit.attach_png} disabled={cur.status === "exported" || !(defect?.screenshot || defect?.consoleShot || defect?.networkShot)} onChange={(e) => setEdit({ ...edit, attach_png: e.target.checked })} />Screenshots: failure (annotated), Console view, Network view</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={!!edit.attach_har} disabled={cur.status === "exported"} onChange={(e) => setEdit({ ...edit, attach_har: e.target.checked })} />HAR and console log (the minute around the defect)</label>
            {defect && <p className="truncate font-mono text-[11px] text-subtle">{shortUrl(defect.url)}</p>}
          </div>
        )}
        <div className="space-y-1 border-t border-line p-3">
          {msg && <p className={`text-xs ${/^(Created|Saved|Root cause)/.test(msg) ? "text-emerald-700" : "text-red-700"}`}>{msg}</p>}
          {cur?.pdf_at && <p className="text-[11px] text-subtle">Saved as PDF {new Date(cur.pdf_at).toLocaleString()}</p>}
          <div className="flex gap-2">
            {cur && cur.status !== "exported" && <button className="btn-ghost" disabled={busy} title="Rewrite sections 7-8 with the AI model" onClick={analyse}>Analyse with AI</button>}
            {dirty && <button className="btn-ghost" disabled={busy} onClick={() => save().then(() => setMsg("Saved")).catch((e) => setMsg(e.message))}>Save draft</button>}
            <button className="btn-primary relative flex-1" disabled={busy || !session} onClick={downloadRunPdf} title={pdfReady ? "The report is ready to download" : undefined}>
              {busy ? "Working…" : "Download full report (PDF)"}
              {pdfReady && <span className={PDF_DOT} role="status" aria-label="The report is ready to download" />}
            </button>
          </div>
          <div className="flex items-center gap-2 text-[11px]">
            {cur && <button className="text-muted underline hover:text-fg" disabled={busy} onClick={downloadPdf}>Only this defect (PDF)</button>}
            <span className="ml-auto" />
            {jira?.configured
              ? <button className="text-muted underline hover:text-fg disabled:opacity-50" disabled={busy || !cur || cur.status === "exported"} onClick={push}>{cur?.status === "exported" ? `In Jira as ${cur.jira_key}` : `Push to Jira${jira?.projectKey ? ` (${jira.projectKey})` : ""}`}</button>
              : <Link className="text-subtle underline" href="/settings">Jira not set up</Link>}
          </div>
        </div>
      </>)}
    </section>
  );
}

const shots = (sid: string, d: { screenshot?: string; consoleShot?: string; networkShot?: string }) =>
  ([[d.screenshot, "Failure (annotated)"], [d.consoleShot, "Console"], [d.networkShot, "Network"]] as const)
    .filter(([f]) => !!f).map(([f, label]) => ({ src: `/api/sessions/${sid}/files/${f!.split("/").pop()}`, label }));

/** The draft rendered like the QA Issue Report card: header, issue ID, priority badge, numbered sections, evidence blocks, screenshots. */
function ReportPreview({ text, priority, images }: { text: string; priority: string; images: { src: string; label: string }[] }) {
  const lines = text.split("\n"), out: React.ReactNode[] = [];
  const issueId = /Issue ID:\s*([^·\n]+)/.exec(text)?.[1]?.trim();
  let list: { ordered: boolean; items: string[] } | undefined, code: string[] | undefined;
  const flush = () => {
    if (!list) return;
    const L = list.ordered ? "ol" : "ul";
    out.push(<L key={out.length} className={`${list.ordered ? "list-decimal" : "list-disc"} space-y-0.5 pl-5 text-fg`}>{list.items.map((it, i) => {
      const m = /^([A-Z][^:]{1,70}):\s(.*)$/.exec(it);
      return <li key={i}>{m ? <><span className="text-muted">{m[1]}:</span> {m[2]}</> : it}</li>;
    })}</L>);
    list = undefined;
  };
  for (const line of lines) {
    if (/^```/.test(line)) { if (code) { out.push(<pre key={out.length} className="overflow-x-auto whitespace-pre-wrap break-all rounded-sm bg-sunken p-2 font-mono text-[11px] text-fg-2">{code.join("\n")}</pre>); code = undefined; } else { flush(); code = []; } continue; }
    if (code) { code.push(line); continue; }
    const ol = /^\d+\.\s+(.*)$/.exec(line), ul = /^[-•]\s+(.*)$/.exec(line);
    if (ol || ul) { if (!list || list.ordered !== !!ol) { flush(); list = { ordered: !!ol, items: [] }; } list.items.push((ol ?? ul)![1]); continue; }
    flush();
    if (/^#\s/.test(line) || /^Issue ID:/.test(line)) continue; // shown in the header
    const h2 = /^##\s+(.*)$/.exec(line), h3 = /^###\s+(.*)$/.exec(line);
    if (h2) {
      out.push(<div key={out.length} className="mt-3 border-t border-line pt-2 font-semibold text-fg">{h2[1]}</div>);
      if (/^6\./.test(h2[1]) && images.length) out.push(<div key={out.length} className="grid grid-cols-3 gap-1.5">{images.map((im) => <a key={im.src} href={im.src} target="_blank" rel="noreferrer" className="block"><img src={im.src} alt={im.label} className="h-16 w-full rounded-sm border border-line object-cover object-top" /><span className="text-[10px] text-subtle">{im.label}</span></a>)}</div>);
    } else if (h3) out.push(<div key={out.length} className="mt-1.5 text-[10px] font-semibold text-muted">{h3[1]}</div>);
    else if (line.trim()) out.push(<p key={out.length} className="text-fg">{line}</p>);
  }
  flush();
  const high = /highest|high/i.test(priority);
  return (
    <div className="space-y-1 rounded-lg border border-line bg-sunken p-3 text-xs leading-relaxed">
      <div className="flex items-start gap-2">
        <div><div className="text-sm font-semibold text-fg">QA Issue Report</div>{issueId && <div className="text-[11px] text-muted">Issue ID: {issueId}</div>}</div>
        <span className={`badge ml-auto ${high ? "bg-red-50 text-red-700" : "bg-amber-100 text-amber-700"}`}>{priority}</span>
      </div>
      {out}
    </div>
  );
}
