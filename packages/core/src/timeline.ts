/**
 * A run's timeline: what happened, when, and how long it took. Web runs build it from app_run_events (state changes,
 * attempts, errors) and app_run_steps; CLI pipeline runs record their own (plan, each tool step, scoring) in events.json.
 * One renderer for both reports.
 */
export interface TimelineEvent {
  at: string;                   // ISO time
  kind: "state" | "attempt" | "error" | "note" | "step" | "phase";
  label: string;
  status?: "info" | "pass" | "fail" | "warn";
  ms?: number;                  // duration, for phases and tool steps
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const COLOR: Record<string, string> = { pass: "#1a7f37", fail: "#cf222e", warn: "#9a6700", info: "#57606a" };

/** Offset from the first event, e.g. "+1m 05s". */
export function offset(first: string, at: string): string {
  const s = Math.max(0, Math.round((Date.parse(at) - Date.parse(first)) / 1000));
  return s < 60 ? `+${s}s` : `+${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** A self-contained HTML section (inline styles: works in the HTML report and in the PDF). */
export function timelineHtml(events: TimelineEvent[], title = "Run timeline"): string {
  if (!events.length) return "";
  const xs = [...events].sort((a, b) => a.at.localeCompare(b.at));
  const first = xs[0].at, total = Math.max(1, Date.parse(xs[xs.length - 1].at) + (xs[xs.length - 1].ms ?? 0) - Date.parse(first));
  const rows = xs.map((e) => {
    const start = Date.parse(e.at) - Date.parse(first), color = COLOR[e.status ?? "info"];
    const bar = e.ms ? `<div style="position:relative;height:8px;background:#eaeef2;border-radius:4px;min-width:120px"><div style="position:absolute;left:${(start / total * 100).toFixed(2)}%;width:${Math.max(0.8, e.ms / total * 100).toFixed(2)}%;top:0;bottom:0;background:${color};border-radius:4px"></div></div>` : "";
    return `<tr><td style="white-space:nowrap;color:#57606a">${offset(first, e.at)}</td><td style="white-space:nowrap"><span style="color:${color};font-weight:600">${esc(e.kind)}</span></td><td>${esc(e.label)}</td><td style="white-space:nowrap;text-align:right">${e.ms !== undefined ? `${(e.ms / 1000).toFixed(1)} s` : ""}</td><td style="width:30%">${bar}</td></tr>`;
  }).join("");
  return `<h2>${esc(title)}</h2><p><small>Started ${esc(first.replace("T", " ").slice(0, 19))} UTC · ${xs.length} event(s) · ${(total / 1000).toFixed(1)} s in all. Bars show when each step ran and for how long.</small></p>
<table class="timeline"><tr><th>When</th><th>Kind</th><th>What happened</th><th>Took</th><th>Span</th></tr>${rows}</table>`;
}
