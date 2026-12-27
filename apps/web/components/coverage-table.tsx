"use client";
import type { ModuleResult } from "@/lib/api";

const VERDICT: Record<string, string> = { PASSED: "Passed", FAILED: "Failed", WARNING: "Warning", PARTIAL: "Partial", NOT_TESTED: "Not tested", NOT_SELECTED: "Not selected", REQUIRES_ACCESS: "Requires access" };
const verdictTone = (v: string) => v === "PASSED" ? "text-emerald-800" : v === "FAILED" ? "text-red-700" : v === "WARNING" || v === "PARTIAL" ? "text-amber-800" : "text-subtle";
/**
 * Test coverage of the latest run, one row per testing module (the same table as the PDFs): selected, ran, tests run
 * now apart from results reused from an earlier run, not run, defects, verdict, and why a module did not run.
 */
export function CoverageTable({ modules, bare = false }: { modules: ModuleResult[]; bare?: boolean }) {
  const ran = modules.filter((m) => m.selected && m.ran).length, missed = modules.filter((m) => m.selected && !m.ran), off = modules.filter((m) => !m.selected).length;
  const notRun = (m: ModuleResult) => m.tests ? m.tests.skipped - m.tests.carriedOver + m.tests.blocked + (m.tests.timedOut ?? 0) : undefined;
  const n = (v?: number) => v === undefined ? "–" : v;
  return (
    <div>
      {!bare && <h3 className="mb-1 text-sm font-semibold">Test coverage</h3>}
      <p className="mb-2 text-xs text-muted">{ran} of {modules.length} testing modules ran{missed.length ? <>; <b className="text-amber-800">{missed.length} selected but not run</b> ({missed.map((m) => m.label).join(", ")})</> : ""}{off ? `; ${off} not selected` : ""}.</p>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-line text-[11px] text-subtle"><tr>
            <th className="py-1.5 pr-3 font-medium">Module</th><th className="px-2 font-medium">Ran</th>
            <th className="whitespace-nowrap px-2 text-right font-medium" title="Tests executed in this run">Run now</th>
            <th className="whitespace-nowrap px-2 text-right font-medium" title="Results kept from an earlier run because the page has not changed; not re-tested now">Reused</th>
            <th className="whitespace-nowrap px-2 text-right font-medium" title="Planned but skipped, blocked or out of time">Not run</th>
            <th className="whitespace-nowrap px-2 text-right font-medium">Defects</th><th className="px-2 font-medium">Verdict</th><th className="pl-2 font-medium">Notes</th>
          </tr></thead>
          <tbody>
            {modules.map((m) => {
              const idle = m.selected && (!m.ran || m.status === "NOT_TESTED" || m.status === "REQUIRES_ACCESS");
              const why = !m.selected ? "not selected" : idle ? `${m.detail}${m.active + m.unconfirmed ? `. ${m.active + m.unconfirmed} defect(s) from earlier runs were not re-checked.` : ""}`
                : m.tests ? `${m.tests.passed} passed, ${m.tests.failed} failed${m.unconfirmed ? `; ${m.unconfirmed} to verify` : ""}` : m.detail;
              return (
                <tr key={m.id} className={`border-b border-line/60 align-top ${m.selected ? "" : "text-subtle"}`}>
                  <td className="py-1.5 pr-3 font-medium">{m.label.replace(/ testing$/i, "")}</td>
                  <td className="px-2">{!m.selected ? "–" : m.ran ? "Yes" : <b className="text-amber-800">No</b>}</td>
                  <td className="whitespace-nowrap px-2 text-right tabular-nums">{n(m.tests?.executed)}{m.tests ? <span className="text-subtle"> / {m.tests.planned}</span> : null}</td>
                  <td className="whitespace-nowrap px-2 text-right tabular-nums">{n(m.tests?.carriedOver)}</td>
                  <td className="whitespace-nowrap px-2 text-right tabular-nums">{n(notRun(m))}</td>
                  <td className="whitespace-nowrap px-2 text-right tabular-nums">{m.selected && !idle ? m.active : "–"}</td>
                  <td className={`whitespace-nowrap px-2 font-semibold ${verdictTone(m.status)}`}>{VERDICT[m.status] ?? m.status}</td>
                  <td className="pl-2 text-muted">{why}</td>
                </tr>);
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

