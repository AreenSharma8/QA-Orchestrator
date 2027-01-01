import { timelineHtml, type TimelineEvent } from "@qa/core/timeline.ts";
/**
 * A presentable HTML view of a QA Issue Report (Atlassian Document Format + attachments): numbered sections,
 * boxed evidence, screenshots inline, the console log as coloured lines and the HAR as a request table.
 * Used by the mock Jira's ticket page; real Jira renders the same ADF and attachments in its own UI.
 */
export interface ReportAttachment { id: string; filename: string; mimeType: string; size: number; data?: Buffer; url: string }
export interface ReportIssue { key: string; summary: string; priority?: string; type: string; labels: string[]; created: string; project: string; description: unknown; attachments: ReportAttachment[] }


const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
interface Node { type: string; text?: string; attrs?: { level?: number }; content?: Node[] }
const textOf = (n?: Node): string => (!n ? "" : n.type === "text" ? n.text ?? "" : (n.content ?? []).map(textOf).join(""));
const kb = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function listItem(t: string) {
  const m = /^([A-Z][^:]{1,70}):\s([\s\S]*)$/.exec(t);
  return m ? `<li><span class="k">${esc(m[1])}</span> ${linkify(m[2])}</li>` : `<li>${linkify(t)}</li>`;
}
const linkify = (t: string) => esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>').replace(/`([^`]+)`/g, "<code>$1</code>");

function block(n: Node): string {
  switch (n.type) {
    case "paragraph": return `<p>${linkify(textOf(n))}</p>`;
    case "bulletList": return `<ul>${(n.content ?? []).map((li) => listItem(textOf(li))).join("")}</ul>`;
    case "orderedList": return `<ol>${(n.content ?? []).map((li) => `<li>${linkify(textOf(li))}</li>`).join("")}</ol>`;
    case "codeBlock": return `<pre>${esc(textOf(n))}</pre>`;
    default: return `<p>${linkify(textOf(n))}</p>`;
  }
}

function gallery(atts: ReportAttachment[]) {
  const imgs = atts.filter((a) => a.mimeType.startsWith("image/"));
  if (!imgs.length) return "";
  const label = (f: string) => (/console/.test(f) ? "Browser Console" : /network/.test(f) ? "Network tab" : "Failure screenshot (element boxed in red)");
  return `<div class="gallery">${imgs.map((a) => `<figure><a href="${a.url}" target="_blank" rel="noreferrer"><img src="${a.url}" alt="${esc(label(a.filename))}"></a><figcaption>${esc(label(a.filename))}<span>${esc(a.filename)}</span></figcaption></figure>`).join("")}</div>`;
}
function consoleView(a: ReportAttachment) {
  const lines = (a.data?.toString("utf8") ?? "").split("\n").filter(Boolean).slice(0, 60);
  const body = lines.length ? lines.map((l) => {
    const t = /\[(error|exception)\]/.test(l) ? "err" : /\[warning\]/.test(l) ? "warn" : "info";
    const m = /^(\S+)\s+\[(\w+)\]\s+([\s\S]*)$/.exec(l);
    return `<div class="cl ${t}"><span class="ico">${t === "err" ? "✖" : t === "warn" ? "⚠" : "ℹ"}</span><span class="msg">${esc(m ? m[3] : l)}</span><span class="ts">${esc(m ? m[1].slice(11, 19) : "")}</span></div>`;
  }).join("") : `<div class="cl info"><span class="msg">No console messages.</span></div>`;
  return `<div class="panel"><div class="ph">Console log <span>${esc(a.filename)} · ${kb(a.size)}</span><a href="${a.url}" download>Download</a></div><div class="console">${body}</div></div>`;
}
function harView(a: ReportAttachment) {
  let entries: { request: { method: string; url: string }; response: { status: number }; time?: number; startedDateTime?: string }[] = [];
  try { entries = JSON.parse(a.data?.toString("utf8") ?? "{}").log?.entries ?? []; } catch { /* not a HAR */ }
  const bad = entries.filter((e) => e.response.status >= 400 || e.response.status === 0);
  const slow = [...entries].sort((x, y) => (y.time ?? 0) - (x.time ?? 0)).slice(0, 5);
  const rows = [...bad, ...slow.filter((s) => !bad.includes(s))].slice(0, 10);
  const path = (u: string) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return u; } };
  return `<div class="panel"><div class="ph">Network recording (HAR) <span>${esc(a.filename)} · ${entries.length} requests · ${kb(a.size)}</span><a href="${a.url}" download>Download</a></div>
    <table class="har"><thead><tr><th>Method</th><th>Request</th><th>Status</th><th>Time</th></tr></thead><tbody>
    ${rows.map((e) => `<tr class="${e.response.status >= 500 || e.response.status === 0 ? "s5" : e.response.status >= 400 ? "s4" : ""}"><td>${esc(e.request.method)}</td><td class="u" title="${esc(e.request.url)}">${esc(path(e.request.url))}</td><td>${e.response.status || "failed"}</td><td>${e.time ? `${(e.time / 1000).toFixed(2)} s` : "-"}</td></tr>`).join("") || `<tr><td colspan="4">No requests recorded.</td></tr>`}
    </tbody></table><p class="hint">Failing and slowest requests shown. Open the file in Chrome DevTools → Network → Import HAR for the full recording.</p></div>`;
}

