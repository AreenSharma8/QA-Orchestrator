import fs from "node:fs";
import path from "node:path";
import { renderBugDocs, type BugDoc } from "./bug-doc.ts";
import type { CoverageRow } from "./coverage-table.ts";
import type { PdfSecurity, PdfUiPage } from "./report-html.ts";
import { endpointsOf, type PrResult } from "@qa/runner/pull-request.ts";

/**
 * The run report as one chapter per testing module, in the fixed module order (core/modules.ts): each chapter opens
 * with the module's KPIs and charts drawn from the run's own measurements, then its defects in the bug-document format,
 * then "How to improve" points, only where the run has a concrete fix (the scanner's remedy, the axe rule's guide,
 * Lighthouse's opportunities, the UI review's suggestions). A module with no such data gets no suggestions.
 * Charts are static SVG for print: values are written on the bars (no hover); status colours always come with a label.
 */
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const readJson = <T,>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const fmtMs = (ms?: number) => (ms === undefined || !Number.isFinite(ms) ? "-" : ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${Math.round(ms)} ms`);
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "-");

// Colours (dataviz reference palette): one series hue for plain magnitudes; status colours only for a verdict, never alone.
const SERIES = "#257de0", TRACK = "#eef1f5", INK = "#172b4d", MUTED = "#5e6c84";
const STATUS = { good: "#0aac23", warning: "#fbb315", serious: "#f18a59", critical: "#dc3c3d", none: "#94a3b8" } as const;
type Status = keyof typeof STATUS;
const STATUS_WORD: Record<Status, string> = { good: "Good", warning: "Needs work", serious: "Poor", critical: "Fail", none: "" };

interface Bar { label: string; value: number; text?: string; status?: Status }
/** Horizontal bars, one row each, value written after the bar; optional threshold lines (e.g. LCP 2.5 s / 4 s). */
export function hbars(rows: Bar[], o: { max?: number; unit?: string; marks?: { at: number; label: string }[]; title: string; /** false: the row labels already name the level (risk, impact), so no status word */ words?: boolean }): string {
  if (!rows.length) return "";
  const W = 640, labelW = 200, valueW = 120, barW = W - labelW - valueW, rowH = 22, top = o.marks?.length ? 18 : 4, H = top + rows.length * rowH + 4;
  const max = o.max ?? Math.max(1, ...rows.map((r) => r.value), ...(o.marks ?? []).map((m) => m.at));
  const x = (v: number) => labelW + Math.max(0, Math.min(1, v / max)) * barW;
  const marks = (o.marks ?? []).map((m) => `<line x1="${x(m.at)}" x2="${x(m.at)}" y1="${top - 4}" y2="${H - 2}" stroke="${MUTED}" stroke-dasharray="3 3" stroke-width="1"/><text x="${x(m.at)}" y="${top - 7}" font-size="9.5" fill="${MUTED}" text-anchor="middle">${esc(m.label)}</text>`).join("");
  const bars = rows.map((r, i) => {
    const y = top + i * rowH, w = Math.max(r.value > 0 ? 3 : 0, x(r.value) - labelW), fill = r.status ? STATUS[r.status] : SERIES;
    const word = o.words !== false && r.status && r.status !== "none" ? ` · ${STATUS_WORD[r.status]}` : "";
    return `<text x="${labelW - 8}" y="${y + 14}" font-size="10.5" fill="${INK}" text-anchor="end">${esc(r.label.length > 34 ? `${r.label.slice(0, 33)}…` : r.label)}</text>
      <rect x="${labelW}" y="${y + 5}" width="${barW}" height="11" rx="4" fill="${TRACK}"/>${w ? `<rect x="${labelW}" y="${y + 5}" width="${w}" height="11" rx="4" fill="${fill}"/>` : ""}
      <text x="${labelW + barW + 8}" y="${y + 14}" font-size="10.5" fill="${INK}">${esc(r.text ?? `${r.value}${o.unit ?? ""}`)}${esc(word)}</text>`;
  }).join("");
  return `<figure class="chart"><figcaption>${esc(o.title)}</figcaption><svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(o.title)}">${marks}${bars}</svg></figure>`;
}
/** One measure over time (load test: p95 per second, or requests per second); one axis only. */
export function lineChart(points: { t: number; v: number }[], o: { title: string; unit: string }): string {
  if (points.length < 2) return "";
  const W = 640, H = 150, L = 48, R = 12, T = 10, B = 24, maxV = Math.max(1, ...points.map((p) => p.v)), maxT = Math.max(...points.map((p) => p.t)), minT = Math.min(...points.map((p) => p.t));
  const x = (t: number) => L + ((t - minT) / Math.max(1, maxT - minT)) * (W - L - R), y = (v: number) => T + (1 - v / maxV) * (H - T - B);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  return `<figure class="chart"><figcaption>${esc(o.title)}</figcaption><svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(o.title)}">
    <line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="#cbd5e1"/><line x1="${L}" x2="${W - R}" y1="${T}" y2="${T}" stroke="${TRACK}"/>
    <text x="${L - 6}" y="${T + 4}" font-size="9.5" fill="${MUTED}" text-anchor="end">${Math.round(maxV)}${esc(o.unit)}</text><text x="${L - 6}" y="${H - B + 3}" font-size="9.5" fill="${MUTED}" text-anchor="end">0</text>
    <text x="${L}" y="${H - 6}" font-size="9.5" fill="${MUTED}">${minT} s</text><text x="${W - R}" y="${H - 6}" font-size="9.5" fill="${MUTED}" text-anchor="end">${maxT} s</text>
    <path d="${d}" fill="none" stroke="${SERIES}" stroke-width="2" stroke-linejoin="round"/></svg></figure>`;
}
const kpis = (items: [string, string | number, string?][]) => `<div class="mkpis">${items.map(([label, v, sub]) => `<div class="mkpi"><b>${esc(v)}</b><span>${esc(label)}</span>${sub ? `<i>${esc(sub)}</i>` : ""}</div>`).join("")}</div>`;
const table = (head: string[], rows: (string | number)[][]) => rows.length ? `<table class="mtab"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : "";
const note = (t: string) => `<p class="mnote">${esc(t)}</p>`;

interface Ctx { dir: string; row: CoverageRow; docs: BugDoc[]; security?: PdfSecurity; ui: PdfUiPage[] }
/** "Lighthouse on 10 of 111 pages this run (…)": which pages a rotating check covered (core/page-rotation.ts). */
const rotationLine = (dir: string, kind: string, what: string) => {
  const r = readJson<{ rotations?: { kind: string; pick: string[]; total: number; changed: number; earlier: number; never: number }[] }>(path.join(dir, "rotation.json"), {}).rotations?.find((x) => x.kind === kind);
  return r ? note(`${what} on ${r.pick.length} of ${r.total} page(s) this run: ${r.changed} changed or new, then the ones checked longest ago.${r.earlier ? ` ${r.earlier} unchanged page(s) keep the result of an earlier run.` : ""}${r.never ? ` ${r.never} page(s) not checked yet are next in line.` : ""}`) : "";
};
const dataUrl = (dir: string, rel?: string) => { try { return rel ? `data:image/png;base64,${fs.readFileSync(path.join(dir, rel)).toString("base64")}` : undefined; } catch { return undefined; } };
interface Part { body: string; improve: string[] }

const scoreStatus = (s: number): Status => (s >= 90 ? "good" : s >= 50 ? "warning" : "critical");
const lcpStatus = (ms: number): Status => (ms <= 2500 ? "good" : ms <= 4000 ? "warning" : "critical");
const AXE_RULE = /Accessibility:\s*([a-z0-9-]+)/i;

const MODULE_PARTS: Record<string, (c: Ctx) => Part> = {
  functional: ({ dir }) => {
    const led = readJson<{ ledger?: { pages: Record<string, number>; elements: Record<string, number>; tests: Record<string, number> } }>(path.join(dir, "explore", "report.json"), {}).ledger;
    const links = readJson<{ ran?: boolean; checked?: number; results?: { result: string }[] } | null>(path.join(dir, "links.json"), null);
    const broken = links?.results?.filter((r) => r.result === "broken").length ?? 0;
    const body = (led ? kpis([["pages found", led.pages.discovered], ["pages inspected", led.pages.inspected, led.pages.reused ? `${led.pages.reused} unchanged, reused` : undefined], ["controls acted on", led.elements.actedOn, `of ${led.elements.interactive} interactive`], ["distinct problems", led.tests.problems ?? 0]])
      + hbars([{ label: "Passed", value: led.tests.passed, status: "good" }, { label: "Failed", value: led.tests.failed, status: led.tests.failed ? "critical" : "none" }, { label: "Reused or skipped", value: led.tests.skipped, status: "none" }], { title: `Page checks on the inspected pages: ${led.tests.problems ?? 0} distinct problem(s), counted once on every page where they appear`, max: Math.max(1, led.tests.passed + led.tests.failed + led.tests.skipped) }) : "")
      + (links?.ran ? note(`Off-site links: ${links.checked} checked, ${broken} broken.`) : "");
    return { body, improve: [] };
  },
  performance: ({ dir }) => {
    const lh = readJson<{ path: string; scores?: Record<string, number>; metrics?: { lcpMs?: number; tbtMs?: number; cls?: number }; failed?: { title: string; value?: string }[]; error?: string }[]>(path.join(dir, "explore", "lighthouse.json"), []).filter((p) => !p.error && p.scores);
    const lat = readJson<{ path: string; ttfbMs?: number; lcpMs?: number; readyMs?: number }[]>(path.join(dir, "latency.json"), []);
    const inp = readJson<{ measured?: boolean; pages?: { path: string; inpMs: number; rating: string }[] }>(path.join(dir, "interaction.json"), {});
    const perfScores = lh.map((p) => Math.round((p.scores!.performance ?? 0) * 100));
    const worstByPath = new Map<string, (typeof lat)[number]>();
    for (const p of lat) if ((p.readyMs ?? 0) > (worstByPath.get(p.path)?.readyMs ?? -1)) worstByPath.set(p.path, p); // a page timed twice: its slowest load
    const slowest = [...worstByPath.values()].sort((a, b) => (b.readyMs ?? 0) - (a.readyMs ?? 0)).slice(0, 10);
    const lcps = lat.map((p) => p.lcpMs ?? 0).filter(Boolean).sort((a, b) => a - b);
    const body = kpis([["Lighthouse score (average)", perfScores.length ? Math.round(perfScores.reduce((a, b) => a + b, 0) / perfScores.length) : "-", `${perfScores.length} page(s) audited`],
      ["pages timed", lat.length], ["median LCP", fmtMs(lcps[Math.floor(lcps.length / 2)])], ["worst INP", inp.pages?.length ? fmtMs(Math.max(...inp.pages.map((p) => p.inpMs))) : "-", inp.measured ? "from the run's own clicks" : "not measured"]])
      + rotationLine(dir, "lighthouse", "Lighthouse")
      + hbars(lh.map((p, i) => ({ label: p.path, value: perfScores[i], status: scoreStatus(perfScores[i]) })), { title: "Lighthouse performance score per page (90+ good, 50–89 needs work, under 50 poor)", max: 100 })
      + hbars(lh.filter((p) => p.metrics?.lcpMs).map((p) => ({ label: p.path, value: p.metrics!.lcpMs!, text: fmtMs(p.metrics!.lcpMs), status: lcpStatus(p.metrics!.lcpMs!) })), { title: "Largest Contentful Paint per page (Lighthouse, desktop)", marks: [{ at: 2500, label: "2.5 s good" }, { at: 4000, label: "4 s poor" }] })
      + hbars(slowest.map((p) => ({ label: p.path, value: p.readyMs ?? 0, text: `${fmtMs(p.readyMs)} (first byte ${fmtMs(p.ttfbMs)})` })), { title: "Slowest pages to be ready (the run's own timing: load done and the site's requests quiet)" })
      + (inp.pages?.length ? table(["Page", "INP", "Rating"], inp.pages.map((p) => [p.path, fmtMs(p.inpMs), p.rating.replace("_", " ")])) : "");
    const improve = [...new Set(lh.flatMap((p) => (p.failed ?? []).map((f) => f.title)))].slice(0, 12).map((t) => `Lighthouse flags "${t}" on ${lh.filter((p) => p.failed?.some((f) => f.title === t)).map((p) => p.path).slice(0, 4).join(", ")}`);
    return { body, improve };
  },
  load: ({ dir }) => {
    const r = readJson<{ ran: boolean; note: string; mode?: string; requests?: number; errors?: number; errorRatePct?: number; rps?: number; p50Ms?: number; p95Ms?: number; p99Ms?: number; stoppedBy?: string; seconds?: { t: number; users: number; requests: number; errors: number; p95Ms?: number }[] } | null>(path.join(dir, "load.json"), null);
    if (!r) return { body: note("No load test result in this run."), improve: [] };
    if (!r.ran) return { body: note(r.note), improve: [] };
    const body = kpis([["requests sent", r.requests ?? 0, r.mode], ["requests per second", r.rps ?? 0], ["p95 response", fmtMs(r.p95Ms), `p50 ${fmtMs(r.p50Ms)}, p99 ${fmtMs(r.p99Ms)}`], ["error rate", `${r.errorRatePct ?? 0}%`, r.stoppedBy ? `stopped by ${r.stoppedBy.replace("_", " ")}` : undefined]])
      + lineChart((r.seconds ?? []).filter((s) => s.p95Ms !== undefined).map((s) => ({ t: s.t, v: s.p95Ms! })), { title: "p95 response time during the test", unit: " ms" })
      + lineChart((r.seconds ?? []).map((s) => ({ t: s.t, v: s.requests })), { title: "Requests per second during the test", unit: "" }) + note(r.note);
    return { body, improve: [] };
  },
  api: ({ dir }) => {
    // The site's own API only: its host and the backend hosts the run recognised; third-party calls (analytics, fonts,
    // package registries) are not the site's backend.
    const sum = readJson<{ pages?: string[]; backendHosts?: string[] }>(path.join(dir, "summary.json"), {});
    const own = new Set([...(sum.pages ?? []).slice(0, 1).map((u) => { try { return new URL(u).hostname; } catch { return ""; } }), ...(sum.backendHosts ?? [])].filter(Boolean));
    const ownHost = (u: string) => { try { return !own.size || own.has(new URL(u).hostname); } catch { return false; } };
    const net = readJson<{ type: string; method: string; url: string; status: number; ms: number }[]>(path.join(dir, "network.json"), []).filter((n) => (n.type === "xhr" || n.type === "fetch") && ownHost(n.url));
    const eps = endpointsOf(net), failed = net.filter((n) => n.status >= 400 || n.status === 0).length;
    const ms = net.map((n) => n.ms ?? 0).sort((a, b) => a - b), p95 = ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)];
    const contract = readJson<{ ran?: boolean; note?: string; given?: boolean } | null>(path.join(dir, "contract.json"), null);
    const pr = readJson<PrResult | null>(path.join(dir, "pr.json"), null);
    let body = kpis([["API calls to the site", net.length], ["endpoints", eps.length], ["failed calls", failed, pct(failed, net.length)], ["p95 response", fmtMs(p95)]])
      + hbars([...eps].sort((a, b) => b.p95Ms - a.p95Ms).slice(0, 10).map((e) => ({ label: `${e.method} ${e.path}`, value: e.p95Ms, text: `${fmtMs(e.p95Ms)} · ${e.calls} call(s)${e.failed ? `, ${e.failed} failed` : ""}`, status: e.failed ? "critical" as const : undefined })), { title: "Slowest API endpoints (p95 per endpoint, this run)" })
      + (contract && !contract.given ? note(`API contract: ${contract.note ?? (contract.ran ? "checked" : "not checked")}`) : "");
    const shp = readJson<{ ran?: boolean; note?: string; results?: { operation: string; calls: number; assertions: { id: string; status: string; actual: string }[] }[] } | null>(path.join(dir, "api-shapes.json"), null);
    if (shp?.ran) {
      const bad = (shp.results ?? []).filter((r) => r.assertions.some((a) => a.status === "FAILED"));
      body += `<h3 class="msub">Answers checked without a description</h3>` + note(`${shp.note}.`)
        + table(["Endpoint", "Calls", "Problem"], bad.slice(0, 25).map((r) => [r.operation, r.calls, r.assertions.filter((a) => a.status === "FAILED").map((a) => `${a.id.replace(/_/g, " ")}: ${a.actual}`).join("; ")]));
    }
    const repo = readJson<{ ran?: boolean; url?: string; branch?: string; note?: string; routes?: { method: string; path: string; params: boolean }[]; tried?: { method: string; path: string; status: number; ms: number }[] } | null>(path.join(dir, "repo.json"), null);
    if (repo) body += `<h3 class="msub">API routes from the code</h3>` + note(repo.ran ? `${repo.url} (${repo.branch}): ${repo.routes?.length ?? 0} route(s) defined; ${repo.tried?.length ?? 0} requested with a plain GET (parameter-free GET routes only; the others are listed, not called).` : `${repo.url}: not checked: ${repo.note}`)
      + table(["Route", "Answer", "Time"], (repo.tried ?? []).map((t) => [`${t.method} ${t.path}`, t.status || "no answer", fmtMs(t.ms)]))
      + table(["Route not called", "Why"], (repo.routes ?? []).filter((r) => r.method !== "GET" || r.params).slice(0, 30).map((r) => [`${r.method} ${r.path}`, r.method !== "GET" ? "changes data: not called" : "needs a parameter"]));
    if (pr) body += `<h3 class="msub">Pull request</h3>` + (pr.ran ? kpis([["changed files", pr.changedFiles ?? 0], ["pages affected", pr.impact?.full ? "all" : pr.impact?.routes.length ?? 0], ["endpoints affected", pr.impact?.full ? "all" : pr.impact?.api.length ?? 0], ["affected endpoints failing", (pr.endpoints ?? []).filter((e) => e.failed).length]])
      + note(`${pr.title ?? pr.url} (${pr.state ?? "-"}${pr.author ? `, by ${pr.author}` : ""}${pr.base ? `, ${pr.head} → ${pr.base}` : ""}). ${pr.note}.`)
      + table(["Endpoint", "Calls", "Failed", "Worst status", "p95"], (pr.endpoints ?? []).map((e) => [`${e.method} ${e.path}`, e.calls, e.failed, e.worstStatus, fmtMs(e.p95Ms)]))
      + table(["Changed file", "Effect", "Why"], (pr.impact?.files ?? []).slice(0, 25).map((f) => [f.file, f.effect, f.why])) : note(`${pr.url}: ${pr.note}`));
    return { body, improve: [] };
  },
  security: ({ security }) => {
    if (!security) return { body: note("No security result in this run."), improve: [] };
    const by = (r: string) => security.findings.filter((f) => f.risk === r).length;
    const body = kpis([["findings", security.findings.length], ["high", by("High")], ["medium", by("Medium")], ["low", by("Low")]])
      + hbars([{ label: "High", value: by("High"), status: by("High") ? "critical" : "none" }, { label: "Medium", value: by("Medium"), status: by("Medium") ? "serious" : "none" }, { label: "Low", value: by("Low"), status: by("Low") ? "warning" : "none" }, { label: "Informational", value: by("Info"), status: "none" }], { title: "Security findings by risk", words: false })
      + note(security.zapNote) + (security.checked.find((c) => c.startsWith("Code: ")) ? note(security.checked.find((c) => c.startsWith("Code: "))!) : "") + table(["Risk", "Finding", "Where"], security.findings.filter((f) => f.risk !== "Info").map((f) => [f.risk, f.title, f.where.slice(0, 3).join(", ")]));
    const improve = security.findings.filter((f) => f.risk !== "Info" && f.solution).map((f) => `${f.title}: ${f.solution}`);
    return { body, improve: [...new Set(improve)].slice(0, 15) };
  },
  visual: ({ dir, ui }) => {
    const issues = ui.reduce((n, p) => n + p.checks.filter((c) => c.status === "issue").length, 0);
    let body = kpis([["pages reviewed", ui.length, "desktop and phone"], ["points to improve", issues], ["suggestions", ui.reduce((n, p) => n + p.suggestions.length, 0)]])
      + hbars(ui.map((p) => ({ label: p.label, value: p.checks.filter((c) => c.status === "issue").length, status: p.checks.some((c) => c.status === "issue") ? "warning" as const : "good" as const })), { title: "Points to improve per reviewed page" })
      + ui.map((p) => `<div class="mui"><b>${esc(p.label)}</b><div class="mshots">${p.desktop ? `<img src="${p.desktop}" alt="Desktop">` : ""}${p.mobile ? `<img class="m" src="${p.mobile}" alt="Phone">` : ""}</div>${table(["Check", "Result", "Detail"], p.checks.filter((c) => c.status === "issue").map((c) => [c.name, "Improve", c.detail]))}</div>`).join("");
    const vb = readJson<{ maxRatio?: number; results?: { cell: string; route: string; status: string; ratio?: number; current: string; diff?: string }[] } | null>(path.join(dir, "visual-baseline.json"), null);
    if (vb?.results?.length) {
      const n = (s: string) => vb.results!.filter((r) => r.status === s).length, changed = vb.results.filter((r) => r.status === "changed" || r.status === "size-changed");
      body += `<h3 class="msub">Visual baselines</h3>` + kpis([["captures compared", vb.results.length], ["same as approved", n("same")], ["changed", changed.length], ["without a baseline", n("new")]])
        + note(n("new") === vb.results.length ? "No baseline is approved yet: approve this run's captures in the app (Live browser → Grid → Visual baselines) to compare the next runs against them." : `A capture counts as changed when more than ${((vb.maxRatio ?? 0.002) * 100).toFixed(1)} % of its pixels differ from the approved one.`)
        + changed.slice(0, 6).map((r) => `<div class="mui"><b>${esc(r.route)} · ${esc(r.cell)}</b> <span class="mnote">${r.ratio !== undefined ? `${(r.ratio * 100).toFixed(2)} % of pixels differ` : "size changed"}</span><div class="mshots" style="grid-template-columns:1fr 1fr">${dataUrl(dir, r.current) ? `<img src="${dataUrl(dir, r.current)}" alt="This run">` : ""}${dataUrl(dir, r.diff) ? `<img src="${dataUrl(dir, r.diff)}" alt="Differences">` : ""}</div></div>`).join("");
    }
    const improve = ui.flatMap((p) => p.suggestions.map((s, i) => `${p.label}: ${s}${p.suggestionsBy[i] && p.suggestionsBy[i] !== "rules" ? " (AI suggestion, review)" : ""}`));
    return { body, improve: improve.slice(0, 20) };
  },
  accessibility: ({ dir, docs }) => {
    const led = readJson<{ ledger?: { accessibility?: { pagesChecked: number; violations: Record<string, number> } } }>(path.join(dir, "explore", "report.json"), {}).ledger?.accessibility;
    const v = led?.violations ?? {};
    const body = kpis([["pages checked", led?.pagesChecked ?? 0, "axe-core, WCAG 2.1 A and AA"], ["rules broken", docs.length], ["critical", v.critical ?? 0], ["serious", v.serious ?? 0]])
      + hbars([{ label: "Critical", value: v.critical ?? 0, status: v.critical ? "critical" : "none" }, { label: "Serious", value: v.serious ?? 0, status: v.serious ? "serious" : "none" }, { label: "Moderate", value: v.moderate ?? 0, status: v.moderate ? "warning" : "none" }, { label: "Minor", value: v.minor ?? 0, status: "none" }], { title: "Rule violations by impact", words: false });
    const improve = [...new Set(docs.map((d) => AXE_RULE.exec(d.summary)?.[1]).filter(Boolean) as string[])].map((rule) => `${rule}: how to fix it, with examples, in the axe rule guide https://dequeuniversity.com/rules/axe/4.10/${rule}`);
    return { body, improve };
  },
  reliability: ({ dir }) => {
    const rs = readJson<{ scenario: string; path: string; assertions: { expected: string; actual: string; passed: boolean; advisory?: boolean }[] }[]>(path.join(dir, "reliability.json"), []);
    const ok = rs.filter((r) => r.assertions.every((a) => a.passed || a.advisory)).length;
    const body = kpis([["fault scenarios", rs.length, "simulated in the browser"], ["page kept working", ok], ["page broken", rs.length - ok]])
      + table(["Scenario", "Page", "Result", "What happened"], rs.map((r) => [r.scenario.replace(/_/g, " "), r.path, r.assertions.every((a) => a.passed || a.advisory) ? "Passed" : "Failed", r.assertions.filter((a) => !a.passed).map((a) => `${a.expected}: ${a.actual}`).join("; ") || "as expected"]));
    const improve = rs.flatMap((r) => r.assertions.filter((a) => !a.passed).map((a) => `${r.scenario.replace(/_/g, " ")} on ${r.path}: ${a.expected}${a.advisory && !/recommendation/i.test(a.expected) ? " (recommendation)" : ""}`));
    return { body, improve: [...new Set(improve)] };
  },
  infrastructure: ({ dir }) => {
    const t = readJson<{ ran: boolean; note: string; findings: { severity: string; detail: string }[] } | null>(path.join(dir, "telemetry.json"), null);
    return { body: t ? note(t.note) + table(["Severity", "Finding"], t.findings.map((f) => [f.severity, f.detail])) : note("No telemetry result in this run."), improve: [] };
  },
  seo: ({ dir, docs }) => {
    const s = readJson<{ robots?: { status: number }; sitemap?: { urls: number; valid: boolean; broken: unknown[] }; pages?: unknown[] } | null>(path.join(dir, "seo.json"), null);
    const body = s ? kpis([["pages checked", s.pages?.length ?? 0], ["robots.txt", s.robots?.status === 200 ? "found" : `HTTP ${s.robots?.status ?? "-"}`], ["sitemap URLs", s.sitemap?.urls ?? 0, s.sitemap ? (s.sitemap.valid ? "valid" : "invalid") : "none"], ["rules failing", docs.length]]) : note("No SEO result in this run.");
    const improve = docs.map((d) => (d.expected && d.expected !== "Not Available" ? `${d.summary.replace(/^SEO:\s*/, "")}: ${d.expected}` : "")).filter(Boolean);
    return { body, improve };
  },
  crossBrowser: ({ dir }) => {
    const g = readJson<{ note?: string; pages?: string[]; pagesChecked?: string[]; pagesTotal?: number; cells?: { browser: string; viewport: string; status: string; issues?: number; version?: string }[] } | null>(path.join(dir, "grid.json"), null);
    if (!g?.cells?.length) return { body: note("The cross-browser grid did not run (turned off in Settings, or not part of this scan profile)."), improve: [] };
    const body = kpis([["browser x screen cells", g.cells.length], ["cells checked", g.cells.filter((c) => c.status === "done").length], ["pages finished in every browser", (g.pagesChecked ?? g.pages)?.length ?? 0, g.pagesTotal ? `of ${g.pagesTotal} visited` : undefined], ["issues", g.cells.reduce((n, c) => n + (c.issues ?? 0), 0)]])
      + hbars(g.cells.map((c) => ({ label: `${c.browser} · ${c.viewport}`, value: c.issues ?? 0, text: c.status === "done" ? `${c.issues ?? 0} issue(s)` : c.status, status: c.status !== "done" ? "none" as const : c.issues ? "warning" as const : "good" as const })), { title: "Issues per browser and screen size" })
      + rotationLine(dir, "grid", "The grid") + (g.note ? note(g.note) : "");
    return { body, improve: [] };
  },
  data: ({ dir }) => {
    const r = readJson<{ ran: boolean; note: string; tables?: number; findings: { check: string; severity: string; object: string; detail: string }[] } | null>(path.join(dir, "data.json"), null);
    return { body: r ? (r.ran ? kpis([["tables checked", r.tables ?? 0], ["findings", r.findings.length]]) : "") + note(r.note) + table(["Severity", "Check", "Object", "Detail"], r.findings.map((f) => [f.severity, f.check.replace(/_/g, " "), f.object, f.detail])) : note("No database result in this run."), improve: [] };
  },
};

