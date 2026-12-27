"use client";
import { useEffect, useState } from "react";
import { api, type GridCell, type GridSettings } from "@/lib/api";
import { useResource } from "@/components/states";
import { BrowserIcon, type BrowserName } from "@/components/browser-icons";

/**
 * The cross-browser grid in the Live browser pane: one tile per browser x screen size, all running at once, each in
 * its own sandbox. A tile shows its state as it changes, the capture of the first page, and the issues it found.
 */
const NAME: Record<string, BrowserName> = { chromium: "Chromium", firefox: "Firefox", webkit: "WebKit", chrome: "Chrome", msedge: "Edge" };
export const browserLabel = (b: string) => NAME[b] ?? b;
const TIER: Record<string, string> = { microvm: "own microVM", docker: "own container", local: "own process (not sandboxed)" };
const STATUS: Record<GridCell["status"], [string, string]> = {
  queued: ["bg-slate-100 text-fg-2", "Waiting"], starting: ["bg-brand-soft text-brand-deep", "Starting sandbox"], running: ["bg-brand-soft text-brand-deep", "Running"],
  done: ["bg-emerald-50 text-emerald-700", "Done"], error: ["bg-red-50 text-red-700", "Failed"], skipped: ["bg-slate-100 text-muted", "Skipped"],
};
const ORDER: Record<string, number> = { desktop: 0, tablet: 1, phone: 2 };