/** The QA Issue Report card plus the console/HAR panels, shared by the ticket page and the PDF. */
function reportCard(i: ReportIssue, pdf: boolean) {
  const doc = (i.description ?? { content: [] }) as Node;
  const nodes = doc.content ?? [];
  let issueId = "", out = "", section = "", sub = "";
  const closeSub = () => { if (sub) { section += `<div class="ev">${sub}</div>`; sub = ""; } };
  const closeSection = () => { closeSub(); if (section) { out += `<section>${section}</section>`; section = ""; } };
  let inSub = false;
  for (const n of nodes) {
    const t = textOf(n);
    if (n.type === "heading" && (n.attrs?.level ?? 3) <= 2) continue; // "QA Issue Report" is the card header
    if (n.type === "paragraph" && /^Issue ID:/.test(t)) { issueId = /Issue ID:\s*([^·]+)/.exec(t)?.[1].trim() ?? ""; continue; }
    if (n.type === "heading" && n.attrs?.level === 3) {
      closeSection(); inSub = false;
      const m = /^(\d+)\.\s*(.*)$/.exec(t);
      section = `<h3>${m ? `<span class="num">${m[1]}</span>${esc(m[2])}` : esc(t)}</h3>`;
      if (m?.[1] === "6") section += gallery(i.attachments);
      continue;
    }
    if (n.type === "heading" && (n.attrs?.level ?? 0) >= 4) { closeSub(); inSub = true; sub = `<h4>${esc(t)}</h4>`; continue; }
    if (inSub) sub += block(n); else section += block(n);
  }
  closeSection();
  const pr = (i.priority ?? "Medium").toLowerCase();
  const others = i.attachments.filter((a) => !a.mimeType.startsWith("image/"));
  const extra = others.map((a) => (/\.log$|text\/plain/.test(a.filename + a.mimeType) ? consoleView(a) : /\.har$/.test(a.filename) ? harView(a) : `<div class="panel"><div class="ph">${esc(a.filename)} <span>${kb(a.size)}</span><a href="${a.url}" download>Download</a></div></div>`)).join("");
  const id = issueId || i.key;
  const card = `<div class="card"><div class="hd"><div><b>QA Issue Report</b><small>Issue ID: ${esc(id)}${pdf ? "" : ` · Jira ${esc(i.key)}`}</small></div><span class="pill ${esc(pr)}">${esc(i.priority ?? "Medium")}</span></div>${out}</div>`;
  return { id, card, extra };
}

