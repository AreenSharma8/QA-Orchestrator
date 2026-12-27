import fs from "node:fs";
import { appendSteady, writeSteady } from "@qa/core/files.ts";
import os from "node:os";
import path from "node:path";
import { httpFindingFor, recordLaneHttp } from "./lane-http.ts";
import { chromium, type BrowserContext, type ElementHandle, type Locator, type Page, type Request, type Response } from "playwright";

/** QA_WEB_WATCH=1: runs in a visible, maximized Chrome window, slowed down, typing each field key by key so a person can follow along. */
const WATCH = process.env.QA_WEB_WATCH === "1";
export async function typeInto(loc: Locator, value: string) {
  if (!WATCH) return loc.fill(value);
  await loc.click({ timeout: 5000 }).catch(() => {}); await loc.fill("");
  await loc.pressSequentially(value, { delay: 90 });
}
import { annotatedScreenshot, findErrorUi } from "./annotate.ts";
import { gotoResilient } from "./resilient.ts";
import { measureAgain, measurePage, roundTrips, trackRequests } from "./latency.ts";
import { discoverSpec, evaluate as evaluateContract, probeAuth, type ContractResult } from "./api/contract.ts";
import { checkLinks, collectOffsite, type LinkReport } from "./external-links.ts";
import { checkInputs, type InputPageResult } from "./input-checks.ts";
import { checkFiles, type FilePageResult } from "./file-checks.ts";
import { removeUploads, roundTrip, uploadAllowed, type RoundTripResult } from "./file-roundtrip.ts";
import { activeFormChecks } from "./active-forms.ts";
import { serverInputChecks, type ServerInputResult } from "./server-input.ts";
import { signInFor } from "./access-checks.ts";
import { crossAccountWrite, type CrossWriteResult } from "./cross-account-writes.ts";
import { checkEmailFlow, inboxReachable, triggerEmailForm, type EmailProblem } from "./email-checks.ts";
import { parseRequirements, trace as traceRequirements } from "@qa/core/traceability.ts";
import { buildExploration } from "@qa/core/exploration.ts";
import { FILE_EXT } from "@qa/core/triage.ts";
import { sawBlankPage } from "./blank-view.ts";
import { environmentChecks, type EnvProblem } from "./environment-checks.ts";
import { concurrentEdit, type ConcurrentResult } from "./concurrent.ts";
import { apiUrlsFor, checkApiBetweenAccounts, checkBetweenAccounts, checkLogout, checkRegularAccount, checkSignedOut, linksOf, type AccessResult } from "./access-checks.ts";
import { inputReflection } from "./input-security.ts";
import { resilienceCheck } from "./resilience.ts";
import { runLoad } from "./load.ts";
import { dataIntegrity } from "./db/postgres.ts";
import { readTelemetry } from "./telemetry.ts";
import { SiteCoverageGraph, normalizeRoute } from "@qa/core/coverage-graph.ts";
import { backendHosts } from "@qa/core/triage.ts";
import { casesRun, uniqueFailures } from "@qa/core/coverage.ts";
import { formatMetric, interactionSummary, judgeSlowPage, latencyRules, rate, type InteractionEvent, type PageTiming } from "@qa/core/latency-rules.ts";
import { renderPanels } from "./panels.ts";
import { aiSuggestions, reviewPage, type UiPage } from "./uireview.ts";
import { securityCheck, zapBaseline, type SecResult, type ZapResult } from "./websec.ts";
import { aiPhaseBudget, exploreBudgetMin, lighthouseRuns, scanProfile } from "@qa/core/scan-profile.ts";
import { checksFor, moduleById, selectedModules, MODULES, type ModuleId } from "@qa/core/modules.ts";
import { lighthouseAudit, perfFindings } from "./explore/perf.ts";
import { checkRepo, repoSecurityFindings, type RepoResult } from "./repo-check.ts";
import { checkApiShapes } from "./api-shapes.ts";
import { ledgerFile, loadLedger, markChecked, pickPages, rotationNote, saveLedger, type Rotation } from "@qa/core/page-rotation.ts";
import { seoAudit, seoFindings } from "./seo.ts";
import type { ConsoleMsg } from "@qa/core/evidence.ts";
import { agentModel, AgentUnavailable, hintOf, observe, type FormField, planChecks, planQuests, type TestQuest, runGoal, runGoalWithWorkflows, smallShot, summarize, warmUp, type AgentContext, type AgentGoal, type AgentReport, type DecisionCache, type Hint, type TestDatum } from "./agent.ts";
import { isPrivateHost } from "@qa/core/scope.ts";
import { isIrreversible, NAME_SHIM } from "./discovery/discover.ts";
import type { Defect, LiveEvent, NetEntry } from "@qa/data/bus.ts";
import { scrubHar, scrubHeaders, scrubText } from "@qa/core/scrub.ts";
import type { Plan } from "@qa/core/session.ts";
import type { Profile } from "@qa/core/profiles.ts";
export { PROFILES, type Profile } from "@qa/core/profiles.ts";
/** Reports each interaction's Event Timing entries (duration ≥ 16 ms, the observer's floor) to the run's binding. */
export const INP_SHIM = `(() => { try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (!e.interactionId || !window.__qaInteraction) continue;
  let t = ""; try { const el = e.target; t = (el && ((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || el.textContent || el.tagName) || "").replace(/\\s+/g, " ").trim().slice(0, 60); } catch {}
  window.__qaInteraction({ p: location.pathname, id: e.interactionId, d: Math.round(e.duration), t }); } }).observe({ type: "event", buffered: true, durationThreshold: 16 }); } catch {} })();`;

/**
 * Deterministic live run for a confirmed intake plan (Week 2). Streams CDP screencast frames, every network
 * request (with payloads, scrubbed) and defects as they happen; records a full HAR. Never clicks anything that
 * looks irreversible, never leaves the target site for top-level navigation, and never places an order.
 */
export interface RunInput {
  target: string; plan: Plan; outDir: string; profile: Profile;
  credentials?: { username: string; password: string; name?: string };
  /** A second test account (between-accounts check): account A's pages must not show account B's username. */
  secondCredentials?: { username: string; password: string };
  /** A read-only connection to a test or replica database (Settings → Database), for the data-integrity checks. */ dataUrl?: string;
  data?: TestDatum[];
  isCancelled: () => Promise<boolean>; emit: (e: LiveEvent) => void; deadline: number;
  /** Hints the tester typed into the session chat while the run is going (oldest first), with any screenshots they attached. */
  hints?: () => Promise<(string | Hint)[]>;
  /** The Cross-browser module (the worker's sandboxed grid), run in its place in the module order; it returns its issues. */
  crossBrowser?: { reserveMs: number; run: (x: { pages: string[]; network: { method?: string; url: string; status?: number; failure?: string }[]; step: (text: string, status?: "info" | "pass" | "fail" | "warn") => void; deadline: number }) => Promise<Defect[]> };
  /** When the session was queued (for the queue wait in the timing). */
  queuedAt?: string;
  /** Posts a request for form values to the session chat (id, text, fields). */
  askInputs?: (req: { id: string; text: string; fields: FormField[] }) => Promise<void>;
  /** The tester's answer to a request: values by field key, null when they skipped, undefined while unanswered. */
  inputAnswer?: (id: string) => Promise<Record<string, string> | null | undefined>;
  /** Posts the AI agent's question to the session chat. */
  ask?: (text: string) => Promise<void>;
  /** The workspace the run belongs to (its knowledge: labels and runs are kept per workspace). */
  workspaceId?: string;
  /** Remembered agent decisions for this workspace and site (Phase 5). */
  decisions?: DecisionCache;
  /** The workflow cache for this workspace and site: finished AI tasks replayed without the model, healed when stale. */
  workflows?: import("@qa/core/workflows.ts").WorkflowCache;
}
/**
 * How long a stuck AI agent waits for a tester hint: QA_AGENT_HELP_WAIT_S, else 60 s when someone is watching
 * (visible browser, or the tester already sent a hint in this run) and 0 (no waiting) otherwise.
 */
/** How long the run waits for form values in the chat: QA_INPUT_WAIT_S, else 180 s when someone is watching, else 0 (no asking). */
export function inputWaitSeconds(watching: boolean): number {
  const v = process.env.QA_INPUT_WAIT_S;
  if (v !== undefined && v !== "" && Number.isFinite(Number(v))) return Math.max(0, Math.min(900, Number(v)));
  return watching ? 180 : 0;
}
export function helpWaitSeconds(watching: boolean): number {
  const v = process.env.QA_AGENT_HELP_WAIT_S;
  if (v !== undefined && v !== "" && Number.isFinite(Number(v))) return Math.max(0, Math.min(600, Number(v)));
  return watching ? 60 : 0;
}
export interface RunSummary {
  outcome: "completed" | "defect_detected" | "cancelled" | "failed"; startedAt: string; finishedAt: string; durationMs: number;
  pages: string[]; requests: number; failedRequests: number; defects: number; har?: string; final?: string; error?: string;
  steps: { text: string; status: string; at: string }[]; login?: "passed" | "failed" | "skipped"; profile: string; agent?: AgentReport;
  browser?: string; appBuild?: string; trace?: string; traceNote?: string; console?: string;
  /** The machine the browser ran on and the window size, as the bug reports state them. */ os?: string; viewport?: string;
  /** The site's own backend on other addresses (counted as first-party by the API checks and the registry). */ backendHosts?: string[];
  uiPages?: number; security?: { findings: number; high: number; medium: number; zapRan: boolean; note: string };
  timing?: RunTiming;
  /** Tester messages that came in too late to be carried out (a rerun from the chat includes them). */
  unfollowed?: string[];
  /** The defect registry after this run (unique defects, by status and severity; one source for every screen and report). */
  registry?: import("@qa/data/registry.ts").RegistryCounts;
  /** The scan profile the run used (quick, standard, full): runs are compared only within the same profile. */
  scanProfile?: string;
}
/** How long each part of the run took, and the model calls (count, total, average, slowest, with an image or not). */
export interface RunTiming {
  queuedMs?: number; warmUpMs?: number;
  stages: { name: string; startedAt: string; ms: number; parallel?: boolean }[];
  ai: { calls: number; totalMs: number; avgMs: number; withImage: number; textOnly: number; interrupted: number; slowest?: { kind: string; ms: number } };
}
class Cancelled extends Error {}
/** The run's time limit: the run stops and reports what it found (not a failure). */
class TimeUp extends Error {}
const BODY_LIMIT = 64 * 1024;
/** Site answers that mean "this email has no account" (sign-up allowed) vs "wrong password" (never sign up). */
const NOT_REGISTERED = /not (be(en)? )?regist|doesn'?t exists?|does not exist|not exist|not found|no (such )?(user|account)|user.{0,20}exist|account.{0,20}exist|unknown (user|email)/i;
const WRONG_PASSWORD = /(wrong|incorrect|invalid) (password|credentials)|password (is )?(wrong|incorrect)/i;
const AGENT_BUDGET_MS = Number(process.env.QA_AGENT_BUDGET_S ?? 480) * 1000; // all AI steps of one run
const TESTER_BUDGET_MS = Number(process.env.QA_TESTER_BUDGET_S ?? 300) * 1000; // each batch of tester instructions gets at least this much AI time
/** Time spent waiting for the tester and their instructions can lengthen a run, up to this cap from its start. */
const RUN_MAX_MS = Number(process.env.QA_WEB_RUN_MAX_S ?? 2700) * 1000;
/** An "anything to check?" answer written as steps to carry out ("click…", "go to… then…", several lines) runs as a task, not a pass/fail check. */
export const looksLikeSteps = (t: string) => /\n\s*\S/.test(t.trim()) || /→|->|\bthen\b/i.test(t) || /^\s*[-*\d.)\s]*(click|go|open|select|choose|add|proceed|fill|enter|type|navigate|move|scroll|log ?in|sign ?(in|up)|search|check ?out|buy|pick)\b/i.test(t);
const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;

