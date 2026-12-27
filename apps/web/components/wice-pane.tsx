"use client";
import { ModuleProgress } from "@/components/module-progress";
import { useEffect, useMemo, useState } from "react";
import { Background, ReactFlow, type Edge, type Node } from "@xyflow/react";
import type { AgentsView, TestSession, WiceProgress } from "@/lib/api";
import type { Live } from "./live";

/**
 * WICE dashboard (section 20): live counters (discovery, testing and verification counted apart), a page-level coverage
 * view (expand a page: its test cases, results, accessibility and reuse), the readable test plan, the regression tests,
 * and the live agent view (the manager and its worker lanes). Never shows 100% while work is left.
 */
interface ReportPage { path: string; pageId?: string; kind: string; sentTo?: string; cards: number; forms: number; links: number; light?: boolean; reused?: boolean; a11y?: number }
interface Ledger { pages: { discovered: number; inspected: number; inspectedNow?: number; light: number; reused: number; notReached: number; failedToOpen: number }; tests: { planned: number; executed: number; passed: number; failed: number; problems?: number; casesRun?: number; skipped: number; blocked: number; deferred: number; escalated: number; reusedPass: number };
  findings: { total: number; confirmed: number; suspected: number; not_reproduced: number; unverified: number }; regression: { written: number; discarded: number }; accessibility: { pagesChecked: number; violations: Record<string, number> }; elements: { discovered: number }; components: { shared: number } }
interface ExploreReport { survey?: { pages: ReportPage[]; results: { name: string; result: string; details: string[] }[]; gaps?: string[] }; ledger?: Ledger; regression?: { id: string; file?: string; kept: boolean; note: string }[] }
interface CaseRow { id: string; page: string; title: string; type: string; priority?: number; decision?: { outcome: string; reason: string } }

/** Failed cases once per problem: "the same issue as TC-015" and "… also on /page" belong to the case they repeat. */
function problemsOf(results: { name: string; result: string; details?: string[] }[]): number {
  const keys = new Set<string>();
  for (const r of results) if (r.result === "fail") { const same = (r.details ?? []).map((d) => /the same issue as (TC-\d+)/i.exec(d)?.[1]).find(Boolean); keys.add(same ?? /^(TC-\d+)/.exec(r.name)?.[1] ?? r.name); }
  return keys.size;
}
const pct = (a: number, b: number) => (b ? `${Math.min(99, Math.floor((a / b) * 100))}%` : "–"); // never 100% from rounding
const Stat = ({ label, value, tone, sub }: { label: string; value: string | number; tone?: string; sub?: string }) => (
  <div className="rounded-lg border border-line bg-surface px-2.5 py-2"><div className={`text-lg font-semibold tabular-nums ${tone ?? "text-fg"}`}>{value}</div><div className="text-[11.5px] text-muted">{label}</div>{sub && <div className="mt-0.5 text-[10.5px] leading-tight text-subtle">{sub}</div>}</div>
);

function useExploreFiles(session?: TestSession, finished?: boolean) {
  const [report, setReport] = useState<ExploreReport>(); const [cases, setCases] = useState<CaseRow[]>([]);
  useEffect(() => {
    if (!session || !finished) return;
    let gone = false;
    fetch(`/api/sessions/${session.id}/explore/report.json`).then((r) => (r.ok ? r.json() : undefined)).then((j) => { if (!gone) setReport(j); }).catch(() => {});
    fetch(`/api/sessions/${session.id}/explore/test-cases.json`).then((r) => (r.ok ? r.json() : [])).then((j) => { if (!gone) setCases(Array.isArray(j) ? j : []); }).catch(() => {});
    return () => { gone = true; };
  }, [session, finished]);
  return { report, cases };
}

