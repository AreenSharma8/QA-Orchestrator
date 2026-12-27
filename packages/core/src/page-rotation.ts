import fs from "node:fs";
import path from "node:path";

/**
 * Every page, run after run, for the checks too slow to repeat on every page each time (Lighthouse, the cross-browser
 * grid). Each run checks the pages that changed or are new first, then the ones never checked, then the ones checked
 * longest ago, up to the run's limit. A per-site ledger keeps when each page was last checked by each kind of check,
 * so after a few runs every page has been covered and a changed page is never left with an old result.
 * Pages not checked in a run keep their earlier result; the defect registry only resolves a defect on a page the run
 * actually checked (core/triage.ts coveredBy), so skipping a page never closes its defects.
 */
export type RotationKind = "lighthouse" | "grid";
export interface LedgerEntry { lighthouseAt?: string; gridAt?: string }
export type PageLedger = Record<string, LedgerEntry>;
export interface Rotation { kind: RotationKind; pick: string[]; changed: number; never: number; earlier: number; total: number; cap: number }

/** One ledger per site, next to the runs folder (like the visual baselines). */
export const ledgerFile = (outDir: string, host: string) =>
  path.resolve(path.dirname(path.resolve(outDir)), "..", "page-ledger", `${host.replace(/^www\./, "").replace(/[^a-z0-9.-]+/gi, "_")}.json`);
export function loadLedger(file: string): PageLedger { try { return JSON.parse(fs.readFileSync(file, "utf8")) as PageLedger; } catch { return {}; } }
export function saveLedger(file: string, l: PageLedger) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(l, null, 2)); }

const at = (e: LedgerEntry | undefined, k: RotationKind) => (k === "lighthouse" ? e?.lighthouseAt : e?.gridAt);

/** The pages to check this run: changed first (never-checked before checked), then never checked, then oldest. */
export function pickPages(all: string[], changed: Set<string>, ledger: PageLedger, kind: RotationKind, cap: number): Rotation {
  const pages = [...new Set(all)];
  const rank = (p: string) => {
    const t = at(ledger[p], kind);
    return [changed.has(p) ? 0 : 1, t ? 1 : 0, t ? Date.parse(t) : 0] as const;
  };
  const sorted = [...pages].sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.localeCompare(b); });
  const pick = sorted.slice(0, Math.max(0, cap));
  const rest = pages.filter((p) => !pick.includes(p));
  return { kind, pick, total: pages.length, cap, changed: pick.filter((p) => changed.has(p)).length,
    never: rest.filter((p) => !at(ledger[p], kind)).length, earlier: rest.filter((p) => !!at(ledger[p], kind)).length };
}
/** Records that these pages were checked now. */
export function markChecked(ledger: PageLedger, pages: string[], kind: RotationKind, when = new Date().toISOString()): PageLedger {
  for (const p of pages) ledger[p] = { ...ledger[p], ...(kind === "lighthouse" ? { lighthouseAt: when } : { gridAt: when }) };
  return ledger;
}
/** One line for the step log and the report. */
export function rotationNote(r: Rotation, what: string): string {
  return `${what} on ${r.pick.length} of ${r.total} page(s) this run (${r.changed} changed or new, then the ones checked longest ago)${r.earlier ? `; ${r.earlier} unchanged page(s) keep the result of an earlier run` : ""}${r.never ? `; ${r.never} page(s) not checked yet, next in line` : ""}`;
}