/**
 * Whether a request belongs to the given page's main frame. Request.frame() throws for a navigation issued before its
 * frame exists (a link opening a new window or tab): that request is not the main frame's, so the answer is false.
 */
function isMainFrame(r: Request, p: Page | undefined): boolean {
  if (!p) return false;
  try { return r.frame() === p.mainFrame(); } catch { return false; }
}

export async function liveRun(inp: RunInput): Promise<RunSummary> {
  const t0 = Date.now(), startedAt = new Date().toISOString();
  /** Moves the run's time limit later (time spent waiting for the tester, their instructions), never past RUN_MAX_MS. */
  const extendRun = (until: number) => { inp.deadline = Math.max(inp.deadline, Math.min(t0 + RUN_MAX_MS, until)); };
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
  const channel = process.env.QA_BROWSER_CHANNEL || (WATCH ? "chrome" : undefined);
  let channelNote = "";
  const browser = await chromium.launch({ headless: !WATCH, ...(channel ? { channel } : {}), ...(WATCH ? { slowMo: 200, args: ["--start-maximized"] } : {}) })
    .catch((e: Error) => { channelNote = channel ? ` (${channel} could not start: ${e.message.split("\n")[0].slice(0, 80)}; used Playwright's Chromium)` : ""; return chromium.launch({ headless: !WATCH, ...(WATCH ? { slowMo: 200, args: ["--start-maximized"] } : {}) }); });
  const harTmp = path.join(inp.outDir, "network.raw.har");
  let context: BrowserContext | undefined, page: Page | undefined;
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
    browserVersion = `${channel === "msedge" && !channelNote ? "Microsoft Edge" : channel === "chrome" && !channelNote ? "Google Chrome" : "Chromium"} ${browser.version()} (${WATCH ? "visible window" : "headless"})${channelNote}`;
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false }).catch(() => {});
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
        const before = (await inp.hints!()).length, wait = helpWaitSeconds(WATCH || before > 0);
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
    if (inp.plan.flows.includes("explore")) {
      stage("Explore every control");
      const { exploreGraph } = await import("./explore/crawl.ts");
      const { TestData } = await import("./explore/data.ts");
      const R = await import("./explore/report.ts");
      const dir = path.join(inp.outDir, "explore");
      let stopped = false;
      const poll = setInterval(() => { void inp.isCancelled().then((c) => { if (c) stopped = true; }, () => {}); }, 2000);
      try {
        step(`Explore · signing in ${inp.credentials ? "with the test account" : "with a new test account it creates"}, then acting on every control once, with checks after each action`);
        // The knowledge store (Postgres, as the app's database): what earlier runs learnt about this site, reused here,
        // and this run's verified results saved afterwards.
        const L = await import("./explore/learn.ts");
        const K = process.env.DATABASE_URL ? await import("@qa/data/knowledge.ts").then((m) => m.openKnowledge({ postgres: true })).catch(() => undefined) : undefined;
        const knowledge = K ? await L.classifierFor(K, inp.workspaceId ?? "", L.siteOf(inp.target)).catch(() => undefined) : undefined;
        if (knowledge) step(`Explore · knowledge: ${knowledge.known} label(s) known for ${L.siteOf(inp.target)} (${knowledge.human} set by people, ${knowledge.verified} verified)`);
        const startedAt = new Date();
        // WICE: pages recorded by earlier runs (reused while unchanged), and fresh contexts for the worker lanes and for
        // verification, with this run's own scope blocking (private hosts, leaving the site).
        const domain = L.siteOf(inp.target);
        // Full retest (release sign-off): no page is reused, so every page is inspected fresh this run.
        const previousPages = K && !inp.plan.fullRetest ? (await K.pages(inp.workspaceId ?? "", domain).catch(() => [])).map((x) => ({ path: x.path, pageId: x.pageId, fingerprint: x.fingerprint, inventory: x.inventory as import("./explore/survey.ts").PageInventory, results: x.results as Record<string, string> | undefined, since: x.updatedAt, runId: x.runId })) : [];
        if (inp.plan.fullRetest) step("Full retest · every page is re-inspected this run (unchanged pages are not reused)", "info");
        if (previousPages.length) step(`Explore · ${previousPages.length} page(s) known from earlier runs: unchanged ones are reused, not inspected again`);
        const openContext = async (oc: { storageState?: unknown }) => {
          const c = await browser.newContext({ viewport: { width: inp.profile.width, height: inp.profile.height }, isMobile: inp.profile.mobile, hasTouch: inp.profile.mobile, locale: "en-US", timezoneId: "UTC", ...(oc.storageState ? { storageState: oc.storageState as never } : {}) });
          await c.addInitScript(NAME_SHIM);
          let lp: Page | undefined;
          await c.route("**/*", (route) => {
            try { // never throws: an error here would end the worker process
              const r = route.request(); let host = "";
              try { host = new URL(r.url()).hostname; } catch { return route.continue().catch(() => {}); }
              if (/^(data|blob):/.test(r.url())) return route.continue().catch(() => {});
              if (isPrivateHost(host) && !allowPrivate) return route.abort("blockedbyclient").catch(() => {});
              if (r.isNavigationRequest() && isMainFrame(r, lp) && !onSite(r.url())) return route.abort("blockedbyclient").catch(() => {});
              return route.continue().catch(() => {});
            } catch { return route.continue().catch(() => {}); }
          });
          lp = await c.newPage();
          // The walk-through lanes report HTTP errors too (4xx/5xx and dropped requests), not only the main window.
          // Successful API calls are kept (light, no bodies) as evidence of coverage: a fixed endpoint is resolved
          // only when a run called it again and it answered fine.
          recordLaneHttp(lp, {
            nextId: () => ++reqId, onSite, bodyLimit: BODY_LIMIT, scrub: (t) => scrubText(t, secrets)!, scrubHeaders: (h) => scrubHeaders(h, secrets) ?? {},
            onEntry: (e) => { net.push(e as NetEntry); inp.emit({ type: "net", entry: e as NetEntry }); appendSteady(path.join(inp.outDir, "network.jsonl"), JSON.stringify(e) + "\n"); },
            onDefect: (d) => defect(d, false),
          });
          return { page: lp, close: () => c.close() };
        };
        let lastWice = 0;
        let wiceLater: ReturnType<typeof setTimeout> | undefined;
        const wice = (pg: import("./explore/graph.ts").ExploreGraph) => {
          // At most one update a second, and the last one is always sent (a trailing update after a quiet second).
          if (Date.now() - lastWice < 1000) { clearTimeout(wiceLater); wiceLater = setTimeout(() => wice(pg), 1100); return; }
          clearTimeout(wiceLater); lastWice = Date.now();
          const acted = pg.states.reduce((n, st) => n + st.elements.filter((e) => e.status === "acted" || e.status === "covered").length, 0);
          moduleStat("functional", { "pages": pg.survey?.siteMap?.pages.length ?? 0, "checked this run": pg.survey?.siteMap?.pages.filter((x) => !x.light && !x.reused).length ?? 0, "controls explored": acted, "explorer steps": pg.steps });
          const m = pg.survey?.siteMap, res = pg.survey?.results ?? [], cs = pg.survey?.cases ?? [];
          inp.emit({ type: "wice", progress: { pages: m?.pages.length ?? 0, inspected: m?.pages.filter((p) => !p.light).length ?? 0, light: m?.pages.filter((p) => p.light).length ?? 0, reused: m?.pages.filter((p) => p.reused).length ?? 0,
            // Checked in this run (reused = unchanged since the last run, not opened again), and failures per distinct problem.
            inspectedNow: m?.pages.filter((p) => !p.light && !p.reused).length ?? 0, problems: uniqueFailures(res).problems, casesRun: casesRun(res).cases,
            elements: pg.states.reduce((n, s) => n + s.elements.length, 0), components: m?.components?.length ?? 0, cases: cs.length, executed: res.filter((r) => r.result !== "skipped").length,
            passed: res.filter((r) => r.result === "pass").length, failed: res.filter((r) => r.result === "fail").length, skipped: res.filter((r) => r.result === "skipped").length,
            deferred: cs.filter((c) => c.decision?.outcome === "DEFER").length, a11y: cs.filter((c) => c.type === "a11y").length, ms: pg.ms } });
        };
        // The scan profile fixes the amount of work (env settings still override, for experiments).
        const prof = scanProfile(inp.plan.scanProfile);
        step(`Scan profile: ${prof.label} — ${prof.summary}`);
        step(`Testing modules: ${[...modulesSel].map((m) => moduleById(m)?.label ?? m).join(", ")}`);
        // Time kept for the modules that run after the walk-through (SEO, the security check), as for Lighthouse.
        const endReserve = (chk.seo ? 90_000 : 0) + (inp.plan.flows.includes("security") ? 120_000 : 0);
        // Full retest keeps enough time for Lighthouse on more pages (up to 20); otherwise the profile's few key pages.
        const lhPages = !chk.lighthouse || process.env.QA_LIGHTHOUSE === "0" ? 0 : Math.max(0, Math.min(inp.plan.fullRetest ? 20 : 10, Number(process.env.QA_LIGHTHOUSE_PAGES ?? (inp.plan.fullRetest ? 20 : prof.lighthousePages)))), lhReserve = lhPages * (15_000 + 20_000 * Math.max(1, Math.min(5, Number(process.env.QA_LIGHTHOUSE_RUNS ?? 3))));
        const g = await exploreGraph(page, inp.target, {
          coverage, auditNewStates: chk.a11y, openContext, workers: Number(process.env.QA_WORKERS ?? prof.workers), previousPages, maxPages: Number(process.env.QA_SURVEY_MAX_PAGES ?? prof.maxPages), regressionDir: path.join(dir, "regression"),
          maxSteps: chk.functional ? prof.maxSteps : 0, maxDepth: prof.maxDepth, checks: { a11y: chk.a11y, functional: chk.functional },
          // Without functional testing: pages are checked as a visitor (no account, no journey, no orders).
          ...(chk.functional ? {} : { site: false as const }),
          onAgents: (a) => inp.emit({ type: "agents", agents: a }),
          // Lighthouse (QA_LIGHTHOUSE=0 turns it off) audits QA_LIGHTHOUSE_PAGES key pages before logging out: the
          // explore phase stops that much earlier (about 40 s a page) so the audits fit in the run's time.
          isStopped: () => stopped || Date.now() > inp.deadline - 60_000 - lhReserve - endReserve,
          // The explorer's own budget (core/scan-profile.ts), within what the run has left.
          maxMinutes: Math.max(2, Math.min(exploreBudgetMin(scanProfile(inp.plan.scanProfile).name, process.env, previousPages.length), Math.floor((inp.deadline - lhReserve - endReserve - Date.now()) / 60_000) - 2)),
          ...(lhPages ? { lighthouse: { pages: lhPages, deadline: inp.deadline - 30_000, defer: true } } : {}), // audited in the Performance phase
          log: (l) => step(`Explore · ${l}`, /check\(s\) failed/.test(l) ? "fail" : "info"),
          classifier: knowledge?.classifier, survey: true,
          signIn: !chk.functional ? undefined : inp.credentials ? { mode: "account", email: inp.credentials.username, password: inp.credentials.password, name: inp.credentials.name, signup: inp.plan.signupFirst ? "first" : inp.plan.allowSignup ? "if_missing" : undefined } : { mode: "signup" },
          data: new TestData(), evidenceDir: path.join(dir, "evidence"),
          onProgress: (pg) => { wice(pg); try { fs.mkdirSync(dir, { recursive: true }); writeSteady(path.join(dir, "report.partial.md"), R.reportMarkdown(R.buildReport(pg))); } catch { /* best effort */ } }, orders: inp.plan.testPayments ? "auto" : inp.plan.allowPlaceOrder ? "cod" : "off",
        });
        fs.mkdirSync(dir, { recursive: true });
        const report = R.buildReport(g);
        writeSteady(path.join(dir, "report.json"), JSON.stringify(report, null, 2));
        writeSteady(path.join(dir, "report.md"), R.reportMarkdown(report));
        writeSteady(path.join(dir, "decisions.jsonl"), R.decisions(g));
        writeSteady(path.join(dir, "graph.json"), JSON.stringify(g, null, 2));
        if (g.perf) writeSteady(path.join(dir, "lighthouse.json"), JSON.stringify(g.perf, null, 2));
        perfPlan = g.perfPlan;
        // Every page of the site map, and the ones that changed (or are new) since the last run: Lighthouse and the
        // cross-browser grid check those first (core/page-rotation.ts).
        for (const pg of g.survey?.siteMap?.pages ?? []) if ((pg.status ?? 200) < 400) { sitePages.add(pg.path); if (!pg.reused) changedPages.add(pg.path); }
        const { writeSurveyFiles } = await import("./explore/survey.ts");
        if (writeSurveyFiles(dir, g.survey).length) step(`Explore · walk-through: ${g.survey!.siteMap?.pages.length ?? 0} page(s) in the site map; ${g.survey!.results.filter((r) => r.result === "pass").length} of ${g.survey!.cases.length} test case(s) passed`, g.survey!.results.some((r) => r.result === "fail") ? "warn" : "pass");
        if (report.ledger) { const l = report.ledger; inp.emit({ type: "wice", progress: { pages: l.pages.discovered, inspected: l.pages.inspected, light: l.pages.light, reused: l.pages.reused, inspectedNow: l.pages.inspectedNow, problems: l.tests.problems, casesRun: l.tests.casesRun, elements: l.elements.discovered, components: l.components.shared, cases: l.tests.planned, executed: l.tests.executed, passed: l.tests.passed, failed: l.tests.failed, skipped: l.tests.skipped, deferred: l.tests.deferred, a11y: l.accessibility.violations.critical + l.accessibility.violations.serious + l.accessibility.violations.moderate + l.accessibility.violations.minor, confirmed: l.findings.confirmed, suspected: l.findings.suspected, notReproduced: l.findings.not_reproduced, unverified: l.findings.unverified, regression: l.regression.written, ms: g.ms } }); }
        if (K) {
          try {
            const r = await L.recordRun(K, g, { workspaceId: inp.workspaceId ?? "", startedAt }); step(`Explore · knowledge: run saved to the database (${r.verified} verified label(s) learnt)`);
            if (g.survey?.pagesToSave?.length) { await K.savePages(inp.workspaceId ?? "", domain, g.survey.pagesToSave.map((x) => ({ ...x, runId: r.runId }))); step(`Explore · knowledge: ${g.survey.pagesToSave.length} page(s) remembered for the next run (an unchanged page is reused, not inspected again)`); }
          } catch (e) { step(`Explore · knowledge: could not save the run (${(e as Error).message.slice(0, 120)})`, "warn"); } finally { await K.close().catch(() => {}); }
        }
        fs.rmSync(path.join(dir, "report.partial.md"), { force: true }); // the full report replaces it
        for (const f of g.findings ?? []) {
          const shot = f.screenshot ? path.relative(inp.outDir, f.screenshot).split(path.sep).join("/") : undefined;
          const title = f.playbook === "site" && f.check === "login_gate" ? `Opens without signing in: ${f.elementName}`
            : f.playbook === "journey" ? `Journey · ${(f.description ?? f.check).slice(0, 70)}: ${(f.actual ?? "").slice(0, 70)}`
            : f.playbook === "test_case" ? `Test case ${(f.description ?? f.check).slice(0, 80)}: ${(f.actual ?? "").slice(0, 70)}`
            : f.playbook === "survey" ? `Sign-up · ${(f.description ?? f.check).slice(0, 60)}: ${(f.actual ?? "").slice(0, 80)}`
            : f.playbook === "perf" ? `Page speed · ${f.elementName}: ${(f.actual ?? "").slice(0, 110)}`
            : `Explore: ${f.playbook}/${f.check} failed on "${(f.elementName ?? "").slice(0, 60)}"`;
          const v = f.verification, reg = f.regression?.file ? path.relative(inp.outDir, f.regression.file).split(path.sep).join("/") : undefined;
          const vtext = v ? `\nVerification: ${{ confirmed: "Confirmed", suspected: "Suspected", not_reproduced: "Not reproduced", unverified: "Unverified" }[v.label]} — ${v.note}${reg ? `\nRegression test: ${reg}` : ""}` : "";
          const impact = f.playbook === "a11y" ? /\((critical|serious|moderate|minor)\)/.exec(f.actual ?? "")?.[1] : undefined;
          const extra = { ...(v ? { verification: v.label, verificationNote: v.note } : {}), ...(reg ? { regression: reg } : {}),
            origin: { playbook: f.playbook, check: f.check, ...(f.elementName ? { element: f.elementName } : {}), ...(impact ? { impact } : {}) } };
          await defect(f.kind === "fail"
            ? { kind: "check_failed", title, detail: `${f.description ?? ""}\nExpected: ${f.expected}\nGot: ${f.actual}${vtext}`.trim(), url: f.url, ...(shot ? { screenshot: shot, highlighted: true } : {}), ...extra }
            : { kind: "check_failed", title: `Explore: missing ${f.description ?? f.check}`, detail: `The ${f.playbook} playbook expects this. ${f.actual}.${vtext}${shot ? "\nScreenshot: the start page the run searched from (nothing to ring: the content is not there)." : ""}`, url: f.url, ...(shot ? { screenshot: shot } : {}), ...extra }, false);
        }
        const c = report.summary;
        exploreSignedIn = !!g.signIn?.ok;
        step(`Explore · done: ${c.elements.pass} element(s) passed, ${c.elements.fail} failed, ${c.elements.skipped} skipped; ${c.failedChecks} failed check(s), ${c.absent} missing; coverage ${c.coverage.percent}%${g.signIn ? `; ${g.signIn.note}` : ""}`, c.failedChecks ? "fail" : "pass");
      } catch (e) { step(`Explore stopped: ${(e as Error).message.split("\n")[0].slice(0, 200)}`, "warn"); }
      finally { clearInterval(poll); }
    }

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
      if (!(await page.locator("input[type=password]").count())) { guessing = true; await open(new URL("/login", target).toString(), "Tried /login (a guess)"); guessing = false; }
      const pw = page.locator("input[type=password]").first();
      if (!(await pw.count())) {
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
    // The AI phase's budget (core/scan-profile.ts aiPhaseBudget) starts now and covers everything the AI does here:
    // the fallback login and journey tasks, the planned checks and the quests. Your own chat messages are exempt.
    const aiBudget = aiPhaseBudget(scanProfile(inp.plan.scanProfile).name), aiEnd = Date.now() + aiBudget.phaseMs;
    const aiLeft = () => aiEnd - Date.now();
    const agentOk = () => !!model && !(agent!.note ?? "").startsWith("AI agent unavailable");
    let stop = false;
    const runOne = async (g: AgentGoal) => {
      if (stop || !agentOk()) return undefined;
      await checkpoint();
      const mine = g.origin === "user" || g.id.startsWith("G-tester"); // the tester's own messages are not cut short
      if (!mine) {
        if (aiLeft() < 10_000) { step(`AI ${g.kind === "task" ? "task" : "check"} not run: the AI phase's ${Math.round(aiBudget.phaseMs / 60_000)} min budget is used (QA_AI_PHASE_S): ${g.text.slice(0, 80)}`, "info"); return undefined; }
        actx.deadline = Math.min(actx.deadline > Date.now() ? actx.deadline : inp.deadline, aiEnd); // never past the phase's end
      }
      step(g.id.startsWith("G-tester") ? `AI is now following your message${g.text.includes(" Then: ") ? "s" : ""}` : `AI ${g.kind === "task" ? "task" : "check"}: ${g.text}`);
      try { const r = await runGoalWithWorkflows(actx, g); agent!.goals.push(r); moduleStat("functional", { "AI tasks and checks done": agent!.goals.length }); return r; }
      catch (e) { if (e instanceof AgentUnavailable) { agent!.note = `AI agent unavailable: ${e.message}`; step(agent!.note, "warn"); stop = true; return undefined; } throw e; }
    };
    /** A task's result is decided by a fixed check, not by the model: "done" must be confirmed, and a task that ran out of steps still counts if the check passes. */
    const confirmTask = async (r: Awaited<ReturnType<typeof runOne>>, check: () => Promise<boolean>, what: string) => {
      if (!r) return false;
      const ok = await check().catch(() => false);
      if (r.outcome !== "done") {
        if (ok) { r.reason = `${what} confirmed by a fixed check (the agent did not say done: ${r.reason})`; r.outcome = "done"; step(`AI task reached its goal, confirmed by a fixed check: ${what}`, "pass"); return true; }
        step(`AI task not completed (${r.outcome}): ${r.reason}`, "warn"); return false;
      }
      if (!ok) { r.outcome = "gave_up"; r.reason = `the agent said done, but ${what} could not be confirmed`; }
      step(ok ? `AI task done and confirmed: ${what}` : `AI task claimed done, not confirmed: ${what}`, ok ? "pass" : "warn");
      return ok;
    };
    /**
     * The tester's chat messages are instructions: everything not yet carried out becomes one task (in the order sent)
     * and runs now. A newer message ends it and the newer batch runs instead. Returns true when any ran.
     */
    let tookOver = false;
    /** What the AI is told about orders: only Cash on Delivery, and only when the run allows it. */
    const orderRule = inp.plan.allowPlaceOrder ? "If the steps ask to place the order, choose Cash on Delivery first, then click Place Order; never pay by card or UPI." : "Never place an order or pay.";
    const followTester = async (): Promise<boolean> => {
      if (!actx.hints || stop || !agentOk()) return false;
      let ran = false;
      for (let round = 0; round < 12; round++) {
        const all = (await actx.hints()).map(hintOf);
        if (all.length <= followed) break;
        const fresh = all.slice(followed), earlier = all.slice(Math.max(0, followed - 3), followed);
        followed = all.length; ran = tookOver = true;
        extendRun(Date.now() + TESTER_BUDGET_MS + 240_000); // room for the instructions, then security and the report
        actx.deadline = Math.max(actx.deadline, Math.min(inp.deadline - 180_000, Date.now() + TESTER_BUDGET_MS));
        phase("act");
        const text = `Do what the tester asks${fresh.length > 1 ? ", in this order" : ""}: ${fresh.map((h) => h.text.trim()).join(" Then: ")}${earlier.length ? ` (Earlier messages, for context only: ${earlier.map((h) => h.text.trim()).join(" / ")})` : ""}. ${orderRule} Finish with done when it is done.`;
        const r = await runOne({ id: `G-tester-${followed}`, kind: "task", origin: "user", text, instruction: fresh.length === 1 ? fresh[0].text.trim() : undefined });
        if (!r) break;
        if (r.outcome === "replaced") { step("Newer messages came in; the AI follows those instead", "info"); continue; }
        step(r.outcome === "done" ? `Your instructions are done${r.reason ? `: ${r.reason}` : ""}` : `The AI could not finish your instructions (${r.outcome.replace("_", " ")}): ${r.reason}`, r.outcome === "done" ? "pass" : "warn");
      }
      return ran;
    };
    let aiLogin = false;
    if (agentOk()) {
      agent.used = true;
      await followTester(); // messages sent while the fixed steps ran
      if (loginGap && inp.credentials) {
        await open(inp.target, "Back to the start page for the AI login");
        const before = page!.url();
        const r = await runOne({ id: "G-login", kind: "task", origin: "fallback", text: "Log in with the test account: open the login form if needed, fill it with {{username}} and {{password}} and submit it." });
        aiLogin = await confirmTask(r, async () => { await page!.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {}); return !(await page!.locator("input[type=password]").isVisible().catch(() => false)) && page!.url() !== before; }, "signed in (password field gone)");
        if (aiLogin) login = "passed";
        else if (!(await page!.locator("input[type=password]").count().catch(() => 0))) await loginFormMissing(true);
      } else if (loginGap) {
        await open(inp.target, "Back to the start page to find the login form");
        const r = await runOne({ id: "G-login-form", kind: "task", origin: "fallback", text: "Find and open the page with the login form (email or username and password). Do not fill it or submit it." });
        const found = await confirmTask(r, async () => page!.locator("input[type=password]").first().isVisible(), "login form shown (password field visible)");
        if (found) step(`Login form found by the AI agent at ${new URL(page!.url()).pathname}`, "pass"); else await loginFormMissing(true);
      }
      // Order under the time budget: the user's own expectation first, then the journey fallback, then the AI-planned checks.
      const verify = async (g: AgentGoal) => {
        if (stop) return;
        await followTester();
        if (tookOver && g.origin === "plan") return; // the tester is directing the AI: its own checks are skipped
        phase("verify");
        await open(inp.target, `Back to the start page for the check "${g.text.slice(0, 60)}"`);
        let r = await runOne(g); if (!r) return;
        if (r.outcome === "fail" && sawBlankPage(r.reason)) { // the page had not appeared yet: looked at again, and never judged from an empty view
          await open(inp.target, "The AI saw an empty page: opening it again"); await page!.waitForTimeout(2000);
          r = await runOne(g); if (!r) return;
          if (r.outcome === "fail" && sawBlankPage(r.reason)) { step(`AI check not judged: "${g.text}" (the page view stayed empty)`, "warn"); return; }
        }
        if (r.outcome === "replaced") { step(`AI check stopped: you sent new instructions`, "info"); await followTester(); return; }
        step(`AI check ${r.outcome}: "${g.text}" — ${r.reason}`, r.outcome === "pass" ? "pass" : r.outcome === "fail" ? "fail" : "warn");
        if (r.outcome === "fail") {
          const h = r.evidenceIndex ? await page!.locator(`[data-qa-i="${r.evidenceIndex}"]`).first().elementHandle().catch(() => null) : null;
          await defect({ kind: "expectation_failed", source: "ai", title: `${g.origin === "user" ? "Expectation" : "AI check"} not met: ${g.text.slice(0, 100)}`, detail: `${r.reason} (verdict by ${model}; review before filing)` }, true, h);
        }
      };
      /**
       * One quest in the fixed loop: RESET (its start route, a clean error log), the agent's PERCEIVE / DECIDE / ACT /
       * VERIFY steps within the quest's own budget, then server or script errors it caused are attached as bugs (they
       * were logged as defects the moment they happened, without asking the AI), and the page it ended on gets an
       * axe-core pass when nothing has audited it yet.
       */
      const auditedRoutes = new Set<string>();
      try { const m = JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { path: string; a11y?: { error?: string } }[] }; for (const p of m.pages ?? []) if (p.a11y && !p.a11y.error) auditedRoutes.add(p.path); } catch { /* none */ }
      const runQuest = async (q: NonNullable<AgentReport["quests"]>[number], phaseLeftMs = Infinity) => {
        if (stop) return;
        if (q.requiresAuth && login !== "passed" && !exploreSignedIn) { q.outcome = "blocked"; q.reason = "it needs a signed-in account and this run is not signed in"; step(`Quest ${q.id} blocked: ${q.reason}`, "info"); return; }
        phase("verify");
        await open(new URL(q.startPath, inp.target).toString(), `Quest ${q.id}: start at ${q.startPath}`);
        const d0 = defects.length;
        // Each quest has its own time slice (QA_QUEST_BUDGET_S, default 120 s) within the run's limit: the agent's
        // shared budget was set at the start of the run and may be spent by the time quests run.
        actx.deadline = Math.min(inp.deadline, Date.now() + Math.min(Number(process.env.QA_QUEST_BUDGET_S ?? 120) * 1000, phaseLeftMs));
        const r = await runOne({ id: q.id, kind: q.kind === "check" ? "verify" : "task", origin: "quest", text: q.goal, maxSteps: q.maxSteps, successCriteria: q.successCriteria });
        if (!r) { q.outcome = "not run"; q.reason = "the AI agent is unavailable"; return; }
        if (r.outcome === "replaced") { q.outcome = "replaced"; q.reason = "you sent new instructions"; await followTester(); return; }
        q.outcome = r.outcome; q.reason = r.reason; q.endPath = new URL(page!.url()).pathname;
        q.bugs = defects.slice(d0).filter((d) => ["http_5xx", "page_error", "request_failed"].includes(d.kind)).map((d) => d.title).slice(0, 10);
        if (r.outcome === "fail") {
          const h = r.evidenceIndex ? await page!.locator(`[data-qa-i="${r.evidenceIndex}"]`).first().elementHandle().catch(() => null) : null;
          await defect({ kind: "expectation_failed", source: "ai", title: `AI quest not met: ${q.goal.slice(0, 100)}`, detail: `${r.reason}\nSuccess criteria: ${q.successCriteria}\n(verdict by ${model}; review before filing)` }, true, h);
        }
        step(`Quest ${q.id} ${r.outcome.replace("_", " ")}: "${q.goal}" — ${r.reason}${q.bugs.length ? `; ${q.bugs.length} bug(s) logged automatically while it ran` : ""}`, r.outcome === "pass" || r.outcome === "done" ? "pass" : r.outcome === "fail" ? "fail" : "warn");
        // Deterministic audit of where the quest ended, once per route.
        if (chk.a11y && q.endPath && !auditedRoutes.has(q.endPath)) {
          auditedRoutes.add(q.endPath); q.audited = true;
          const { runAxe } = await import("./explore/a11y.ts");
          const ax = await runAxe(page!).catch(() => undefined);
          for (const v of ax?.violations ?? []) await defect({ kind: "check_failed", title: `Accessibility: ${v.rule} on ${q.endPath}`, detail: `${v.nodes.length} element(s) break ${v.rule} (${v.impact}): ${v.help}\nFound on the page quest ${q.id} reached.`, origin: { playbook: "a11y", check: v.rule, impact: v.impact } }, false);
        }
      };
      if (inp.plan.expected && looksLikeSteps(inp.plan.expected)) {
        // Written as steps to carry out: a task (text-only steps, no verdict) rather than a pass/fail check.
        phase("act");
        await open(inp.target, "Back to the start page for your steps");
        const r = await runOne({ id: "G-user-steps", kind: "task", origin: "user", text: `Follow the tester's steps: ${inp.plan.expected.replace(/\s*\n\s*/g, " / ")}. ${orderRule} Finish with done when the steps are done.` });
        if (r?.outcome === "replaced") await followTester();
        else if (r) step(r.outcome === "done" ? `Your steps are done: ${r.reason}` : `The AI could not finish your steps (${r.outcome.replace("_", " ")}): ${r.reason}`, r.outcome === "done" ? "pass" : "warn");
      } else if (inp.plan.expected) await verify({ id: "G-user", kind: "verify", origin: "user", text: inp.plan.expected });
      if (!stop && inp.plan.flows.includes("journey") && (journeyGap || aiLogin) && (login === "passed" || !inp.credentials)) {
        phase("act");
        await open(inp.target, "Back to the start page");
        const r = await runOne({ id: "G-journey", kind: "task", origin: "fallback", text: "Open any product, choose a size if one is required, add it to the cart, then open the cart page. Do not check out." });
        if (r?.outcome === "replaced") await followTester();
        else await confirmTask(r, async () => /cart|basket|bag/i.test(page!.url()) || await page!.getByText(/total|subtotal/i).first().isVisible(), "cart page with a total");
      }
      // The AI phase has its own budget (core/scan-profile.ts aiPhaseBudget): checks and quests that do not fit are
      // listed as not run for lack of time; the run goes on to security, SEO and the report instead of waiting.
      for (const [i, t] of agent.plannedChecks.entries()) {
        await followTester();
        if (tookOver) { step(`Skipped the AI's own ${agent.plannedChecks.length - i} remaining check(s): you are directing the AI`, "info"); break; }
        if (aiLeft() < 15_000) { step(`AI checks · ${agent.plannedChecks.length - i} not run: the AI phase's ${Math.round(aiBudget.phaseMs / 60_000)} min budget is used (QA_AI_PHASE_S)`, "info"); break; }
        actx.deadline = Math.min(inp.deadline, Date.now() + Math.min(aiBudget.checkMs, aiLeft()));
        await verify({ id: `G-plan-${i + 1}`, kind: "verify", origin: "plan", text: t });
      }
      if (questPlanning) await questPlanning;
      for (const [i, q] of (agent.quests ?? []).entries()) {
        await followTester();
        if (tookOver) { step(`Skipped the AI's ${(agent.quests ?? []).length - i} remaining quest(s): you are directing the AI`, "info"); break; }
        if (aiLeft() < 20_000) {
          for (const rest of (agent.quests ?? []).slice(i)) { rest.outcome = "not run"; rest.reason = "the AI phase's time budget was used"; }
          step(`Quests · ${(agent.quests ?? []).length - i} not run: the AI phase's time budget is used`, "info"); break;
        }
        await runQuest(q, aiLeft());
      }
      await followTester();
    } else {
      if (loginGap || journeyGap || inp.plan.expected) step(`AI goals skipped: ${agent.note ?? "agent unavailable"}`, "info");
      if (loginGap && !defects.some((d) => d.title === "Login form not found")) await loginFormMissing(false);
    }

    // ---- UI review: the vision model's ideas for the pages reviewed above, in the background (it works from saved
    // screenshots and never uses the browser); the Visual & responsive phase waits for them ----
    if (uiPages.length && agentModel() && !(agent?.note ?? "").startsWith("AI agent unavailable")) {
      const until = Math.min(inp.deadline - 60_000, Date.now() + 300_000), ti = Date.now(), ag = agent;
      if (Date.now() < until) {
        step(`UI review · asking ${agentModel()} for improvement ideas on ${uiPages.length} page(s)} in the background (the Visual & responsive module uses them)`);
        ideas = (async () => {
          let n = 0;
          for (const p of uiPages) { if (Date.now() > until) break; const before = p.suggestions.length; await aiSuggestions(p, inp.outDir, secrets, until, { log: (ag.aiCalls ??= []), onAi: (e) => inp.emit({ type: "ai", ...e }) }); n += p.suggestions.length - before; }
          step(`UI review · ${n} AI suggestion(s) added (marked "AI suggestion, review" in the report)`, "info");
        })().catch(() => {}).finally(() => sideStage("UI review ideas (AI)", ti));
      }
    }

    await followTester(); // messages sent while the AI checks finished
    if (inp.hints) {
      const all = (await actx.hints!().catch(() => [])).map(hintOf);
      unfollowed = all.slice(followed).map((h) => h.text);
      if (unfollowed.length) step(`Not carried out: ${unfollowed.length} message(s) came in when the AI could no longer act (${unfollowed.map((x) => `"${x.slice(0, 60)}"`).join(", ")}). Type "rerun" in the chat to start a new run that does them.`, "warn");
    }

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

  /** API & backend: the pull request given in the setup (its changed files → the pages and API endpoints they can affect). */
  /** API & backend: each parameter-free route the code defines, requested once on the site with a plain GET (no body,
   * no credentials); other methods and routes with parameters are listed, not called. A 5xx is a server-error defect. */
  async function testRepoRoutes(repo: RepoResult) {
    const safe = (repo.routes ?? []).filter((r) => r.method === "GET" && !r.params).slice(0, 40);
    const tried: { method: string; path: string; status: number; ms: number; type?: string }[] = [];
    for (const r of safe) {
      const u = new URL(r.path, target.origin).toString(), t = Date.now();
      const res = await fetch(u, { redirect: "manual", headers: { "user-agent": "AgenticQA-RouteCheck/1.0", accept: "application/json, */*" }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      tried.push({ method: "GET", path: r.path, status: res?.status ?? 0, ms: Date.now() - t, type: res?.headers.get("content-type") ?? undefined });
      if (res && res.status >= 500) await defect({ kind: "check_failed", title: `API route from the code answers ${res.status}: GET ${r.path}`, url: u,
        detail: `Defined in ${r.file} (${repo.url}, ${repo.branch}).\nExpected: an answer below 500\nGot: HTTP ${res.status} ${u}\nGET ${r.path} → ${res.status}`, verification: "confirmed", verificationNote: "a direct request, no browser",
        origin: { playbook: "api", check: "no_http_error", element: `GET ${r.path}` } }, false);
    }
    const j = JSON.parse(fs.readFileSync(path.join(inp.outDir, "repo.json"), "utf8")) as RepoResult & { tried?: typeof tried };
    j.tried = tried; writeSteady(path.join(inp.outDir, "repo.json"), JSON.stringify(j, null, 2));
    const bad = tried.filter((x) => x.status >= 500), missing = tried.filter((x) => x.status === 404);
    step(`Code · ${tried.length} of ${repo.routes!.length} route(s) from the code requested (GET, no parameters; the others are listed in the report, not called): ${bad.length} server error(s)${missing.length ? `, ${missing.length} not found on the site (another base path, or not deployed)` : ""}`, bad.length ? "fail" : "pass");
  }
  async function runPullRequest() {
    if (!inp.plan.pullRequest) return;
    // Only the site's own API (its host and its backend hosts): third-party calls (analytics, fonts) are not the PR's code.
    const own = new Set([target.hostname, ...backend()]);
    const ownHost = (u: string) => { try { return own.has(new URL(u).hostname); } catch { return false; } };
    const { checkPullRequest } = await import("./pull-request.ts");
    await checkPullRequest(inp.plan.pullRequest, { outDir: inp.outDir, pages: [...pages], calls: net.filter((n) => (n.type === "xhr" || n.type === "fetch") && ownHost(n.url)).map((n) => ({ method: n.method, url: n.url, status: n.status, ms: n.ms })), step: (t, st) => step(t, st ?? "info"), token: process.env.QA_GITHUB_TOKEN });
  }
  async function runContract(fromRepo?: string) {
    // The description is looked for on the site and, when none is there, on its backend's address(es); an OpenAPI file
    // in the site's repository is used when the site publishes none.
    const given = inp.plan.apiSpec ?? fromRepo;
    let found = await discoverSpec(target.origin, { given });
    for (const h of given ? [] : backend()) { if (found.spec) break; const b = await discoverSpec(`https://${h}`); if (b.spec) found = b; }
    if (!found.spec) {
      writeSteady(path.join(inp.outDir, "contract.json"), JSON.stringify({ source: found.source, given: !!inp.plan.apiSpec, fromRepo: !inp.plan.apiSpec && !!fromRepo, ran: false, note: found.note } satisfies Partial<ContractResult> & { given: boolean; fromRepo: boolean }, null, 2));
      step(`API contract · not tested: ${found.note}`, inp.plan.apiSpec ? "warn" : "info");
      return;
    }
    const calls = net.filter((n) => n.type === "xhr" || n.type === "fetch").map((n) => ({ method: n.method, url: n.url, status: n.status, contentType: n.responseHeaders?.["content-type"] ?? n.mime, body: n.responseBody }));
    const r = evaluateContract(found.spec, found.source, calls, site, backend());
    await probeAuth(r, calls, site, { spec: found.spec, max: 20, also: backend() });
    writeSteady(path.join(inp.outDir, "contract.json"), JSON.stringify({ ...r, given: !!inp.plan.apiSpec, fromRepo: !inp.plan.apiSpec && !!fromRepo }, null, 2));
    const failed = r.results.filter((x) => x.assertions.some((a) => a.status === "FAILED"));
    step(`API contract · ${found.spec.title}${found.spec.version ? ` ${found.spec.version}` : ""} (${found.source}): ${r.note}; ${failed.length} operation(s) break the contract${r.undocumented.length ? `; ${r.undocumented.length} called endpoint(s) are not documented` : ""}`, failed.length ? "warn" : "pass");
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
      // Off-site links (external-links.ts): the explorer never follows a link to another site; each unique one is requested
      // once here (no clicking, no cookies), so a broken GitHub, docs or "Open in …" link is reported instead of skipped.
      const found = collectOffsite(inp.outDir, new URL(inp.target).hostname);
      const budget = Math.max(15_000, Math.min(150_000, inp.deadline - Date.now()));
      const lr: LinkReport | undefined = found.length
        ? await Promise.race([checkLinks(found, { limit: Number(process.env.QA_LINK_LIMIT ?? 300) }), new Promise<undefined>((r) => setTimeout(() => r(undefined), budget))]).catch(() => undefined)
        : { ran: true, checked: 0, found: 0, limit: 0, results: [], note: "no off-site links on the inspected pages" };
      if (lr) {
        writeSteady(path.join(inp.outDir, "links.json"), JSON.stringify(lr, null, 2));
        const broken = lr.results.filter((r) => r.result === "broken");
        step(`Off-site links · ${lr.note}`, broken.length ? "warn" : "info");
        for (const b of broken) {
          const where = b.pages[0] ?? "/", t = new URL(b.url);
          await defect({ kind: "check_failed", title: `Broken link to ${t.hostname}${t.pathname === "/" ? "" : t.pathname} on ${where}`, url: new URL(where, inp.target).toString(),
            detail: `Link text: ${b.text || "(none)"}\nTarget: ${b.url}\nExpected: the linked page opens (an answer below 400)\nGot: ${b.note}${b.pages.length > 1 ? `\nAlso on: ${b.pages.slice(1, 10).join(", ")}` : ""}`,
            verification: "confirmed", verificationNote: "requested twice, same result", origin: { playbook: "link", check: "offsite_broken", element: b.url } }, false);
        }
      } else step("Off-site links · not finished within its time limit; listed as not checked", "info");
      // Input and form validation (input-checks.ts): the values a person should be refused, tried in each visible field
      // of the pages the run reached, in a fresh signed-in browser. Values are set and read, never submitted.
      if (context) {
        const ictx = await browser.newContext({ viewport: { width: inp.profile.width, height: inp.profile.height }, storageState: await context.storageState().catch(() => undefined) }).catch(() => undefined);
        // Pages the run reached, plus the same-site links on the home page (a form the explorer did not reach, e.g. a contact page).
        const homeLinks = await linksOf(browser, [inp.target], { deadline: Math.min(inp.deadline - 15_000, Date.now() + 30_000) }).catch(() => [] as string[]);
        const formUrls = [...new Set([inp.target, ...[...pages].filter(onSite), ...homeLinks.filter(onSite)])].filter((p) => !/\/(logout|signout|sign-out)\b/i.test(p)).slice(0, 12);
        const deadline = Math.min(inp.deadline - 15_000, Date.now() + 150_000);
        const results: InputPageResult[] = [], fileResults: FilePageResult[] = [], roundTrips: RoundTripResult[] = [], uploadedNames: string[] = [];
        const uploadGate = uploadAllowed(inp.plan.uploadApproval, inp.target);
        if (ictx) {
          const ipage = await ictx.newPage().catch(() => undefined);
          try {
            for (const u of formUrls) {
              if (!ipage || Date.now() > deadline) break;
              if (!(await ipage.goto(u, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
              await ipage.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
              results.push(await checkInputs(ipage, { url: new URL(u).pathname + new URL(u).search, maxFields: 25, deadline }));
              fileResults.push(await checkFiles(ipage, { url: new URL(u).pathname + new URL(u).search }));
              // Upload round trip: only with the owner's approval for this site (file-roundtrip.ts); a separate page.
              if (uploadGate.ok && fileResults[fileResults.length - 1]!.fields) {
                const rp = await ictx.newPage().catch(() => undefined);
                if (rp) {
                  const tag = `qaup-${Date.now().toString(36)}`;
                  const rt = await roundTrip(rp, { url: u, origin: new URL(inp.target).origin, tag }).catch(() => undefined);
                  await rp.close().catch(() => {});
                  if (rt) { roundTrips.push(rt); uploadedNames.push(...rt.files.filter((f) => f.stored).map((f) => f.name)); }
                }
              }
            }
          } finally { await ictx.close().catch(() => {}); }
        }
        // Remove the files the upload checks stored, through the site's own delete control.
        let uploadRemoved: Awaited<ReturnType<typeof removeUploads>> = [];
        if (uploadedNames.length) { const rc = await browser.newContext(); uploadRemoved = await removeUploads(rc, formUrls, [...new Set(uploadedNames)]).catch(() => []); await rc.close().catch(() => {}); }
        writeSteady(path.join(inp.outDir, "inputs.json"), JSON.stringify(results, null, 2));
        writeSteady(path.join(inp.outDir, "files.json"), JSON.stringify(fileResults, null, 2));
        writeSteady(path.join(inp.outDir, "upload-roundtrip.json"), JSON.stringify({ gate: uploadGate, results: roundTrips, removed: uploadRemoved }, null, 2));
        const uploadLeft = uploadRemoved.filter((r) => !r.removed);
        step(`Upload round trip · ${uploadGate.ok ? `${roundTrips.length} form(s) exercised (integrity, wrong type, size); ${roundTrips.reduce((n, r) => n + r.problems.length, 0)} problem(s); files removed: ${uploadRemoved.filter((r) => r.removed && !r.note.startsWith("not shown")).length}${uploadLeft.length ? `, ${uploadLeft.length} to remove by hand` : ""}` : uploadGate.why}`, roundTrips.some((r) => r.problems.length) ? "warn" : uploadGate.ok ? "pass" : "info");
        for (const rt of roundTrips) for (const p of rt.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(rt.page, inp.target).toString(), verification: "confirmed", verificationNote: "a test file was sent with the owner's upload approval, then the answer and the download were read", origin: { playbook: "upload", check: p.kind, element: rt.page } }, false);
        const fileProblems = fileResults.flatMap((r) => r.problems), uploads = fileResults.reduce((n, r) => n + r.fields, 0);
        step(`Upload fields · ${uploads} upload field(s) on ${fileResults.length} page(s); nothing was chosen or sent: ${uploads === 0 ? "no upload field found" : fileProblems.length ? `${fileProblems.length} accept any kind of file` : "every field has a restriction or none is needed"}`, fileProblems.length ? "warn" : "pass");
        for (const p of fileProblems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "read from the page's upload fields (nothing chosen or sent)", origin: { playbook: "upload", check: "accept", element: p.field } }, false);
        const probes = results.reduce((n, r) => n + r.probes, 0), problems = results.flatMap((r) => r.problems);
        step(`Input & form validation · ${results.reduce((n, r) => n + r.fields, 0)} field(s) on ${results.length} page(s), ${probes} value(s) tried in the browser; nothing submitted: ${problems.length ? `${problems.length} value(s) accepted that the form should refuse` : "every value was refused or not applicable"}`, problems.length ? "warn" : "pass");
        for (const p of problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "checked in the browser: the field's validity was read after setting the value (nothing submitted)", origin: { playbook: "input", check: p.kind, element: p.field } }, false);
      }
      // Access control, signed out (access-checks.ts): account-type pages requested with no session. Only GET requests.
      if (browser) {
        const sitePaths = (() => { try { return ((JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { path: string }[] }).pages ?? []).map((p) => new URL(p.path, inp.target).toString()); } catch { return []; } })();
        // Links a visitor can see on the pages (nav, footer), not only the pages the explorer reached.
        const linkUrls = await linksOf(browser, [inp.target, ...[...pages].filter(onSite).slice(0, 14)], { deadline: Math.min(inp.deadline - 15_000, Date.now() + 60_000) }).catch(() => [] as string[]);
        const accessUrls = [...sitePaths, ...[...pages], ...linkUrls];
        const acc: AccessResult = await checkSignedOut(browser, inp.target, accessUrls, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
          .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
        writeSteady(path.join(inp.outDir, "access.json"), JSON.stringify(acc, null, 2));
        step(`Access control · ${acc.note}`, acc.problems.length ? "warn" : "pass");
        for (const p of acc.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "requested with no session; the response was read, nothing was submitted", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
        // Between accounts (needs the plan's second account): account A's session must not show account B's details.
        if (inp.credentials && inp.secondCredentials) {
          const between: AccessResult = await checkBetweenAccounts(browser, inp.target, accessUrls, { email: inp.credentials.username, password: inp.credentials.password }, { email: inp.secondCredentials.username, password: inp.secondCredentials.password }, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
          writeSteady(path.join(inp.outDir, "access-between.json"), JSON.stringify(between, null, 2));
          step(`Between accounts · ${between.note}`, between.problems.length ? "warn" : between.ran ? "pass" : "info");
          for (const p of between.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "signed in as account A; the page was read and account B's username was found in it (nothing submitted)", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
          // API between accounts (access-checks.ts): the API GETs A's pages made, asked again as B and as a stranger.
          const apiUrls = apiUrlsFor(net.map((n) => ({ url: n.url, method: n.method })), inp.target, backend());
          const apiAcc: AccessResult = await checkApiBetweenAccounts(browser, inp.target, apiUrls, { email: inp.credentials.username, password: inp.credentials.password }, { email: inp.secondCredentials.username, password: inp.secondCredentials.password }, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
          writeSteady(path.join(inp.outDir, "access-api.json"), JSON.stringify(apiAcc, null, 2));
          step(`API between accounts · ${apiAcc.note}`, apiAcc.problems.length ? "warn" : apiAcc.ran ? "pass" : "info");
          for (const p of apiAcc.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "an API URL account A used was requested again as account B and with no session; only GET, nothing written", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
        } else if (inp.credentials) step("Between accounts · not run: no second test account in the plan", "info");
        // Cross-account writes (cross-account-writes.ts): account A changes a free-text field on B's page, B checks it, A puts it back.
        // Only with the owner's approval for this site, and only when both accounts are in the plan.
        if (inp.credentials && inp.secondCredentials && inp.plan.crossAccountWrites) {
          const cw = await crossAccountWrite(browser, inp.target, accessUrls, { email: inp.credentials.username, password: inp.credentials.password }, { email: inp.secondCredentials.username, password: inp.secondCredentials.password },
            { origin: inp.plan.crossAccountWrites.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.crossAccountWrites.authorizationId, expiresAt: inp.plan.crossAccountWrites.expiresAt },
            { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, problems: [] }) as CrossWriteResult);
          writeSteady(path.join(inp.outDir, "access-writes.json"), JSON.stringify(cw, null, 2));
          step(`Cross-account writes · ${cw.note}`, cw.problems.length ? "warn" : cw.ran ? "pass" : "info");
          for (const p of cw.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(cw.page ?? "/", inp.target).toString(), verification: "confirmed", verificationNote: "account A saved a test value; account B's own page showed it; the original value was restored by A", origin: { playbook: "access", check: "cross_account_write", element: cw.page ?? "" } }, false);
        }
        // Multi-user conflicts (gap 10, concurrent.ts): two sessions of the account edit one of its own records at once.
        // Writes to the account's own free-text field (restored after), so it needs the form-submission authorization.
        if (inp.credentials && inp.plan.activeForms) {
          const cc = await concurrentEdit(browser, inp.target, accessUrls, { email: inp.credentials.username, password: inp.credentials.password },
            { origin: inp.plan.activeForms.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms.authorizationId, expiresAt: inp.plan.activeForms.expiresAt },
            { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, problems: [] }) as ConcurrentResult);
          writeSteady(path.join(inp.outDir, "concurrent.json"), JSON.stringify(cc, null, 2));
          step(`Multi-user conflicts · ${cc.note}`, cc.problems.length ? "warn" : cc.ran ? "pass" : "info");
          for (const p of cc.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "two signed-in sessions edited the same record; the final stored value was read; the original was restored", origin: { playbook: "concurrency", check: p.kind, element: p.field } }, false);
        }
        // Administrator pages as a regular account (checkRegularAccount): only when the owner said the account is a regular user.
        if (inp.credentials && inp.plan.firstAccountRegular) {
          const ra: AccessResult = await checkRegularAccount(browser, inp.target, { email: inp.credentials.username, password: inp.credentials.password }, accessUrls, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 60_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
          writeSteady(path.join(inp.outDir, "access-regular.json"), JSON.stringify(ra, null, 2));
          step(`Administrator pages · ${ra.note}`, ra.problems.length ? "warn" : ra.ran ? "pass" : "info");
          for (const p of ra.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "signed in as the regular account; the administrator page was requested and its content read", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
        }
        // Log-out (checkLogout): after the site's own log-out, the old session must stop opening account pages.
        if (inp.credentials) {
          const lo: AccessResult = await checkLogout(browser, inp.target, { email: inp.credentials.username, password: inp.credentials.password }, accessUrls, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 60_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
          writeSteady(path.join(inp.outDir, "access-logout.json"), JSON.stringify(lo, null, 2));
          step(`Log-out · ${lo.note}`, lo.problems.length ? "warn" : lo.ran ? "pass" : "info");
          for (const p of lo.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "signed out through the site's log-out link, then the old session was asked for the account pages", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
        }
      }
      // Other environments (gap 9, environment-checks.ts): back/forward history and a second language and time zone. Read-only.
      if (browser) {
        const envPaths = [...new Set([inp.target, ...[...pages].filter(onSite)])].filter((u) => { try { return !FILE_EXT.test(new URL(u).pathname); } catch { return false; } }).slice(0, 6);
        const env = await environmentChecks(browser, context ?? undefined, inp.target, envPaths, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
          .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, backForward: 0, localePages: 0, problems: [] as EnvProblem[] }));
        writeSteady(path.join(inp.outDir, "environments.json"), JSON.stringify(env, null, 2));
        step(`Other environments · ${env.note}`, env.problems.length ? "warn" : env.ran ? "pass" : "info");
        for (const p of env.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "tried again in fresh tabs: it happened every time", origin: { playbook: "environment", check: p.kind, element: p.page } }, false);
      }
      // E-mail flows (gap 4, email-checks.ts): the site must send mail to the owner's test inbox. Needs the form authorization
      // (sign-up and reset are submitted) and the inbox in the plan. Only the test address is used; nothing reaches a person.
      if (browser && inp.plan.emailInbox && inp.plan.activeForms) {
        const inbox = inp.plan.emailInbox, results: { ran: boolean; note: string; problems: EmailProblem[] }[] = [];
        const ectx = await browser.newContext().catch(() => undefined);
        try {
          if (!(await inboxReachable(inbox))) step(`E-mail flows · not run: the test inbox at ${inbox.apiUrl} did not answer`, "info");
          else if (ectx) {
            const ep = await ectx.newPage();
            const siteHost = new URL(inp.target).hostname.replace(/^www\./, "");
            // Sign-up confirmation: create an account with the test address; then read the inbox.
            const since1 = new Date().toISOString();
            const did1 = await triggerEmailForm(ep, inp.target, ["/signup", "/register", "/sign-up", "/account/register", "/users/new", "/join"], { email: inbox.toAddress, password: `Qa!${Date.now().toString(36)}`, name: "QA Test", needPassword: true }).catch(() => undefined);
            if (did1) results.push({ ...(await checkEmailFlow(inbox, { siteHost, sinceIso: since1, flow: "sign-up confirmation", timeoutMs: 45_000 })) });
            else step("E-mail flows · no sign-up form found to trigger a confirmation e-mail", "info");
            // Password reset: ask for a reset of the same address; then read the inbox.
            const since2 = new Date().toISOString();
            const did2 = await triggerEmailForm(ep, inp.target, ["/forgot", "/forgot-password", "/password/reset", "/reset", "/account/recover", "/users/password/new"], { email: inbox.toAddress, needPassword: false }).catch(() => undefined);
            if (did2) results.push({ ...(await checkEmailFlow(inbox, { siteHost, sinceIso: since2, flow: "password reset", timeoutMs: 45_000 })) });
            else step("E-mail flows · no password-reset form found to trigger a reset e-mail", "info");
          }
        } finally { await ectx?.close().catch(() => {}); }
        writeSteady(path.join(inp.outDir, "email.json"), JSON.stringify({ inbox: inbox.apiUrl, toAddress: inbox.toAddress, results }, null, 2));
        const emProblems = results.flatMap((r) => r.problems);
        step(`E-mail flows · ${results.length ? results.map((r) => r.note).join("; ") : "no sign-up or reset form was found to trigger an e-mail"}`, emProblems.length ? "warn" : results.length ? "pass" : "info");
        for (const p of emProblems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: inp.target, verification: "confirmed", verificationNote: "a flow was triggered with the test address; the message was read from the test inbox", origin: { playbook: "email", check: p.kind, element: inbox.toAddress } }, false);
      }
      });
      await runModule("performance", async () => {
        // Full retest: Lighthouse covers every site page this run (bounded to 20 so it fits the time); else the profile's key pages.
        const lhCap = process.env.QA_LIGHTHOUSE_PAGES ? Math.max(0, Number(process.env.QA_LIGHTHOUSE_PAGES)) : inp.plan.fullRetest ? Math.min(sitePages.size, 20) : Math.max(0, scanProfile(inp.plan.scanProfile).lighthousePages);
        if (perfPlan && sitePages.size && lhCap) {
          const rot = pickPages([...sitePages].filter((x) => !/\/(login|signin|sign-in|logout)\b/i.test(x)), changedPages, loadLedger(ledgerPath), "lighthouse", lhCap);
          rotations.push(rot); step(`Performance · ${rotationNote(rot, "Lighthouse")}`, "info");
          perfPlan.urls = rot.pick.map((x) => new URL(x, inp.target).toString());
        }
        if (perfPlan?.urls.length) {
          // Lighthouse on the key pages the explorer picked, with the signed-in state it saved (a site that ends the
          // session when the explorer logs out shows those pages as to a visitor).
          const tl = Date.now(), evid = path.join(inp.outDir, "explore", "evidence");
          extendRun(Date.now() + perfPlan.urls.length * 70_000);
          let audited = 0; moduleStat("performance", { "Lighthouse pages": `0 of ${perfPlan.urls.length}` });
          const perf = await lighthouseAudit(perfPlan.urls, { outDir: evid, storageState: perfPlan.storageState as never, deadline: inp.deadline - 30_000, say: (m) => { step(`Performance · ${m}`); if (/^Lighthouse · \//.test(m)) moduleStat("performance", { "Lighthouse pages": `${++audited} of ${perfPlan!.urls.length}` }); }, runs: lighthouseRuns(scanProfile(inp.plan.scanProfile).name) });
          fs.mkdirSync(path.join(inp.outDir, "explore"), { recursive: true });
          writeSteady(path.join(inp.outDir, "explore", "lighthouse.json"), JSON.stringify(perf, null, 2));
          for (const pg of perf) if (!pg.error) coverage.auditRoute(normalizeRoute(pg.url), "lighthouse", "page");
          saveLedger(ledgerPath, markChecked(loadLedger(ledgerPath), perf.filter((x) => !x.error).map((x) => x.path), "lighthouse"));
          const slow = perfFindings(perf);
          for (const { page: pg, problems } of slow) {
            const note = `${pg.runs && pg.runs > 1 ? `median of ${pg.runs} Lighthouse runs (performance scores ${pg.spread} points apart)` : "measured once"}${pg.benchmarkIndex ? `, host CPU benchmark ${pg.benchmarkIndex}` : ""}: lab measurements vary with the network, the server and the machine's load`;
            const shot = pg.screenshot ? path.relative(inp.outDir, pg.screenshot).split(path.sep).join("/") : undefined;
            await defect({ kind: "check_failed", title: `Page speed · ${pg.path}: ${problems.join("; ").slice(0, 110)}`, url: pg.url, ...(shot ? { screenshot: shot } : {}),
              detail: `Lighthouse (desktop) on ${pg.path}: ${problems.join("; ")}\nExpected: performance, SEO and best practices at least 50; LCP under 4 s, CLS under 0.25, TBT under 600 ms\nGot: ${problems.join("; ")}\nVerification: Suspected — ${note}`,
              verification: "suspected", verificationNote: note, origin: { playbook: "perf", check: "lighthouse", element: pg.path } }, false);
          }
          step(`Performance · Lighthouse: ${perf.filter((x) => !x.error).length} of ${perfPlan.urls.length} page(s) audited in ${Math.round((Date.now() - tl) / 1000)} s; ${slow.length} below the "poor" thresholds`, slow.length ? "warn" : "pass");
        } else step("Performance · Lighthouse: no key pages to audit in this run (the page timings of every inspected page are in the report)", "info");
      // INP (core/latency-rules.ts): the run's own interactions, per page. A poor value is a lab measurement: to verify.
      const pagesInp = interactionSummary(interactions);
      writeSteady(path.join(inp.outDir, "interaction.json"), JSON.stringify({ measured: interactions.length > 0, pages: pagesInp,
        note: interactions.length ? `${pagesInp.reduce((n, p) => n + p.interactions, 0)} interaction(s) on ${pagesInp.length} page(s)` : "no interactions in this run (a Quick scan does not click controls): INP not measured" }, null, 2));
      const poor = pagesInp.filter((p) => p.rating === "poor");
      step(interactions.length ? `INP · ${pagesInp.length} page(s) measured from the run's clicks; slowest ${pagesInp[0] ? `${pagesInp[0].inpMs} ms on ${pagesInp[0].path}` : "-"}${poor.length ? `; ${poor.length} poor` : ""}` : "INP · not measured: the run made no clicks", poor.length ? "warn" : "info");
      for (const p of poor) await defect({ kind: "check_failed", title: `Slow response to a click: ${p.path}`, url: new URL(p.path, inp.target).toString(), origin: { playbook: "latency", check: "interaction", element: p.path },
        detail: `Interaction to Next Paint ${p.inpMs} ms on ${p.path} (poor above ${latencyRules().inpMs.poor} ms; good up to ${latencyRules().inpMs.good} ms), from ${p.interactions} interaction(s). Slowest: "${p.slowest.target || "a control"}" took ${p.slowest.ms} ms until the next paint.\nExpected: the page responds within ${latencyRules().inpMs.good} ms\nGot: ${p.inpMs} ms` }, false);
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
      step(`Security check · header, cookie and traffic checks${zapEarly ? ", and the OWASP ZAP scan that started with the run" : ""}`);
      const tokenKeys = await (page?.evaluate(() => { try { return Object.keys(localStorage).filter((k) => /token|jwt|auth|session|access/i.test(k)); } catch { return []; } }) ?? Promise.resolve([] as string[])).catch(() => [] as string[]);
      const loginPost = [...net].reverse().find((n) => n.method === "POST" && /login|signin|auth/i.test(n.url));
      let zapRes = zapEarly ? await zapEarly : undefined;
      if (zapRes && !zapRes.ran && /in time/.test(zapRes.note)) {
        // On a busy machine (browser + AI model + ZAP) the scan can starve; the browser and the model are idle now.
        if (ideas) await ideas;
        extendRun(Date.now() + 420_000);
        step("OWASP ZAP did not finish while the browser and the AI were busy; scanning again now that they are idle (up to 6 minutes)", "info");
        const tz = Date.now();
        zapRes = await zapBaseline(inp.target, inp.outDir, Math.max(120_000, Math.min(360_000, inp.deadline - Date.now() - 60_000)), zapStop.signal).catch((e: Error) => ({ ran: false, note: `OWASP ZAP did not run: ${e.message}`, findings: [] }));
        sideStage("OWASP ZAP scan, second try", tz);
      }
      sec = await securityCheck(inp.target, inp.outDir, net, { tokenKeys, loginPostUrl: loginPost?.url }, { zap: zapRes ? Promise.resolve(zapRes) : undefined });
      // Input reflection: active testing, only with a written authorization for this site (else it says why and does nothing).
      {
        const hrefs = [...pages, ...net.filter((n) => n.type === "document").map((n) => n.url)];
        // The links a visitor sees on the home page (nav, footer), not only the pages the explorer reached.
        if (browser) hrefs.push(...(await linksOf(browser, [inp.target], { deadline: Math.min(inp.deadline - 15_000, Date.now() + 30_000) }).catch(() => [] as string[])));
        try { const m = JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { links?: { href: string }[] }[] }; for (const p of m.pages ?? []) for (const l of p.links ?? []) hrefs.push(l.href); } catch { /* no walk-through */ }
        const ir = await inputReflection(inp.target, hrefs, inp.plan.securityScope).catch((e: Error) => ({ ran: false, note: `not run: ${e.message}`, probed: [], findings: [] }));
        sec.findings.push(...ir.findings.map((f, i) => ({ ...f, id: `S${sec!.findings.length + i + 1}` })));
        // Each reflected input, SQL error and open redirect is also a defect in the registry (not only in security.json).
        for (const f of ir.findings) await defect({ kind: "check_failed", title: `${f.title} · ${f.where[0] ?? ""}`, detail: `${f.description}\nFix: ${f.solution}`, url: new URL(f.where[0] ?? "/", inp.target).toString(), verification: "confirmed", verificationNote: `a harmless marker or a quote was sent in a link parameter (CWE-${f.cwe}); the answer was read`, origin: { playbook: "security", check: `input_cwe_${f.cwe}`, element: f.where[0] ?? "" } }, false);
        sec.checked.push(`Input reflection (active): ${ir.note}`);
        (sec as typeof sec & { input?: typeof ir }).input = { ...ir, findings: [] };
        writeSteady(path.join(inp.outDir, "security.json"), JSON.stringify(sec, null, 2));
        step(`Input check · ${ir.note}`, ir.findings.length ? "fail" : "info");
        // Active forms (active-forms.ts): the site's forms submitted with test values, only with the owner's form authorization.
        {
          const af = await activeFormChecks(browser, inp.target, [...new Set([inp.target, ...hrefs.filter(onSite)])].slice(0, 40),
            inp.plan.activeForms ? { origin: inp.plan.activeForms.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms.authorizationId, expiresAt: inp.plan.activeForms.expiresAt } : undefined,
            { maxForms: 12, deadline: Math.min(inp.deadline - 15_000, Date.now() + 180_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, forms: 0, skipped: 0, submissions: 0, findings: [] }));
          // Signed in as account A too: forms behind the sign-in are only reachable this way.
          const signedState = inp.plan.activeForms && inp.credentials
            ? await signInFor(browser, inp.target, { email: inp.credentials.username, password: inp.credentials.password }).catch(() => undefined) : undefined;
          const afSigned = signedState ? await activeFormChecks(browser, inp.target, [...new Set([inp.target, ...hrefs.filter(onSite)])].slice(0, 40),
            { origin: inp.plan.activeForms!.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms!.authorizationId, expiresAt: inp.plan.activeForms!.expiresAt },
            { maxForms: 12, deadline: Math.min(inp.deadline - 15_000, Date.now() + 180_000), storageState: signedState.storageState, signedIn: true })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, forms: 0, skipped: 0, submissions: 0, findings: [] }))
            : undefined;
          // Server-side input (gap 3, server-input.ts): the form's values POSTed without the browser's checks; same authorization.
          const si = await serverInputChecks(browser, inp.target, [...new Set([inp.target, ...hrefs.filter(onSite)])].slice(0, 40),
            inp.plan.activeForms ? { origin: inp.plan.activeForms.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms.authorizationId, expiresAt: inp.plan.activeForms.expiresAt } : undefined,
            { maxForms: 12, deadline: Math.min(inp.deadline - 15_000, Date.now() + 150_000) })
            .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, forms: 0, skipped: 0, submissions: 0, problems: [], records: [], removed: [] }) as ServerInputResult);
          writeSteady(path.join(inp.outDir, "server-input.json"), JSON.stringify(si, null, 2));
          step(`Server-side input · ${si.note}`, si.problems.length ? "warn" : si.ran ? "pass" : "info");
          for (const p of si.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "values posted straight to the form's address (no browser checks); the server's answer was read", origin: { playbook: "input", check: `server_${p.kind}`, element: p.field ?? p.page } }, false);
          const seen = new Set<string>();
          const all = [...af.findings, ...(afSigned?.findings ?? [])].filter((f) => (seen.has(f.title) ? false : (seen.add(f.title), true)));
          writeSteady(path.join(inp.outDir, "active-forms.json"), JSON.stringify({ ...af, signedIn: afSigned ?? "not run (no sign-in)", findings: all }, null, 2));
          step(`Active forms · ${af.note}${afSigned ? `; signed in: ${afSigned.note}` : ""}`, all.length ? "fail" : "info");
          for (const f of all) await defect({ kind: "check_failed", title: f.title, detail: f.detail, url: new URL(f.page, inp.target).toString(), verification: "confirmed", verificationNote: `a form was submitted with test values (CWE-${f.cwe}); the answer was read`, origin: { playbook: "security", check: `cwe_${f.cwe}`, element: f.page } }, false);
        }
        // The code checks (dependencies with known vulnerabilities, secrets in the code) from the site's repository.
        const repo = repoEarly ? await repoEarly : undefined;
        const fromCode = repo ? repoSecurityFindings(repo) : [];
        if (fromCode.length) {
          sec.findings.push(...fromCode.map((f, i) => ({ ...f, id: `S${sec!.findings.length + i + 1}` })));
          sec.checked.push(`Code: ${repo!.note}`);
          writeSteady(path.join(inp.outDir, "security.json"), JSON.stringify(sec, null, 2));
          step(`Code · ${fromCode.length} security finding(s) from the repository: ${fromCode.slice(0, 3).map((f) => f.title).join("; ")}${fromCode.length > 3 ? "; …" : ""}`, fromCode.some((f) => f.risk === "High") ? "fail" : "warn");
        }
      }
      const hi = sec.findings.filter((f) => f.risk === "High").length, med = sec.findings.filter((f) => f.risk === "Medium").length;
      step(`Security check done: ${sec.findings.length} finding(s) (${hi} high, ${med} medium). ${sec.zap.note}`, hi ? "fail" : med ? "warn" : "pass");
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
        if (context && !seoDone) { extendRun(Date.now() + 150_000); await runSeo(Math.min(inp.deadline - 10_000, Date.now() + 180_000)); }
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
    if (rotations.length) writeSteady(path.join(inp.outDir, "rotation.json"), JSON.stringify({ pages: sitePages.size, changed: changedPages.size, rotations }, null, 2));
    stage("Save evidence");
    inp.emit({ type: "phase", phase: "report" });
    writeSteady(path.join(inp.outDir, "coverage-graph.json"), JSON.stringify(coverage.toJSON(), null, 2));
    zapStop.abort(); // a scan still going when the run stops (cancelled or failed) is removed
    // Playwright trace: kept only when no test-account or saved value was typed (the trace would store it in plain text).
    let trace: string | undefined, traceNote: string | undefined;
    if (context) {
      if (typedSecret) { await context.tracing.stop().catch(() => {}); traceNote = "not kept: this run typed test-account values, which a Playwright trace stores in plain text (use the HAR, screenshots and step log)"; }
      else if (await context.tracing.stop({ path: path.join(inp.outDir, "trace.zip") }).then(() => true, () => false)) trace = "trace.zip";
    }
    // Every module that uses the browser is done: the live browser closes now, and nothing browses the site after this
    // (the Console / Network images below are drawn in a separate, invisible browser).
    await context?.close().catch(() => {});
    await browser.close().catch(() => {});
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
      har, final: fs.existsSync(path.join(inp.outDir, "final.png")) ? "final.png" : undefined, error, steps, login, profile: inp.profile.name, agent, scanProfile: scanProfile(inp.plan.scanProfile).name,
      browser: browserVersion || undefined, appBuild: appBuild || undefined, trace, traceNote, console: "console.log",
      backendHosts: backend(),
      os: `${os.type() === "Windows_NT" ? "Windows" : os.type()} ${os.release()} (${os.arch()})`, viewport: `${inp.profile.width} × ${inp.profile.height}${inp.profile.mobile ? " (mobile emulation)" : ""}`,
      uiPages: uiPages.length || undefined, unfollowed: unfollowed.length ? unfollowed : undefined,
      security: sec ? { findings: sec.findings.length, high: sec.findings.filter((f) => f.risk === "High").length, medium: sec.findings.filter((f) => f.risk === "Medium").length, zapRan: sec.zap.ran, note: sec.zap.note } : undefined,
    };
    stage();
    const calls = agent?.aiCalls ?? [], total = calls.reduce((a, c) => a + c.ms, 0), slow = [...calls].sort((a, b) => b.ms - a.ms)[0];
    s.timing = {
      queuedMs: inp.queuedAt ? Math.max(0, Date.parse(startedAt) - Date.parse(inp.queuedAt)) : undefined, warmUpMs,
      stages: [...stages].sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      ai: { calls: calls.length, totalMs: total, avgMs: calls.length ? Math.round(total / calls.length) : 0, withImage: calls.filter((c) => c.images > 0).length, textOnly: calls.filter((c) => !c.images).length,
        interrupted: calls.filter((c) => c.interrupted).length, slowest: slow ? { kind: slow.kind, ms: slow.ms } : undefined },
    };
    writeSteady(path.join(inp.outDir, "summary.json"), JSON.stringify(s, null, 2));
    return s;
  }
}
