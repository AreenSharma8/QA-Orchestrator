import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import type { ExecutedCheck, Finding, Plan } from "@qa/core/types.ts";
import type { Defect, FlakeRate, Similar } from "@qa/core/memory.ts";
import { timelineHtml, type TimelineEvent } from "@qa/core/timeline.ts";
import { thumbnail, type Cell } from "@qa/runner/runners/visual.ts";
import type { PrScope } from "./pipeline.ts";
import type { Score } from "@qa/core/score.ts";
import { embedAssets } from "./embed.ts";
import type { TcOutcome } from "@qa/core/testcases.ts";
import type { CatalogRunResult } from "./pipeline.ts";
import type { Summary } from "./summarize.ts";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export interface Comparison { previousRun?: string; newFps: string[]; persistentFps: string[]; resolved: Defect[]; regressed: Defect[]; }
export interface ReportInput {
  run_id: string; project: string; target: string; commit: string; environment: string; isolation: string; started: string; finished: string;
  scopeText: string; plan: Plan; executed: ExecutedCheck[]; findings: Finding[]; score: Score; summary: Summary;
  history: Record<string, Similar[]>; videos: string[]; testCases: TcOutcome[]; catalogRun?: CatalogRunResult; network: Record<string, { method: string; url: string; status: number; ms: number }[]>; captures: { tc: string; tab: string; title: string; file: string }[]; observations: { tc: string; unit: string; text: string }[]; comparison: Comparison; limitations: string[]; defects: Defect[];
  timeline?: TimelineEvent[]; flakes?: FlakeRate[]; runCount?: number; visual?: { os: string; versions: string[]; cells: Cell[] }; pr?: PrScope;
}

const sevOrder = ["critical", "high", "medium", "low", "info"];

const ST_CLASS: Record<string, string> = { passed: "ok", failed: "bad", flaky: "warnc", blocked: "na", skipped: "na", inconclusive: "warnc" };
function catalogSection(c: CatalogRunResult): string {
  const sc = c.score;
  const cats = sc.categories.map((x) => `<tr><td>${esc(x.category)}</td><td>${(x.weight * 100).toFixed(0)}%</td><td>${x.score === null ? '<span class="na">Not assessed</span>' : `<b>${x.score}</b>/100`}</td><td>${x.passedWeight} / ${x.evaluatedWeight}</td><td>${x.evaluated} of ${x.cases}</td></tr>`).join("");
  const counts = Object.entries(sc.counts).map(([k, n]) => `<span class="${ST_CLASS[k]}">${k}: <b>${n}</b></span>`).join(" &middot; ");
  const cmp = c.comparison;
  const cmpHtml = cmp.previousRun ? `<p>Previous run with this catalog: <code>${esc(cmp.previousRun)}</code> (score ${cmp.previousScore ?? "n/a"}). <b>${cmp.comparable ? "Comparable" : "Not directly comparable"}</b>: ${esc(cmp.reason)}.</p>${cmp.changes.length ? `<table><tr><th>Case</th><th>Before</th><th>Now</th></tr>${cmp.changes.map((x) => `<tr><td>${esc(x.id)}</td><td>${esc(x.from)}</td><td class="${ST_CLASS[x.to] ?? ""}">${esc(x.to)}</td></tr>`).join("")}</table>` : "<p>No case changed its result.</p>"}` : "<p>No earlier run with this catalog.</p>";
  const rows = c.outcomes.map((o) => `<tr><td><code>${esc(o.id)}</code> <small>v${o.version}</small></td><td>${esc(o.page)}</td><td>${esc(o.feature)}</td><td>${esc(o.severity)} (${o.weight})</td><td><small>${esc(o.expected)}</small></td><td><small>${esc(o.actual)}</small></td><td class="${ST_CLASS[o.status]}"><b>${esc(o.status)}</b></td><td><small>${o.evidence.slice(0, 4).map((e) => /\.(png|jpe?g)$/i.test(e) ? `<img class="shot" style="max-width:120px" src="${esc(e)}" alt="evidence"/>` : `<a href="${esc(e)}">${esc(e.split("/").pop())}</a>`).join(" ")}</small></td></tr>`).join("");
  return `<h2>QA score (deterministic)</h2>
<p>Catalog <b>v${c.catalog.version}</b> of <b>${esc(c.catalog.site)}</b> &middot; ${c.catalog.approved ? "approved baseline" : '<span class="bad">UNAPPROVED catalog (verification run)</span>'} &middot; hash <code>${esc(c.catalog.catalogHash.slice(0, 16))}</code> &middot; ${c.catalog.cases} cases &middot; mode: ${esc(c.catalog.caseMode)}</p>
<div class="score">${sc.overall ?? "Not assessed"}${sc.provisional ? " (provisional)" : ""}</div>
<p>${counts}. Coverage: <b>${sc.coverage.pct}%</b> of case weight evaluated (${sc.coverage.evaluatedWeight} / ${sc.coverage.totalWeight}).</p>
<table><tr><th>Category</th><th>Weight</th><th>Score</th><th>Passed / evaluated weight</th><th>Cases evaluated</th></tr>${cats}</table>
<p><small>Formula ${esc(sc.formulaVersion)}: category score = 100 &times; passed weight &divide; (passed + failed) weight, with case weights fixed in the catalog (critical 10, high 5, medium 3, low 1). Overall = 0.35 Functionality + 0.30 Bugs/Reliability + 0.25 Security + 0.10 UI/UX over the categories that have evaluated cases. Blocked, skipped, flaky and inconclusive cases are excluded from the score and lower coverage instead. Inputs hash <code>${esc(sc.inputsHash.slice(0, 16))}</code>: the same hash always gives the same score. Execution fingerprint <code>${esc(c.env.hash)}</code>.</small></p>
${c.flaky.length ? `<p class="warn"><b>Flaky cases</b> (different results on two attempts; excluded from the score): ${c.flaky.map(esc).join(", ")}</p>` : ""}
<h3>Comparison</h3>${cmpHtml}
${c.pending ? `<h3>Pending catalog proposal (not used until approved)</h3><p>Changes against ${esc(c.pending.against)}:</p><pre>${esc(c.pending.text)}</pre><p><small>Review, then run <code>catalog approve</code> to make it the baseline.</small></p>` : ""}
<h2>Test case results (${c.outcomes.length})</h2>
<table><tr><th>ID (version)</th><th>Page</th><th>Feature</th><th>Severity (weight)</th><th>Expected</th><th>Actual</th><th>Status</th><th>Evidence</th></tr>${rows}</table>`;
}