const VERDICT: Record<string, string> = { PASSED: "Passed", FAILED: "Failed", WARNING: "Warning", PARTIAL: "Partial", NOT_TESTED: "Not tested", REQUIRES_ACCESS: "Requires access" };

/** Every selected module as a chapter, in order; then the user's additional inputs (their own API description). */
export function moduleChaptersHtml(o: { dir: string; modules: CoverageRow[]; docs: BugDoc[]; security?: PdfSecurity; ui: PdfUiPage[] }): string {
  let fig = 0, n = 0;
  const chapters = o.modules.filter((m) => m.selected).map((row) => {
    const docs = o.docs.filter((d) => d.moduleId === row.id);
    const part = (MODULE_PARTS[row.id] ?? (() => ({ body: "", improve: [] })))({ dir: o.dir, row, docs, security: o.security, ui: o.ui });
    const bugs = docs.length ? `<p class="mnote"><b>${[docs.filter((d) => d.counted).length ? `${docs.filter((d) => d.counted).length} confirmed defect(s)` : "", docs.some((d) => !d.counted) ? `${docs.filter((d) => !d.counted).length} finding(s) not counted as defects (to verify, or information)` : ""].filter(Boolean).join(" and ")} from this module follow, one per page.</b></p></section>${renderBugDocs(docs, fig)}<section class="mchap mcont">` : `<p class="mnote">No defects from this module in this run.</p>`;
    fig += docs.reduce((k, d) => k + d.figures.length, 0);
    const improve = part.improve.length ? `<h3 class="msub">How to improve</h3><ul class="mimp">${part.improve.map((t) => `<li>${esc(t).replace(/(https:\/\/\S+)/g, '<a href="$1">$1</a>')}</li>`).join("")}</ul>` : "";
    return `<section class="mchap"><div class="mno">Chapter ${++n}</div><h1>${esc(row.label)}</h1>
      <div class="mverdict v-${esc(row.verdict.toLowerCase())}">${esc(VERDICT[row.verdict] ?? row.verdict)}</div>
      ${kpis([["tests run in this run", row.runNow ?? "-", row.planned !== undefined ? `of ${row.planned} planned${row.reused ? `, ${row.reused} reused` : ""}` : undefined], ["confirmed defects", row.confirmed ?? "-"], ["to verify", row.toVerify ?? "-"]])}
      ${row.note ? note(row.note) : ""}${part.body}${bugs}${improve}</section>`;
  });
  const given = readJson<{ given?: boolean; ran?: boolean; note?: string; source?: string; results?: { method?: string; path?: string; assertions: { status: string }[] }[] } | null>(path.join(o.dir, "contract.json"), null);
  if (given?.given) {
    const failed = (given.results ?? []).filter((r) => r.assertions.some((a) => a.status === "FAILED"));
    chapters.push(`<section class="mchap"><div class="mno">Chapter ${++n}</div><h1>Additional inputs: your API description</h1>
      ${given.ran ? kpis([["operations checked", given.results?.length ?? 0], ["breaking the contract", failed.length]]) : ""}${note(given.note ?? "")}
      ${table(["Operation", "Result"], (given.results ?? []).slice(0, 40).map((r) => [`${r.method ?? ""} ${r.path ?? ""}`, r.assertions.some((a) => a.status === "FAILED") ? "Breaks the contract" : "Matches"]))}</section>`);
  }
  return chapters.join("\n");
}