export function CoveragePanel({ session, live, running }: { session?: TestSession; live: Live; running: boolean }) {
  const { report, cases } = useExploreFiles(session, !!session && !running);
  const [open, setOpen] = useState<string>();
  const w: WiceProgress | undefined = live.wice;
  const l = report?.ledger;
  // Live counters while running; the final ledger after.
  const c = l ? { pages: l.pages.discovered, inspectedNow: l.pages.inspectedNow, problems: l.tests.problems, casesRun: l.tests.casesRun, inspected: l.pages.inspected, light: l.pages.light, reused: l.pages.reused, cases: l.tests.planned, executed: l.tests.executed, passed: l.tests.passed, failed: l.tests.failed, deferred: l.tests.deferred, confirmed: l.findings.confirmed, suspected: l.findings.suspected, notReproduced: l.findings.not_reproduced, unverified: l.findings.unverified, regression: l.regression.written, a11y: Object.values(l.accessibility.violations).reduce((a, b) => a + b, 0) }
    : w ? { ...w } : undefined;
  // Runs recorded before these counts existed: worked out from the run's own results (the same rule as core/coverage.ts).
  if (c && report?.survey) {
    if (c.problems === undefined) c.problems = problemsOf(report.survey.results);
    if (c.inspectedNow === undefined) c.inspectedNow = report.survey.pages.filter((p) => !p.light && !p.reused).length;
    if (c.casesRun === undefined) c.casesRun = new Set(report.survey.results.filter((r) => r.result !== "skipped").map((r) => /^(TC-\d+)/.exec(r.name)?.[1] ?? r.name)).size;
  }
  if (!c) return <div className="min-h-0 flex-2 space-y-2 overflow-y-auto bg-sunken p-2 text-xs text-subtle"><ModuleProgress session={session} live={live} /><p className="px-1">The walk-through's coverage appears here: pages found and inspected, test cases run, findings verified. It starts when an Explore run reaches the walk-through.</p></div>;
  const results = new Map((report?.survey?.results ?? []).map((r) => [r.name.split(" ")[0], r]));
  const byPage = new Map<string, CaseRow[]>(); for (const x of cases) byPage.set(x.page, [...(byPage.get(x.page) ?? []), x]);
  return (
    <div className="min-h-0 flex-2 space-y-2 overflow-y-auto bg-sunken p-2 text-[11px]">
      {(running || Object.keys(live.modules).length > 0) && <ModuleProgress session={session} live={live} />}
      {running && c.reused ? <p className="px-1 text-subtle">Functional test cases: {c.reused} of {c.pages} pages are unchanged since the last run and keep their results, so only the {c.inspectedNow ?? 0} changed or new page(s) are re-tested; the modules below keep counting as the run goes on.</p> : null}
      {/* Real counts only: pages checked in this run apart from unchanged pages reused from the last one, and failures
          per distinct problem (one header problem on 40 pages is one problem), with the page-check count beneath. */}
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 xl:grid-cols-6">
        <Stat label="pages found" value={c.pages} />
        <Stat label="checked this run" value={c.inspectedNow ?? c.inspected} sub={c.reused ? `${c.reused} unchanged, reused from the last run` : c.light ? `+${c.light} light checks` : undefined} />
        <Stat label="test cases run" value={`${Math.min(c.casesRun ?? c.executed, c.cases)} of ${c.cases}`} sub={[c.executed !== (c.casesRun ?? c.executed) ? `${c.executed} page checks` : "", c.deferred ? `${c.deferred} deferred` : ""].filter(Boolean).join(" · ") || undefined} />
        <Stat label="passed" value={c.passed} tone="text-emerald-700" />
        <Stat label="problems found" value={c.problems ?? c.failed} tone={c.failed ? "text-crimson" : undefined} sub={c.failed && c.problems !== undefined && c.failed !== c.problems ? `${c.failed} failed page checks: the same problems on several pages` : undefined} />
        <Stat label="accessibility rules broken" value={c.a11y} tone={c.a11y ? "text-amber-700" : undefined} />
      </div>
      {c.confirmed !== undefined ? (
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
          <Stat label="confirmed bugs" value={c.confirmed} tone={c.confirmed ? "text-crimson" : undefined} sub="re-checked in a fresh browser" />
          <Stat label="suspected" value={c.suspected ?? 0} tone={c.suspected ? "text-amber-700" : undefined} />
          <Stat label="not reproduced" value={c.notReproduced ?? 0} />
          <Stat label="unverified" value={c.unverified ?? 0} />
          <Stat label="regression tests written" value={c.regression ?? 0} />
        </div>
      ) : running && <p className="rounded-lg border border-dashed border-line bg-surface px-3 py-2 text-[11.5px] text-subtle">Confirmed, suspected and not-reproduced counts appear when the run re-checks its findings in a fresh browser, near the end of the walk-through.</p>}
      {running && <p className="text-subtle">Running: counters update live. Coverage is never shown as complete while pages or tests are left.</p>}
      {!running && session && (
        <div className="flex flex-wrap gap-3">
          {["test-plan.md", "site-map.md", "test-cases.md", "report.md"].map((f) => <a key={f} className="text-blue-700 underline" href={`/api/sessions/${session.id}/explore/${f}`} target="_blank" rel="noreferrer">{f === "test-plan.md" ? "Readable test plan" : f === "site-map.md" ? "Site map" : f === "test-cases.md" ? "Test cases" : "Full report"}</a>)}
          {(report?.regression ?? []).filter((r) => r.kept && r.file).map((r) => <a key={r.id} className="text-blue-700 underline" href={`/api/sessions/${session.id}/regression/${r.file!.split(/[\\/]/).pop()}`}>Regression test {r.id}</a>)}
        </div>
      )}
      {!!report?.survey?.pages.length && (
        <div className="rounded-sm border border-line bg-surface">
          <div className="border-b border-line px-2 py-1 font-semibold">Pages ({report.survey.pages.length})</div>
          {report.survey.pages.map((p) => {
            const list = byPage.get(p.path) ?? [], done = list.filter((x) => ["pass", "fail"].includes(results.get(x.id)?.result ?? "")).length, fails = list.filter((x) => results.get(x.id)?.result === "fail").length;
            return (
              <div key={p.path} className="border-b border-line last:border-0">
                <button className="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-sunken" onClick={() => setOpen(open === p.path ? undefined : p.path)} aria-expanded={open === p.path}>
                  <span className="font-mono text-subtle">{p.pageId ?? ""}</span><span className="flex-1 truncate">{p.path}</span>
                  <span className="text-subtle">{p.kind}{p.light ? " · light" : ""}{p.reused ? " · reused" : ""}{p.sentTo ? ` → ${p.sentTo}` : ""}</span>
                  {!!p.a11y && <span className="badge bg-amber-100 text-amber-800">{p.a11y} a11y</span>}
                  <span className={fails ? "text-crimson" : "text-emerald-700"}>{done}/{list.length} run{fails ? `, ${fails} failed` : ""}</span>
                </button>
                {open === p.path && (
                  <div className="space-y-0.5 bg-sunken px-3 py-1.5">
                    <div className="text-subtle">{p.cards} card(s) · {p.forms} form(s) · {p.links} link(s)</div>
                    {list.map((x) => { const r = results.get(x.id); return (
                      <div key={x.id} className="flex gap-2"><span className="font-mono text-subtle">{x.id}</span><span className={r?.result === "fail" ? "text-crimson" : r?.result === "pass" ? "text-emerald-700" : "text-subtle"}>{r?.result ?? x.decision?.outcome.toLowerCase() ?? "not run"}</span><span className="flex-1">{x.title}</span><span className="text-subtle">P{x.priority ?? "?"}</span></div>
                    ); })}
                    {!list.length && <div className="text-subtle">No test cases on this page.</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!!report?.survey?.gaps?.length && <div className="rounded-sm border border-line bg-surface p-2"><b>Not covered</b><ul className="list-disc pl-4 text-subtle">{report.survey.gaps.slice(0, 20).map((g) => <li key={g}>{g}</li>)}</ul></div>}
    </div>
  );
}

const LANE_COLOR: Record<string, string> = { busy: "#2563eb", idle: "#94a3b8", closed: "#cbd5e1" };

/** The manager and its worker lanes, live: each lane's current task, how long it has run, and what it finished. */
export function AgentsPanel({ live }: { live: Live }) {
  const a: AgentsView | undefined = live.agents;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const { nodes, edges } = useMemo(() => {
    if (!a) return { nodes: [] as Node[], edges: [] as Edge[] };
    const n = a.lanes.length, width = Math.max(1, n) * 190;
    const ns: Node[] = [{ id: "m", position: { x: width / 2 - 90, y: 0 }, data: { label: `Manager · ${a.queued} queued · ${a.done} done${a.failed ? ` · ${a.failed} failed` : ""}${a.deferred ? ` · ${a.deferred} deferred` : ""}` }, style: { width: 180, fontSize: 11, background: "#0f172a", color: "white", borderRadius: 6 } }];
    const es: Edge[] = [];
    for (const l of a.lanes) {
      const id = `l${l.lane}`;
      ns.push({ id, position: { x: l.lane * 190, y: 110 }, data: { label: `${l.lane === 0 ? "Lane 0 (live view)" : `Lane ${l.lane}`} · ${l.state}${l.task ? `\n${l.kind}: ${l.task.slice(0, 60)}${l.since ? ` (${Math.round((now - l.since) / 1000)} s)` : ""}` : ""}\n${l.done} done${l.failed ? `, ${l.failed} failed` : ""}` },
        style: { width: 180, fontSize: 10, whiteSpace: "pre-line", borderColor: LANE_COLOR[l.state], borderWidth: 2, borderRadius: 6 } });
      es.push({ id: `e${l.lane}`, source: "m", target: id, animated: l.state === "busy", style: { stroke: LANE_COLOR[l.state] } });
    }
    return { nodes: ns, edges: es };
  }, [a, now]);
  if (!a) return <div className="min-h-0 flex-2 overflow-y-auto bg-sunken p-3 text-xs text-subtle">The manager and its worker lanes appear here while an Explore run works: each lane has its own browser, and tests start as soon as each page is read.</div>;
  return (
    <div className="min-h-0 flex-2 bg-sunken" style={{ minHeight: 220 }}>
      <ReactFlow nodes={nodes} edges={edges} fitView nodesDraggable={false} nodesConnectable={false} proOptions={{ hideAttribution: true }}><Background /></ReactFlow>
    </div>
  );
}
