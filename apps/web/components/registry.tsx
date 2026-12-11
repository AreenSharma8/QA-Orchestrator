"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, type Lifecycle, type ModuleResult, type RegistryCounts, type RegistryDefect, type Severity } from "@/lib/api";

/** Severity chip: the word and a colour (never colour alone). */
export function SevChip({ s }: { s: Severity }) {
  return <span className={s === "CRITICAL" ? "sev-critical" : s === "HIGH" ? "sev-high" : s === "MEDIUM" ? "sev-medium" : s === "LOW" ? "sev-low" : "sev-info"}>{s === "INFO" ? "info" : s.toLowerCase()}</span>;
}
const STATUS: Record<Lifecycle, [string, string]> = {
  OPEN: ["open", "bg-red-50 text-red-800 ring-red-200"], REOPENED: ["reopened", "bg-red-100 text-red-900 ring-red-300"], INTERMITTENT: ["intermittent", "bg-amber-50 text-amber-800 ring-amber-200"],
  NEEDS_VERIFICATION: ["needs verification", "bg-sunken text-fg-2 ring-line-strong"], NOT_REPRODUCED: ["not reproduced", "bg-sunken text-muted ring-line"], SUSPECTED: ["suspected", "bg-sunken text-muted ring-line"],
  RESOLVED: ["resolved", "bg-[#e8f3c4] text-[#3e5110] ring-[#c2de63]"], FALSE_POSITIVE: ["false positive", "bg-white text-subtle ring-line"], WONT_FIX: ["won't fix", "bg-white text-subtle ring-line"],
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

const MOD: Record<string, string> = { PASSED: "bg-[#e8f3c4] text-[#3e5110] ring-[#c2de63]", FAILED: "bg-red-50 text-red-800 ring-red-200", WARNING: "bg-amber-50 text-amber-800 ring-amber-200",
  NOT_TESTED: "bg-white text-subtle ring-line", REQUIRES_ACCESS: "bg-white text-subtle ring-line", NOT_SELECTED: "bg-white text-subtle ring-line" };
/** The run's place in the registry: unique defects, what changed in this run. Shown above the bug report drafts. */
export function RunRegistry({ sessionId }: { sessionId?: string }) {
  const [r, setR] = useState<{ counts: RegistryCounts | null; defects: RegistryDefect[]; project?: string; modules?: ModuleResult[] }>();
  useEffect(() => { setR(undefined); if (sessionId) api<{ counts: RegistryCounts | null; defects: RegistryDefect[]; project?: string; modules?: ModuleResult[] }>(`/sessions/${sessionId}/registry`).then(setR).catch(() => setR(undefined)); }, [sessionId]);
  if (!r?.counts) return null;
  const c = r.counts, project = r.project ?? r.defects[0]?.project;
  return (
    <div className="border-b border-line bg-[#fbfcf8] px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="kpi-label">Registry</span>
        <span className="font-mono text-sm text-fg"><b className="text-base">{c.active}</b> active confirmed</span>
        {(["CRITICAL", "HIGH", "MEDIUM", "LOW"] as Severity[]).filter((s) => c.bySeverity[s]).map((s) => <span key={s} className="inline-flex items-center gap-1"><SevChip s={s} /><span className="font-mono text-xs">{c.bySeverity[s]}</span></span>)}
        {sessionId && <a className="ml-auto font-mono text-xs text-blue-700 underline" href={`/api/sessions/${sessionId}/assessment.pdf`}>assessment PDF</a>}
        {project && <Link className="font-mono text-xs text-blue-700 underline" href={`/defects?project=${encodeURIComponent(project)}`}>open the registry →</Link>}
      </div>
      {r.modules && <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Testing modules">
        {r.modules.filter((m) => m.selected || m.status !== "NOT_SELECTED").map((m) => <span key={m.id} title={m.detail} className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] ring-1 ring-inset ${MOD[m.status] ?? MOD.NOT_TESTED}`}>{m.label.replace(/ testing$/i, "")} · {m.status.replace("_", " ").toLowerCase()}</span>)}
      </div>}
      <div className="mt-1 font-mono text-[11px] text-subtle">this run: {c.thisRun.new} new · {c.thisRun.persistent} still present · {c.thisRun.reopened} reopened · {c.thisRun.resolved} resolved · {c.needsVerification} need verification · {c.informational} informational</div>
    </div>
  );
}
