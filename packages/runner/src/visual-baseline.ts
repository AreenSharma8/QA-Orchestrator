import fs from "node:fs";
import path from "node:path";
import { diffPng } from "./runners/visual.ts";

/**
 * Visual baselines for web runs (spec 4.3): each grid capture (one route in one browser at one size) is compared with
 * the approved baseline of the same site, cell and route.
 * - same: at most 0.2 % of pixels differ (QA_VISUAL_MAX_DIFF); changed / size-changed: a diff image is written;
 *   new: no approved baseline yet (approve a run's captures to set them).
 * - The captures are already stable: animations and transitions frozen, the clock fixed, dynamic areas
 *   ([data-qa-dynamic], video, and the site's configured masks) masked before the screenshot (runners/visual.ts).
 * - A change is for a person to review (intended redesign or regression), never a confirmed defect.
 * Baselines live outside the run folders: <repo>/visual-baselines-web/<site>/<cell>/<route>.png.
 */
export type BaselineStatus = "same" | "changed" | "size-changed" | "new";
export interface BaselineResult { cell: string; route: string; current: string; status: BaselineStatus; ratio?: number; diff?: string; baseline?: string }
export interface Capture { cell: string; route: string; current: string }

export const baselineRoot = (outDir: string, host: string) => path.resolve(path.dirname(path.resolve(outDir)), "..", "visual-baselines-web", host.replace(/^www\./, "").replace(/[^a-z0-9.-]+/gi, "_"));
const slug = (route: string) => (route.replace(/^\/+|\/+$/g, "").replace(/[^a-z0-9]+/gi, "_") || "home").slice(0, 80);
const fileOf = (root: string, c: { cell: string; route: string }) => path.join(root, c.cell.replace(/[^a-z0-9-]+/gi, "_"), `${slug(c.route)}.png`);

/** Compares a run's captures (paths relative to the run folder) with the site's baselines; writes visual-baseline.json. */
export function compareWithBaselines(outDir: string, host: string, caps: Capture[], o: { maxRatio?: number } = {}): BaselineResult[] {
  const root = baselineRoot(outDir, host), max = o.maxRatio ?? Number(process.env.QA_VISUAL_MAX_DIFF ?? 0.002);
  const out: BaselineResult[] = [];
  for (const c of caps) {
    const cur = path.join(outDir, c.current), base = fileOf(root, c);
    if (!fs.existsSync(cur)) continue;
    if (!fs.existsSync(base)) { out.push({ ...c, status: "new" }); continue; }
    try {
      const diffRel = path.join("visual-diff", c.cell, `${slug(c.route)}.png`).split(path.sep).join("/");
      const d = diffPng(cur, base, path.join(outDir, diffRel));
      const status: BaselineStatus = d.sizeChanged ? "size-changed" : d.ratio > max ? "changed" : "same";
      out.push({ ...c, status, ratio: Math.round(d.ratio * 100000) / 100000, baseline: base, ...(status !== "same" ? { diff: diffRel } : {}) });
    } catch { out.push({ ...c, status: "new" }); } // an unreadable baseline is replaced on the next approval
  }
  fs.writeFileSync(path.join(outDir, "visual-baseline.json"), JSON.stringify({ root, maxRatio: max, results: out }, null, 2));
  return out;
}

/** What to tell the tester after a run whose captures wait for a person: no approved look yet, or a changed one. */
export function approvalPrompt(outDir: string): string | undefined {
  let rows: BaselineResult[]; try { rows = (JSON.parse(fs.readFileSync(path.join(outDir, "visual-baseline.json"), "utf8")) as { results: BaselineResult[] }).results ?? []; } catch { return undefined; }
  const fresh = rows.filter((r) => r.status === "new").length, changed = rows.filter((r) => r.status === "changed" || r.status === "size-changed").length;
  if (!fresh && !changed) return undefined;
  const what = [fresh ? `${fresh} screenshot${fresh === 1 ? " has" : "s have"} no approved look yet` : "", changed ? `${changed} look${changed === 1 ? "s" : ""} different from the approved one` : ""].filter(Boolean).join(" and ");
  return `${what}. Review them beside this chat and press Approve if they are right: the next run then reports only real visual changes.`;
}

/** Approves a run's captures as the site's baselines (all, or the listed `cell|route` keys). Returns how many were set. */
export function approveRun(outDir: string, host: string, only?: string[]): number {
  const f = path.join(outDir, "visual-baseline.json");
  if (!fs.existsSync(f)) return 0;
  const { results } = JSON.parse(fs.readFileSync(f, "utf8")) as { results: BaselineResult[] };
  const root = baselineRoot(outDir, host); let n = 0;
  for (const r of results) {
    if (only && !only.includes(`${r.cell}|${r.route}`)) continue;
    const src = path.join(outDir, r.current); if (!fs.existsSync(src)) continue;
    const dst = fileOf(root, r); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); n++;
  }
  fs.mkdirSync(root, { recursive: true });
  fs.appendFileSync(path.join(root, "approvals.log"), `${new Date().toISOString()} ${path.basename(outDir)} ${n} capture(s)${only ? ` (${only.length} chosen)` : ""}\n`);
  return n;
}
