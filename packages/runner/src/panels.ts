import type { Browser } from "playwright";
import type { Defect, NetEntry } from "@qa/data/bus.ts";
import { consoleAround, pathOf, relatedRequest, requestsAround, serverRequestIds, type ConsoleMsg } from "@qa/core/evidence.ts";

/**
 * DevTools-style Console and Network images for a defect, drawn from what the run captured (a headless browser has no
 * DevTools window to screenshot). Each image says so in its footer. Values are already scrubbed of test-account data.
 */
const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const CSS = `*{box-sizing:border-box}body{margin:0;background:#202124;color:#e8eaed;font:12px/1.45 "Segoe UI",system-ui,sans-serif;width:1280px}
.bar{display:flex;gap:2px;background:#292a2d;border-bottom:1px solid #3c4043;padding:0 8px;height:28px;align-items:end}
.tab{padding:5px 12px;color:#9aa0a6}.tab.on{color:#e8eaed;border-bottom:2px solid #8ab4f8}
.tool{display:flex;gap:8px;align-items:center;background:#292a2d;border-bottom:1px solid #3c4043;padding:4px 8px;color:#9aa0a6}
.chip{padding:1px 8px;border-radius:10px}.chip.on{background:#8ab4f8;color:#202124}
.mono{font-family:Consolas,"JetBrains Mono",monospace}.foot{position:fixed;bottom:0;left:0;right:0;background:#292a2d;color:#9aa0a6;font-size:11px;padding:4px 8px;border-top:1px solid #3c4043}
.banner{background:#EF4444;color:#fff;font-weight:600;padding:5px 10px}`;

function frame(tab: "Console" | "Network", label: string, inner: string) {
  const tabs = ["Elements", "Console", "Sources", "Network", "Application"].map((t) => `<span class="tab ${t === tab ? "on" : ""}">${t}</span>`).join("");
  return `<!doctype html><meta charset=utf-8><style>${CSS}</style><div class="banner">QA defect: ${esc(label)}</div><div class="bar">${tabs}</div>${inner}
    <div class="foot">Rendered by AI QA Orchestrator from data captured during the run (DevTools-style view; not a screenshot of a DevTools window). Sensitive values are redacted.</div>`;
}

export function consoleHtml(d: Defect, msgs: ConsoleMsg[]): string {
  const rows = consoleAround(d, msgs);
  const key = d.kind === "console_error" || d.kind === "page_error" ? d.detail.slice(0, 60) : "";
  const icon = (t: string) => (t === "warning" ? "⚠" : t === "error" || t === "exception" ? "✖" : "ℹ");
  const body = rows.length ? rows.map((m) => {
    const err = m.type === "error" || m.type === "exception", hit = !!key && m.text.startsWith(key.slice(0, 40));
    return `<div class="mono" style="display:flex;gap:8px;padding:4px 10px;border-bottom:1px solid ${err ? "#5c1f1f" : "#4d3b0e"};background:${err ? "#290000" : "#332b00"};color:${err ? "#f28b82" : "#fdd663"};${hit ? "outline:3px solid #EF4444;outline-offset:-3px" : ""}">
      <span>${icon(m.type)}</span><span style="flex:1;white-space:pre-wrap;word-break:break-all">${esc(m.text.slice(0, 600))}</span>
      <span style="color:#8ab4f8;text-decoration:underline;white-space:nowrap">${esc((m.source ?? "").split("/").pop() ?? "")}</span><span style="color:#9aa0a6">${esc(m.at.slice(11, 19))}</span></div>`;
  }).join("") : `<div style="padding:16px 10px;color:#9aa0a6">No console errors or warnings were logged within 30 seconds of this defect (${esc(d.at.slice(11, 19))} UTC).</div>`;
  return frame("Console", d.title, `<div class="tool"><span class="chip">All levels</span><span class="chip on">Errors</span><span class="chip on">Warnings</span><span style="margin-left:auto">${rows.length} message${rows.length === 1 ? "" : "s"} around ${esc(d.at.slice(11, 19))} UTC on ${esc(pathOf(d.url))}</span></div>${body}`);
}