const REPORT_CSS = `:root{--bg:#f4f5f7;--ink:#172b4d;--mut:#5e6c84;--line:#dfe1e6;--card:#0f172a;--card2:#1e293b;--cline:#334155;--ctext:#e2e8f0;--cmut:#94a3b8;--brand:#2563eb;--red:#ef4444}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 Inter,"Segoe UI",system-ui,sans-serif}
a{color:var(--brand)}code,pre,.u{font-family:"JetBrains Mono",Consolas,monospace}
.top{background:#fff;border-bottom:1px solid var(--line);padding:10px 28px;font-size:13px;color:var(--mut)}.top a{text-decoration:none}
.wrap{max-width:1240px;margin:0 auto;padding:20px 28px 60px;display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:24px}
h1{font-size:22px;line-height:1.3;margin:4px 0 14px;font-weight:600}
.card{background:var(--card);color:var(--ctext);border-radius:12px;padding:22px 24px;box-shadow:0 4px 18px rgba(15,23,42,.18)}
.card .hd{display:flex;align-items:flex-start;gap:12px;border-bottom:1px solid var(--cline);padding-bottom:14px;margin-bottom:6px}
.card .hd b{font-size:17px}.card .hd small{display:block;color:var(--cmut);font-size:12px;margin-top:2px}
.pill{margin-left:auto;border-radius:999px;padding:3px 12px;font-size:12px;font-weight:600}
.pill.highest,.pill.high{background:rgba(239,68,68,.15);color:#fca5a5;border:1px solid rgba(239,68,68,.4)}.pill.medium{background:rgba(245,158,11,.15);color:#fcd34d;border:1px solid rgba(245,158,11,.4)}.pill.low,.pill.lowest{background:rgba(34,197,94,.12);color:#86efac;border:1px solid rgba(34,197,94,.35)}
section{padding:14px 0;border-bottom:1px solid var(--cline)}section:last-child{border-bottom:0}
h3{display:flex;align-items:center;gap:10px;font-size:15px;margin:0 0 8px;color:#fff}
.num{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:7px;background:var(--brand);font-size:12px}
section p{margin:4px 0}section ul,section ol{margin:4px 0;padding-left:22px}section li{margin:3px 0}
.k{color:var(--cmut);font-weight:600;margin-right:2px}.card a{color:#93c5fd;word-break:break-all}
.card code{background:var(--card2);border:1px solid var(--cline);border-radius:4px;padding:0 4px;font-size:12px}
pre{background:#020617;border:1px solid var(--cline);border-radius:8px;padding:10px 12px;color:#cbd5e1;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:6px 0}
.ev{border:1px solid var(--cline);border-radius:10px;background:var(--card2);padding:10px 14px;margin:8px 0}
.ev h4{margin:0 0 4px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--cmut)}
.gallery{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:8px 0 10px}
figure{margin:0;background:var(--card2);border:1px solid var(--cline);border-radius:10px;overflow:hidden}
figure img{display:block;width:100%;height:150px;object-fit:cover;object-position:top;border-bottom:1px solid var(--cline);transition:transform .15s}figure a:hover img{transform:scale(1.02)}
figcaption{padding:7px 10px;font-size:12px;font-weight:600}figcaption span{display:block;font-weight:400;color:var(--cmut);font-family:Consolas,monospace;font-size:11px}
.panel{background:#fff;border:1px solid var(--line);border-radius:12px;margin-top:18px;overflow:hidden}
.ph{display:flex;gap:10px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line);font-weight:600}.ph span{color:var(--mut);font-weight:400;font-size:12px}.ph a{margin-left:auto;font-size:12px;font-weight:600;text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:3px 10px}
.console{background:#202124;font:12px/1.5 Consolas,monospace;max-height:320px;overflow:auto}
.cl{display:flex;gap:10px;padding:4px 12px;border-bottom:1px solid #2d2e31;color:#e8eaed}.cl.err{background:#290000;color:#f28b82;border-color:#5c1f1f}.cl.warn{background:#332b00;color:#fdd663;border-color:#4d3b0e}
.cl .msg{flex:1;white-space:pre-wrap;word-break:break-all}.cl .ts{color:#9aa0a6}
table.har{width:100%;border-collapse:collapse;font-size:12px}table.har th{text-align:left;color:var(--mut);font-weight:600;padding:7px 12px;border-bottom:1px solid var(--line);background:#fafbfc}
table.har td{padding:6px 12px;border-bottom:1px solid #f0f1f3}table.har .u{max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
tr.s5 td{color:#b91c1c;background:#fef2f2}tr.s4 td{color:#b45309;background:#fffbeb}.hint{color:var(--mut);font-size:12px;padding:6px 12px;margin:0}
aside .box{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:14px}
aside dt{color:var(--mut);font-size:12px;margin-top:10px}aside dt:first-child{margin-top:0}aside dd{margin:2px 0 0;font-weight:600}
.lab{display:inline-block;background:#e9f2ff;color:#0c66e4;border-radius:4px;padding:1px 7px;margin:2px 4px 0 0;font-size:12px;font-weight:600}
.att{display:flex;justify-content:space-between;font-size:12px;padding:5px 0;border-bottom:1px solid #f0f1f3}.att:last-child{border:0}
@media (max-width:900px){.wrap{grid-template-columns:1fr}.gallery{grid-template-columns:1fr}}
@media print{.top,aside{display:none}.wrap{display:block}.card{box-shadow:none}}`;

