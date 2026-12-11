"use client";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api, type Lifecycle, type RegistryCounts, type RegistryDefect, type RegistryProject, type Severity } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";
import { errorInfo, LoadError, Skeleton, type LoadErrorInfo } from "@/components/states";
import { HistoryStrip, SevChip, StatusChip } from "@/components/registry";

/**
 * The defect registry of a site: every unique defect with its permanent BUG id, severity (with the reason), lifecycle
 * status and history across runs. The same numbers the run summary, the bug report and the PDF use.
 */
const SEVS: Severity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
const GROUPS: { id: string; label: string; match: (d: RegistryDefect) => boolean }[] = [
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
  const [data, setData] = useState<{ counts: RegistryCounts; defects: RegistryDefect[] }>();
  const [err, setErr] = useState<LoadErrorInfo>();
  const [group, setGroup] = useState("active"); const [q, setQ] = useState(""); const [open, setOpen] = useState<number>();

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
    api<{ counts: RegistryCounts; defects: RegistryDefect[] }>(`/registry/${encodeURIComponent(project)}`).then(setData).catch((e) => setErr(errorInfo(e)));
    const u = new URL(window.location.href); u.searchParams.set("project", project); window.history.replaceState(null, "", u);
  }, [project]);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => {
    const g = GROUPS.find((x) => x.id === group)!, s = q.trim().toLowerCase();
    return (data?.defects ?? []).filter((d) => g.match(d) && (!s || `${d.bug} ${d.title} ${d.category} ${d.pages.join(" ")}`.toLowerCase().includes(s)))
      .sort((a, b) => SEVS.indexOf(a.severity) - SEVS.indexOf(b.severity) || a.bug_no - b.bug_no);
  }, [data, group, q]);

  async function triage(d: RegistryDefect, st: "FALSE_POSITIVE" | "WONT_FIX" | "AUTO") {
    const reason = st === "AUTO" ? "" : window.prompt(st === "FALSE_POSITIVE" ? "Why is this not a real defect?" : "Why will it not be fixed?") ?? undefined;
    if (reason === undefined) return;
    await api(`/registry/${encodeURIComponent(d.project)}/${d.bug_no}`, { method: "PATCH", body: { status: st, reason } });
    load();
  }

  const c = data?.counts, max = Math.max(1, ...SEVS.map((s) => c?.bySeverity[s] ?? 0));
  return (
    <PasswordGate me={me} status={status} error={error} onRetry={reload}>
      <div className="flex h-screen flex-col">
        <TopBar me={me} />
        <main className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[1180px] space-y-8 px-4 py-8 sm:px-6 sm:py-10">
          <section className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <span className="eyebrow">{"// defect registry"}</span>
              <h1 className="display mt-2 text-4xl sm:text-6xl">Defects</h1>
              <p className="mt-2 max-w-2xl text-sm text-muted">Every unique defect of a site, across all its runs. A defect keeps its BUG number for life; it is resolved only when a run re-checks the same place and no longer sees it.</p>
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
                <span className="font-mono text-[11px] tracking-[0.14em] text-lime uppercase">Active confirmed</span>
                <span className="font-mono text-6xl font-semibold tabular-nums">{c.active}</span>
                <span className="text-xs text-[#b9c6b4]">reproduced, first-party, not informational</span>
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
            <section className="card p-5">
              <div className="mb-3 flex items-baseline justify-between"><h2 className="font-display text-lg font-black uppercase" style={{ fontStretch: "85%" }}>Active defects by severity</h2><span className="kpi-label">count of unique defects</span></div>
              <div className="space-y-2">
                {SEVS.slice(0, 4).map((s) => (
                  <div key={s} className="grid grid-cols-[90px_1fr_32px] items-center gap-3">
                    <SevChip s={s} />
                    <div className="h-3 overflow-hidden rounded-full bg-sunken"><div className={`h-full rounded-full ${s === "CRITICAL" ? "bg-[#2b0c0c]" : s === "HIGH" ? "bg-red-500" : s === "MEDIUM" ? "bg-amber-500" : "bg-brand"}`} style={{ width: `${((c.bySeverity[s] ?? 0) / max) * 100}%` }} /></div>
                    <span className="text-right font-mono text-sm tabular-nums text-fg">{c.bySeverity[s]}</span>
                  </div>
                ))}
              </div>
            </section>

            <section>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div role="tablist" aria-label="Defect status" className="no-scrollbar flex gap-1 overflow-x-auto">
                  {GROUPS.map((g) => <button key={g.id} role="tab" aria-selected={group === g.id} onClick={() => { setGroup(g.id); setOpen(undefined); }} className="capsule">{g.label} <span className="font-mono text-[11px] opacity-70">{data.defects.filter(g.match).length}</span></button>)}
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
                        <td className="px-2 py-3"><div className="font-medium text-fg">{d.title}</div><div className="mt-0.5 font-mono text-[11px] text-subtle">{d.category}{d.first_party ? "" : " · third-party"}{d.environments.length ? ` · ${d.environments.length} browser/screen` : ""}</div></td>
                        <td className="px-2 py-3"><StatusChip s={d.status} manual={d.manual} /></td>
                        <td className="px-2 py-3 font-mono text-xs">{d.pages.length === 1 ? d.pages[0] : `${d.pages.length} pages`}</td>
                        <td className="px-2 py-3"><HistoryStrip history={d.history} /></td>
                        <td className="px-4 py-3 text-right font-mono text-xs tabular-nums">{d.times_seen}×</td>
                      </tr>
                      {open === d.bug_no && (
                        <tr className="border-b border-line bg-[#fbfcf8]"><td colSpan={7} className="px-4 py-4">
                          <div className="grid gap-4 text-sm md:grid-cols-2">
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
        </div></main>
      </div>
    </PasswordGate>
  );
}
export type { Lifecycle };