export const MODULE_CHAPTER_CSS = `.mchap{break-before:page;padding:2mm 0}.mchap.mcont{break-before:auto}.mno{color:#5e6c84;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
.mchap h1{font-size:22px;margin:2px 0 6px}.mverdict{display:inline-block;border-radius:999px;padding:2px 10px;font-size:11px;font-weight:700;background:#eef1f5;color:#172b4d;margin-bottom:8px}
.mverdict.v-passed{background:#e7f7ea;color:#006c10}.mverdict.v-failed{background:#fdecec;color:#b42318}.mverdict.v-warning,.mverdict.v-partial{background:#fff6e0;color:#8a5a00}
.mkpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:8px 0 10px}.mkpi{border:1px solid #dfe1e6;border-radius:10px;padding:8px 10px;break-inside:avoid}.mkpi b{display:block;font-size:20px;color:#172b4d}.mkpi span{display:block;font-size:10.5px;color:#5e6c84}.mkpi i{display:block;font-style:normal;font-size:10px;color:#8993a4;margin-top:2px}
.mchap figure.chart{margin:8px 0 12px;break-inside:avoid;background:#fff;border:1px solid #eef1f5;border-radius:10px;padding:8px 10px;overflow:visible;color:#172b4d}figure.chart figcaption{font-size:11.5px;font-weight:600;color:#172b4d;margin-bottom:4px}
.mnote{color:#5e6c84;font-size:11px;margin:4px 0 8px}.mchap h3.msub{font-size:14px;margin:14px 0 6px;break-after:avoid;color:#172b4d;background:none;border:0;padding:0}
table.mtab{width:100%;border-collapse:collapse;font-size:10.5px;margin:6px 0 10px}table.mtab th{text-align:left;color:#5e6c84;border-bottom:1px solid #dfe1e6;padding:4px 6px}table.mtab td{border-bottom:1px solid #eceef1;padding:4px 6px;vertical-align:top;word-break:break-word}table.mtab tr{break-inside:avoid}table.mtab td:first-child{white-space:nowrap}
ul.mimp{margin:4px 0;padding-left:18px;font-size:11px}ul.mimp li{margin:3px 0;break-inside:avoid}ul.mimp a{color:#1d4ed8;word-break:break-all}
.mui{border:1px solid #dfe1e6;border-radius:10px;padding:8px 10px;margin:8px 0;break-inside:avoid}.mshots{display:grid;grid-template-columns:3fr 1fr;gap:8px;margin:6px 0}.mshots img{width:100%;border:1px solid #dfe1e6;border-radius:6px}`;