/** Extra rules for the PDF: A4 pages, white paper, screenshots full width so their text stays readable, no buttons. */
const PDF_CSS = `@page{size:A4;margin:14mm 12mm 16mm}
body{background:#fff;font-size:12px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.doc{padding:0}.report{break-before:page}.report:first-of-type{break-before:auto}
h1{font-size:18px;margin:0 0 6px}.meta{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--mut);font-size:11px;margin:0 0 12px}.meta b{color:var(--ink);font-weight:600}
.card{box-shadow:none;border-radius:10px;padding:16px 18px}h3{break-after:avoid}.ev,pre,li{break-inside:avoid}
.gallery{grid-template-columns:1fr;gap:10px}figure{break-inside:avoid}figure img{height:auto;max-height:520px;object-fit:contain;background:#020617}
.panel{break-inside:avoid;margin-top:12px}.ph a{display:none}.console{max-height:none;overflow:visible}
table.har .u{max-width:360px;white-space:normal;word-break:break-all}
.cover{min-height:240mm;display:flex;flex-direction:column}.cover .brand{display:flex;align-items:center;gap:10px;color:var(--mut);font-weight:600}
.cover .logo{width:34px;height:34px;border-radius:8px;background:var(--brand);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700}
.cover h1{font-size:28px;margin:28mm 0 4px}.cover .sub{color:var(--mut);font-size:13px;margin-bottom:14mm}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:10mm}.kpi{border:1px solid var(--line);border-radius:10px;padding:10px 12px}.kpi b{display:block;font-size:20px}.kpi span{color:var(--mut);font-size:11px}
table.idx{width:100%;border-collapse:collapse}table.idx th{text-align:left;font-size:11px;color:var(--mut);border-bottom:1px solid var(--line);padding:6px 8px}table.idx td{border-bottom:1px solid #f0f1f3;padding:7px 8px;vertical-align:top}
.dot{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:600}.dot.high,.dot.highest{background:#fee2e2;color:#b91c1c}.dot.medium{background:#fef3c7;color:#92400e}.dot.low,.dot.lowest{background:#dcfce7;color:#166534}
.note{margin-top:auto;color:var(--mut);font-size:10.5px;border-top:1px solid var(--line);padding-top:8px}`;

export function reportHtml(i: ReportIssue, homeUrl = "/"): string {
  const { card, extra } = reportCard(i, false);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(i.key)} · ${esc(i.summary)}</title>
