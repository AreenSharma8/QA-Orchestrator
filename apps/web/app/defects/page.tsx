"use client";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CoverageTable } from "@/components/coverage-table";
import { api, type DefectEvidence, type LatestRun, type ModuleResult, type Lifecycle, type RegistryCounts, type RegistryDefect, type RegistryProject, type Severity } from "@/lib/api";
import { PasswordGate, useMe, AppShell } from "@/components/shell";
import { errorInfo, LoadError, Skeleton, type LoadErrorInfo } from "@/components/states";
import { HistoryStrip, SevChip, StatusChip } from "@/components/registry";

/**
 * The defect registry of a site: every unique defect with its permanent BUG id, severity (with the reason), lifecycle
 * status and history across runs. The same numbers the run summary, the bug report and the PDF use.
 */
const SEVS: Severity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
const GROUPS: { id: string; label: string; match: (d: RegistryDefect, latest?: LatestRun) => boolean }[] = [
  // What the latest completed run found (seen in it) or resolved: the default view.
  { id: "latest", label: "Latest run", match: (d, l) => !!l && (l.seen.includes(d.bug_no) || l.changes[d.bug_no] === "resolved") },
  { id: "active", label: "Active", match: (d) => ["OPEN", "REOPENED", "INTERMITTENT"].includes(d.status) && d.first_party && d.severity !== "INFO" && !["content", "ai", "performance"].includes(d.category) },
  { id: "verify", label: "Needs verification", match: (d) => d.status === "NEEDS_VERIFICATION" || d.status === "NOT_REPRODUCED" },
  { id: "suspected", label: "Suspected", match: (d) => d.status === "SUSPECTED" },
  { id: "info", label: "Informational", match: (d) => (d.severity === "INFO" || !d.first_party || ["content", "ai", "performance"].includes(d.category)) && !["RESOLVED", "FALSE_POSITIVE", "WONT_FIX"].includes(d.status) },
  { id: "resolved", label: "Resolved", match: (d) => d.status === "RESOLVED" },
  { id: "closed", label: "False positive / won't fix", match: (d) => d.status === "FALSE_POSITIVE" || d.status === "WONT_FIX" },
  { id: "all", label: "All", match: () => true },
];