export function GridTile({ cell, sid }: { cell: GridCell; sid: string }) {
  const [cls, label] = STATUS[cell.status];
  const busy = cell.status === "starting" || cell.status === "running";
  const issues = cell.issues ?? 0;
  const body = (
    <div className={`flex h-full flex-col overflow-hidden rounded-2xl border bg-surface shadow-[var(--shadow-card)] transition ${cell.status === "done" ? "border-line hover:-translate-y-0.5 hover:shadow-[var(--shadow-pop)]" : cell.status === "error" ? "border-red-200" : "border-line"}`}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <BrowserIcon name={NAME[cell.browser] ?? "Chromium"} size={18} />
        <span className="font-semibold text-fg">{browserLabel(cell.browser)}</span>
        <span className="badge bg-slate-100 font-mono text-fg-2">{cell.viewport} {cell.width}px</span>
        <span className={`badge ml-auto ${cls}`}>{busy && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand" />}{label}</span>
      </div>
      <div className="relative flex h-44 items-start justify-center overflow-hidden bg-gradient-to-b from-sunken to-white">
        {cell.thumb ? <img src={cell.thumb} alt={`${browserLabel(cell.browser)} at ${cell.width}px`} className="h-full w-full object-contain object-top" />
          : busy ? <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-xs text-muted"><span className="h-6 w-6 animate-spin rounded-full border-2 border-brand-soft border-t-brand" />{cell.status === "starting" ? "Starting its own sandbox…" : `Opening ${cell.pages ?? ""} page(s)…`}</div>
          : cell.status === "error" ? <p className="m-auto max-w-[90%] text-center text-xs text-red-700">{cell.error}</p>
          : <p className="m-auto text-xs text-subtle">{cell.status === "skipped" ? cell.error ?? "Skipped" : "In the queue"}</p>}
      </div>
      <div className="mt-auto space-y-1.5 px-3 py-2 text-xs">
        <div className="flex items-center gap-2 text-muted">
          <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-0.5 shadow-[inset_0_0_0_1px_var(--color-line)]" title={cell.sandbox ? `sandbox ${cell.sandbox} (removed after the run)` : undefined}>
            <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><rect x="2.5" y="3" width="11" height="10" rx="2" /><path d="M5 6h6M5 9h3" /></svg>{TIER[cell.isolation ?? "docker"]}
          </span>
          {cell.ms !== undefined && <span>{(cell.ms / 1000).toFixed(1)} s</span>}
          {cell.status === "done" && <span className={`ml-auto font-semibold ${issues ? "text-amber-700" : "text-emerald-700"}`}>{issues ? `${issues} issue${issues === 1 ? "" : "s"}` : "No issues"}</span>}
        </div>
        {!!cell.titles?.length && <ul className="space-y-0.5 text-fg-2">{cell.titles.map((t, i) => <li key={i} className="truncate" title={t}>• {t}</li>)}</ul>}
      </div>
    </div>
  );
  return cell.status === "done" && cell.shot
    ? <a href={`/api/sessions/${sid}/grid/${encodeURIComponent(cell.id)}`} target="_blank" rel="noreferrer" className="block h-full rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand" aria-label={`${browserLabel(cell.browser)} at ${cell.width}px: open the full capture`}>{body}</a>
    : body;
}

export function GridView({ cells, sid, visual }: { cells: GridCell[]; sid: string; visual?: Visual }) {
  const sorted = [...cells].sort((a, b) => (ORDER[a.viewport] ?? 9) - (ORDER[b.viewport] ?? 9) || a.browser.localeCompare(b.browser));
  const done = cells.filter((c) => c.status === "done").length, running = cells.filter((c) => c.status === "running" || c.status === "starting").length;
  const issues = cells.reduce((s, c) => s + (c.issues ?? 0), 0);
  const tier = cells[0]?.isolation;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-sunken p-3 sm:p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
        <span className="pill py-0.5 text-xs"><b className="font-semibold text-fg">{done}</b>/{cells.length} done</span>
        {running > 0 && <span className="pill py-0.5 text-xs"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand" /><b className="font-semibold text-fg">{running}</b> running at once</span>}
        <span className="pill py-0.5 text-xs"><b className={`font-semibold ${issues ? "text-amber-700" : "text-fg"}`}>{issues}</b> issue(s)</span>
        <span className="ml-auto">{tier === "local" ? "Docker is unavailable: each cell runs as its own process, not sandboxed." : `Each cell has its ${tier === "microvm" ? "own microVM" : "own hardened container"}, network and browser profile. Nothing is shared.`}</span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3">{sorted.map((c) => <GridTile key={c.id} cell={c} sid={sid} />)}</div>
      {visual && <VisualBaselines sid={sid} v={visual} />}
    </div>
  );
}

interface VisualRow { i: number; cell: string; route: string; status: "same" | "changed" | "size-changed" | "new"; ratio?: number; hasDiff: boolean; hasBaseline: boolean }
export type Visual = ReturnType<typeof useVisual>;
/** A finished run's captures against the approved look, and approving them: shared by the prompt and the grid below it. */
export function useVisual(sid: string | null) {
  const v = useResource<{ maxRatio?: number; results: VisualRow[] }>(sid ? `/sessions/${sid}/visual` : null);
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState("");
  useEffect(() => setMsg(""), [sid]);
  const rows = v.data?.results ?? [], n = (s: VisualRow["status"]) => rows.filter((r) => r.status === s).length;
  const approve = async (only?: string[]) => {
    setBusy(true); setMsg("");
    try { const r = await api<{ approved: number }>(`/sessions/${sid}/visual/approve`, { body: only ? { only } : {} }); setMsg(`${r.approved} capture(s) approved as the baseline. The next run compares against them.`); v.reload(); }
    catch (e) { setMsg(`Could not approve: ${(e as Error).message}`); } finally { setBusy(false); }
  };
  return { rows, maxRatio: v.data?.maxRatio, fresh: n("new"), changed: n("changed") + n("size-changed"), same: n("same"), busy, msg, approve };
}

/** After a run: asks the person to approve the look of the pages, until they do or put it off for this run. */
export function ApprovePrompt({ sid, v, onReview }: { sid: string; v: Visual; onReview: () => void }) {
  const key = `qa-look-later-${sid}`;
  const [later, setLater] = useState(true);
  useEffect(() => { try { setLater(localStorage.getItem(key) === "1"); } catch { setLater(false); } }, [key]);
  const waiting = v.fresh + v.changed;
  if (!waiting) return v.msg ? <p className="border-b border-line bg-emerald-50 px-3 py-2 text-[12.5px] text-emerald-700" role="status">{v.msg}</p> : null;
  if (later) return null;
  const putOff = () => { setLater(true); try { localStorage.setItem(key, "1"); } catch { /* asked again next time */ } };
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-brand-soft px-3 py-2 text-[12.5px] text-fg" role="region" aria-label="Approve screenshots">
      <span className="min-w-0 flex-1 basis-60">{v.changed ? `${v.changed} screenshot${v.changed === 1 ? " looks" : "s look"} different from the approved one${v.fresh ? `, ${v.fresh} not approved yet` : ""}.` : `${v.fresh} screenshot${v.fresh === 1 ? " is" : "s are"} waiting for your approval.`} Approve the right ones and the next run flags only real visual changes.{v.msg && <b className="ml-1 font-semibold">{v.msg}</b>}</span>
      <button type="button" onClick={onReview} className="btn-quiet px-3 py-1 text-xs">Review</button>
      <button type="button" disabled={v.busy} onClick={() => v.approve()} className="btn-primary px-3 py-1 text-xs disabled:opacity-50">{v.busy ? "Approving…" : `Approve all ${v.rows.length}`}</button>
      <button type="button" onClick={putOff} className="btn-quiet px-2 py-1 text-xs">Later</button>
    </div>
  );
}

const VSTATUS: Record<VisualRow["status"], [string, string]> = { same: ["bg-emerald-50 text-emerald-700", "Same as approved"], changed: ["bg-amber-100 text-amber-800", "Changed"], "size-changed": ["bg-amber-100 text-amber-800", "Size changed"], new: ["bg-slate-100 text-fg-2", "No baseline yet"] };
/**
 * Visual baselines: each grid capture compared with the look a person approved. Changed ones show the approved image,
 * this run's and the difference; approving sets this run's captures as the new baseline (all, or one at a time).
 */
