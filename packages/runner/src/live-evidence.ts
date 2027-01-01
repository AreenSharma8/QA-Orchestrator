import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import { chromium } from "playwright";
import { renderPanels } from "./panels.ts";
import fs from "node:fs";
import { scrubHar, scrubText } from "@qa/core/scrub.ts";
import { parseRequirements, trace as traceRequirements } from "@qa/core/traceability.ts";
import { buildExploration } from "@qa/core/exploration.ts";
import type { RunSummary } from "./live-types.ts";
import { keepTrace, phaseLimits, scanProfile, traceMode } from "@qa/core/scan-profile.ts";
import os from "node:os";
import type { LiveState } from "./live-context.ts";

/** The end of a run: closes the browser, writes the evidence files and the summary. */
export async function saveEvidence(live: Pick<LiveState, "sandbox" | "rotations" | "inp" | "sitePages" | "changedPages" | "stage" | "coverage" | "zapStop" | "context" | "typedSecret" | "browser" | "consoleMsgs" | "uiPages" | "channel" | "defects" | "net" | "harTmp" | "secrets" | "pages" | "onSite" | "step" | "defect" | "moduleOrder" | "moduleLabel" | "modulesDone" | "steps" | "startedAt" | "t0" | "login" | "agent" | "browserVersion" | "appBuild" | "backend" | "unfollowed" | "sec" | "warmUpMs" | "stages">, outcome: RunSummary["outcome"], error?: string): Promise<RunSummary> {
  const { rotations, inp, sitePages, changedPages, stage, coverage, zapStop, browser, consoleMsgs, uiPages, channel, defects, net, harTmp, secrets, pages, onSite, step, defect, moduleOrder, moduleLabel, modulesDone, steps, startedAt, t0, backend, stages } = live;
  if (rotations.length) writeSteady(path.join(inp.outDir, "rotation.json"), JSON.stringify({ pages: sitePages.size, changed: changedPages.size, rotations }, null, 2));
  stage("Save evidence");
  inp.emit({ type: "phase", phase: "report" });
  writeSteady(path.join(inp.outDir, "coverage-graph.json"), JSON.stringify(coverage.toJSON(), null, 2));
  zapStop.abort(); // a scan still going when the run stops (cancelled or failed) is removed
  // Playwright trace: kept only when no test-account or saved value was typed (the trace would store it in plain text).
  let trace: string | undefined, traceNote: string | undefined;
  if (!phaseLimits(scanProfile(inp.plan.scanProfile).name).trace) traceNote = "not recorded in a Quick scan, to keep it short (use the HAR, screenshots and step log)";
  else if (traceMode() === "off") traceNote = "not recorded (QA_TRACE=off)";
  else if (live.context) {
    if (!keepTrace(traceMode(), outcome, defects)) { await live.context.tracing.stop().catch(() => {}); traceNote = "not kept: this run found no confirmed defect (QA_TRACE=always keeps every trace)"; }
    else if (live.typedSecret) { await live.context.tracing.stop().catch(() => {}); traceNote = "not kept: this run typed test-account values, which a Playwright trace stores in plain text (use the HAR, screenshots and step log)"; }
    else if (await live.context.tracing.stop({ path: path.join(inp.outDir, "trace.zip") }).then(() => true, () => false)) trace = "trace.zip";
  }
  // Every module that uses the browser is done: the live browser closes now, and nothing browses the site after this
  // (the Console / Network images below are drawn in a separate, invisible browser).
  await live.context?.close().catch(() => {});
  await browser.close().catch(() => {});
  await live.sandbox?.close().catch(() => {});
  inp.emit({ type: "browser", state: "closed" });
  // Console log file and DevTools-style Console / Network images for each defect.
  writeSteady(path.join(inp.outDir, "console.json"), JSON.stringify(consoleMsgs));
  writeSteady(path.join(inp.outDir, "ui.json"), JSON.stringify(uiPages, null, 2));
  writeSteady(path.join(inp.outDir, "console.log"), consoleMsgs.map((m) => `${m.at} [${m.type}] ${m.text}${m.source ? `  (${m.source})` : ""}`).join("\n") + "\n");
  const drawer = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) }).catch(() => chromium.launch({ headless: true })).catch(() => undefined);
  if (drawer) {
    // Four at a time (each panel is its own page in the invisible browser).
    const todo = defects.slice(0, 15);
    for (let i = 0; i < todo.length; i += 4) await Promise.all(todo.slice(i, i + 4).map(async (d) => Object.assign(d, await renderPanels(drawer, inp.outDir, d, consoleMsgs, net).catch(() => ({})))));
    await drawer.close().catch(() => {});
  }
  let har: string | undefined;
  if (fs.existsSync(harTmp)) {
    const raw = JSON.parse(fs.readFileSync(harTmp, "utf8"));
    writeSteady(path.join(inp.outDir, "network.har"), JSON.stringify(scrubHar(raw, secrets)));
    fs.rmSync(harTmp); har = "network.har";
  }
  writeSteady(path.join(inp.outDir, "network.json"), JSON.stringify(net));
  // Requirements traceability (gap 6): map each requirement to the run's tests, defects and pages, and flag any with no test.
  if (inp.plan.requirements && inp.plan.requirements.trim()) {
    const rj = <T,>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(path.join(inp.outDir, f), "utf8")) as T; } catch { return d; } };
    const cases = rj<{ id: string; title: string }[]>("explore/test-cases.json", []);
    const surveyRes = rj<{ survey?: { results?: { name: string; result: string }[] } }>("explore/report.json", {}).survey?.results ?? [];
    const siteMap = rj<{ pages?: { path: string }[] }>("explore/site-map.json", {}).pages?.map((p) => p.path) ?? [];
    const tests = [
      ...cases.map((c) => { const r = surveyRes.find((x) => x.name === c.title || x.name.includes(c.id)); return { id: c.id, name: c.title, passed: r ? r.result === "pass" : true }; }),
      ...surveyRes.filter((r) => !cases.some((c) => c.title === r.name)).map((r) => ({ name: r.name, passed: r.result === "pass" })),
    ];
    const reqs = parseRequirements(inp.plan.requirements);
    const tr = traceRequirements(reqs, { tests, defects: defects.map((d) => ({ title: d.title })), pages: [...new Set([...siteMap, ...[...pages].filter(onSite).map((u) => { try { return new URL(u).pathname; } catch { return u; } })])] });
    writeSteady(path.join(inp.outDir, "traceability.json"), JSON.stringify(tr, null, 2));
    step(`Requirements traceability · ${tr.total} requirement(s): ${tr.covered} covered, ${tr.failing} covered but failing, ${tr.notCovered} with no test${tr.percentCovered !== undefined ? ` (${tr.percentCovered}% have a test)` : ""}`, tr.notCovered || tr.failing ? "warn" : "pass");
    for (const r of tr.rows.filter((x) => x.status === "not_covered")) await defect({ kind: "check_failed", title: `No test covers requirement ${r.id}`, detail: `Requirement ${r.id}: ${r.text}\nNo test case or check in this run exercises it.${r.pages.length ? `\nRelated pages seen: ${r.pages.join(", ")}` : ""}\nExpected: a test that confirms this requirement\nGot: no test touches it`, url: inp.target, verification: "confirmed", verificationNote: "matched the run's test cases, defects and pages against the requirement by shared wording; none related", origin: { playbook: "traceability", check: "uncovered", element: r.id } }, false);
  }
  writeSteady(path.join(inp.outDir, "defects.json"), JSON.stringify(defects, null, 2));
  for (const f of ["network.jsonl", "defects.jsonl"]) fs.rmSync(path.join(inp.outDir, f), { force: true });
  // Exploratory testing notes (gap 11): charters per area and a timeline a reviewer can follow, from the run's own record.
  try {
    const expl = buildExploration({
      target: inp.target, pages: [...pages].filter(onSite).map((u) => { try { return new URL(u).pathname; } catch { return u; } }),
      modules: moduleOrder.filter((m) => m !== "extra").map((m) => ({ id: m, label: moduleLabel(m), ran: modulesDone.has(m) })),
      steps: steps.map((s) => ({ text: s.text, status: s.status as "info" | "pass" | "fail" | "warn", at: s.at })),
      defects: defects.map((d) => ({ title: d.title, page: (() => { try { return new URL(d.url).pathname; } catch { return undefined; } })() })),
    });
    writeSteady(path.join(inp.outDir, "exploration.json"), JSON.stringify(expl, null, 2));
    step(`Exploratory notes · ${expl.summary}`, "info");
  } catch { /* notes are best-effort; never fail the run over them */ }
  const s: RunSummary = {
    outcome, startedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, pages: [...pages].map((p) => scrubText(p, secrets)!),
    requests: net.length, failedRequests: net.filter((n) => n.status >= 400 || n.status === 0).length, defects: defects.length,
    har, final: fs.existsSync(path.join(inp.outDir, "final.png")) ? "final.png" : undefined, error, steps, login: live.login, profile: inp.profile.name, agent: live.agent, scanProfile: scanProfile(inp.plan.scanProfile).name,
    browser: live.browserVersion || undefined, appBuild: live.appBuild || undefined, trace, traceNote, console: "console.log",
    backendHosts: backend(),
    os: `${os.type() === "Windows_NT" ? "Windows" : os.type()} ${os.release()} (${os.arch()})`, viewport: `${inp.profile.width} × ${inp.profile.height}${inp.profile.mobile ? " (mobile emulation)" : ""}`,
    uiPages: uiPages.length || undefined, unfollowed: live.unfollowed.length ? live.unfollowed : undefined,
    security: live.sec ? { findings: live.sec.findings.length, high: live.sec.findings.filter((f) => f.risk === "High").length, medium: live.sec.findings.filter((f) => f.risk === "Medium").length, zapRan: live.sec.zap.ran, note: live.sec.zap.note } : undefined,
  };
  stage();
  const calls = live.agent?.aiCalls ?? [], total = calls.reduce((a, c) => a + c.ms, 0), slow = [...calls].sort((a, b) => b.ms - a.ms)[0];
  s.timing = {
    queuedMs: inp.queuedAt ? Math.max(0, Date.parse(startedAt) - Date.parse(inp.queuedAt)) : undefined, warmUpMs: live.warmUpMs,
    stages: [...stages].sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    ai: { calls: calls.length, totalMs: total, avgMs: calls.length ? Math.round(total / calls.length) : 0, withImage: calls.filter((c) => c.images > 0).length, textOnly: calls.filter((c) => !c.images).length,
      interrupted: calls.filter((c) => c.interrupted).length, slowest: slow ? { kind: slow.kind, ms: slow.ms } : undefined },
  };
  writeSteady(path.join(inp.outDir, "summary.json"), JSON.stringify(s, null, 2));
  return s;
}