export default function DefectsPage() {
  const { me, status, error, reload } = useMe();
  const [projects, setProjects] = useState<RegistryProject[]>();
  const [project, setProject] = useState<string>();
  const [data, setData] = useState<{ counts: RegistryCounts; defects: RegistryDefect[]; latestRun?: LatestRun }>();
  const [evidence, setEvidence] = useState<Record<number, DefectEvidence | "loading" | "error">>({});
  const [err, setErr] = useState<LoadErrorInfo>();
  const [group, setGroup] = useState("latest"); const [q, setQ] = useState(""); const [open, setOpen] = useState<number>();

  useEffect(() => {
    if (!me) return;
    api<RegistryProject[]>("/registry").then((p) => {
      setProjects(p);
      const want = new URLSearchParams(window.location.search).get("project");
      setProject(want && p.some((x) => x.project === want) ? want : p[0]?.project);
    }).catch((e) => setErr(errorInfo(e)));
  }, [me]);
  const load = useCallback(() => {
    if (!project) return;
    setData(undefined); setErr(undefined);
    api<{ counts: RegistryCounts; defects: RegistryDefect[]; latestRun?: LatestRun }>(`/registry/${encodeURIComponent(project)}`).then(setData).catch((e) => setErr(errorInfo(e)));
    setEvidence({});
    const u = new URL(window.location.href); u.searchParams.set("project", project); window.history.replaceState(null, "", u);
  }, [project]);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => {
    const g = GROUPS.find((x) => x.id === group)!, s = q.trim().toLowerCase();
    return (data?.defects ?? []).filter((d) => g.match(d, data?.latestRun) && (!s || `${d.bug} ${d.title} ${d.category} ${d.pages.join(" ")}`.toLowerCase().includes(s)))
      .sort((a, b) => SEVS.indexOf(a.severity) - SEVS.indexOf(b.severity) || a.bug_no - b.bug_no);
  }, [data, group, q]);
  // A defect's evidence (screenshot, page, steps to reproduce), loaded when its row is opened.
  useEffect(() => {
    if (open === undefined || !project || evidence[open]) return;
    setEvidence((e) => ({ ...e, [open]: "loading" }));
    api<DefectEvidence>(`/registry/${encodeURIComponent(project)}/${open}/evidence`).then((ev) => setEvidence((e) => ({ ...e, [open]: ev }))).catch(() => setEvidence((e) => ({ ...e, [open]: "error" })));
  }, [open, project, evidence]);

  async function triage(d: RegistryDefect, st: "FALSE_POSITIVE" | "WONT_FIX" | "AUTO") {
    const reason = st === "AUTO" ? "" : window.prompt(st === "FALSE_POSITIVE" ? "Why is this not a real defect?" : "Why will it not be fixed?") ?? undefined;
    if (reason === undefined) return;
    await api(`/registry/${encodeURIComponent(d.project)}/${d.bug_no}`, { method: "PATCH", body: { status: st, reason } });
    load();
  }

  const c = data?.counts, max = Math.max(1, ...SEVS.map((s) => c?.bySeverity[s] ?? 0));
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <AppShell me={me}>
        <div><div className="mx-auto max-w-[1120px] space-y-8 px-4 py-6 sm:px-8 sm:py-8">
          <section className="flex flex-wrap items-end justify-between gap-4">
            <div>
                            <h1 className="display text-2xl">Defects</h1>
              <p className="mt-1 max-w-2xl text-[13.5px] text-muted">Every unique defect of a site, across all its runs. A defect keeps its BUG number for life; it is resolved only when a run re-checks the same place and no longer sees it.</p>
            </div>
            {projects && projects.length > 0 && (
              <label className="flex items-center gap-2 text-sm"><span className="kpi-label">Site</span>
                <select className="input w-auto font-mono" value={project} onChange={(e) => { setProject(e.target.value); setOpen(undefined); }}>
                  {projects.map((p) => <option key={p.project} value={p.project}>{p.project} · {p.active} active</option>)}
                </select>
              </label>
            )}
          </section>

          {err && <LoadError what="the defect registry" error={err} onRetry={load} />}
          {projects && !projects.length && <div className="card p-8 text-center text-sm text-muted">No defects recorded yet. They appear here after the first finished run.</div>}
          {project && !data && !err && <Skeleton rows={5} />}

          {c && data && (<>
            <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1.4fr_repeat(4,1fr)]">
              <div className="card-dark flex flex-col justify-between p-5">
                <span className="text-[12.5px] font-medium text-accent-ink">Active confirmed</span>
                <span className="text-5xl font-semibold tracking-tight tabular-nums text-fg">{c.active}</span>
                <span className="text-xs text-subtle">reproduced, first-party, not informational</span>
              </div>
              {SEVS.slice(0, 4).map((s) => (
                <div key={s} className="kpi"><span className="kpi-label">{s.toLowerCase()}</span><span className="kpi-value">{c.bySeverity[s]}</span><span className="self-start"><SevChip s={s} /></span></div>
              ))}
            </section>
            <section className="grid gap-3 sm:grid-cols-4">
              {([["Needs verification", c.needsVerification + c.notReproduced, "seen, not yet confirmed"], ["Suspected", c.suspected, "a judgment: needs a person"], ["Resolved", c.resolved, "re-checked and gone"], ["Informational", c.informational, "third-party, suggestions, measurements"]] as const).map(([l, n, h]) => (
                <div key={l} className="kpi"><span className="kpi-label">{l}</span><span className="kpi-value text-2xl">{n}</span><span className="text-xs text-subtle">{h}</span></div>
              ))}
            </section>
            {data.latestRun && <LatestRunCard run={data.latestRun} />}
            <section className="card p-5">
              <div className="mb-3 flex items-baseline justify-between"><h2 className="text-lg font-semibold">Active defects by severity</h2><span className="kpi-label">count of unique defects</span></div>
              <div className="space-y-2">
                {SEVS.slice(0, 4).map((s) => (
                  <div key={s} className="grid grid-cols-[90px_1fr_32px] items-center gap-3">
                    <SevChip s={s} />
                    <div className="h-3 overflow-hidden rounded-full bg-sunken"><div className={`h-full rounded-full ${s === "CRITICAL" ? "bg-red-700" : s === "HIGH" ? "bg-red-500" : s === "MEDIUM" ? "bg-amber-500" : "bg-brand"}`} style={{ width: `${((c.bySeverity[s] ?? 0) / max) * 100}%` }} /></div>
                    <span className="text-right font-mono text-sm tabular-nums text-fg">{c.bySeverity[s]}</span>
                  </div>
                ))}
              </div>
            </section>

            <section>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div role="tablist" aria-label="Defect status" className="no-scrollbar flex gap-1 overflow-x-auto">
                  {GROUPS.map((g) => <button key={g.id} role="tab" aria-selected={group === g.id} onClick={() => { setGroup(g.id); setOpen(undefined); }} className="capsule">{g.label} <span className="font-mono text-[11px] opacity-70">{data.defects.filter((d) => g.match(d, data.latestRun)).length}</span></button>)}
                </div>
                <input className="input w-full sm:w-64" placeholder="Search BUG id, title, page…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search defects" />
              </div>
              <div className="card overflow-x-auto">
                <table className="w-full min-w-[860px] text-sm">
                  <thead className="border-b border-line bg-sunken text-left"><tr className="kpi-label">
                    <th className="px-4 py-2 font-normal">ID</th><th className="px-2 py-2 font-normal">Severity</th><th className="px-2 py-2 font-normal">Defect</th><th className="px-2 py-2 font-normal">Status</th><th className="px-2 py-2 font-normal">Pages</th><th className="px-2 py-2 font-normal">Last runs</th><th className="px-4 py-2 text-right font-normal">Seen</th>
                  </tr></thead>
                  <tbody>
                    {shown.map((d) => (<Fragment key={d.bug}>
                      <tr className="cursor-pointer border-b border-line align-top hover:bg-sunken" onClick={() => setOpen(open === d.bug_no ? undefined : d.bug_no)} aria-expanded={open === d.bug_no}>
                        <td className="px-4 py-3 font-mono text-xs font-semibold text-fg">{d.bug}</td>
                        <td className="px-2 py-3"><SevChip s={d.severity} /></td>
                        <td className="px-2 py-3"><div className="font-medium text-fg">{d.title}{data.latestRun?.changes[d.bug_no] && data.latestRun.changes[d.bug_no] !== "persistent" && <span className="ml-2 rounded-full bg-sunken px-2 py-0.5 font-mono text-[10px] text-fg-2">{data.latestRun.changes[d.bug_no]} in the latest run</span>}</div><div className="mt-0.5 font-mono text-[11px] text-subtle">{d.category}{d.first_party ? "" : " · third-party"}{d.environments.length ? ` · ${d.environments.length} browser/screen` : ""}</div></td>
                        <td className="px-2 py-3"><StatusChip s={d.status} manual={d.manual} /></td>
                        <td className="px-2 py-3 font-mono text-xs">{d.pages.length === 1 ? d.pages[0] : `${d.pages.length} pages`}</td>
                        <td className="px-2 py-3"><HistoryStrip history={d.history} /></td>
                        <td className="px-4 py-3 text-right font-mono text-xs tabular-nums">{d.times_seen}×</td>
                      </tr>
                      {open === d.bug_no && (
                        <tr className="border-b border-line bg-[#f9fafb]"><td colSpan={7} className="px-4 py-4">
                          <EvidencePanel ev={evidence[d.bug_no]} />
                          <div className="mt-4 grid gap-4 text-sm md:grid-cols-2">
                            <div className="space-y-2">
                              <div><span className="kpi-label">Why this severity</span><p className="text-fg-2">{d.severity_reason}</p></div>
                              <div><span className="kpi-label">Why this status</span><p className="text-fg-2">{d.status_reason || "—"}</p></div>
                              <div><span className="kpi-label">Confidence</span><p className="font-mono text-xs">{d.confidence}</p></div>
                            </div>
                            <div className="space-y-2">
                              <div><span className="kpi-label">Pages ({d.pages.length})</span><p className="font-mono text-xs text-fg-2">{d.pages.slice(0, 12).join("  ·  ")}{d.pages.length > 12 ? "  …" : ""}</p></div>
                              {d.environments.length > 0 && <div><span className="kpi-label">Browsers / screens</span><p className="font-mono text-xs text-fg-2">{d.environments.join("  ·  ")}</p></div>}
                              <div><span className="kpi-label">First / last seen</span><p className="font-mono text-xs">{new Date(d.first_seen).toLocaleString()} → {d.last_seen ? new Date(d.last_seen).toLocaleString() : "—"} · <Link className="text-blue-700 underline" href={`/?s=${d.last_session ?? d.first_session}`}>open the last run</Link></p></div>
                              <div className="flex flex-wrap gap-2 pt-1">
                                {!d.manual && <><button className="btn-ghost text-xs" onClick={(e) => { e.stopPropagation(); void triage(d, "FALSE_POSITIVE"); }}>Mark false positive</button><button className="btn-ghost text-xs" onClick={(e) => { e.stopPropagation(); void triage(d, "WONT_FIX"); }}>Won&apos;t fix</button></>}
                                {d.manual && <button className="btn-ghost text-xs" onClick={(e) => { e.stopPropagation(); void triage(d, "AUTO"); }}>Back to automatic triage</button>}
                              </div>
                            </div>
                          </div>
                        </td></tr>
                      )}
                    </Fragment>))}
                    {!shown.length && <tr><td colSpan={7} className="px-4 py-10 text-center text-subtle">Nothing in this group.</td></tr>}
                  </tbody>
                </table>
              </div>
            </section>
          </>)}
        </div></div>
      </AppShell>
    </PasswordGate>
  );
}
/** The latest completed run of the site: when, what it found compared with before, and each testing module's result. */
function LatestRunCard({ run }: { run: LatestRun }) {
  const t = run.thisRun;
  return (
    <section className="card p-5">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">Latest completed run</h2>
        <span className="font-mono text-xs text-subtle">{new Date(run.at).toLocaleString()} · <Link className="text-blue-700 underline" href={`/?s=${run.sessionId}`}>open the run</Link></span>
      </div>
      {t && <div className="mb-3 grid gap-3 sm:grid-cols-4">
        {([["New", t.new], ["Still there", t.persistent], ["Back again", t.reopened], ["Resolved", t.resolved]] as const).map(([l, n]) => <div key={l} className="kpi"><span className="kpi-label">{l}</span><span className="kpi-value text-2xl">{n}</span></div>)}
      </div>}
      {run.modules.length > 0 && <CoverageTable modules={run.modules} />}
    </section>
  );
}