<style>${REPORT_CSS}</style>
<div class="top"><a href="${esc(homeUrl)}">Mock Jira</a> / ${esc(i.project)} / <b>${esc(i.key)}</b></div>
<div class="wrap"><main>
  <h1>${esc(i.summary)}</h1>
  ${card}
  ${extra}
</main>
<aside>
  <div class="box"><dl>
    <dt>Type</dt><dd>${esc(i.type)}</dd><dt>Priority</dt><dd>${esc(i.priority ?? "-")}</dd><dt>Status</dt><dd>To Do</dd>
    <dt>Labels</dt><dd>${i.labels.map((l) => `<span class="lab">${esc(l)}</span>`).join("") || "-"}</dd>
    <dt>Reporter</dt><dd>AI QA Orchestrator</dd><dt>Created</dt><dd>${esc(i.created.replace("T", " ").slice(0, 19))} UTC</dd>
  </dl></div>
  <div class="box"><b>Attachments (${i.attachments.length})</b>${i.attachments.map((a) => `<div class="att"><a href="${a.url}" target="_blank" rel="noreferrer">${esc(a.filename)}</a><span>${kb(a.size)}</span></div>`).join("")}</div>
</aside></div></html>`;
}

export interface PdfCover { title: string; target: string; runId: string; startedAt?: string; browser?: string; environment?: string; requests?: number; pages?: number; durationMs?: number; steps?: { text: string; status: string }[] }
export interface PdfSecurity { findings: { id: string; risk: string; title: string; where: string[]; description: string; solution: string; source: string; cwe?: string }[]; zapNote: string; checked: string[] }
export interface PdfUiPage { label: string; url: string; desktop?: string; mobile?: string; checks: { name: string; status: string; detail: string }[]; suggestions: string[]; suggestionsBy: string[] }

const riskClass = (r: string) => r.toLowerCase();
/** Security findings section: one table, ordered by risk, with what it means and how to fix it. */
function securityHtml(s: PdfSecurity) {
  const rows = s.findings.map((f) => `<tr class="srow"><td><span class="dot ${esc(riskClass(f.risk))}">${esc(f.risk)}</span></td>
    <td><b>${esc(f.title)}</b><div class="sd">${esc(f.description)}</div><div class="sfix"><b>Fix:</b> ${esc(f.solution)}</div></td>
    <td class="sw">${f.where.map((w) => `<div>${esc(w)}</div>`).join("")}<div class="src">${esc(f.source)}${f.cwe ? ` · CWE-${esc(f.cwe)}` : ""}</div></td></tr>`).join("");
  return `<div class="report"><h1>Security findings</h1>
    <div class="meta"><span>${esc(s.zapNote)}</span></div>
    <p class="lead">Checked: ${esc(s.checked.join(" · "))}. This is a passive baseline (no attacks); review each item and file the ones that apply.</p>
    ${s.findings.length ? `<table class="sec"><thead><tr><th>Risk</th><th>Finding, impact and fix</th><th>Where / source</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="lead">No security findings.</p>`}</div>`;
}
/** UI & UX review: per page, desktop and mobile screenshots, the measured checks and the improvement suggestions. */
function uiHtml(pages: PdfUiPage[]) {
  const pageHtml = pages.map((p) => `<div class="uipage"><h2>${esc(p.label)}</h2><div class="uurl">${esc(p.url)}</div>
    <div class="shots">${p.desktop ? `<figure class="d"><img src="${p.desktop}" alt="Desktop"><figcaption>Desktop</figcaption></figure>` : ""}${p.mobile ? `<figure class="m"><img src="${p.mobile}" alt="Mobile"><figcaption>Mobile (390 px)</figcaption></figure>` : ""}</div>
    <table class="uic"><tbody>${p.checks.map((c) => `<tr><td class="st ${esc(c.status)}">${c.status === "issue" ? "Improve" : c.status === "ok" ? "OK" : "Info"}</td><td><b>${esc(c.name)}</b></td><td>${esc(c.detail)}</td></tr>`).join("")}</tbody></table>
    ${p.suggestions.length ? `<div class="sugg"><b>Suggested improvements</b><ul>${p.suggestions.map((s, i) => `<li>${esc(s)}${p.suggestionsBy[i] && p.suggestionsBy[i] !== "rules" ? ` <span class="ai">AI suggestion (${esc(p.suggestionsBy[i])}), review</span>` : ""}</li>`).join("")}</ul></div>` : ""}</div>`).join("");
  return `<div class="report"><h1>UI &amp; UX review</h1><p class="lead">Animations, layout stability, loading, accessibility basics and the mobile layout of the pages the test went through. These are improvements to consider, not functional defects.</p>${pageHtml}</div>`;
}
const EXTRA_CSS = `.lead{color:var(--mut);margin:0 0 10px}
table.sec{width:100%;border-collapse:collapse;font-size:11.5px}table.sec th{text-align:left;color:var(--mut);border-bottom:1px solid var(--line);padding:6px 8px}
table.sec td{border-bottom:1px solid #eceef1;padding:8px;vertical-align:top}.srow{break-inside:avoid}.sd{color:#334155;margin-top:3px}.sfix{margin-top:4px;color:#0f5132}
.sw{width:30%;font-family:Consolas,monospace;font-size:10.5px;color:#475569;word-break:break-all}.src{margin-top:4px;color:var(--mut);font-family:Inter,"Segoe UI",sans-serif}
.dot.info{background:#e2e8f0;color:#334155}
.uipage{border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:0 0 14px}.uipage h2{font-size:15px;margin:0}.uipage+.uipage{break-before:page}.uipage h2,.uurl{break-after:avoid}.shots,table.uic tr,.sugg li{break-inside:avoid}.sugg>b{break-after:avoid}.uurl{color:var(--mut);font-size:11px;margin-bottom:8px;word-break:break-all}
.shots{display:grid;grid-template-columns:3fr 1fr;gap:10px;align-items:start}.shots figure{margin:0;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#fff}.shots img{display:block;width:100%;height:auto;max-height:none;object-fit:contain}.shots figcaption{font-size:10.5px;color:var(--mut);padding:4px 8px;font-weight:600}
table.uic{width:100%;border-collapse:collapse;font-size:11px;margin-top:8px}table.uic td{border-bottom:1px solid #eceef1;padding:5px 6px;vertical-align:top}
.st{width:62px;font-weight:700;font-size:10.5px}.st.issue{color:#b45309}.st.ok{color:#15803d}.st.info{color:#64748b}
.sugg{margin-top:8px;background:#f8fafc;border:1px solid var(--line);border-radius:8px;padding:8px 12px}.sugg ul{margin:4px 0 0;padding-left:18px}.ai{color:#6d28d9;font-size:10px;font-weight:600}
.flow{margin:0 0 8mm;font-size:11.5px}.flow li{margin:2px 0}.flow .pass{color:#15803d}.flow .fail{color:#b91c1c}.flow .warn{color:#b45309}`;

/**
 * One document for the whole run: cover with every defect and security finding, the QA Issue Report for each
 * functional defect, then Security findings and the UI & UX review. Images must be data: URLs.
 */
/** Findings that are not confirmed bugs (WICE verification): listed in their own section, never as defects. */
export interface PdfOtherFinding { id: string; title: string; label: "suspected" | "not_reproduced" | "unverified"; note: string; /** data: URL of its screenshot, when it has one */ image?: string }
const otherHtml = (rows: PdfOtherFinding[]) => `<div class="report"><h1>Findings that are not confirmed bugs</h1>
  <p>Each finding was re-run in a fresh browser. Only reproduced findings with an objective check (an HTTP status, a console error, an accessibility rule, a saved value) are confirmed bugs, listed above. These are listed separately: <b>suspected</b> ones are judgments that need a person to look, <b>not reproduced</b> ones did not happen again (likely flaky), and <b>unverified</b> ones could not be re-run automatically.</p>
  <table class="idx"><thead><tr><th>ID</th><th>Finding</th><th>Label</th><th>Why</th></tr></thead><tbody>${rows.map((r) => `<tr><td><b>${esc(r.id)}</b></td><td>${esc(r.title)}</td><td>${esc(r.label.replace("_", " "))}</td><td>${esc(r.note)}</td></tr>`).join("")}</tbody></table>
  ${rows.filter((r) => r.image).map((r) => `<div class="panel"><div class="ph">${esc(r.id)} · ${esc(r.title).slice(0, 120)}</div><img src="${r.image}" alt="${esc(r.id)} screenshot" style="width:100%;display:block"></div>`).join("")}</div>`;
/** The run's bugs as JIRA-style bug documents (bug-doc.ts): the index rows for the cover, the pages and their CSS. */
export interface PdfBugs { rows: { id: string; title: string; module: string; priority: string; severity: string; status: string; /** a confirmed defect; the others are listed apart */ counted: boolean }[]; html: string; css: string;
  /** Confirmed defects of high or critical severity. */ high?: number;
  /** The launch decision (core/release.ts), as the app shows it. */ release?: { verdict: string; headline: string; detail: string };
  /** The test coverage table (coverage-table.ts): its own page after the cover. */ coverage?: string }
export function reportPdfHtml(reports: ReportIssue[], cover?: PdfCover, extra: { security?: PdfSecurity; ui?: PdfUiPage[]; timeline?: TimelineEvent[]; others?: PdfOtherFinding[]; bugs?: PdfBugs } = {}): string {
  const parts = reports.map((i) => ({ i, ...reportCard(i, true) }));
  const secRows = extra.bugs ? [] : (extra.security?.findings ?? []).filter((f) => f.risk !== "Info");
  const allHigh = (extra.bugs ? extra.bugs.high ?? 0 : reports.filter((r) => /high/i.test(r.priority ?? "")).length) + secRows.filter((f) => f.risk === "High").length;
  const sure = (extra.bugs?.rows ?? []).filter((r) => r.counted), rest = (extra.bugs?.rows ?? []).filter((r) => !r.counted);
  const bugRow = (r: PdfBugs["rows"][number]) => `<tr><td><b style="white-space:nowrap">${esc(r.id)}</b></td><td>${esc(r.title)}</td><td>${esc(r.module.replace(/ testing$/, ""))}</td><td>${esc(r.priority)}</td><td>${esc(r.severity)}</td><td>${esc(r.status)}</td></tr>`;
  const group = (label: string, rows: PdfBugs["rows"]) => (rows.length ? `<tr><td colspan="6" style="background:#f1f5f9"><b>${esc(label)} (${rows.length})</b></td></tr>${rows.map(bugRow).join("")}` : "");
  const keySteps = (cover?.steps ?? []).filter((s) => /^Step \d ·|^(Account created|Logged in|Login did not succeed|Sign-up did not succeed|The site says the account already exists)/.test(s.text));
  const coverHtml = cover ? `<div class="cover">
    <div class="brand"><span class="logo">QA</span>AI QA Orchestrator</div>
    <h1>${esc(cover.title)}</h1><div class="sub">${esc(cover.target)} · run ${esc(cover.runId)}${cover.startedAt ? ` · ${esc(cover.startedAt.replace("T", " ").slice(0, 19))} UTC` : ""}</div>
    ${extra.bugs?.release ? `<div style="margin:10px 0 12px;padding:10px 14px;border-radius:8px;border:1px solid;${/^ready/.test(extra.bugs.release.verdict) ? "background:#ecfdf5;border-color:#a7f3d0;color:#065f46" : extra.bugs.release.verdict === "not_ready" ? "background:#fef2f2;border-color:#fecaca;color:#991b1b" : "background:#fffbeb;border-color:#fde68a;color:#78350f"}"><b style="font-size:15px">${esc(extra.bugs.release.headline)}</b><br>${esc(extra.bugs.release.detail)}</div>` : ""}
    <div class="kpis"><div class="kpi"><b>${extra.bugs ? sure.length : reports.length + secRows.length}</b><span>${extra.bugs ? "confirmed defects" : "defects and findings"}</span></div><div class="kpi"><b>${allHigh}</b><span>${extra.bugs ? "high or critical" : "high priority"}</span></div>
      <div class="kpi"><b>${cover.requests ?? "-"}</b><span>requests checked</span></div><div class="kpi"><b>${cover.durationMs ? `${Math.round(cover.durationMs / 1000)} s` : "-"}</b><span>run time</span></div></div>
    ${keySteps.length ? `<div class="flow"><b>What the test did</b><ol>${keySteps.map((s) => `<li class="${esc(s.status)}">${esc(s.text)}</li>`).join("")}</ol></div>` : ""}
    <table class="idx"><thead><tr><th>ID</th><th>Defect</th>${extra.bugs ? "<th>Module</th>" : ""}<th>Priority</th>${extra.bugs ? "<th>Severity</th><th>Status</th>" : ""}</tr></thead><tbody>
      ${group("Confirmed defects", sure)}${group("Also listed, not counted as defects: to verify, measurements and information", rest)}
      ${(extra.bugs ? [] : parts).map((p) => `<tr><td><b>${esc(p.id)}</b></td><td>${esc(p.i.summary.replace(/^\[[^\]]+\]\s*/, ""))}</td><td><span class="dot ${esc((p.i.priority ?? "medium").toLowerCase())}">${esc(p.i.priority ?? "Medium")}</span></td></tr>`).join("")}
      ${secRows.map((f) => `<tr><td><b>${esc(f.id)}</b></td><td>Security: ${esc(f.title)}</td><td><span class="dot ${esc(riskClass(f.risk))}">${esc(f.risk)}</span></td>${extra.bugs ? "<td></td><td>finding</td>" : ""}</tr>`).join("")}
      ${!(extra.bugs?.rows.length ?? parts.length) && !secRows.length ? `<tr><td colspan="6">No defects found in this run.</td></tr>` : ""}
    </tbody></table>
    <div class="note">Environment: ${esc(cover.environment ?? "-")} · Browser: ${esc(cover.browser ?? "-")}. Screenshots are real captures; the Console and Network views are drawn from data captured during the run. Root-cause analysis is a hypothesis from the evidence; review it before acting. Security results come from a passive baseline, not a penetration test.</div>
  </div>` : "";
  const body = extra.bugs ? extra.bugs.html : parts.map((p) => `<div class="report"><h1>${esc(p.i.summary)}</h1>
    <div class="meta"><span>Type <b>${esc(p.i.type)}</b></span><span>Priority <b>${esc(p.i.priority ?? "-")}</b></span><span>Labels <b>${esc(p.i.labels.join(", ") || "-")}</b></span><span>Reported <b>${esc(p.i.created.replace("T", " ").slice(0, 19))} UTC</b></span></div>
    ${p.card}${p.extra}</div>`).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${esc(cover?.title ?? reports[0]?.summary ?? "QA report")}</title><style>${REPORT_CSS}\n${PDF_CSS}\n${EXTRA_CSS}\n${extra.bugs?.css ?? ""}</style><div class="doc">${coverHtml}${extra.bugs?.coverage ? `<div class="report"><h1>Test coverage</h1>${extra.bugs.coverage}</div>` : ""}${body}${!extra.bugs && extra.others?.length ? otherHtml(extra.others) : ""}${extra.security ? securityHtml(extra.security) : ""}${extra.ui?.length ? uiHtml(extra.ui) : ""}${extra.timeline?.length ? `<div class="report">${timelineHtml(extra.timeline)}</div>` : ""}</div></html>`;
}