export function networkHtml(d: Defect, net: NetEntry[]): string | undefined {
  const sel = relatedRequest(d, net);
  const rows = requestsAround(d, net, sel);
  if (!rows.length) return undefined;
  const statusColor = (s: number) => (s >= 400 || s === 0 ? "#f28b82" : "#e8eaed");
  const table = rows.map((n) => {
    const on = sel?.id === n.id, name = pathOf(n.url).split("/").filter(Boolean).pop() ?? pathOf(n.url);
    return `<tr style="background:${on ? "#3c2a2a" : "transparent"};${on ? "outline:3px solid #EF4444;outline-offset:-3px" : ""};color:${statusColor(n.status)}">
      <td class="mono" style="padding:3px 8px;max-width:330px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(n.url)}">${esc(name)}</td>
      <td style="padding:3px 8px">${n.status || "(failed)"}</td><td style="padding:3px 8px;color:#9aa0a6">${esc(n.type)}</td>
      <td class="mono" style="padding:3px 8px;color:#9aa0a6;max-width:200px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${esc((n.initiator ?? "").split("/").pop() ?? "")}</td>
      <td style="padding:3px 8px;text-align:right">${n.ms >= 1000 ? `${(n.ms / 1000).toFixed(2)} s` : `${n.ms} ms`}</td></tr>`;
  }).join("");
  let detail = `<div style="padding:16px;color:#9aa0a6">No request is linked to this defect; the list shows the requests around it.</div>`;
  if (sel) {
    let pretty = sel.responseBody ?? ""; try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch { /* not JSON */ }
    const hdr = (h?: Record<string, string>, keep = 12) => Object.entries(h ?? {}).slice(0, keep).map(([k, v]) => `<div class="mono"><span style="color:#9aa0a6">${esc(k)}:</span> ${esc(String(v).slice(0, 140))}</div>`).join("");
    const ids = serverRequestIds(sel);
    detail = `<div class="bar" style="background:#202124"><span class="tab">Headers</span><span class="tab">Payload</span><span class="tab on">Response</span><span class="tab">Timing</span></div>
      <div style="padding:8px 12px"><div style="font-weight:600;margin-bottom:4px">General</div>
        <div class="mono"><span style="color:#9aa0a6">Request URL:</span> ${esc(sel.url)}</div>
        <div class="mono"><span style="color:#9aa0a6">Request Method:</span> ${esc(sel.method)}</div>
        <div class="mono"><span style="color:#9aa0a6">Status Code:</span> <span style="color:${statusColor(sel.status)}">● ${sel.status || "failed"}${sel.failure ? ` ${esc(sel.failure)}` : ""}</span></div>
        <div class="mono"><span style="color:#9aa0a6">Time:</span> ${(sel.ms / 1000).toFixed(2)} s${sel.initiator ? ` · <span style="color:#9aa0a6">Initiator:</span> ${esc(sel.initiator)}` : ""}</div>
        ${ids.length ? `<div class="mono" style="margin-top:4px;color:#fdd663">${ids.map(esc).join("<br>")}</div>` : ""}
        <div style="font-weight:600;margin:8px 0 4px">Response</div>
        <pre class="mono" style="margin:0;background:#171717;border:1px solid #3c4043;border-radius:4px;padding:8px;white-space:pre-wrap;word-break:break-all;max-height:250px;overflow:hidden">${esc(pretty.slice(0, 1800)) || "<span style='color:#9aa0a6'>(no body captured)</span>"}</pre>
        ${sel.responseHeaders ? `<div style="font-weight:600;margin:8px 0 4px">Response headers</div>${hdr(sel.responseHeaders, 8)}` : ""}</div>`;
  }
  return frame("Network", d.title, `<div class="tool"><span class="chip">All</span><span class="chip on">Fetch/XHR</span><span class="chip">Doc</span><span class="chip">JS</span><span class="chip">Img</span><span style="margin-left:auto">${rows.length} requests around ${esc(d.at.slice(11, 19))} UTC</span></div>
    <div style="display:flex;height:calc(100vh - 110px)"><div style="width:52%;overflow:hidden;border-right:1px solid #3c4043">
      <table style="width:100%;border-collapse:collapse"><thead><tr style="color:#9aa0a6;text-align:left;border-bottom:1px solid #3c4043"><th style="padding:4px 8px">Name</th><th style="padding:4px 8px">Status</th><th style="padding:4px 8px">Type</th><th style="padding:4px 8px">Initiator</th><th style="padding:4px 8px;text-align:right">Time</th></tr></thead><tbody>${table}</tbody></table>
    </div><div style="width:48%;overflow:hidden">${detail}</div></div>`);
}

/** Writes shots/<id>-console.png and shots/<id>-network.png; returns the relative paths that were written. */
export async function renderPanels(browser: Browser, outDir: string, d: Defect, msgs: ConsoleMsg[], net: NetEntry[]): Promise<{ consoleShot?: string; networkShot?: string }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, javaScriptEnabled: false });
  const out: { consoleShot?: string; networkShot?: string } = {};
  try {
    const page = await ctx.newPage();
    await page.route("**/*", (r) => r.abort()); // the panels are static HTML: nothing is fetched
    await page.setContent(consoleHtml(d, msgs));
    await page.screenshot({ path: `${outDir}/shots/${d.id}-console.png` }); out.consoleShot = `shots/${d.id}-console.png`;
    const nh = networkHtml(d, net);
    if (nh) { await page.setContent(nh); await page.screenshot({ path: `${outDir}/shots/${d.id}-network.png` }); out.networkShot = `shots/${d.id}-network.png`; }
  } catch { /* evidence images are best effort */ } finally { await ctx.close().catch(() => {}); }
  return out;
}
