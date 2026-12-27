"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Icon } from "@/components/icons";
import { CoverageTable } from "@/components/coverage-table";
import { api, type Lifecycle, type ModuleResult, type RegistryCounts, type RegistryDefect, type Severity } from "@/lib/api";

/** Severity chip: the word and a colour (never colour alone). */
export function SevChip({ s }: { s: Severity }) {
  return <span className={s === "CRITICAL" ? "sev-critical" : s === "HIGH" ? "sev-high" : s === "MEDIUM" ? "sev-medium" : s === "LOW" ? "sev-low" : "sev-info"}>{s === "INFO" ? "info" : s.toLowerCase()}</span>;
}
const STATUS: Record<Lifecycle, [string, string]> = {
  OPEN: ["open", "bg-red-50 text-red-800 ring-red-200"], REOPENED: ["reopened", "bg-red-100 text-red-900 ring-red-300"], INTERMITTENT: ["intermittent", "bg-amber-50 text-amber-800 ring-amber-200"],
  NEEDS_VERIFICATION: ["needs verification", "bg-sunken text-fg-2 ring-line-strong"], NOT_REPRODUCED: ["not reproduced", "bg-sunken text-muted ring-line"], SUSPECTED: ["suspected", "bg-sunken text-muted ring-line"],
  RESOLVED: ["resolved", "bg-[#eef2ff] text-[#3730a3] ring-[#c7d2fe]"], FALSE_POSITIVE: ["false positive", "bg-white text-subtle ring-line"], WONT_FIX: ["won't fix", "bg-white text-subtle ring-line"],
};
export function StatusChip({ s, manual }: { s: Lifecycle; manual?: boolean }) {
  const [label, cls] = STATUS[s] ?? [s.toLowerCase(), "bg-sunken text-muted ring-line"];
  return <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-medium ring-1 ring-inset ${cls}`} title={manual ? "set by a person" : undefined}>{label}{manual ? " ✎" : ""}</span>;
}
/** The last runs, oldest left: filled = seen, hollow = checked and not seen, dashed = not checked by that run. */
export function HistoryStrip({ history }: { history: RegistryDefect["history"] }) {
  const h = history.slice(-10);
  return (
    <span className="inline-flex items-center gap-1" aria-label={`last ${h.length} runs: ${h.filter((x) => x.seen).length} seen`}>
      {h.map((x, i) => <span key={i} title={`${new Date(x.at).toLocaleString()}: ${x.seen ? "seen" : x.covered ? "checked, not seen" : "not checked"}`}
        className={`h-2.5 w-2.5 rounded-[3px] ${x.seen ? "bg-fg" : x.covered ? "bg-white ring-1 ring-fg/40 ring-inset" : "border border-dashed border-line-strong"}`} />)}
    </span>
  );
}

/**
 * The finished run's results, at the top of the Report tab: a verdict first (from the registry's confirmed defects),
 * the four numbers that matter, the test coverage (collapsible) and the downloads.
 */
export function RunRegistry({ sessionId }: { sessionId?: string }) {
  const [r, setR] = useState<{ counts: RegistryCounts | null; defects: RegistryDefect[]; project?: string; modules?: ModuleResult[] }>();
  useEffect(() => { setR(undefined); if (sessionId) api<{ counts: RegistryCounts | null; defects: RegistryDefect[]; project?: string; modules?: ModuleResult[] }>(`/sessions/${sessionId}/registry`).then(setR).catch(() => setR(undefined)); }, [sessionId]);
  if (!r?.counts) return null;
  const c = r.counts, project = r.project ?? r.defects[0]?.project;
  const blocking = (c.bySeverity.CRITICAL ?? 0) + (c.bySeverity.HIGH ?? 0);
  const mods = r.modules ?? [], ran = mods.filter((m) => m.selected && m.ran).length, missed = mods.filter((m) => m.selected && !m.ran);
  const [tone, headline] = blocking ? ["border-red-200 bg-red-50 text-red-800", `Not ready to launch: ${blocking} blocking defect${blocking === 1 ? "" : "s"}`]
    : c.active ? ["border-amber-200 bg-amber-50 text-amber-900", `${c.active} confirmed defect${c.active === 1 ? "" : "s"} to fix, none blocking`]
    : ["border-emerald-200 bg-emerald-50 text-emerald-800", "No confirmed defects in what was tested"];
  const kpis: [string, number, string][] = [["Confirmed", c.active, "reproduced, first-party"], ["To verify", r.defects.filter((d) => d.seenThisRun && d.status === "NEEDS_VERIFICATION" && d.severity !== "INFO").length, "seen once in this run"], ["New in this run", c.thisRun.new, "first seen now"], ["Resolved", c.thisRun.resolved, "re-checked and gone"]];
  return (
    <div className="max-h-[60%] shrink-0 space-y-3 overflow-y-auto border-b border-line bg-canvas px-4 py-4">
      <div className={`rounded-xl border px-4 py-3 ${tone}`}>
        <div className="flex flex-wrap items-center gap-2"><Icon name={blocking ? "alert" : c.active ? "alert" : "check"} className="h-5 w-5" /><span className="text-[15px] font-semibold">{headline}</span></div>
        {mods.length > 0 && <p className="mt-1 text-[13px] opacity-90">{ran} of {mods.length} testing modules ran{missed.length ? `; not run: ${missed.map((m) => m.label.replace(/ testing$/i, "")).join(", ")}` : ""}. {(["CRITICAL", "HIGH", "MEDIUM", "LOW"] as Severity[]).filter((s) => c.bySeverity[s]).map((s) => `${c.bySeverity[s]} ${s.toLowerCase()}`).join(" · ")}</p>}
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-2">
        {kpis.map(([l, n, d]) => <div key={l} className="rounded-lg border border-line bg-surface px-3 py-2"><div className="text-[12px] text-subtle">{l}</div><div className="text-xl font-semibold tabular-nums text-fg">{n}</div><div className="text-[11.5px] text-subtle">{d}</div></div>)}
      </div>
      {mods.length > 0 && (
        <details className="group rounded-lg border border-line bg-surface">
          <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-[13px] font-medium text-fg">Test coverage by module<Icon name="chevronDown" className="h-4 w-4 text-subtle transition-transform group-open:rotate-180" /></summary>
          <div className="border-t border-line px-3 py-3"><CoverageTable modules={mods} bare /></div>
        </details>
      )}
      {sessionId && (
        <div className="flex flex-wrap gap-2">
          <a className="btn-primary" href={`/api/sessions/${sessionId}/report.pdf`}><Icon name="download" />Run report (PDF)</a>
          <a className="btn-ghost" href={`/api/sessions/${sessionId}/assessment.pdf`}><Icon name="download" />Assessment (PDF)</a>
          {project && <Link className="btn-quiet" href={`/defects?project=${encodeURIComponent(project)}`}>All defects of {project}<Icon name="arrowRight" /></Link>}
        </div>
      )}
    </div>
  );
}