export function VisualBaselines({ sid, v }: { sid: string; v: Visual }) {
  const { rows, busy, msg, approve } = v;
  if (!rows.length) return null;
  const review = rows.filter((r) => r.status !== "same");
  const img = (r: VisualRow, k: "baseline" | "current" | "diff") => `/api/sessions/${sid}/visual/${r.i}/${k}`;
  return (
    <section id="visual-baselines" className="mt-4 rounded-2xl border border-line bg-surface p-3 sm:p-4" aria-label="Visual baselines">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[14px] font-semibold">Visual baselines</h3>
        <span className="pill py-0.5 text-xs"><b className="font-semibold text-fg">{v.same}</b> same</span>
        <span className="pill py-0.5 text-xs"><b className="font-semibold text-amber-700">{v.changed}</b> changed</span>
        <span className="pill py-0.5 text-xs"><b className="font-semibold text-fg">{v.fresh}</b> without a baseline</span>
        <button type="button" disabled={busy || !review.length} onClick={() => approve()} className="btn-primary ml-auto px-3 py-1.5 text-xs disabled:opacity-50">{busy ? "Approving…" : `Approve all ${rows.length} as the baseline`}</button>
      </div>
      <p className="mt-1 text-[12px] text-subtle">Each capture is compared with the approved one (more than {((v.maxRatio ?? 0.002) * 100).toFixed(1)} % of pixels different counts as changed). Approve when the new look is intended; leave it to keep flagging the change.</p>
      {msg && <p className="mt-2 text-[12.5px] text-fg-2" role="status">{msg}</p>}
      <ul className="mt-3 space-y-3">
        {review.slice(0, 30).map((r) => (
          <li key={r.i} className="rounded-xl border border-line p-2.5">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[12.5px]">
              <span className={`badge ${VSTATUS[r.status][0]}`}>{VSTATUS[r.status][1]}</span>
              <span className="font-mono text-fg">{r.route}</span><span className="text-muted">{r.cell.replace("-", " · ")}</span>
              {r.ratio !== undefined && r.status !== "new" && <span className="text-muted">{(r.ratio * 100).toFixed(2)} % of pixels differ</span>}
              <button type="button" disabled={busy} onClick={() => approve([`${r.cell}|${r.route}`])} className="btn-quiet ml-auto text-xs">Approve this one</button>
            </div>
            <div className={`grid gap-2 ${r.hasBaseline ? "grid-cols-3" : "grid-cols-1 sm:max-w-sm"}`}>
              {r.hasBaseline && <figure className="m-0"><a href={img(r, "baseline")} target="_blank" rel="noreferrer" title="Open full size"><img src={img(r, "baseline")} alt={`Approved look of ${r.route}`} className="h-56 w-full rounded-md object-cover object-top ring-1 ring-line" loading="lazy" /></a><figcaption className="mt-1 text-[11px] text-muted">Approved</figcaption></figure>}
              <figure className="m-0"><a href={img(r, "current")} target="_blank" rel="noreferrer" title="Open full size"><img src={img(r, "current")} alt={`This run's capture of ${r.route}`} className="h-56 w-full rounded-md object-cover object-top ring-1 ring-line" loading="lazy" /></a><figcaption className="mt-1 text-[11px] text-muted">This run</figcaption></figure>
              {r.hasDiff && <figure className="m-0"><a href={img(r, "diff")} target="_blank" rel="noreferrer" title="Open full size"><img src={img(r, "diff")} alt={`Differences on ${r.route}`} className="h-56 w-full rounded-md object-cover object-top ring-1 ring-line" loading="lazy" /></a><figcaption className="mt-1 text-[11px] text-muted">Differences</figcaption></figure>}
            </div>
          </li>
        ))}
      </ul>
      {review.length > 30 && <p className="mt-2 text-[12px] text-subtle">{review.length - 30} more not shown; Approve all covers them too.</p>}
    </section>
  );
}

/** What every run also checks (shown before a session starts). */
export function GridPreview({ g }: { g?: GridSettings }) {
  if (!g) return null;
  if (!g.enabled) return <p className="mt-4 text-xs text-muted">The cross-browser grid is off. An admin can turn it on in Settings → Browser.</p>;
  return (
    <div className="mt-6 w-full max-w-md rounded-2xl border border-line bg-white/80 p-4 text-left shadow-[var(--shadow-card)]">
      <p className="text-xs font-semibold text-subtle">Every run also checks</p>
      <div className="mt-2 flex flex-wrap gap-1.5">{g.browsers.map((b) => <span key={b} className="pill gap-1.5 py-0.5 text-xs text-fg"><BrowserIcon name={NAME[b] ?? "Chromium"} size={14} />{browserLabel(b)}</span>)}</div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">{g.viewports.map((v) => <span key={v} className="pill py-0.5 text-xs capitalize">{v}</span>)}</div>
      <p className="mt-2 text-xs text-muted">{g.browsers.length * g.viewports.length} cells at once, {g.concurrency} at a time, each in its {g.isolation.tier === "microvm" ? "own microVM" : g.isolation.tier === "docker" ? "own hardened container" : "own process (Docker unavailable)"}.</p>
    </div>
  );
}
