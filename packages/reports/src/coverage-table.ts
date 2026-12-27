import type { ModuleResult } from "@qa/data/registry.ts";

/**
 * The test coverage table of the reports: every testing module, whether it was selected and ran, how many of its
 * tests ran in this run (apart from results reused from an earlier run of an unchanged page), its defects, its
 * verdict and, when it did not run, why. One table for the run report, the assessment and the Defects page, from
 * the same module results (registry.json), so the three never disagree.
 */
export interface CoverageRow {
  id: string; label: string; selected: boolean; ran: boolean; verdict: string;
  planned?: number; runNow?: number; reused?: number; notRun?: number; inconclusive?: number;
  /** Undefined when the module did not run (its registry defects were not re-checked). */ confirmed?: number; toVerify?: number; note: string;
}
const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

export function coverageRows(mods: ModuleResult[]): CoverageRow[] {
  return mods.map((m) => {
    const t = m.tests;
    // The note: why it did not run, else what its tests found (the counts are in their own columns).
    // A module that did not run checked nothing now: its registry defects are earlier runs', not re-checked.
    const idle = m.selected && (!m.ran || m.status === "NOT_TESTED" || m.status === "REQUIRES_ACCESS");
    const earlier = idle && (m.active || m.unconfirmed) ? ` ${m.active + m.unconfirmed} defect(s) from earlier runs were not re-checked.` : "";
    const note = !m.selected ? "not selected for this run" : idle ? `${m.detail}.${earlier}`.replace(/\.\./g, ".")
      : t ? `${t.passed} passed, ${t.failed} failed${t.failed && !m.active ? " (none confirmed as a defect)" : ""}` : m.detail;
    return { id: m.id, label: m.label, selected: m.selected, ran: m.ran, verdict: m.status, planned: t?.planned, runNow: t?.executed, reused: t?.carriedOver,
      notRun: t ? t.skipped - t.carriedOver + t.blocked + t.timedOut : undefined, inconclusive: t ? t.inconclusive + t.flaky : undefined,
      confirmed: idle || !m.selected ? undefined : m.active, toVerify: idle || !m.selected ? undefined : m.unconfirmed, note };
  });
}

/** One line above the table: how many modules ran, were selected but did not run, and were not selected. */
export function coverageHeadline(rows: CoverageRow[]): string {
  const ran = rows.filter((r) => r.selected && r.ran).length, missed = rows.filter((r) => r.selected && !r.ran), off = rows.filter((r) => !r.selected).length;
  return `${ran} of ${rows.length} testing modules ran in this run` + (missed.length ? `; ${missed.length} selected but not run (${missed.map((r) => r.label).join(", ")})` : "")
    + (off ? `; ${off} not selected` : "") + ".";
}

const VERDICT: Record<string, string> = { PASSED: "Passed", FAILED: "Failed", WARNING: "Warning", PARTIAL: "Partial", NOT_TESTED: "Not tested", NOT_SELECTED: "Not selected", REQUIRES_ACCESS: "Requires access" };
export const verdictLabel = (v: string) => VERDICT[v] ?? v;
const num = (n?: number) => (n === undefined ? "–" : String(n));

/** Plain document table (white page, thin rules), readable in both PDFs. */
export const COVERAGE_CSS = `
.covtab-wrap{font:9.5pt/1.4 "Segoe UI",Arial,sans-serif;color:#1f2328}.covtab-wrap .covhead{margin:0 0 3mm;color:#333}
table.covtab{width:100%;border-collapse:collapse;font-size:8.8pt}table.covtab th{text-align:left;font-weight:600;color:#333;border-bottom:.8pt solid #333;padding:1.2mm 1.5mm;vertical-align:bottom;background:#fff!important}
table.covtab td{border-bottom:.3pt solid #d0d4d9;padding:1.2mm 1.5mm;vertical-align:top;background:#fff!important;color:#1f2328}table.covtab tr{break-inside:avoid}
table.covtab td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}table.covtab td.v{white-space:nowrap;font-weight:600}
table.covtab tr.off td{color:#6a6f76}table.covtab td.note{color:#444}.covtab-wrap .covkey{margin-top:2mm;font-size:8.5pt;color:#555}`;

export function coverageTableHtml(rows: CoverageRow[]): string {
  return `<div class="covtab-wrap"><p class="covhead">${esc(coverageHeadline(rows))}</p>
<table class="covtab"><thead><tr><th>Testing module</th><th>Selected</th><th>Ran</th><th>Planned</th><th>Run now</th><th>Reused</th><th>Not run</th><th>Inconclusive</th><th>Defects</th><th>To verify</th><th>Verdict</th><th style="width:30%">Notes</th></tr></thead><tbody>
${rows.map((r) => `<tr class="${r.selected ? "" : "off"}"><td><b>${esc(r.label.replace(/ testing$/, ""))}</b></td><td>${r.selected ? "Yes" : "No"}</td><td>${r.selected ? (r.ran ? "Yes" : "<b>No</b>") : "–"}</td>
<td class="n">${num(r.planned)}</td><td class="n">${num(r.runNow)}</td><td class="n">${num(r.reused)}</td><td class="n">${num(r.notRun)}</td><td class="n">${num(r.inconclusive)}</td>
<td class="n">${num(r.confirmed)}</td><td class="n">${num(r.toVerify)}</td><td class="v">${esc(verdictLabel(r.verdict))}</td><td class="note">${esc(r.note)}</td></tr>`).join("")}
</tbody></table>
<p class="covkey"><b>Run now</b>: tests executed in this run. <b>Defects</b>: confirmed defects of the module (registry). <b>Reused</b>: results kept from an earlier run because the page has not changed; they were not re-tested now. <b>Not run</b>: planned but skipped, blocked or out of time. A module is <b>Failed</b> only with a confirmed defect; <b>Warning</b> means failed checks or findings still to verify; <b>Not tested</b> means none of its tests reached a result. Not tested, Not selected and Requires access are never counted as passed.</p></div>`;
}
