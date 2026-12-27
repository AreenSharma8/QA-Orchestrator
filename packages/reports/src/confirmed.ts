import path from "node:path";
import fs from "node:fs";
import type { Defect } from "@qa/core/events.ts";
import { isCounted, isToCheck } from "@qa/core/triage.ts";
import { ensureRunDir } from "@qa/data/evidence.ts";
import { rawFindings, type RunDefect } from "@qa/data/registry.ts";

/**
 * The confirmed defects of a run, each with what is known about it: the rows every screen counts, one ticket draft and
 * one PDF page for each. A defect that is still open from an earlier run takes its details from the run that saw it.
 */
export interface ConfirmedDefect { row: RunDefect; defect: Defect; /** seen in this run (else: open since an earlier one) */ here: boolean; /** seen once, not confirmed: not counted, but worth a look */ toCheck?: boolean }
const SEV = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
const snapshot = (dir: string): { project: string; defects: RunDefect[] } | undefined => { try { return JSON.parse(fs.readFileSync(path.join(dir, "registry.json"), "utf8")); } catch { return undefined; } };

/** Undefined for a run without a registry snapshot (made before the registry, or ended before it). */
export async function confirmedDefects(dir: string): Promise<ConfirmedDefect[] | undefined> {
  const snap = snapshot(dir); if (!snap) return undefined;
  const files = new Map<string, Map<string, Defect>>(), rawOf = (d: string) => { if (!files.has(d)) files.set(d, new Map(rawFindings(d, snap.project).map((x) => [x.id, x]))); return files.get(d)!; };
  const pick = (d: string, ids: string[]) => { const all = ids.map((i) => rawOf(d).get(i)).filter((x): x is Defect => !!x); return all.find((x) => x.screenshot) ?? all[0]; };
  const out: ConfirmedDefect[] = [];
  // Confirmed ones, and serious ones seen once in this run (marked as such, after the confirmed).
  for (const row of snap.defects.filter((r) => isCounted(r) || isToCheck(r))) {
    let raw = pick(dir, row.defectIds ?? []); const here = !!raw;
    if (!raw && row.last_session) {
      const old = await ensureRunDir(row.last_session).catch(() => undefined), was = old && snapshot(old)?.defects.find((x) => x.bug_no === row.bug_no);
      const found = was && pick(old, was.defectIds ?? []);
      if (found) { const { screenshot: _a, consoleShot: _b, networkShot: _c, requestId: _d, ...text } = found; raw = text as Defect; } // its images are in the other run's folder
    }
    const at = String(row.last_seen ?? ""), note = here ? "" : `\nFound in an earlier run${at ? ` (${at.slice(0, 10)})` : ""}; not checked again in this run.`;
    const base: Defect = raw ?? { id: row.bug, kind: "check_failed", title: row.title, detail: row.status_reason, url: `https://${snap.project}${row.pages[0] ?? "/"}`, at };
    // A finding of the run's own list keeps its id (its draft may have been edited); everything else goes by its BUG number.
    out.push({ row, here, ...(isCounted(row) ? {} : { toCheck: true }), defect: { ...base, id: here && /^(D\d|grid-)/.test(base.id) ? base.id : row.bug, title: row.title, detail: `${base.detail || row.title}${note}`, at: base.at || at } });
  }
  return out.sort((a, b) => Number(!!a.toCheck) - Number(!!b.toCheck) || SEV.indexOf(a.row.severity) - SEV.indexOf(b.row.severity) || a.row.bug_no - b.row.bug_no);
}