const V_BADGE: Record<Cell["status"], [string, string]> = { same: ["#065f46", "same"], changed: ["#92400e", "changed"], "size-changed": ["#92400e", "size changed"], new: ["#1e40af", "new"], error: ["#991b1b", "error"] };
/** The cross-browser grid from evidence/visual/raw.json: one small capture per route × width × browser, with its baseline status. */
function visualSection(v: NonNullable<ReportInput["visual"]>, runDir: string): string {
  const browsers = [...new Set(v.cells.map((c) => c.browser))], rows = [...new Set(v.cells.map((c) => `${c.viewport}\u0001${c.route}`))];
  const count = (st: Cell["status"]) => v.cells.filter((c) => c.status === st).length;
  const cell = (c?: Cell) => {
    if (!c) return "<td>-</td>";
    const [color, label] = V_BADGE[c.status], notes = [c.layout && c.layout.overflow.scrollWidth > c.layout.overflow.viewport ? "overflow" : "", c.layout?.brokenImages?.length ? "broken image" : "", c.consoleErrors.length ? `${c.consoleErrors.length} console error(s)` : ""].filter(Boolean);
    const img = c.current ? thumbnail(path.join(runDir, c.current), 120, 160) : "";
    return `<td><span class="badge" style="background:${color};color:#fff;white-space:nowrap">${label}${c.status === "changed" ? ` ${(100 * (c.diffRatio ?? 0)).toFixed(2)} %` : ""}</span>${notes.length ? `<div><small class="warnc">${esc(notes.join(", "))}</small></div>` : ""}${img ? `<div><img src="${img}" alt="${esc(c.browser)} capture" style="border:1px solid #d0d7de;margin-top:4px"/></div>` : ""}</td>`;
  };
  return `<h2>Cross-browser visual grid</h2><p>${esc(v.versions.join(" · "))} on ${esc(v.os)}: <b>${v.cells.length}</b> captures, ${count("same")} same as the baseline, ${count("changed") + count("size-changed")} changed, ${count("new")} without a baseline, ${count("error")} errors. Full-size images, baselines and diffs: <a href="evidence/visual/index.html">evidence/visual/index.html</a> (open it from the run folder).</p>
<table><tr><th>Width</th><th>Route</th>${browsers.map((b) => `<th>${esc(b)}</th>`).join("")}</tr>${rows.map((k) => { const [vp, route] = k.split("\u0001"); return `<tr><td>${esc(vp)}</td><td><code>${esc(route)}</code></td>${browsers.map((b) => cell(v.cells.find((c) => c.viewport === vp && c.route === route && c.browser === b))).join("")}</tr>`; }).join("")}</table>`;
}
/** What a pull request changed and why each file did (or did not) widen the run. */
function prSection(pr: PrScope): string {
  const im = pr.impact, eff = { ignored: "na", targets: "ok", full: "warnc" } as const;
  return `<h2>Pull request scope</h2><p>Changes <code>${esc(pr.base)}...${esc(pr.head)}</code>${pr.previewUrl ? ` tested on the preview <code>${esc(pr.previewUrl)}</code>` : ""}: ${im.changed.length} file(s). ${im.full ? `<b>Everything ran</b>, because ${esc(im.reasons[0] ?? "a shared file changed")}.` : `Only what they can affect ran: <b>${im.routes.length}</b> route(s) (${im.routes.map((r) => `<code>${esc(r)}</code>`).join(", ") || "none"}), <b>${im.workflows.length}</b> workflow(s), <b>${im.api.length}</b> API check(s).`}</p>
<table><tr><th>Changed file</th><th>Effect</th><th>Why</th></tr>${im.files.map((f) => `<tr><td><code>${esc(f.file)}</code></td><td class="${eff[f.effect]}"><b>${f.effect === "targets" ? "runs its checks" : f.effect === "full" ? "runs everything" : "no checks"}</b></td><td>${esc(f.why)}</td></tr>`).join("")}</table>`;
}
/** Checks whose result changes without a code change, over this project's recent runs. */
function flakeSection(fl: FlakeRate[], runCount: number): string {
  const shaky = fl.filter((x) => x.rate > 0);
  return `<h2>Flake rates</h2><p>Over the last ${Math.min(20, runCount)} run(s) of this project: <b>${shaky.length}</b> of ${fl.length} checks gave different results for the same code. A check counts as flaky when it failed and then passed on the retry in one run, or when it changed between passed and failed across two runs of the same commit.</p>${shaky.length ? `<table><tr><th>Check</th><th>Flake rate</th><th>Runs</th><th>Flaky in a run</th><th>Changed at the same commit</th><th>Last result</th></tr>${shaky.slice(0, 40).map((x) => `<tr><td>${esc(x.test_name)}</td><td class="${x.rate >= 0.2 ? "bad" : "warnc"}"><b>${(x.rate * 100).toFixed(0)} %</b></td><td>${x.executions}</td><td>${x.flaky}</td><td>${x.flips}</td><td>${esc(x.last)}</td></tr>`).join("")}</table>` : "<p class=\"ok\">No flaky checks so far.</p>"}`;
}
/** Every defect fingerprint this project has seen, with when it appeared, how often, and whether it came back after a fix. */
function defectSection(ds: Defect[], runId: string): string {
  if (!ds.length) return "";
  const ord = { regressed: 0, open: 1, resolved: 2 } as const;
  const xs = [...ds].sort((a, b) => ord[a.status] - ord[b.status] || b.occurrences - a.occurrences);
  const n = (st: Defect["status"]) => ds.filter((d) => d.status === st).length;
  return `<h2>Defect history (fingerprints)</h2><p>${ds.length} distinct defect(s) across this project's runs: <b class="bad">${n("regressed")} regressed</b>, ${n("open")} open, <span class="ok">${n("resolved")} resolved</span>. A fingerprint ignores run ids, times and line numbers, so the same defect keeps its fingerprint between runs. A defect is resolved only when a later run executed the same check and it passed; it is regressed when it appears again after that.</p>
<table><tr><th>Status</th><th>Defect</th><th>Fingerprint</th><th>First seen</th><th>Last seen</th><th>Runs</th></tr>${xs.slice(0, 60).map((d) => `<tr><td class="${d.status === "regressed" ? "bad" : d.status === "resolved" ? "ok" : ""}"><b>${d.status}</b>${d.status === "resolved" && d.fix_commit ? `<br/><small>fixed at ${esc(d.fix_commit.slice(0, 12))}</small>` : ""}</td><td>${esc(d.summary)}<br/><small>${esc(d.test_name)}</small></td><td><code>${esc(d.fingerprint.slice(0, 12))}</code></td><td><small>${esc(d.first_seen_run)}${d.first_seen_run === runId ? " (this run)" : ""}<br/>${esc(d.first_seen_commit.slice(0, 12))}</small></td><td><small>${esc(d.last_seen_run)}${d.last_seen_run === runId ? " (this run)" : ""}</small></td><td>${d.occurrences}</td></tr>`).join("")}</table>`;
}
/** The score's version and every input it was computed from. */
function scoreInputs(sc: Score): string {
  const i = sc.inputs;
  return `<details><summary>Score inputs (formula <code>${esc(sc.version)}</code>, inputs hash <code>${esc(sc.inputsHash.slice(0, 16))}</code>)</summary>
<p><small>The same version and inputs hash always give the same score. Scores from different formula versions are not comparable.</small></p>
<table><tr><th>Category</th><th>Weight</th><th>Checks run</th><th>Failed</th><th>Penalty</th></tr>${sc.categories.map((c) => `<tr><td>${esc(c.label)}</td><td>${i.weights[c.category]}</td><td>${i.checks[c.category].ran}</td><td>${i.checks[c.category].failed}</td><td>${c.penalty}</td></tr>`).join("")}</table>
${i.defects.length ? `<table><tr><th>Defect (fingerprint)</th><th>Category</th><th>Severity</th><th>Classification</th><th>Penalty</th></tr>${i.defects.map((d) => `<tr><td><code>${esc(d.fingerprint.slice(0, 12))}</code></td><td>${esc(d.category)}</td><td>${esc(d.severity)}</td><td>${esc(d.classification)}</td><td>${d.penalty}</td></tr>`).join("")}</table>` : "<p>No product defects: no penalties.</p>"}
<p><small>Runner/environment failures: ${i.envFailures} (they lower confidence, not the score).</small></p></details>`;
}