/** A defect's evidence: the latest run that checked it, then each occurrence with its page, screenshot and steps to reproduce. */
function EvidencePanel({ ev }: { ev?: DefectEvidence | "loading" | "error" }) {
  if (!ev || ev === "loading") return <div className="text-xs text-subtle">Loading the evidence…</div>;
  if (ev === "error") return <div className="text-xs text-red-700">The evidence could not be loaded.</div>;
  return (
    <div className="space-y-4">
      {ev.latest && <p className="text-sm text-fg-2"><span className="kpi-label mr-2">Latest run</span>{new Date(ev.latest.at).toLocaleString()}: {ev.latest.seen ? "seen again" : ev.latest.covered ? "checked and not seen" : "not checked in that run"} ({ev.latest.status.replace("_", " ").toLowerCase()}{ev.latest.reason ? `: ${ev.latest.reason}` : ""})</p>}
      {!ev.occurrences.length && <p className="text-xs text-subtle">No screenshot or steps are stored for this defect (the run folder of its last sighting is no longer available).</p>}
      {ev.occurrences.map((o) => (
        <div key={o.id} className="grid gap-4 rounded-lg border border-line bg-white p-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <div className="space-y-2 text-sm">
            <div className="font-medium text-fg">{o.title}</div>
            <div><span className="kpi-label">Found on</span><p className="font-mono text-xs"><a className="text-blue-700 underline" href={o.url} target="_blank" rel="noreferrer noopener">{o.page}</a>{o.environment ? ` · ${o.environment}` : ""}</p></div>
            <div><span className="kpi-label">Steps to reproduce</span><ol className="mt-1 list-decimal space-y-1 pl-5 text-fg-2">{o.steps.map((s, i) => <li key={i}>{s}</li>)}</ol></div>
            {(o.expected || o.actual) && <div className="grid gap-2 sm:grid-cols-2">
              {o.expected && <div><span className="kpi-label">Expected</span><p className="text-fg-2">{o.expected}</p></div>}
              {o.actual && <div><span className="kpi-label">Actual</span><p className="text-fg-2">{o.actual}</p></div>}
            </div>}
          </div>
          <div>{o.screenshot
            ? <a href={`/api/sessions/${ev.seenIn!.sessionId}/evidence?p=${encodeURIComponent(o.screenshot)}`} target="_blank" rel="noreferrer"><img src={`/api/sessions/${ev.seenIn!.sessionId}/evidence?p=${encodeURIComponent(o.screenshot)}`} alt={`Screenshot of ${o.page}: ${o.title}`} className="w-full rounded border border-line" loading="lazy" /></a>
            : <div className="flex h-full min-h-24 items-center justify-center rounded border border-dashed border-line text-xs text-subtle">no screenshot for this one (a network or console finding)</div>}</div>
        </div>
      ))}
    </div>
  );
}
export type { Lifecycle };
