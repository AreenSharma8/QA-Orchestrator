import fs from "node:fs";
import { appendSteady,writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import { httpFindingFor } from "./lane-http.ts";
import { chromium,type BrowserContext,type ElementHandle,type Locator,type Page,type Request,type Response } from "playwright";
import { annotatedScreenshot,findErrorUi } from "./annotate.ts";
import { watchSleep, gotoResilient } from "./resilient.ts";
import { measureAgain,measurePage,roundTrips,trackRequests } from "./latency.ts";
import { apiChecks } from "./live-api.ts";
import { exploreSite } from "./live-explore.ts";
import { aiPhase } from "./live-ai.ts";
import { functionalModule } from "./live-functional.ts";
import { type InAppRoute, watchRoutes } from "./refresh-check.ts";
import { accountSetup } from "@qa/core/account-forms.ts";
import { lookForAccountForms } from "./account-forms.ts";
import { performanceModule } from "./live-performance.ts";
import { securityModule } from "./live-security.ts";
import { saveEvidence } from "./live-evidence.ts";
import { BODY_LIMIT,isMainFrame } from "./live-shared.ts";
import { type InputPageResult } from "./input-checks.ts";
import { type AccessResult } from "./access-checks.ts";
import { resilienceCheck } from "./resilience.ts";
import { runLoad } from "./load.ts";
import { dataIntegrity } from "./db/postgres.ts";
import { readTelemetry } from "./telemetry.ts";
import { SiteCoverageGraph } from "@qa/core/coverage-graph.ts";
import { backendHosts } from "@qa/core/triage.ts";
import { formatMetric,judgeSlowPage,latencyRules,rate,type InteractionEvent,type PageTiming } from "@qa/core/latency-rules.ts";
import { reviewPage,type UiPage } from "./uireview.ts";
import { zapBaseline,type SecResult,type ZapResult } from "./websec.ts";
import { startRunBrowser } from "./isolation/run-browser.ts";
import { scanProfile, phaseLimits, traceMode } from "@qa/core/scan-profile.ts";
import { checksFor,moduleById,selectedModules,MODULES,type ModuleId } from "@qa/core/modules.ts";
import { checkRepo,type RepoResult } from "./repo-check.ts";
import { checkApiShapes } from "./api-shapes.ts";
import { ledgerFile,loadLedger,markChecked,pickPages,rotationNote,saveLedger,type Rotation } from "@qa/core/page-rotation.ts";
import { seoAudit,seoFindings } from "./seo.ts";
import type { ConsoleMsg } from "@qa/core/evidence.ts";
import { agentModel,AgentUnavailable,hintOf,observe,planChecks,planQuests,smallShot,summarize,warmUp,type AgentContext,type AgentReport,type Hint } from "./agent.ts";
import { isPrivateHost } from "@qa/core/scope.ts";
import { isIrreversible,NAME_SHIM } from "./discovery/discover.ts";
import type { Defect,NetEntry } from "@qa/data/bus.ts";
import { scrubHeaders,scrubText } from "@qa/core/scrub.ts";

/** QA_WEB_WATCH=1: runs in a visible, maximized Chrome window, slowed down, typing each field key by key so a person can follow along. */
const WATCH = process.env.QA_WEB_WATCH === "1";
export async function typeInto(loc: Locator, value: string) {
  if (!WATCH) return loc.fill(value);
  await loc.click({ timeout: 5000 }).catch(() => {}); await loc.fill("");
  await loc.pressSequentially(value, { delay: 90 });
}
export { looksLikeSteps } from "./live-shared.ts";
export { PROFILES, type Profile } from "@qa/core/profiles.ts";
/** Reports each interaction's Event Timing entries (duration ≥ 16 ms, the observer's floor) to the run's binding. */
export const INP_SHIM = `(() => { try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (!e.interactionId || !window.__qaInteraction) continue;
  let t = ""; try { const el = e.target; t = (el && ((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || el.textContent || el.tagName) || "").replace(/\\s+/g, " ").trim().slice(0, 60); } catch {}
  window.__qaInteraction({ p: location.pathname, id: e.interactionId, d: Math.round(e.duration), t }); } }).observe({ type: "event", buffered: true, durationThreshold: 16 }); } catch {} })();`;

import type { RunInput,RunSummary,RunTiming } from "./live-types.ts";
import { helpWaitSeconds,inputWaitSeconds } from "./live-types.ts";
export { helpWaitSeconds, inputWaitSeconds, type RunInput, type RunSummary, type RunTiming } from "./live-types.ts";
class Cancelled extends Error {}
/** The run's time limit: the run stops and reports what it found (not a failure). */
class TimeUp extends Error {}
/** Site answers that mean "this email has no account" (sign-up allowed) vs "wrong password" (never sign up). */
const NOT_REGISTERED = /not (be(en)? )?regist|doesn'?t exists?|does not exist|not exist|not found|no (such )?(user|account)|user.{0,20}exist|account.{0,20}exist|unknown (user|email)/i;
const WRONG_PASSWORD = /(wrong|incorrect|invalid) (password|credentials)|password (is )?(wrong|incorrect)/i;
const AGENT_BUDGET_MS = Number(process.env.QA_AGENT_BUDGET_S ?? 480) * 1000; // all AI steps of one run
/** Time spent waiting for the tester and their instructions can lengthen a run, up to this cap from its start. */
const RUN_MAX_MS = Number(process.env.QA_WEB_RUN_MAX_S ?? 2700) * 1000;
const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;


/**
 * Deterministic live run for a confirmed intake plan (Week 2). Streams CDP screencast frames, every network
 * request (with payloads, scrubbed) and defects as they happen; records a full HAR. Never clicks anything that
 * looks irreversible, never leaves the target site for top-level navigation, and never places an order.
 */
export async function liveRun(inp: RunInput): Promise<RunSummary> {
  const t0 = Date.now(), startedAt = new Date().toISOString();
  /** Moves the run's time limit later (time spent waiting for the tester, their instructions), never past RUN_MAX_MS. */
  const extendRun = (until: number) => { inp.deadline = Math.max(inp.deadline, Math.min(t0 + sleptMs + RUN_MAX_MS, until)); };
  // The computer slept (its lid was closed): the clock moved on and the run did not, so its time limit moves too.
  let sleptMs = 0; const stopSleepWatch = watchSleep((ms) => { sleptMs += ms; inp.deadline += ms; step(`The computer slept for ${Math.round(ms / 60_000)} min: the run goes on, and this time does not count against its limit`, "warn"); });
  fs.mkdirSync(path.join(inp.outDir, "shots"), { recursive: true });
  const secrets = [...(inp.credentials ? [inp.credentials.username, inp.credentials.password] : []), ...(inp.secondCredentials ? [inp.secondCredentials.username, inp.secondCredentials.password] : []), ...(inp.data ?? []).map((d) => d.value)];
  const target = new URL(inp.target), site = target.hostname.replace(/^www\./, "");
  const allowPrivate = process.env.QA_ALLOW_PRIVATE === "1";
  // Testing modules: only the checks of the modules the user chose run (and the report says which did not).
  const modulesSel = selectedModules(inp.plan), chk = checksFor(modulesSel);
  // The session's State & Navigation Coverage Graph: shared by the explorer and the AI agent, saved as coverage-graph.json.
  const coverage = new SiteCoverageGraph();
  let exploreSignedIn = false;
  const steps: RunSummary["steps"] = [], net: NetEntry[] = [], defects: Defect[] = [], pages = new Set<string>();
  const loginFormMissing = (aiTried: boolean) => defect({ kind: "check_failed", title: "Login form not found", detail: `No password field on the start page, behind a login link, or at /login${aiTried ? "; the AI agent could not find one either" : ""}` });
  const consoleMsgs: ConsoleMsg[] = [], initiators = new Map<string, string>();
  let typedSecret = false, browserVersion = "", appBuild = "";
  const uiPages: UiPage[] = []; let sec: SecResult | undefined, unfollowed: string[] = [];
  let ideas: Promise<void> | undefined, perfPlan: { urls: string[]; storageState?: unknown } | undefined;
  const sitePages = new Set<string>(), changedPages = new Set<string>(), rotations: Rotation[] = [];
  const ledgerPath = ledgerFile(inp.outDir, new URL(inp.target).hostname);
  let loginGap = false, journeyGap = false, guessing = false, agent: AgentReport | undefined; // guessing: a 404 on a URL we guessed is not a site defect
  const seen = new Set<string>(); let shots = 0, reqId = 0, lastFrame = 0, login: RunSummary["login"] = "skipped";
  // Step texts can quote page content (field values, "Welcome <email>"): the test account is removed before they are stored or streamed.
  // Timing: each stage runs until the next one starts; work done in parallel is recorded on its own (parallel: true).
  const stages: RunTiming["stages"] = []; let stageNow: { name: string; t: number } | undefined, warmUpMs: number | undefined;
  const stage = (name?: string) => { if (stageNow) stages.push({ name: stageNow.name, startedAt: new Date(stageNow.t).toISOString(), ms: Date.now() - stageNow.t }); stageNow = name ? { name, t: Date.now() } : undefined; };
  const sideStage = (name: string, t: number) => stages.push({ name, startedAt: new Date(t).toISOString(), ms: Date.now() - t, parallel: true });
  // The selected testing modules in the fixed order (core/modules.ts MODULES), then the user's additional inputs.
  // Each runs when the one before it has ended; the live pane shows "Module n of N" (events.ts "module").
  const moduleOrder: string[] = [...MODULES.map((m) => m.id).filter((id) => modulesSel.has(id) && id !== "load"), ...(inp.plan.apiSpec ? ["extra"] : []), ...(modulesSel.has("load") ? ["load"] : [])];
  const moduleLabel = (id: string) => (id === "extra" ? "Additional inputs (your API description)" : moduleById(id)?.label ?? id);
  const modulesStarted = new Set<string>();
  const moduleBegin = (id: string) => {
    if (modulesStarted.has(id) || !moduleOrder.includes(id)) return;
    modulesStarted.add(id);
    const index = moduleOrder.indexOf(id) + 1, label = moduleLabel(id);
    inp.emit({ type: "module", module: id, label, index, total: moduleOrder.length, status: "running" });
    step(`Module ${index} of ${moduleOrder.length} · ${label}`, "info");
  };
  // A module's own numbers, live: sent as they change (moduleStat) and in full when the module ends (statsFor).
  const moduleStats = new Map<string, Record<string, string | number>>();
  const moduleStat = (id: string, stats: Record<string, string | number>) => {
    if (!moduleOrder.includes(id)) return;
    const merged = { ...moduleStats.get(id), ...stats }; moduleStats.set(id, merged);
    inp.emit({ type: "module", module: id, label: moduleLabel(id), index: moduleOrder.indexOf(id) + 1, total: moduleOrder.length, status: modulesDone.has(id) ? "done" : "running", stats: merged });
  };
  const modulesDone = new Set<string>();
  const runModule = async (id: ModuleId | "extra", body: () => Promise<void>) => {
    if (!moduleOrder.includes(id)) return;
    const label = moduleLabel(id);
    moduleBegin(id); stage(label);
    try { await body(); } catch (e) { step(`${label} · could not finish: ${(e as Error).message.split("\n")[0].slice(0, 160)}`, "warn"); }
    modulesDone.add(id);
    const stats = { ...moduleStats.get(id), ...statsFor(id) }; moduleStats.set(id, stats);
    inp.emit({ type: "module", module: id, label, index: moduleOrder.indexOf(id) + 1, total: moduleOrder.length, status: "done", stats });
  };
  /** A module's numbers when it ends, from the files it wrote (the same files the report reads). */
  const statsFor = (id: string): Record<string, string | number> => {
    const rj = <T,>(f: string): T | undefined => { try { return JSON.parse(fs.readFileSync(path.join(inp.outDir, f), "utf8")) as T; } catch { return undefined; } };
    const mine = defects.filter((d) => moduleOfDefect(d) === id).length;
    switch (id) {
      case "functional": { const l = rj<{ ledger?: { pages: { discovered: number; inspectedNow: number; reused: number }; elements: { actedOn: number }; tests: { casesRun?: number; planned: number; problems?: number } } }>("explore/report.json")?.ledger, lk = rj<{ checked?: number; results?: { result: string }[] }>("links.json");
        const inpg = rj<InputPageResult[]>("inputs.json"), accg = rj<AccessResult>("access.json");
        return { ...(l ? { "pages": l.pages.discovered, "checked this run": l.pages.inspectedNow, "reused": l.pages.reused, "controls explored": l.elements.actedOn, "test cases run": `${l.tests.casesRun ?? 0} of ${l.tests.planned}`, "problems": l.tests.problems ?? 0 } : {}), ...(lk ? { "off-site links": `${lk.checked ?? 0} checked, ${(lk.results ?? []).filter((r) => r.result === "broken").length} broken` } : {}), ...(inpg ? { "form values tried": inpg.reduce((n, r) => n + r.probes, 0), "form values accepted wrongly": inpg.reduce((n, r) => n + r.problems.length, 0) } : {}), ...(accg?.ran ? { "account pages checked signed out": accg.paths.length, "open to a stranger": accg.problems.length } : {}), ...(rj<AccessResult>("access-between.json")?.ran ? { "between accounts": rj<AccessResult>("access-between.json")!.paths.length, "other account's details shown": rj<AccessResult>("access-between.json")!.problems.length } : {}) }; }
      case "performance": { const lh = rj<{ error?: string; scores?: { performance: number } }[]>("explore/lighthouse.json")?.filter((x) => !x.error && x.scores) ?? [], ip = rj<{ pages?: { inpMs: number }[] }>("interaction.json");
        return { "Lighthouse pages": lh.length, ...(lh.length ? { "average score": Math.round(lh.reduce((a, x) => a + x.scores!.performance * 100, 0) / lh.length) } : {}), ...(ip?.pages?.length ? { "worst INP": `${Math.max(...ip.pages.map((x) => x.inpMs))} ms` } : {}), "findings": mine }; }
      case "api": { const sh = rj<{ results?: { assertions: { status: string }[] }[] }>("api-shapes.json"), rp = rj<{ tried?: unknown[] }>("repo.json"), pr = rj<{ ran?: boolean; endpoints?: unknown[] }>("pr.json");
        return { "endpoints checked": sh?.results?.length ?? 0, "with a problem": (sh?.results ?? []).filter((r) => r.assertions.some((a) => a.status === "FAILED")).length, ...(rp ? { "code routes requested": rp.tried?.length ?? 0 } : {}), ...(pr?.ran ? { "PR endpoints affected": pr.endpoints?.length ?? 0 } : {}) }; }
      case "security": return sec ? { "findings": sec.findings.length, "high": sec.findings.filter((f) => f.risk === "High").length, "medium": sec.findings.filter((f) => f.risk === "Medium").length } : {};
      case "visual": return { "pages reviewed": uiPages.length, "points to improve": uiPages.reduce((n, x) => n + x.checks.filter((c) => c.status === "issue").length, 0) };
      case "accessibility": { const v = rj<{ ledger?: { accessibility?: { violations?: Record<string, number> } } }>("explore/report.json")?.ledger?.accessibility?.violations; return { "rule violations": v ? Object.values(v).reduce((a, b) => a + b, 0) : 0 }; }
      case "reliability": { const r = rj<{ assertions: { passed: boolean; advisory?: boolean }[] }[]>("reliability.json") ?? []; return { "scenarios": r.length, "page kept working": r.filter((x) => x.assertions.every((a) => a.passed || a.advisory)).length }; }
      case "seo": { const s = rj<{ pages?: unknown[] }>("seo.json"); return { "pages checked": s?.pages?.length ?? 0, "findings": mine }; }
      case "crossBrowser": { const g = rj<{ cells?: { status: string; issues?: number }[]; pages?: unknown[] }>("grid.json"); return g?.cells ? { "cells": `${g.cells.filter((c) => c.status === "done").length} of ${g.cells.length}`, "pages": g.pages?.length ?? 0, "issues": g.cells.reduce((n, c) => n + (c.issues ?? 0), 0) } : {}; }
      default: return { "findings": mine };
    }
  };
  const moduleOfDefect = (d: Defect) => { const pb = d.origin?.playbook ?? ""; return pb === "perf" || pb === "latency" ? "performance" : pb === "a11y" ? "accessibility" : pb === "seo" ? "seo" : pb === "api" || pb === "api_shape" ? "api" : d.id.startsWith("grid-") ? "crossBrowser" : "functional"; };
  stage("Start the browser");
  // Load the model now, while the browser starts: the first call otherwise waits ~20-30 s for it.
  if (agentModel()) { const tw = Date.now(); void warmUp().then((ms) => { warmUpMs = ms; if (ms !== undefined) sideStage("Load the AI model (in the background)", tw); }); }
  // Wake Docker now if the security check will need it (a paused Docker Desktop engine can take a while to answer).
  // The OWASP ZAP scan only needs the public site: it starts now and runs in Docker while the browser works
  // (it takes several minutes on a live site); the security step at the end collects its result.
  // The site's code (Settings in the setup): read from GitHub in the background from the start; it never touches the site.
  const repoEarly: Promise<RepoResult> | undefined = inp.plan.repository ? checkRepo(inp.plan.repository.url, { outDir: inp.outDir, token: process.env.QA_GITHUB_TOKEN })
    .catch((e: Error) => ({ url: inp.plan.repository!.url, ran: false, note: `could not be read: ${e.message.slice(0, 120)}` })) : undefined;
  let zapEarly: Promise<ZapResult> | undefined; const zapStop = new AbortController();
  if (inp.plan.flows.includes("security") && process.env.QA_ZAP !== "0") {
    const tz = Date.now();
    // Up to 15 minutes: it runs alongside the functional pass (which takes longer), so a busy machine does not cut it
    // off and make the Security module scan a second time.
    zapEarly = zapBaseline(inp.target, inp.outDir, Math.max(120_000, Math.min(900_000, inp.deadline - Date.now() - 120_000)), zapStop.signal)
      .catch((e: Error) => ({ ran: false, note: `OWASP ZAP did not run: ${e.message}`, findings: [] }))
      .finally(() => sideStage("OWASP ZAP scan (in Docker, from the start of the run)", tz));
  }
  const step = (text: string, status: "info" | "pass" | "fail" | "warn" = "info") => { const s = { text: scrubText(text, secrets)!, status, at: new Date().toISOString() }; steps.push(s); inp.emit({ type: "step", ...s }); if (process.env.QA_DEBUG_STEPS) console.log("[step]", s.status, s.text); };
  const onSite = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return false; } };

  // The browser: QA_BROWSER_CHANNEL picks an installed Chromium-based browser ("msedge" = Microsoft Edge, "chrome");
  // a visible window when watching (QA_WEB_WATCH=1). It falls back to Playwright's own Chromium if that one cannot start.
  // Sandboxed unless it must be on this computer (isolation/run-browser.ts, QA_RUN_SANDBOX).
  const picked = process.env.QA_BROWSER_CHANNEL || (WATCH ? "chrome" : undefined);
  let channelNote = "";
  const { browser, sandbox, note: sandboxNote } = await startRunBrowser({ runId: path.basename(inp.outDir), target: inp.target, watch: WATCH, channel: process.env.QA_BROWSER_CHANNEL }, () => chromium.launch({ headless: !WATCH, ...(picked ? { channel: picked } : {}), ...(WATCH ? { slowMo: 200, args: ["--start-maximized"] } : {}) })
    .catch((e: Error) => { channelNote = picked ? ` (${picked} could not start: ${e.message.split("\n")[0].slice(0, 80)}; used Playwright's Chromium)` : ""; return chromium.launch({ headless: !WATCH, ...(WATCH ? { slowMo: 200, args: ["--start-maximized"] } : {}) }); })).catch((e: Error) => { zapStop.abort(); throw e; });
  const channel = sandbox ? undefined : picked;
  step(sandbox ? "The browser runs in a sandbox: a locked-down container that can reach public addresses only" : `The browser runs on this computer, not in a sandbox: ${sandboxNote}`, sandboxNote?.startsWith("the sandbox could not start") ? "warn" : "info");
  const harTmp = path.join(inp.outDir, "network.raw.har");
  let context: BrowserContext | undefined, page: Page | undefined;
  const routes = new Map<string, InAppRoute>(); // addresses the app opened by itself (refresh-check.ts)
  let ensurePage = async () => {};
  const checkpoint = async () => { if (Date.now() > inp.deadline) throw new TimeUp("the run's time limit was reached"); if (await inp.isCancelled()) throw new Cancelled("cancelled"); await ensurePage(); };

  const interactions: InteractionEvent[] = [];
  /** The site's backend hosts seen so far (named in the setup, or recognised by name among its fetch/XHR calls). */
  const backend = () => backendHosts(target.hostname, net, inp.plan.apiHosts ?? []);
  let defectNo = 0;
  let lastClicked: ElementHandle | null = null; // element of the last click: highlighted when a request it caused fails
  async function defect(d: Omit<Defect, "id" | "at" | "url"> & { url?: string }, shot = true, target?: ElementHandle | null) {
    const key = `${d.kind}|${d.title}`;
    if (seen.has(key)) return; seen.add(key);
    // The id is taken before any await: two findings at the same moment (a console error and its HTTP 500) get two ids.
    const full: Defect = { ...d, id: `D${++defectNo}`, at: new Date().toISOString(), url: d.url ?? page?.url() ?? inp.target };
    if (shot && page && shots < 25) {
      const f = `shots/${full.id}.png`;
      const a = await annotatedScreenshot(page, path.join(inp.outDir, f), full.title, target).catch(() => ({ highlighted: false }));
      if (fs.existsSync(path.join(inp.outDir, f))) { full.screenshot = f; full.highlighted = a.highlighted; shots++; }
    }
    defects.push(full); inp.emit({ type: "defect", defect: full });
    appendSteady(path.join(inp.outDir, "defects.jsonl"), JSON.stringify(full) + "\n");
  }


  const { testRepoRoutes, runPullRequest, runContract } = apiChecks({ inp, target, site, net, pages, backend, step, defect });

  // SEO & quality (testing module), callable from the normal path and from the time-limit path.
  let seoDone = false;
  const runSeo = async (until: number) => {
    if (!context || seoDone) return;
    seoDone = true;
    const map = (() => { try { return JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { path: string }[] }; } catch { return undefined; } })();
    const paths = map?.pages?.length ? map.pages.map((p) => p.path) : [...pages].filter(onSite).map((u) => new URL(u).pathname);
    // Pages whose server HTML lacks a title, description, canonical or viewport are rendered once in a browser (as Google does).
    const renderPage = await context.newPage().catch(() => undefined);
    const render = renderPage ? async (url: string) => { await renderPage.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 }); await renderPage.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {}); return renderPage.content(); } : undefined;
    const seo = await seoAudit(context.request, inp.target, paths.length ? paths : ["/"], { max: 60, render, deadline: until }).finally(() => renderPage?.close().catch(() => {}));
    writeSteady(path.join(inp.outDir, "seo.json"), JSON.stringify(seo, null, 2));
    const found = seoFindings(seo);
    for (const f of found) await defect({ kind: "check_failed", title: `SEO: ${f.label} on ${f.path}`, detail: `${f.label}\nExpected: ${f.check === "title_length" ? "a title of 10 to 60 characters; search results cut longer ones" : `no "${f.label.toLowerCase()}"`}\nGot: ${f.detail}`, url: new URL(f.path, inp.target).toString(), verification: "confirmed", origin: { playbook: "seo", check: f.check, element: f.path } }, false);
    const failed = found.filter((f) => f.severity !== "INFO"), failedChecks = new Set(failed.map((f) => f.check)), tips = new Set(found.filter((f) => f.severity === "INFO").map((f) => f.check));
    step(`SEO · ${seo.pages.length} page(s) (${seo.rendered} rendered), robots.txt ${seo.robots.status || "no answer"}, sitemap ${seo.sitemap.valid ? `${seo.sitemap.urls} URL(s)` : "none"}: ${failedChecks.size ? `${failedChecks.size} rule(s) failed (${[...failedChecks].join(", ")})` : "every rule passed"}${tips.size ? `; ${tips.size} suggestion(s)` : ""}`, failedChecks.size ? "warn" : "pass");
  };

  try {
    context = await browser.newContext({
      viewport: { width: inp.profile.width, height: inp.profile.height }, isMobile: inp.profile.mobile, hasTouch: inp.profile.mobile,
      locale: "en-US", timezoneId: "UTC", recordHar: { path: harTmp, content: "embed", mode: "full" },
    });
    browserVersion = `${channel === "msedge" && !channelNote ? "Microsoft Edge" : channel === "chrome" && !channelNote ? "Google Chrome" : "Chromium"} ${browser.version()} (${sandbox ? "headless, in a sandbox" : WATCH ? "visible window" : "headless"})${channelNote}`;
    if (phaseLimits(scanProfile(inp.plan.scanProfile).name).trace && traceMode() !== "off") await context.tracing.start({ screenshots: true, snapshots: true, sources: false }).catch(() => {});
    await context.addInitScript(NAME_SHIM);
    // INP: every page reports its interactions (Event Timing: clicks and key presses the run makes) to the run.
    // Only numbers and a short, scrubbed control name cross over; the page's content is untrusted.
    await context.exposeBinding("__qaInteraction", (_src, raw: unknown) => {
      const x = (raw ?? {}) as Record<string, unknown>;
      if (interactions.length >= 5000 || typeof x.d !== "number" || typeof x.id !== "number" || typeof x.p !== "string") return;
      interactions.push({ path: x.p.slice(0, 300), id: x.id, durationMs: Math.max(0, Math.min(60_000, x.d)), target: scrubText(String(x.t ?? "").slice(0, 60), secrets) ?? "" });
    }).catch(() => {});
    await context.addInitScript(INP_SHIM);
    await context.route("**/*", (route) => {
      // Never throws: an error here would end the worker process (and the run with it).
      try {
        const r = route.request(); let host = "";
        try { host = new URL(r.url()).hostname; } catch { return route.continue().catch(() => {}); }
        if (/^(data|blob):/.test(r.url())) return route.continue().catch(() => {});
        if (isPrivateHost(host) && !allowPrivate) return route.abort("blockedbyclient").catch(() => {});
        if (r.isNavigationRequest() && isMainFrame(r, page) && !onSite(r.url())) { step(`Blocked navigation away from the target: ${r.url()}`, "warn"); return route.abort("blockedbyclient").catch(() => {}); }
        return route.continue().catch(() => {});
      } catch { return route.continue().catch(() => {}); }
    });
    page = await context.newPage();
    // Every listener of the main window, attached again when the window has to be reopened (a site that closes its
    // own window, or a crashed tab, does not end the run).
    const attachMain = async (page: Page) => {
    const started = new Map<Request, number>();
    page.on("request", (r) => started.set(r, Date.now()));
    /** One recorder for finished and failed requests. A response can exist on a "failed" request when the page navigates before reading the body. */
    const record = async (r: Request, failure?: string) => {
      const resp = await r.response().catch(() => null);
      const type = r.resourceType(), status = resp?.status() ?? 0, mime = resp?.headers()["content-type"] ?? "";
      const e: NetEntry = { id: ++reqId, method: r.method(), url: scrubText(r.url(), secrets)!, status, type, ms: Date.now() - (started.get(r) ?? Date.now()), startedAt: new Date(started.get(r) ?? Date.now()).toISOString(), mime };
      const ini = initiators.get(r.url()); if (ini) e.initiator = scrubText(ini, secrets);
      if (failure) e.failure = failure;
      started.delete(r);
      const api = type === "xhr" || type === "fetch";
      if (api || status >= 400 || status === 0) {
        e.requestHeaders = scrubHeaders(await r.allHeaders().catch(() => r.headers()), secrets);
        const pd = r.postData(); if (pd) e.requestBody = scrubText(pd.slice(0, BODY_LIMIT), secrets);
        if (resp) {
          e.responseHeaders = scrubHeaders(await resp.allHeaders().catch(() => resp.headers()), secrets);
          if (TEXTUAL.test(mime) || status >= 400) { const t = await resp.text().catch(() => undefined); if (t !== undefined) e.responseBody = scrubText(t.slice(0, BODY_LIMIT), secrets); }
        }
      }
      net.push(e); inp.emit({ type: "net", entry: e });
      appendSteady(path.join(inp.outDir, "network.jsonl"), JSON.stringify(e) + "\n"); // lets a viewer who reloads mid-run catch up
      // The shared HTTP rule (lane-http.ts): the same answer gives the same finding here and in the walk-through tabs.
      const found = httpFindingFor({ method: e.method, path: new URL(r.url()).pathname, status, type, failure, hasResponse: !!resp, guessed404: guessing });
      if (found) await defect({ ...found, detail: found.kind === "request_failed" ? failure ?? "" : (e.responseBody ?? "").slice(0, 500), requestId: e.id }, true, found.kind === "request_failed" ? undefined : lastClicked);
    };
    // Recording is bookkeeping: whatever goes wrong with one request's record, the test goes on.
    const note = (r: Request, failure?: string) => void record(r, failure).catch((e: Error) => console.warn("[run] one request was not recorded:", e.message.split("\n")[0]));
    page.on("requestfinished", (r) => note(r));
    page.on("requestfailed", (r) => note(r, r.failure()?.errorText ?? "failed"));
    page.on("console", (m) => {
      const t = m.type(), loc = m.location();
      if ((t === "error" || t === "warning") && consoleMsgs.length < 1000 && !(guessing && /Failed to load resource/.test(m.text())))
        consoleMsgs.push({ type: t, text: scrubText(m.text(), secrets)!.slice(0, 2000), at: new Date().toISOString(), source: loc?.url ? scrubText(`${loc.url}:${(loc.lineNumber ?? 0) + 1}`, secrets) : undefined });
    });
    page.on("console", (m) => { if (m.type() === "error" && !/ERR_BLOCKED_BY_CLIENT/.test(m.text()) && !(guessing && /Failed to load resource/.test(m.text()))) void defect({ kind: "console_error", title: `Console error: ${scrubText(m.text(), secrets)!.slice(0, 120)}`, detail: scrubText(m.text(), secrets)!.slice(0, 2000) }, true); }); // the page as it was when the error was logged
    page.on("pageerror", (err) => { if (consoleMsgs.length < 1000) consoleMsgs.push({ type: "exception", text: scrubText(`Uncaught ${err.stack ?? err.message}`, secrets)!.slice(0, 2000), at: new Date().toISOString(), source: /\((https?:[^)]+)\)/.exec(err.stack ?? "")?.[1] }); });
    page.on("pageerror", (err) => void defect({ kind: "page_error", title: `Uncaught exception: ${err.message.slice(0, 120)}`, detail: (err.stack ?? err.message).slice(0, 2000) }));
    watchRoutes(page, onSite, routes);
    page.on("framenavigated", (f) => { if (f === page!.mainFrame()) { pages.add(f.url()); inp.emit({ type: "nav", url: scrubText(f.url(), secrets)! }); } });

    const cdp = await context!.newCDPSession(page);
    cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number }) => {
      cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      const now = Date.now(); if (now - lastFrame < 120) return; lastFrame = now; // ~8 fps is enough to watch
      inp.emit({ type: "frame", data: f.data });
    });
    // Which script made each request (Network panel "Initiator" column).
    cdp.on("Network.requestWillBeSent", (ev: { request: { url: string }; initiator?: { url?: string; lineNumber?: number; stack?: { callFrames?: { url: string; lineNumber: number }[] } } }) => {
      const f = ev.initiator?.stack?.callFrames?.find((c) => c.url), at = f ? `${f.url}:${f.lineNumber + 1}` : ev.initiator?.url ? `${ev.initiator.url}${ev.initiator.lineNumber !== undefined ? `:${ev.initiator.lineNumber + 1}` : ""}` : "";
      if (at) initiators.set(ev.request.url, at);
    });
    await cdp.send("Network.enable").catch(() => {});
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 }).catch(() => {});
    return cdp;
    };
    let cdp = await attachMain(page);
    let reopened = 0;
    /** The main window, reopened at its last address when the site (or a crash) closed it. */
    ensurePage = async () => {
      if (page && !page.isClosed()) return;
      if (reopened >= 3 || !context) throw new Error("the browser window kept closing (3 times); the site closes its own window");
      reopened++;
      const at = [...pages].at(-1) ?? inp.target;
      page = await context.newPage(); cdp = await attachMain(page);
      step(`The browser window was closed (by the site or a crashed tab); reopened it at ${scrubText(at, secrets)}`, "warn");
      await page.goto(at, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    };

    // ---------------- steps ----------------
    // The main window's page timings (latency.json): the latency engine's measurements, judged by core/latency-rules.ts.
    const timings: PageTiming[] = [];
    const open = async (url: string, label: string) => {
      await checkpoint();
      // The site's own data requests are counted from before the navigation: readiness waits for them, not for every
      // connection (an analytics socket or a polling widget never lets "network idle" happen).
      const tracker = trackRequests(page!, site);
      // Retries refused/reset connections, timeouts and waking hosts (502/503/504); a partly loaded page still counts.
      const g = await gotoResilient(page!, url, { attempts: guessing ? 1 : 3, isStopped: () => Date.now() > inp.deadline });
      for (const n of g.notes) step(`${label}: ${n}`, "info");
      if (g.error) step(`${label}: ${g.error.replace(/^page\.goto: /, "")}${guessing ? " (it was only a guess, so that is fine)" : ` (after ${g.attempts} attempts)`}`, guessing ? "info" : "fail");
      const r: Pick<Response, "status"> | null = g.error ? null : g.response ?? { status: () => 0 };
      if (!r) { tracker.stop(); return r; }
      const limit = latencyRules().readyMs.poor;
      const tm = await measurePage(page!, tracker, { where: "main", maxWaitMs: Math.max(limit + 5000, 15_000) });
      const asked = new URL(url).pathname, now = new URL(page!.url()).pathname;
      if (!guessing || r.status() < 400) { timings.push({ ...tm, url: scrubText(tm.url, secrets)! }); writeSteady(path.join(inp.outDir, "latency.json"), JSON.stringify(timings, null, 2)); }
      const fmt = (k: "ttfbMs" | "lcpMs", v?: number) => (v === undefined ? "not reported" : formatMetric(k, v));
      const ready = tm.readyTimeout ? `not ready after ${(tm.maxWaitMs / 1000).toFixed(0)} s (${tm.pending?.length ? `the site's own requests still running: ${tm.pending.slice(0, 2).join(", ")}` : "the page had not finished loading: no load event yet"})` : `ready in ${((tm.readyMs ?? 0) / 1000).toFixed(1)} s`;
      // A guessed page (/login, /cart) that does not exist is information, not a failure of the site.
      step(`${label}: ${asked}${now !== asked ? ` → redirected to ${now}` : ""} (HTTP ${r.status() || "?"}, TTFB ${fmt("ttfbMs", tm.ttfbMs)}, LCP ${fmt("lcpMs", tm.lcpMs)}, ${ready})${guessing && r.status() >= 400 ? " (it was only a guess)" : ""}`, r.status() >= 400 ? (guessing ? "info" : "fail") : "pass");
      await scanErrorUi(); // after the step, so reports list the navigation before the error it led to
      // The readiness rule: not usable within the limit (QA_SLOW_PAGE_MS). A measurement: reported, never a confirmed defect.
      const isSlow = (t: PageTiming) => !!t.readyTimeout || rate("readyMs", t.readyMs ?? 0) === "poor";
      if (r.status() < 400 && isSlow(tm)) {
        // Once is not enough: this computer's connection (or one hiccup) is as likely as the page. Open it again, and time bare connections.
        const again = await measureAgain(page!.context(), page!.url(), site, { isSlow, maxWaitMs: tm.maxWaitMs, deadline: inp.deadline - 30_000 });
        const j = judgeSlowPage(tm, again, await roundTrips(page!.url()).catch(() => []));
        const last = again.at(-1);
        if (j.verdict !== "slow") {
          // The measurement that counts comes last: the fast one, or the slow one marked as not judged.
          timings.push({ ...(j.verdict === "once" ? last! : { ...tm, unreliable: j.reason }), path: tm.path, url: scrubText(tm.url, secrets)! });
          writeSteady(path.join(inp.outDir, "latency.json"), JSON.stringify(timings, null, 2));
          step(j.verdict === "once" ? `Page speed · ${now}: ${j.reason}; a one-time delay, not reported as a defect` : `Page speed · ${now}: not judged, the connection to the site is slow (${j.reason})`, "info");
          return r;
        }
        const t0 = Date.parse(tm.at) - (tm.readyMs ?? tm.maxWaitMs);
        const slowest = net.filter((n) => Date.parse(n.startedAt) >= t0).sort((a, b) => b.ms - a.ms)[0];
        await defect({ kind: "check_failed", title: `Slow page: ${now}`, requestId: slowest?.id, origin: { playbook: "latency", check: "readiness", element: now },
          detail: `Opening ${url}: ${ready} (limit ${limit / 1000} s: the load event and the site's own data requests quiet for 0.5 s). Checked: ${j.reason}. TTFB ${fmt("ttfbMs", tm.ttfbMs)}, FCP ${tm.fcpMs === undefined ? "not reported" : formatMetric("fcpMs", tm.fcpMs)}, LCP ${fmt("lcpMs", tm.lcpMs)}, DOMContentLoaded ${tm.domContentLoadedMs ?? "?"} ms, load ${tm.loadMs ?? "?"} ms.${slowest ? ` Slowest request: ${slowest.method} ${slowest.url} (${(slowest.ms / 1000).toFixed(1)} s, HTTP ${slowest.status}).` : ""}` }, false);
      }
      return r;
    };
    /** An error message the user can see (alert, error toast, inline error) is a defect, highlighted on the screenshot. */
    const scanErrorUi = async () => {
      const ui = await findErrorUi(page!);
      if (ui) await defect({ kind: "ui_error", title: `Error shown on ${new URL(page!.url()).pathname}: "${scrubText(ui.text, secrets)!.slice(0, 90)}"`, detail: scrubText(ui.text, secrets)! }, true, ui.handle);
    };
    const scrollThrough = async () => {
      for (let i = 0; i < 40; i++) {
        await checkpoint();
        const done = await page!.evaluate(() => { window.scrollBy(0, Math.round(window.innerHeight * 0.6)); return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4; }).catch(() => true);
        await page!.waitForTimeout(350);
        if (done) break;
      }
      await page!.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
      const broken = await page!.evaluate(() => Array.from(document.images).filter((im) => im.complete && im.naturalWidth === 0 && im.src && !im.src.startsWith("data:")).map((im) => im.currentSrc || im.src).slice(0, 5)).catch(() => [] as string[]);
      if (broken.length) {
        const img = await page!.evaluateHandle(() => Array.from(document.images).find((im) => im.complete && im.naturalWidth === 0 && im.src && !im.src.startsWith("data:")) ?? null).then((h) => h.asElement(), () => null);
        await defect({ kind: "check_failed", title: `Broken image on ${new URL(page!.url()).pathname}`, detail: broken.join("\n") }, true, img as ElementHandle | null);
      }
      await page!.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    };
    const safeClick = async (loc: ReturnType<Page["locator"]>, what: string) => {
      const text = ((await loc.innerText().catch(() => "")) || (await loc.getAttribute("aria-label").catch(() => "")) || (await loc.getAttribute("value").catch(() => "")) || "").trim();
      if (isIrreversible(text)) { step(`Did not click "${text}" (${what}): looks irreversible`, "warn"); return false; }
      lastClicked = await loc.elementHandle().catch(() => null);
      await loc.click({ timeout: 10_000 });
      await page!.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      await scanErrorUi();
      return true;
    };

    const phase = (p: "plan" | "act" | "verify" | "report") => inp.emit({ type: "phase", phase: p });
    /** UI & UX review of the current page (once per label). */
    const uiReview = async (label: string) => {
      if (!chk.uiReview || uiPages.some((x) => x.label === label) || uiPages.length >= 6) return;
      try {
        const r = await reviewPage(page!, label, inp.outDir, uiPages.length + 1, secrets, { ai: false, deadline: inp.deadline }); // AI ideas come after the flow
        uiPages.push(r);
        const issues = r.checks.filter((c) => c.status === "issue").length;
        step(`UI review · ${label}: ${issues ? `${issues} point(s) to improve` : "no issues found"}${r.suggestions.length ? `, ${r.suggestions.length} suggestion(s)` : ""}`, issues ? "warn" : "pass");
      } catch (e) { step(`UI review · ${label} skipped: ${(e as Error).message.split("\n")[0]}`, "warn"); }
    };
    // ---------------- login / sign-up helpers ----------------
    const loginStepsUsed = () => (steps.some((s) => s.text.startsWith("Step 3 ·")) ? 4 : steps.some((s) => s.text.startsWith("Step 2 ·")) ? 3 : 2);
    /** Messages on screen right now (toasts, alerts, inline errors). */
    const visibleMessages = async (): Promise<string[]> => page!.evaluate(() => {
      const sel = '[role="alert"], [aria-live], .Toastify__toast, [class*="toast" i], [class*="error" i], [class*="alert" i], [class*="message" i], [class*="notification" i]';
      return Array.from(document.querySelectorAll<HTMLElement>(sel)).filter((el) => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4; })
        .map((el) => (el.innerText || "").trim().replace(/\s+/g, " ")).filter((t) => t && t.length < 200);
    }).catch(() => [] as string[]);
    const AUTH_URL = /login|signin|sign-in|register|signup|sign-up|auth|session|user|account/i;
    /**
     * The site's answer to a login/sign-up submit. The auth API's own response wins; on-screen text counts only if it
     * appeared after submitting (a toast already showing, e.g. from a failed product list, is not the login's answer).
     */
    const authAnswer = async (resp: import("playwright").Response | null, before: string[]): Promise<{ message: string; status: number; answered: boolean }> => {
      let apiMsg = "", status = 0;
      if (resp) {
        status = resp.status();
        const body = await resp.text().catch(() => "");
        try {
          const j = JSON.parse(body) as Record<string, unknown>;
          // Sites misspell the key ("mesaage" on the Forever backend): take message-like keys in a fixed order.
          const key = ["message", "error", "msg", "detail"].find((k) => typeof j[k] === "string") ?? Object.keys(j).find((k) => /^m[es]+a+ge?s?$|^err|^msg/i.test(k) && typeof j[k] === "string");
          apiMsg = key ? String(j[key]).trim() : "";
        } catch { /* not JSON */ }
      }
      await page!.waitForTimeout(600); // let the page render its own message
      const fresh = (await visibleMessages()).find((t) => !before.includes(t)) ?? "";
      const message = apiMsg || fresh || (resp ? "" : "The login/sign-up request got no answer within 30 s");
      return { message: scrubText(message.replace(/\s+/g, " ").slice(0, 200), secrets)!, status, answered: !!resp };
    };
    /** Submits and waits up to 30 s for the auth API's response (slow backends are common). */
    const submitAndWait = async (scope: ReturnType<Page["locator"]>, words: RegExp) => {
      const before = await visibleMessages();
      const respP = page!.waitForResponse((r) => r.request().method() === "POST" && AUTH_URL.test(r.url()), { timeout: 30_000 }).catch(() => null);
      await submitIn(scope, words);
      const resp = await respP;
      await settle();
      return authAnswer(resp, before);
    };
    const settle = async () => { await page!.waitForTimeout(2500); await page!.waitForLoadState("networkidle", { timeout: 12_000 }).catch(() => {}); };
    const submitIn = async (scope: ReturnType<Page["locator"]>, words: RegExp) => {
      const btn = scope.locator("button[type=submit], input[type=submit]").first();
      const named = scope.locator("button, input[type=submit]").filter({ hasText: words }).first();
      const target = (await named.count()) ? named : btn;
      if (await target.count()) { lastClicked = await target.elementHandle().catch(() => null); await target.click({ timeout: 10_000 }).catch(() => {}); }
      else await scope.locator("input[type=password]").last().press("Enter").catch(() => {});
    };
    const nameField = () => page!.locator("input[name*=name i]:not([name*=user i]):not([type=email]):not([type=password]), input[placeholder*=name i]:not([type=email]):not([type=password])").first();
    const pwVisible = () => page!.locator("input[type=password]").first().isVisible().catch(() => false);
    /** A form with a name field next to the password is the sign-up form, not the login form. */
    const onSignupForm = async () => (await pwVisible()) && (await nameField().isVisible().catch(() => false));
    /** Gets the login form on screen in login mode (a sign-up form left open from step 1 also has a password field). */
    const openLoginForm = async () => {
      if ((await pwVisible()) && !(await onSignupForm())) return;
      if (await onSignupForm()) {
        const back = page!.getByText(/^\s*(log ?in( here)?|sign ?in( here)?|already have an account\??.*)\s*$/i);
        for (let i = 0; i < Math.min(await back.count(), 4); i++) {
          if (!(await back.nth(i).isVisible().catch(() => false))) continue;
          await back.nth(i).click({ timeout: 5000 }).catch(() => {}); await page!.waitForTimeout(800);
          if (!(await onSignupForm())) { step("Switched the form back to Login"); return; }
        }
      }
      // Still on the sign-up form (or no form): a fresh load of /login starts in login mode.
      await open(new URL("/login", target).toString(), "Opened /login");
      if (await onSignupForm()) step("The login page still shows the sign-up form", "warn");
    };
    /** Server-side trouble worth one more try (slow backends, cold starts, databases that are waking up). */
    const TEMPORARY = /timed? ?out|buffering|ECONN|ETIMEDOUT|temporar|try again|service unavailable|bad gateway|gateway time/i;
    async function attemptLogin(cred: { username: string; password: string }, retried = false): Promise<{ ok: boolean; message: string }> {
      const pw = page!.locator("input[type=password]").first();
      if (!(await pw.count())) return { ok: false, message: "" };
      if (await onSignupForm()) return { ok: false, message: "The page still shows the sign-up form, so the login form could not be used" };
      const form = page!.locator("form").filter({ has: pw }).first();
      const scope = (await form.count()) ? form : page!.locator("body");
      const user = scope.locator("input[type=email], input[name*=email i], input[autocomplete=username], input[name*=user i], input[type=text]").first();
      typedSecret = true;
      await typeInto(user, cred.username); await typeInto(pw, cred.password);
      step("Filled email and password (values hidden)");
      const before = page!.url();
      const ans = await submitAndWait(scope, /^\s*(log ?in|sign ?in|continue|submit)\s*$/i);
      const stillForm = await page!.locator("input[type=password]").first().isVisible().catch(() => false);
      const ok = !stillForm || (page!.url() !== before && !/login|signin/i.test(new URL(page!.url()).pathname));
      if (!ok && !retried && (TEMPORARY.test(ans.message) || ans.status >= 500)) {
        step(`The site's server did not answer the login properly ("${ans.message || `HTTP ${ans.status}`}"); waiting 5 s and trying once more`, "warn");
        await page!.waitForTimeout(5000); await openLoginForm();
        const again = await attemptLogin(cred, true);
        if (again.ok) await defect({ kind: "check_failed", title: `Server timed out on login: ${ans.message.slice(0, 80)}`, detail: `The first login attempt failed with "${ans.message}" (HTTP ${ans.status}); the second attempt 5 s later worked. Users hit this error.` }, false);
        return again;
      }
      return { ok, message: ans.message };
    }
    async function attemptSignup(cred: { username: string; password: string; name?: string }, retried = false): Promise<{ ok: boolean; signedIn: boolean; message: string }> {
      // 1) a "Create account" / "Sign up" switch on the login page, 2) a sign-up link, 3) common sign-up URLs
      const toggle = page!.getByText(/^\s*(create (an )?account|sign ?up( here| now)?|register( here| now)?|new (user|customer)\??.*)\s*$/i).first();
      if (await toggle.count()) { await toggle.click({ timeout: 5000 }).catch(() => {}); await page!.waitForTimeout(800); }
      if (!(await nameField().isVisible().catch(() => false))) {
        const link = page!.locator("a[href*='register' i], a[href*='signup' i], a[href*='sign-up' i]").first();
        if (await link.count()) await safeClick(link, "sign-up link").catch(() => {});
      }
      for (const p of ["/register", "/signup", "/sign-up"]) {
        if (await page!.locator("input[type=password]").first().isVisible().catch(() => false)) break;
        guessing = true; await open(new URL(p, target).toString(), `Tried ${p} (a guess)`); guessing = false;
      }
      const pws = page!.locator("input[type=password]");
      if (!(await pws.count())) return { ok: false, signedIn: false, message: "No sign-up form found" };
      if (!retried) { step("Sign-up form found", "pass"); await uiReview("Sign-up form"); }
      const form = page!.locator("form").filter({ has: pws.first() }).first();
      const scope = (await form.count()) ? form : page!.locator("body");
      typedSecret = true;
      const name = cred.name?.trim() || cred.username.split("@")[0];
      if (await nameField().isVisible().catch(() => false)) await typeInto(nameField(), name);
      await typeInto(scope.locator("input[type=email], input[name*=email i], input[placeholder*=email i]").first(), cred.username).catch(() => {});
      for (let i = 0; i < Math.min(await pws.count(), 2); i++) await typeInto(pws.nth(i), cred.password).catch(() => {}); // password and confirm-password
      step(`Filled name${cred.name ? "" : " (from the email, no saved name)"}, email and password (values hidden)`);
      const before = page!.url(), since = reqId;
      const { message } = await submitAndWait(scope, /^\s*(sign ?up|create( an)? account|register|continue|submit)\s*$/i);
      const formGone = !(await page!.locator("input[type=password]").first().isVisible().catch(() => false));
      const failed = /already|exist|invalid|error|fail|required|weak|must|timed? ?out/i.test(message) && !/success|created|welcome|registered successfully/i.test(message);
      const api = [...net].reverse().find((n) => n.id > since && n.method === "POST" && /register|signup|sign-up|user|account/i.test(n.url));
      const apiOk = !!api && api.status >= 200 && api.status < 300 && !/"success"\s*:\s*false/.test(api.responseBody ?? "");
      if (!apiOk && !retried && (TEMPORARY.test(message) || (api?.status ?? 0) >= 500)) {
        step(`The site's server did not answer the sign-up properly ("${message || `HTTP ${api?.status}`}"); waiting 5 s and trying once more`, "warn");
        await page!.waitForTimeout(5000);
        const again = await attemptSignup(cred, true);
        if (again.ok) await defect({ kind: "check_failed", title: `Server timed out on sign-up: ${message.slice(0, 80)}`, detail: `The first sign-up attempt failed with "${message}"; the second attempt 5 s later worked. Users hit this error.` }, false);
        return again;
      }
      if (failed && !apiOk) return { ok: false, signedIn: false, message };
      const ok = apiOk || formGone || page!.url() !== before || /success|created|welcome/i.test(message);
      return { ok, signedIn: ok && formGone, message };
    }
    stage("Open the site");
    moduleBegin("functional"); // Module 1: the functional pass (explore, pages, journeys, the AI's checks) starts here
    const home = await open(inp.target, "Opened the target");
    if (!home) throw new Error("the target did not load");
    if (home.status() >= 400) await defect({ kind: "http_4xx", title: `Target returned HTTP ${home.status()}`, detail: "" });
    // Build / commit ID, if the site exposes one (meta tags, Next.js build id, a global version), else the main bundle name.
    appBuild = await page.evaluate(() => {
      const meta = Array.from(document.querySelectorAll<HTMLMetaElement>("meta[name]")).find((m) => /^(version|app-version|build|build-id|commit|git-commit|release)$/i.test(m.name))?.content;
      const w = window as unknown as Record<string, unknown>, next = (w.__NEXT_DATA__ as { buildId?: string } | undefined)?.buildId;
      const glob = ["__APP_VERSION__", "APP_VERSION", "__BUILD__", "__COMMIT__"].map((k) => w[k]).find((v) => typeof v === "string") as string | undefined;
      if (meta || next || glob) return `${meta ?? next ?? glob}${next && !meta ? " (Next.js build id)" : ""}`;
      const bundle = Array.from(document.scripts).map((s) => s.src).find((s) => /\/(index|main|app)[-.][A-Za-z0-9_-]{6,}\.js$/.test(s));
      return bundle ? `not exposed by the site; front-end bundle ${bundle.split("/").pop()}` : "not exposed by the site";
    }).catch(() => "not exposed by the site");

    // ---- SETUP: is there a login or sign-up page? The parts to test follow from what the site has ----
    let accountPage: string | undefined; // where the login or sign-up form was found
    if (chk.functional) {
      stage("Check for a login or sign-up page");
      try {
        const found = await lookForAccountForms(page, inp.target, onSite, { isStopped: () => Date.now() > inp.deadline });
        const setup = accountSetup(inp.plan.flows, found, !!inp.credentials);
        inp.plan = { ...inp.plan, flows: setup.flows }; accountPage = found.url;
        step(`${setup.note}${found.url ? ` Found at ${new URL(found.url).pathname}` : ""}`, "info");
      } catch (e) { step(`The check for a login page could not finish (${(e as Error).message.split("\n")[0].slice(0, 120)}); the test goes on as it was set up`, "info"); }
      if (page.url() !== inp.target) await open(inp.target, "Back to the start page");
    }

    // ---- PLAN: the model proposes extra read-only checks for this site (guarded); fixed rules cover the rest ----
    const model = agentModel();
    agent = { used: false, model, calls: 0, dropped: [], plannedChecks: [], goals: [] };
    let hintsShown = 0; // tester messages already written to the step log
    let followed = 0; // tester messages already carried out (or used as the answer to the agent's question)
    const actx: AgentContext = { coverage, workflows: inp.workflows, page, target, onSite, credentials: inp.credentials, data: inp.data, onSecretTyped: () => { typedSecret = true; }, step, checkpoint, deadline: Math.min(inp.deadline, Date.now() + AGENT_BUDGET_MS), report: agent, lastTarget: (h) => { lastClicked = h; },
      onAi: (e) => inp.emit({ type: "ai", ...e }),
      hints: inp.hints ? async () => {
        const h = (await inp.hints!()).map(hintOf).map((x) => ({ ...x, text: scrubText(x.text, secrets)! }));
        for (const x of h.slice(hintsShown)) step(`Your message for the AI: "${x.text}"${x.images?.length ? ` (with ${x.images.length} screenshot${x.images.length === 1 ? "" : "s"})` : ""}`, "info");
        hintsShown = Math.max(hintsShown, h.length);
        return h;
      } : undefined,
      askHelp: inp.hints && inp.ask ? async (question) => {
        const before = (await inp.hints!()).length, mayAsk = before > 0 || phaseLimits(scanProfile(inp.plan.scanProfile).name).askForHints, wait = mayAsk ? helpWaitSeconds(WATCH || before > 0) : 0; // Quick: only when the tester has already written something
        if (!wait) return undefined;
        const q = scrubText(question, secrets)!;
        await inp.ask!(`${q} Type a hint in the chat below (for example "click Login Here first"). I'll wait ${wait} s, then carry on without one.`).catch(() => {});
        step(`AI agent is stuck and asked you for a hint in the chat (waiting up to ${wait} s)`, "warn");
        const th = Date.now();
        try {
        for (const until = Date.now() + wait * 1000; Date.now() < until;) {
          await checkpoint();
          const h = await inp.hints!().catch(() => [] as (string | Hint)[]);
          if (h.length > before) { followed = Math.max(followed, h.length); return scrubText(hintOf(h[h.length - 1]).text, secrets)!; }
          await page!.waitForTimeout(1500);
        }
        step("No hint came in; the AI agent carries on", "info");
        return undefined;
        } finally { extendRun(inp.deadline + (Date.now() - th)); }
      } : undefined,
      takeover: !!inp.hints, // a chat message during the run ends the AI's current task and becomes the next one
      formsAsked: new Set<string>(),
      allowCodOrder: !!inp.plan.allowPlaceOrder, decisions: inp.decisions,
      askInputs: inp.askInputs && inp.inputAnswer ? async (fields, where) => {
        const wait = inputWaitSeconds(WATCH || (inp.hints ? (await inp.hints()).length > 0 : false));
        if (!wait) return undefined;
        const id = `in-${Date.now().toString(36)}`, names = fields.map((f) => f.label);
        await inp.askInputs!({ id, fields, text: `I found ${fields.length} field${fields.length === 1 ? "" : "s"} to fill on ${where}: ${names.join(", ")}. Enter the values in the form below, or type them in the chat separated by commas in this order (use ; or new lines if a value has a comma). Type "skip" to let me choose test values. I'll wait ${wait} s. Payment fields are never filled.` }).catch(() => {});
        step(`AI is asking you for ${fields.length} form value(s) on ${where} in the chat (waiting up to ${wait} s)`, "warn");
        const tw = Date.now();
        try {
        for (const until = Date.now() + wait * 1000; Date.now() < until;) {
          await checkpoint();
          const a = await inp.inputAnswer!(id).catch(() => undefined);
          if (a === null) { step("You skipped the form: the AI fills it only if the task needs it", "info"); return undefined; }
          if (a) {
            // Your values are kept out of logs, prompts, the HAR and the report, like the test account.
            for (const [k, v] of Object.entries(a)) if (v && v.trim().length >= 3) { secrets.push(v.trim()); (actx.data ??= []).push({ name: `input.${k}`, kind: "other", value: v.trim() }); }
            return a;
          }
          await page!.waitForTimeout(1500);
        }
        step("No values came in for the form; the AI carries on", "info");
        return undefined;
        } finally { extendRun(inp.deadline + (Date.now() - tw)); } // the time you took to answer does not count against the run
      } : undefined };
    phase("plan");
    let planning: Promise<void> | undefined;
    // The AI's planned checks are part of functional testing.
    if (model && !chk.functional) { agent.note = "AI checks are part of functional testing, which was not selected for this run"; step(agent.note, "info"); }
    else if (!model) { agent.note = process.env.QA_WEB_AGENT === "0" ? "AI agent turned off (QA_WEB_AGENT=0)" : "AI agent not configured (needs an OpenAI-compatible QA_LLM_BASE_URL and QA_LLM_MODEL, e.g. local Ollama)"; step(`${agent.note}; fixed rules only`, "info"); }
    else {
      // The model plans from a snapshot of the start page while the fixed checks go on (it does not need the browser).
      step(`AI agent (${model}) planning extra checks in the background`);
      await ensurePage();
      const pre = { obs: await observe(page!), shot: await smallShot(page!).catch(() => undefined) }, tp = Date.now(), ag = agent;
      planning = planChecks(actx, inp.plan.flows, pre).then(
        (checks) => { ag.plannedChecks = checks; ag.used = true; step(checks.length ? `AI planned ${checks.length} check(s): ${checks.map((x) => `"${x}"`).join(", ")}` : "AI planned no extra checks", "info"); },
        (e) => { ag.note = e instanceof AgentUnavailable ? `AI agent unavailable: ${e.message}` : `AI planning failed: ${(e as Error).message.slice(0, 120)}`; step(ag.note, "warn"); },
      ).finally(() => sideStage("AI plans extra checks (in the background)", tp));
    }
    phase("act");

    // ---------------- explore every control (the AI QA explore engine), on this same page ----------------
    await exploreSite({ inp, stage, step, browser, sandbox, allowPrivate, onSite, get reqId() { return reqId; }, set reqId(v) { reqId = v; }, secrets, net, defect, moduleStat,
      modulesSel, chk, get page() { return page; }, coverage, get perfPlan() { return perfPlan; }, set perfPlan(v) { perfPlan = v; }, sitePages,
      changedPages, get exploreSignedIn() { return exploreSignedIn; }, set exploreSignedIn(v) { exploreSignedIn = v; } });

    // ---- Quests: the AI plans isolated objectives for THIS site from what discovery found (runs in the background) ----
    let questPlanning: Promise<void> | undefined;
    if (model && chk.functional && agent && !(agent.note ?? "").startsWith("AI agent")) {
      const routes = new Set<string>([...pages].map((u) => { try { return new URL(u).pathname; } catch { return u; } }));
      try { const m = JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { path: string }[] }; for (const p of m.pages ?? []) routes.add(p.path); } catch { /* no walk-through */ }
      if (routes.size >= 2) {
        await ensurePage();
        const pre = { obs: await observe(page!), shot: await smallShot(page!).catch(() => undefined) }, tq = Date.now(), ag = agent;
        questPlanning = planQuests(actx, [...routes], inp.plan.flows, pre).then(
          (qs) => { ag.quests = qs.map((q) => ({ ...q, outcome: "planned", reason: "", bugs: [] })); step(qs.length ? `AI planned ${qs.length} quest(s) for this site: ${qs.map((q) => `${q.id} "${q.goal}" from ${q.startPath}`).join("; ")}` : "AI planned no quests", "info"); },
          (e) => step(`AI quest planning failed: ${(e as Error).message.slice(0, 120)}`, "warn"),
        ).finally(() => sideStage("AI plans quests (in the background)", tq));
      }
    }

    if (inp.plan.flows.includes("public")) {
      stage("Public pages");
      step("Scrolling the home page and checking images");
      await scrollThrough();
      await uiReview(`Start page (${new URL(page.url()).pathname})`);
      const links = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLAnchorElement>("header a[href], nav a[href], footer a[href], a[href]")).map((a) => ({ href: a.href, text: (a.innerText || "").trim() }))).catch(() => []);
      const picks = [...new Map(links.filter((l) => onSite(l.href) && !/log ?out|sign ?out|delete|unsubscribe/i.test(l.text + l.href) && !/\.(pdf|zip|png|jpe?g)$/i.test(l.href))
        .map((l) => { const u = new URL(l.href); u.hash = ""; return [u.pathname, u.toString()] as const; })).entries()]
        .filter(([p]) => p !== target.pathname && p !== "/").slice(0, 4);
      // Links that redirect to a page already checked (e.g. everything -> /login when signed out) are not re-scrolled.
      const checked = new Set([new URL(page.url()).pathname]);
      for (const [, url] of picks) {
        await open(url, "Opened");
        const now = new URL(page.url()).pathname;
        if (checked.has(now)) { step(`Skipped re-checking ${now} (already checked)`); continue; }
        checked.add(now); await scrollThrough();
      }
    }

    if (inp.plan.flows.includes("auth")) {
      stage("Sign-up and login");
      await checkpoint();
      step("Looking for the login form");
      await open(inp.target, "Back to the start page");
      const loginLink = page.locator("a[href*='login' i], a[href*='signin' i], a:has-text('Login'), a:has-text('Log in'), a:has-text('Sign in')").first();
      if (!(await page.locator("input[type=password]").count()) && await loginLink.count()) await safeClick(loginLink, "login link").catch(() => {});
      if (!(await page.locator("input[type=password]").count()) && accountPage && accountPage !== inp.target) await open(accountPage, "Opened the login page found at the start");
      if (!(await page.locator("input[type=password]").count()) && !accountPage) { guessing = true; await open(new URL("/login", target).toString(), "Tried /login (a guess)"); guessing = false; }
      const pw = page.locator("input[type=password]").first();
      if (!(await pw.count()) && accountPage) step("The login form opens from a button on the page: signing in is tested while exploring", "info");
      else if (!(await pw.count())) {
        loginGap = true; login = "failed";
        // With the agent available the defect waits until it has also looked (sites name login "Enter", "Account", ...).
        if (agentModel() && !(agent?.note ?? "").startsWith("AI agent unavailable")) step("No login form found by the fixed rules; the AI agent will look", "warn");
        else { step("No login form found on this site, so login checks are skipped", "warn"); await loginFormMissing(false); }
      }
      else {
        step("Login form found", "pass");
        await uiReview("Login page");
        if (!inp.credentials) step("No test account in the plan: login not attempted");
        else {
          const cred = inp.credentials;
          if (inp.plan.signupFirst) {
            // ---- Step 1: create the account from the login page ("Create account") ----
            step("Step 1 · Create the account (Create account on the login page)");
            const su = await attemptSignup(cred);
            const exists = /already|exist|registered/i.test(su.message) && !/not (be(en)? )?regist|doesn'?t exist/i.test(su.message);
            if (su.ok) step(`Account created${su.message ? ` ("${su.message}")` : ""}`, "pass");
            else if (exists) step(`The site says the account already exists ("${su.message}"); going on to log in with it`, "info");
            else {
              step(`Sign-up did not succeed${su.message ? `: "${su.message}"` : ""}`, "fail");
              await defect({ kind: "check_failed", title: `Sign-up with the test account failed${su.message ? `: ${su.message.slice(0, 80)}` : ""}`, detail: su.message || `No confirmation after submitting the sign-up form on ${page.url()}.` }, true, await page.locator("form").first().elementHandle().catch(() => null));
            }
            if (su.signedIn) {
              step(`The site signed the new account in directly (now at ${new URL(page.url()).pathname}); clearing the session to log in with the same details`);
              await context!.clearCookies().catch(() => {});
              await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* storage blocked */ } }).catch(() => {});
            }
            // ---- Step 2: back to the login page, log in with the same email and password ----
            step("Step 2 · Log in with the account");
            await openLoginForm();
            const r = await attemptLogin(cred);
            if (r.ok) { login = "passed"; step(`Logged in (now at ${new URL(page.url()).pathname})`, "pass"); }
            else {
              login = "failed"; step(`Login did not succeed${r.message ? `: "${r.message}"` : ""}`, "fail");
              await defect({ kind: "check_failed", title: `Login with the test account failed${r.message ? `: ${r.message.slice(0, 80)}` : ""}`, detail: `${r.message ? `The site answered: "${r.message}". ` : ""}Still on ${page.url()} with the password field visible after submitting.` }, true, await page.locator("input[type=password]").first().elementHandle().catch(() => null));
            }
          } else {
            // ---- Step 1: log in with the saved account ----
            step("Step 1 · Log in with the saved test account");
            let r = await attemptLogin(cred);
            if (r.ok) { login = "passed"; step(`Logged in (now at ${new URL(page.url()).pathname})`, "pass"); }
            else {
              const notRegistered = NOT_REGISTERED.test(r.message) && !WRONG_PASSWORD.test(r.message);
              step(`Login did not succeed${r.message ? `: "${r.message}"` : ""}`, notRegistered && inp.plan.allowSignup ? "info" : "fail");
              if (notRegistered && inp.plan.allowSignup) {
                // ---- Step 2: the site says the account does not exist: create it ----
                step("Step 2 · The account is not registered: creating it on the sign-up page");
                const su = await attemptSignup(cred);
                if (!su.ok) {
                  login = "failed";
                  step(`Sign-up did not succeed${su.message ? `: "${su.message}"` : ""}`, "fail");
                  await defect({ kind: "check_failed", title: `Sign-up with the test account failed${su.message ? `: ${su.message.slice(0, 80)}` : ""}`, detail: su.message || `No confirmation after submitting the sign-up form on ${page.url()}.` }, true, await page.locator("form").first().elementHandle().catch(() => null));
                } else {
                  step(`Account created${su.message ? ` ("${su.message}")` : ""}`, "pass");
                  // ---- Step 3: log in with the same account (unless the site already signed us in) ----
                  if (su.signedIn) {
                    // Prove the new account works: clear the site's session, then log in with the same details.
                    step(`The site signed the new account in directly (now at ${new URL(page.url()).pathname}); clearing the session to log in with the same details`);
                    await context!.clearCookies().catch(() => {});
                    await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* storage blocked */ } }).catch(() => {});
                  }
                  {
                    step("Step 3 · Log in with the new account");
                    await openLoginForm();
                    r = await attemptLogin(cred);
                    if (r.ok) { login = "passed"; step(`Logged in with the new account (now at ${new URL(page.url()).pathname})`, "pass"); }
                    else { login = "failed"; step(`Login after sign-up did not succeed${r.message ? `: "${r.message}"` : ""}`, "fail"); await defect({ kind: "check_failed", title: `Login after sign-up failed${r.message ? `: ${r.message.slice(0, 80)}` : ""}`, detail: r.message || `Still on ${page.url()} after submitting.` }, true, await page.locator("input[type=password]").first().elementHandle().catch(() => null)); }
                  }
                }
              } else {
                login = "failed"; loginGap = !r.message; // a message from the site means the form worked; only a silent failure is worth an AI retry
                await defect({ kind: "check_failed", title: `Login with the test account failed${r.message ? `: ${r.message.slice(0, 80)}` : ""}`,
                  detail: `${r.message ? `The site answered: "${r.message}". ` : ""}Still on ${page.url()} with the password field visible after submitting.${notRegistered && !inp.plan.allowSignup ? " The account seems not to be registered; allow sign-up in the intake to create it." : ""}` }, true, await page.locator("input[type=password]").first().elementHandle().catch(() => null));
              }
            }
          }
          // ---- Step 4: the home page as a signed-in user ----
          if (login === "passed") {
            stage("Home page after login");
            step(`Step ${loginStepsUsed()} · Home page after login`);
            await open(inp.target, "Opened the home page");
            await scrollThrough();
            await uiReview("Home page (signed in)");
          }
        }
      }
    }

    if (inp.plan.flows.includes("journey")) {
      stage("Shopping journey");
      await checkpoint();
      if (inp.credentials && login !== "passed") step("Shopping journey skipped: login did not succeed", "warn");
      else {
        await open(inp.target, "Back to the start page");
        const product = page.locator("a[href*='product' i], a[href*='/p/'], a[href*='item' i]").first();
        if (!(await product.count())) { step("No product link found on the start page", "warn"); journeyGap = true; }
        else {
          await safeClick(product, "product"); step(`Opened a product: ${new URL(page.url()).pathname}`, "pass");
          const size = page.locator("button").filter({ hasText: /^\s*(XS|S|M|L|XL|XXL|\d{1,2})\s*$/ }).first();
          if (await size.count()) { await safeClick(size, "size"); step(`Selected size ${(await size.innerText()).trim()}`, "pass"); }
          const add = page.locator("button").filter({ hasText: /add to (cart|bag)/i }).first();
          if (!(await add.count())) { step("No Add to cart button", "warn"); journeyGap = true; }
          else {
            await safeClick(add, "add to cart"); await page.waitForTimeout(1500); step("Clicked Add to cart", "pass");
            const cart = page.locator("a[href*='cart' i]").first();
            if (await cart.count()) await safeClick(cart, "cart"); else { guessing = true; await open(new URL("/cart", target).toString(), "Tried /cart (a guess)"); guessing = false; }
            const hasTotal = await page.getByText(/total|subtotal/i).first().isVisible().catch(() => false);
            step(hasTotal ? "Cart shows a total" : "Cart page has no visible total", hasTotal ? "pass" : "fail");
            if (!hasTotal) await defect({ kind: "check_failed", title: "Cart has no visible total after Add to cart", detail: page.url() });
            step("Stopped at the cart: checkout and placing orders are not automated by the live runner", "info");
          }
        }
      }
    }
    // ---- ACT (fallback): where the fixed selectors found nothing, the agent tries the same goal its own way ----
    // ---- VERIFY: the user's expectation and the AI-planned checks, judged from the page and a screenshot ----
    if (planning) {
      stage("Wait for the AI's planned checks");
      await planning;
    }
    stage("AI tasks and checks");
    await aiPhase({ inp, model, agent, checkpoint, step, actx, moduleStat, get followed() { return followed; }, set followed(v) { followed = v; }, extendRun, phase,
      get loginGap() { return loginGap; }, open, get page() { return page; }, get login() { return login; }, set login(v) { login = v; }, loginFormMissing,
      defect, get exploreSignedIn() { return exploreSignedIn; }, defects, chk, get journeyGap() { return journeyGap; },
      get questPlanning() { return questPlanning; }, uiPages, get ideas() { return ideas; }, set ideas(v) { ideas = v; }, secrets, sideStage,
      get unfollowed() { return unfollowed; }, set unfollowed(v) { unfollowed = v; } });

    // ---- the functional pass is done: the other modules run next, in their order (finish → runModules) ----
    stage("AI summary of the functional pass");
    if (agent.used) await summarize(agent, { host: target.host, pages: pages.size, requests: net.length, defects: defects.map((d) => ({ title: d.title, detail: d.detail.slice(0, 200) })) });
    await page.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
    await cdp.send("Page.stopScreencast").catch(() => {});
    return await finish(defects.length ? "defect_detected" : "completed");
  } catch (e) {
    // The time limit ends the run with what it found so far: a report, not a failure.
    if (e instanceof TimeUp) {
      step("Time limit reached: stopping here. Everything checked so far is in the report.", "warn");
      // The modules after the functional pass still run, each within its own bound, instead of being reported as not
      // tested: they get a few more minutes (finish → runModule, in the fixed order).
      extendRun(Date.now() + 360_000);
      await page?.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
      return await finish(defects.length ? "defect_detected" : "completed");
    }
    // A cancel closes the browser under whatever step is running; that step's "browser has been closed" error is the
    // cancel, not a failure of the run.
    const cancelled = e instanceof Cancelled || await inp.isCancelled().catch(() => false);
    step(cancelled ? "Run cancelled" : `Run stopped: ${(e as Error).message.split("\n")[0]}`, cancelled ? "warn" : "fail");
    await page?.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
    return await finish(cancelled ? "cancelled" : "failed", cancelled ? undefined : (e as Error).message.split("\n")[0]);
  }

  async function finish(outcome: RunSummary["outcome"], error?: string): Promise<RunSummary> {
    // The workflow cache's work in this run (also kept in summary.json → agent.workflows).
    const wf = agent?.workflows;
    if (wf && (wf.replayed || wf.saved)) step(`Workflow cache: ${wf.replayed} task(s) replayed without the AI, ${wf.healed} re-learned by the AI after the site changed, ${wf.saved} learned for the next run`, "info");
    // ---- The testing modules after the functional pass, one after another in the fixed order (core/modules.ts
    // MODULES): Functional (its last part), Performance, Load, API & backend, Security, Visual & responsive,
    // Accessibility, Reliability, Infrastructure, SEO, Cross-browser, Database, then what the user added. ----
    const ok = outcome === "completed" || outcome === "defect_detected";
    if (ok) {
      await runModule("functional", async () => {
      await functionalModule({ inp, step, defect, get context() { return context; }, browser, pages, onSite, net, backend }, routes);
      });
      await runModule("performance", async () => {
      await performanceModule({ inp, sandbox, sitePages, get perfPlan() { return perfPlan; }, changedPages, ledgerPath, rotations, step, extendRun, moduleStat, coverage, defect, interactions });
      });
      await runModule("api", async () => {
        if (inp.plan.apiSpec) step("API & backend · your API description is tested as an additional input, after the other modules", "info");
        const repo = repoEarly ? await repoEarly : undefined;
        if (repo?.ran) step(`Code · ${repo.note}`, (repo.secrets?.length || repo.dependencies?.vulns.length) ? "warn" : "pass");
        else if (repo) step(`Code · not checked: ${repo.note}`, "warn");
        if (!inp.plan.apiSpec) await Promise.race([runContract(repo?.openapi?.[0]), new Promise((r) => setTimeout(r, 90_000))]).catch((e: Error) => step(`API contract · could not be checked: ${e.message.split("\n")[0]}`, "info"));
        if (repo?.ran && repo.routes?.length) await testRepoRoutes(repo);
        // Without a description too: each endpoint's answers learnt from the run and checked (api-shapes.ts).
        const own = new Set([target.hostname, ...backend()]);
        const shapes = checkApiShapes(inp.outDir, target.hostname, net.filter((n) => (n.type === "xhr" || n.type === "fetch") && (() => { try { return own.has(new URL(n.url).hostname); } catch { return false; } })())
          .map((n) => ({ method: n.method, url: n.url, status: n.status, ms: n.ms, mime: n.mime, contentType: n.responseHeaders?.["content-type"], body: n.responseBody })));
        step(`API & backend · answers checked without a description: ${shapes.note}`, shapes.results.some((r) => r.assertions.some((a) => a.status === "FAILED")) ? "warn" : "pass");
        await runPullRequest();
      });
      await runModule("security", async () => {
      await securityModule({ step, get zapEarly() { return zapEarly; }, get page() { return page; }, net, get ideas() { return ideas; }, extendRun, inp, zapStop, sideStage,
        get sec() { return sec; }, set sec(v) { sec = v; }, pages, browser, defect, onSite, repoEarly });
      });
      await runModule("visual", async () => {
        if (ideas) await ideas; // the AI's ideas, written in the background from the screenshots
        const issues = uiPages.reduce((n, x) => n + x.checks.filter((c) => c.status === "issue").length, 0);
        step(uiPages.length ? `Visual & responsive · ${uiPages.length} page(s) reviewed on a phone and a desktop (screenshots taken as the functional pass reached them): ${issues} point(s) to improve, ${uiPages.reduce((n, x) => n + x.suggestions.length, 0)} suggestion(s)` : "Visual & responsive · no page reached a UI review in this run", issues ? "warn" : "pass");
      });
      await runModule("accessibility", async () => {
        const v = (() => { try { return (JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "report.json"), "utf8")) as { ledger?: { accessibility?: { violations?: Record<string, number> } } }).ledger?.accessibility?.violations; } catch { return undefined; } })();
        const n = v ? Object.values(v).reduce((a, b) => a + b, 0) : 0;
        step(v ? `Accessibility · axe-core on every inspected page (run as the functional pass opened them): ${n} rule violation(s)${n ? ` (${Object.entries(v).filter(([, c]) => c).map(([k, c]) => `${c} ${k}`).join(", ")})` : ""}; keyboard, focus and reflow checked in the UI review` : "Accessibility · no page was inspected in this run", n ? "warn" : "pass");
      });
      await runModule("reliability", async () => {
      // Reliability: browser-side fault simulation (resilience.ts); the browser context is still open here.
      if (!context) { step("Reliability · not run: the browser was not open", "info"); return; }
      const urls = [inp.target, ...[...pages].filter((p) => p !== inp.target).slice(0, 1)];
      // Its own context (the signed-in state copied): no other step's tab handling can touch the scenario tabs.
      const rctx = await browser.newContext({ viewport: { width: inp.profile.width, height: inp.profile.height }, storageState: await context.storageState().catch(() => undefined) }).catch(() => undefined);
      const rs = rctx ? await Promise.race([resilienceCheck(rctx, urls, { deadline: Date.now() + 150_000 }), new Promise<[]>((r) => setTimeout(() => r([]), 180_000))]).catch(() => []).finally(() => rctx.close().catch(() => {})) : [];
      writeSteady(path.join(inp.outDir, "reliability.json"), JSON.stringify(rs, null, 2));
      const bad = rs.filter((x) => x.assertions.some((a) => !a.passed && !a.advisory));
      step(`Reliability · ${rs.length} fault scenario(s) simulated in the browser (nothing reached the server): ${bad.length ? `${bad.length} left the page broken (${bad.map((b) => `${b.scenario} on ${b.path}`).join(", ")})` : "the pages kept working"}`, bad.length ? "warn" : "pass");
      });
      await runModule("infrastructure", async () => {
      let queries: Record<string, string> | undefined; try { queries = process.env.QA_PROMETHEUS_QUERIES ? JSON.parse(process.env.QA_PROMETHEUS_QUERIES) : undefined; } catch { /* the defaults */ }
      const tr = await readTelemetry(process.env.QA_PROMETHEUS_URL, new Date(t0), new Date(), { token: process.env.QA_PROMETHEUS_TOKEN, queries }).catch((e: Error) => ({ ran: false, note: `could not be read: ${e.message}`, series: [], findings: [] }));
      writeSteady(path.join(inp.outDir, "telemetry.json"), JSON.stringify(tr, null, 2));
      step(`Infrastructure · ${tr.note}`, tr.findings.length ? "warn" : tr.ran ? "pass" : "info");
      });
      await runModule("seo", async () => {
        if (context && !seoDone) { extendRun(Date.now() + 150_000); await runSeo(Math.min(inp.deadline - 10_000, Date.now() + phaseLimits(scanProfile(inp.plan.scanProfile).name).seoMs)); }
      });
      await runModule("crossBrowser", async () => {
        if (!inp.crossBrowser) { step("Cross-browser · the grid is turned off in Settings or not part of this scan profile", "info"); return; }
        extendRun(Date.now() + inp.crossBrowser.reserveMs);
        const all = sitePages.size ? [...sitePages] : [...pages].map((u) => { try { return new URL(u).pathname; } catch { return u; } });
        // Full retest: the grid covers every page this run (bounded to 30); else the profile's rotating subset.
        const gridCap = inp.plan.fullRetest ? Math.min(all.length, 30) : scanProfile(inp.plan.scanProfile).gridPages;
        const rot = pickPages(all, changedPages, loadLedger(ledgerPath), "grid", gridCap || 4);
        rotations.push(rot); step(`Cross-browser · ${rotationNote(rot, "the grid")}`, "info");
        const found = await inp.crossBrowser.run({ pages: rot.pick.map((x) => new URL(x, inp.target).toString()), network: net.map((n) => ({ method: n.method, url: n.url, status: n.status, failure: n.failure })), step: (t, st) => step(t, st ?? "info"), deadline: Math.max(inp.deadline, Date.now() + inp.crossBrowser.reserveMs) });
        for (const d of found) if (!defects.some((x) => x.title === d.title)) { defects.push(d); inp.emit({ type: "defect", defect: d }); }
        // Only the pages every browser finished: the others come first in the next run.
        const finished = (() => { try { return (JSON.parse(fs.readFileSync(path.join(inp.outDir, "grid.json"), "utf8")) as { pagesChecked?: string[] }).pagesChecked ?? []; } catch { return []; } })();
        saveLedger(ledgerPath, markChecked(loadLedger(ledgerPath), rot.pick.filter((x) => finished.includes(x)), "grid"));
      });
      await runModule("data", async () => {
      // Database integrity (read-only) and infrastructure telemetry: only with the owner's connections; else REQUIRES ACCESS.
      const dr = await dataIntegrity(inp.dataUrl ?? process.env.QA_DATA_DATABASE_URL).catch((e: Error) => ({ ran: false, note: `could not be checked: ${e.message}`, schemas: [], tables: 0, checks: [], findings: [] }));
      writeSteady(path.join(inp.outDir, "data.json"), JSON.stringify(dr, null, 2));
      step(`Database · ${dr.note}`, dr.findings.length ? "warn" : dr.ran ? "pass" : "info");
      });
      if (inp.plan.apiSpec) await runModule("extra", async () => {
        await Promise.race([runContract(), new Promise((r) => setTimeout(r, 90_000))]).catch((e: Error) => step(`API contract · could not be checked: ${e.message.split("\n")[0]}`, "info"));
      });
      // Load comes last: it can slow the site down or make its firewall refuse this computer, and every check above needs answers.
      await runModule("load", async () => {
      // Load: only with the owner's approval record and a profile; otherwise BLOCKED with the reason, nothing sent.
      const prof = inp.plan.loadProfile;
      if (prof) extendRun(Date.now() + prof.durationSeconds * 1000 + 60_000);
      const lr = prof ? await runLoad(inp.target, prof, inp.plan.loadApproval).catch((e: Error) => ({ ran: false, note: e.message } as const)) : { ran: false, note: "Load test blocked: no load profile in the plan (users, duration, pages)" };
      writeSteady(path.join(inp.outDir, "load.json"), JSON.stringify(lr, null, 2));
      step(`Load · ${lr.note}`, lr.ran ? "info" : "warn");
      });
    }
    stopSleepWatch();
    return saveEvidence({ rotations, inp, sitePages, changedPages, stage, coverage, zapStop, get context() { return context; }, get typedSecret() { return typedSecret; },
      browser, sandbox, consoleMsgs, uiPages, channel, defects, net, harTmp, secrets, pages, onSite, step, defect, moduleOrder, moduleLabel, modulesDone, steps,
      startedAt, t0, get login() { return login; }, get agent() { return agent; }, get browserVersion() { return browserVersion; },
      get appBuild() { return appBuild; }, backend, get unfollowed() { return unfollowed; }, get sec() { return sec; }, get warmUpMs() { return warmUpMs; },
      stages }, outcome, error);
  }
}