export function renderHtml(r: ReportInput, runDir = "."): string {
  const sc = r.score;
  const cats = sc.categories.map((c) => `<tr><td>${esc(c.label)}</td><td>${(c.weight * 100).toFixed(0)}%</td><td>${c.assessed ? `<b>${c.score}</b>/100` : '<span class="na">Not assessed</span>'}</td><td>${c.checks}</td><td>${c.failed}</td></tr>`).join("");
  const overall = sc.overall === null ? "Not assessed" : `${sc.overall}${sc.provisional ? " (provisional)" : ""}`;
  const rangeTxt = sc.range ? `Range if unassessed categories scored 0–100: <b>${sc.range[0]}–${sc.range[1]}</b>.` : "";
  const groups = ["Confirmed", "Potential", "Needs Review"].map((cl) => {
    const fs_ = r.findings.filter((f) => f.classification === cl).sort((a, b) => sevOrder.indexOf(a.severity) - sevOrder.indexOf(b.severity));
    if (!fs_.length) return "";
    return `<h3>${cl} (${fs_.length})</h3>` + fs_.map((f) => {
      const sims = r.history[f.fingerprint] ?? [];
      const ev = f.evidence_refs.map((e) => /\.webm$/i.test(e) ? `<video class="shot" controls preload="none" src="${esc(e)}"></video>` : /\.(png|jpe?g)$/i.test(e) ? `<a href="${esc(e)}"><img class="shot" src="${esc(e)}" alt="screenshot evidence"/></a>` : `<a href="${esc(e)}">${esc(e)}</a>`).join(" ");
      return `<div class="finding sev-${f.severity}"><div class="fh"><span class="badge ${f.severity}">${f.severity}</span> <span class="badge k">${esc(f.kind.replace("_", " "))}</span> <span class="badge k">${esc(f.category)}</span> <b>${esc(f.summary)}</b></div>
<p class="note">${esc(r.summary.notes[f.fingerprint] ?? "")}</p>
<table class="kv"><tr><th>Test</th><td>${esc(f.test_name)} <small>(${esc(f.tool)} ${esc(f.tool_version)})</small></td></tr>
<tr><th>Expected</th><td>${esc(f.expected)}</td></tr><tr><th>Actual</th><td><code>${esc(f.actual)}</code></td></tr>
<tr><th>Location</th><td>${esc(JSON.stringify(f.location))}</td></tr>
<tr><th>Reproduce</th><td><ol>${f.reproduction_steps.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}</ol></td></tr>
<tr><th>Evidence</th><td>${ev}<br/><small>raw output: <a href="${esc(f.raw_output_ref)}">${esc(f.raw_output_ref)}</a></small></td></tr>
<tr><th>Confidence</th><td>${(f.confidence * 100).toFixed(0)}% &middot; fingerprint <code>${esc(f.fingerprint)}</code></td></tr>
${sims.length ? `<tr><th>History</th><td>${sims.map((s) => `<div>${s.match === "exact-fingerprint" ? "Same fingerprint seen before" : "Possibly related (semantic " + s.score + ")"}: ${esc(s.summary)} &mdash; status <b>${esc(s.status)}</b>${s.fix_commit ? ` (fix verified at ${esc(s.fix_commit.slice(0, 12))})` : ""}<br/><small>${esc(s.note)}</small></div>`).join("")}</td></tr>` : ""}
</table></div>`;
    }).join("");
  }).join("");
  const cmp = r.comparison;
  const cmpHtml = cmp.previousRun
    ? `<p>Compared with previous run <code>${esc(cmp.previousRun)}</code>: <b>${cmp.newFps.length}</b> new, <b>${cmp.persistentFps.length}</b> persistent, <b>${cmp.resolved.length}</b> resolved (retest passed), <b>${cmp.regressed.length}</b> regressed.</p>` +
      (cmp.resolved.length ? `<ul>${cmp.resolved.map((d) => `<li class="ok">Resolved: ${esc(d.summary)} — retest passed in run <code>${esc(d.resolved_by_run)}</code> at ${esc((d.fix_commit ?? "").slice(0, 12))}</li>`).join("")}</ul>` : "")
    : "<p>No previous run for this project.</p>";
  const notRetested = r.defects.filter((d) => d.status === "open" && !r.findings.some((f) => f.fingerprint === d.fingerprint));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>QA report ${esc(r.run_id)}</title><style>
body{font:14px/1.5 system-ui,sans-serif;max-width:1000px;margin:24px auto;padding:0 16px;color:#1b1f24}h1{margin-bottom:0}h2{border-bottom:1px solid #d0d7de;padding-bottom:4px;margin-top:32px}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #d0d7de;padding:4px 8px;text-align:left;vertical-align:top}.kv th{width:110px;background:#f6f8fa}
.score{font-size:42px;font-weight:700}.na{color:#8c959f}.badge{padding:1px 7px;border-radius:10px;font-size:12px;background:#eaeef2}
.badge.critical{background:#cf222e;color:#fff}.badge.high{background:#fa4549;color:#fff}.badge.medium{background:#bf8700;color:#fff}.badge.low{background:#0969da;color:#fff}
.finding{border:1px solid #d0d7de;border-left:5px solid #8c959f;border-radius:6px;padding:8px 12px;margin:10px 0}.finding.sev-critical,.finding.sev-high{border-left-color:#cf222e}.finding.sev-medium{border-left-color:#bf8700}
.shot{max-width:260px;border:1px solid #d0d7de;margin:4px}.warn{background:#fff8c5;border:1px solid #d4a72c;padding:8px 12px;border-radius:6px}.ok{color:#1a7f37}.bad{color:#cf222e}.warnc{color:#9a6700}code{font-size:12px;word-break:break-all}.note{color:#424a53}
</style></head><body>
<h1>QA Report</h1><div>Run <code>${esc(r.run_id)}</code> &middot; project <b>${esc(r.project)}</b> &middot; ${esc(r.finished)}</div>
<table class="kv"><tr><th>Target</th><td>${esc(r.target)}</td></tr><tr><th>Revision</th><td><code>${esc(r.commit)}</code></td></tr><tr><th>Environment</th><td>${esc(r.environment)}</td></tr><tr><th>Scope</th><td>${esc(r.scopeText)}</td></tr><tr><th>Planner</th><td>${esc(r.plan.planner)} &middot; ${esc(r.plan.notes.join(" "))}</td></tr><tr><th>Summary by</th><td>${r.summary.llm ? "LLM (validated against evidence refs)" : "deterministic template (no LLM)"}</td></tr></table>
${r.isolation !== "docker" ? '<p class="warn"><b>Not isolated:</b> checks ran as local processes, not in disposable containers. Do not use this mode on untrusted code.</p>' : ""}
${r.pr ? prSection(r.pr) : ""}
${r.catalogRun ? catalogSection(r.catalogRun) : ""}
<h2>${r.catalogRun ? "Findings index (legacy, not used for the QA score)" : "Quality score"}</h2><div class="score">${esc(overall)}</div><p>${rangeTxt} Confidence: <b>${sc.confidence.level}</b> (${esc(sc.confidence.reasons.join("; "))}). Coverage: ${sc.coverage.assessed}/${sc.coverage.total} categories, ${sc.coverage.checksExecuted} checks executed${sc.coverage.checksSkipped ? `, ${sc.coverage.checksSkipped} skipped` : ""}.</p>
<table><tr><th>Category</th><th>Weight</th><th>Score</th><th>Checks run</th><th>Failed</th></tr>${cats}</table>
${scoreInputs(sc)}
<p><small>Formula ${esc(sc.version)}: 0.35×Functionality + 0.30×Bugs/Reliability + 0.25×Security + 0.10×UI/UX, renormalised over assessed categories. Penalties per product-defect finding: critical 40, high 20, medium 10, low 4, scaled ×1 Confirmed / ×0.5 Potential / ×0.25 Needs Review. Missing tests are not passes. ${esc(sc.disclaimer)}</small></p>
${sc.criticalSecurity.length ? `<p class="warn"><b>High/critical security findings (shown regardless of score):</b><ul>${sc.criticalSecurity.map((f) => `<li>${esc(f.summary)}</li>`).join("")}</ul></p>` : ""}
<h2>Summary</h2><p>${esc(r.summary.executive_summary)}</p>${r.summary.dropped.length ? `<p class="warn">Validation discarded model output: ${esc(r.summary.dropped.join("; "))}</p>` : ""}
${r.testCases.length ? `<h2>Test cases (${r.testCases.length})</h2><p>${["Passed", "Failed", "Inconclusive", "Not run"].map((k) => `${k}: <b>${r.testCases.filter((t) => t.result === k).length}</b>`).join(" &middot; ")}</p><table><tr><th>ID</th><th>Priority</th><th>Mode</th><th>Title / expected</th><th>Result</th><th>Why</th></tr>${r.testCases.map((t) => `<tr><td>${esc(t.id)}</td><td>${esc(t.priority)}</td><td>${esc(t.mode)}</td><td><b>${esc(t.title)}</b><br/><small>${esc(t.expected)}</small></td><td><b class="${t.result === "Passed" ? "ok" : t.result === "Failed" ? "bad" : "na"}">${esc(t.result)}</b></td><td><small>${esc(t.why)}${t.findings ? ` &middot; ${t.findings} finding(s)` : ""}</small></td></tr>`).join("")}</table><p><small>"Not run" is never counted as a pass. Credentialed cases run only in the credentialed run.</small></p>` : ""}
${r.observations.length ? `<h2>Observations (what was seen on the pages)</h2><table><tr><th>Test case</th><th>Flow</th><th>Observation</th></tr>${r.observations.map((o) => `<tr><td>${esc(o.tc)}</td><td>${esc(o.unit)}</td><td>${esc(o.text)}</td></tr>`).join("")}</table>` : ""}
${r.captures.length ? `<h2>Network and Console evidence (screenshots)</h2><p><small>Taken automatically when a flow saw a failed call, HTTP error or console error: the Network view first, then the Console view with the error text.</small></p>${r.captures.map((c) => `<figure style="margin:10px 0"><figcaption><b>${esc(c.tab.toUpperCase())}</b> &middot; ${esc(c.tc || "")} ${esc(c.title)}</figcaption><img class="shot" style="max-width:100%" src="${esc(c.file)}" alt="${esc(c.tab)} view"/></figure>`).join("")}` : ""}
${Object.keys(r.network).length ? `<h2>Network calls recorded</h2><p><small>Failed and error calls are listed first (HTTP status 0 = request failed). Query strings are not recorded.</small></p>${Object.entries(r.network).map(([name, rows]) => { const bad = rows.filter((x) => x.status === 0 || x.status >= 400).length; return `<details ${bad ? "open" : ""}><summary><b>${esc(name)}</b> &middot; ${rows.length} call(s) &middot; <span class="${bad ? "bad" : "ok"}">${bad} failed/error</span></summary><table><tr><th>Status</th><th>Method</th><th>URL</th><th>ms</th></tr>${rows.map((x) => `<tr><td class="${x.status === 0 || x.status >= 400 ? "bad" : "ok"}"><b>${x.status === 0 ? "FAILED" : x.status === -1 ? "BLOCKED (out of scope)" : x.status === -2 ? "ABORTED (test moved on)" : x.status}</b></td><td>${esc(x.method)}</td><td><code>${esc(x.url)}</code></td><td>${x.ms}${(x as { n?: number }).n && (x as { n?: number }).n! > 1 ? ` &times;${(x as { n?: number }).n}` : ""}</td></tr>`).join("")}</table></details>`; }).join("")}` : ""}
<h2>Findings (${r.findings.length})</h2>${groups || "<p>No findings.</p>"}
${r.visual?.cells.length ? visualSection(r.visual, runDir) : ""}
<h2>Run comparison</h2>${cmpHtml}${notRetested.length ? `<p>Open defects <b>not re-tested</b> in this run (remain open): ${notRetested.map((d) => esc(d.summary)).join("; ")}</p>` : ""}
${defectSection(r.defects, r.run_id)}
${r.flakes ? flakeSection(r.flakes, r.runCount ?? 1) : ""}
${r.timeline?.length ? timelineHtml(r.timeline) : ""}
<h2>Session recordings</h2>${r.videos.length ? r.videos.map((v) => `<p><b>${esc(v)}</b><br/><video controls preload="metadata" style="max-width:100%;border:1px solid #d0d7de" src="${esc(v)}"></video></p>`).join("") : "<p>No recordings in this run.</p>"}<p><small>Recordings show exactly what the automated browser did. Password fields appear as dots; other typed values (e.g. email) are visible.</small></p>
<h2>Plan</h2><table><tr><th>#</th><th>Tool</th><th>Why</th></tr>${r.plan.steps.map((s) => `<tr><td>${esc(s.id)}</td><td>${esc(s.tool)} <small>${esc(JSON.stringify(s.args))}</small></td><td>${esc(s.rationale)}</td></tr>`).join("")}</table>
<p>Detected stack: ${esc(r.plan.stack.languages.join(", ") || "none")} / ${esc(r.plan.stack.frameworks.join(", ") || "no framework")} (confidence ${r.plan.stack.confidence}).${r.plan.unsupported.length ? ` Not tested: ${esc(r.plan.unsupported.join("; "))}.` : ""}</p>
<h2>Checks executed (${r.executed.length})</h2><table><tr><th>Check</th><th>Category</th><th>Tool</th><th>Status</th></tr>${r.executed.map((c) => `<tr><td>${esc(c.test_name)}</td><td>${esc(c.category)}</td><td>${esc(c.tool)}</td><td>${esc(c.status)}</td></tr>`).join("")}</table>
<h2>Limitations</h2><ul>${[...new Set(r.limitations)].map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
</body></html>`;
}

export async function writeReport(runDir: string, input0: Omit<ReportInput, "videos" | "network" | "captures" | "observations">): Promise<{ html: string; pdf?: string }> {
  const vdir = path.join(runDir, "evidence", "playwright");
  const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(path.join(vdir, f), "utf8")); } catch { return undefined; } };
  const caps = readJson("captures.json") ?? { captures: [], observations: [] };
  const visual = (() => { try { return JSON.parse(fs.readFileSync(path.join(runDir, "evidence", "visual", "raw.json"), "utf8")) as ReportInput["visual"]; } catch { return undefined; } })();
  const input: ReportInput = { ...input0, visual, network: readJson("network-log.json") ?? {}, captures: caps.captures, observations: caps.observations, videos: fs.existsSync(vdir) ? fs.readdirSync(vdir).filter((f) => f.endsWith(".webm")).map((f) => `evidence/playwright/${f}`) : [] };
  const htmlPath = path.join(runDir, "report.html");
  const emb = embedAssets(renderHtml(input, runDir), runDir); // single self-contained file
  const note = emb.skipped.length ? `<p class="warn">Not embedded (too large, see folder): ${emb.skipped.join(", ")}</p>` : "";
  fs.writeFileSync(htmlPath, emb.html.replace("</body>", note + "</body>"));
  let pdf: string | undefined;
  try {
    const b = await chromium.launch();
    const p = await b.newPage();
    await p.goto("file:///" + htmlPath.replace(/\\/g, "/"));
    pdf = path.join(runDir, "report.pdf");
    await p.pdf({ path: pdf, format: "A4", printBackground: true });
    await b.close();
  } catch { pdf = undefined; }
  return { html: htmlPath, pdf };
}
