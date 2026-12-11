import fs from "node:fs";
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
import { renderPanels } from "./panels.ts";
import { aiSuggestions, reviewPage, type UiPage } from "./uireview.ts";
import { securityCheck, zapBaseline, type SecResult, type ZapResult } from "./websec.ts";
import { scanProfile } from "@qa/core/scan-profile.ts";
import { checksFor, moduleById, selectedModules } from "@qa/core/modules.ts";
import { seoAudit, seoFindings } from "./seo.ts";
import type { ConsoleMsg } from "@qa/core/evidence.ts";
import { agentModel, AgentUnavailable, hintOf, observe, type FormField, planChecks, runGoal, smallShot, summarize, warmUp, type AgentContext, type AgentGoal, type AgentReport, type DecisionCache, type Hint, type TestDatum } from "./agent.ts";
import { isPrivateHost } from "@qa/core/scope.ts";
import { isIrreversible, NAME_SHIM } from "./discovery/discover.ts";
import type { Defect, LiveEvent, NetEntry } from "@qa/data/bus.ts";
import { scrubHar, scrubHeaders, scrubText } from "@qa/core/scrub.ts";
import type { Plan } from "@qa/core/session.ts";
import type { Profile } from "@qa/core/profiles.ts";
export { PROFILES, type Profile } from "@qa/core/profiles.ts";

/**
 * Deterministic live run for a confirmed intake plan (Week 2). Streams CDP screencast frames, every network
 * request (with payloads, scrubbed) and defects as they happen; records a full HAR. Never clicks anything that
 * looks irreversible, never leaves the target site for top-level navigation, and never places an order.
 */
export interface RunInput {
  target: string; plan: Plan; outDir: string; profile: Profile;
  credentials?: { username: string; password: string; name?: string };
  data?: TestDatum[];
  isCancelled: () => Promise<boolean>; emit: (e: LiveEvent) => void; deadline: number;
  /** Hints the tester typed into the session chat while the run is going (oldest first), with any screenshots they attached. */
  hints?: () => Promise<(string | Hint)[]>;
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
const SLOW_MS = Number(process.env.QA_SLOW_PAGE_MS ?? 10_000); // page counts as slow when requests have not settled by then
const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;

export async function liveRun(inp: RunInput): Promise<RunSummary> {
  const t0 = Date.now(), startedAt = new Date().toISOString();
  /** Moves the run's time limit later (time spent waiting for the tester, their instructions), never past RUN_MAX_MS. */
  const extendRun = (until: number) => { inp.deadline = Math.max(inp.deadline, Math.min(t0 + RUN_MAX_MS, until)); };
  fs.mkdirSync(path.join(inp.outDir, "shots"), { recursive: true });
  const secrets = [...(inp.credentials ? [inp.credentials.username, inp.credentials.password] : []), ...(inp.data ?? []).map((d) => d.value)];
  const target = new URL(inp.target), site = target.hostname.replace(/^www\./, "");
  const allowPrivate = process.env.QA_ALLOW_PRIVATE === "1";
  // Testing modules: only the checks of the modules the user chose run (and the report says which did not).
  const modulesSel = selectedModules(inp.plan), chk = checksFor(modulesSel);
  const steps: RunSummary["steps"] = [], net: NetEntry[] = [], defects: Defect[] = [], pages = new Set<string>();
  const loginFormMissing = (aiTried: boolean) => defect({ kind: "check_failed", title: "Login form not found", detail: `No password field on the start page, behind a login link, or at /login${aiTried ? "; the AI agent could not find one either" : ""}` });
  const consoleMsgs: ConsoleMsg[] = [], initiators = new Map<string, string>();
  let typedSecret = false, browserVersion = "", appBuild = "";
  const uiPages: UiPage[] = []; let sec: SecResult | undefined, unfollowed: string[] = [];
  let loginGap = false, journeyGap = false, guessing = false, agent: AgentReport | undefined; // guessing: a 404 on a URL we guessed is not a site defect
  const seen = new Set<string>(); let shots = 0, reqId = 0, lastFrame = 0, login: RunSummary["login"] = "skipped";
  // Step texts can quote page content (field values, "Welcome <email>"): the test account is removed before they are stored or streamed.
  // Timing: each stage runs until the next one starts; work done in parallel is recorded on its own (parallel: true).
  const stages: RunTiming["stages"] = []; let stageNow: { name: string; t: number } | undefined, warmUpMs: number | undefined;
  const stage = (name?: string) => { if (stageNow) stages.push({ name: stageNow.name, startedAt: new Date(stageNow.t).toISOString(), ms: Date.now() - stageNow.t }); stageNow = name ? { name, t: Date.now() } : undefined; };
  const sideStage = (name: string, t: number) => stages.push({ name, startedAt: new Date(t).toISOString(), ms: Date.now() - t, parallel: true });
  stage("Start the browser");
  // Load the model now, while the browser starts: the first call otherwise waits ~20-30 s for it.
  if (agentModel()) { const tw = Date.now(); void warmUp().then((ms) => { warmUpMs = ms; if (ms !== undefined) sideStage("Load the AI model (in the background)", tw); }); }
  // Wake Docker now if the security check will need it (a paused Docker Desktop engine can take a while to answer).
  // The OWASP ZAP scan only needs the public site: it starts now and runs in Docker while the browser works
  // (it takes several minutes on a live site); the security step at the end collects its result.
  let zapEarly: Promise<ZapResult> | undefined; const zapStop = new AbortController();
  if (inp.plan.flows.includes("security") && process.env.QA_ZAP !== "0") {
    const tz = Date.now();
    zapEarly = zapBaseline(inp.target, inp.outDir, Math.max(120_000, Math.min(480_000, inp.deadline - Date.now() - 120_000)), zapStop.signal)
      .catch((e: Error) => ({ ran: false, note: `OWASP ZAP did not run: ${e.message}`, findings: [] }))
      .finally(() => sideStage("OWASP ZAP scan (in Docker, from the start of the run)", tz));
  }
  const step = (text: string, status: "info" | "pass" | "fail" | "warn" = "info") => { const s = { text: scrubText(text, secrets)!, status, at: new Date().toISOString() }; steps.push(s); inp.emit({ type: "step", ...s }); if (process.env.QA_DEBUG_STEPS) console.log("[step]", s.status, s.text); };
  const onSite = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return false; } };

  const browser = WATCH
    ? await chromium.launch({ headless: false, channel: "chrome", slowMo: 200, args: ["--start-maximized"] }).catch(() => chromium.launch({ headless: false, slowMo: 200, args: ["--start-maximized"] }))
    : await chromium.launch({ headless: true });
  const harTmp = path.join(inp.outDir, "network.raw.har");
  let context: BrowserContext | undefined, page: Page | undefined;
  let ensurePage = async () => {};
  const checkpoint = async () => { if (Date.now() > inp.deadline) throw new TimeUp("the run's time limit was reached"); if (await inp.isCancelled()) throw new Cancelled("cancelled"); await ensurePage(); };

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
    fs.appendFileSync(path.join(inp.outDir, "defects.jsonl"), JSON.stringify(full) + "\n");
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
    fs.writeFileSync(path.join(inp.outDir, "seo.json"), JSON.stringify(seo, null, 2));
    const found = seoFindings(seo);
    for (const f of found) await defect({ kind: "check_failed", title: `SEO: ${f.label} on ${f.path}`, detail: `${f.label}\nExpected: ${f.check.replace(/_/g, " ")} in order\nGot: ${f.detail}`, url: new URL(f.path, inp.target).toString(), verification: "confirmed", origin: { playbook: "seo", check: f.check, element: f.path } }, false);
    const failed = found.filter((f) => f.severity !== "INFO"), failedChecks = new Set(failed.map((f) => f.check)), tips = new Set(found.filter((f) => f.severity === "INFO").map((f) => f.check));
    step(`SEO · ${seo.pages.length} page(s) (${seo.rendered} rendered), robots.txt ${seo.robots.status || "no answer"}, sitemap ${seo.sitemap.valid ? `${seo.sitemap.urls} URL(s)` : "none"}: ${failedChecks.size ? `${failedChecks.size} rule(s) failed (${[...failedChecks].join(", ")})` : "every rule passed"}${tips.size ? `; ${tips.size} suggestion(s)` : ""}`, failedChecks.size ? "warn" : "pass");
  };

  try {
    context = await browser.newContext({
      viewport: { width: inp.profile.width, height: inp.profile.height }, isMobile: inp.profile.mobile, hasTouch: inp.profile.mobile,
      locale: "en-US", timezoneId: "UTC", recordHar: { path: harTmp, content: "embed", mode: "full" },
    });
    browserVersion = `Chromium ${browser.version()} (${WATCH ? "visible window" : "headless"})`;
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false }).catch(() => {});
    await context.addInitScript(NAME_SHIM);
    await context.route("**/*", (route) => {
      const r = route.request(); let host = "";
      try { host = new URL(r.url()).hostname; } catch { return route.continue(); }
      if (/^(data|blob):/.test(r.url())) return route.continue();
      if (isPrivateHost(host) && !allowPrivate) return route.abort("blockedbyclient");
      if (r.isNavigationRequest() && r.frame() === page?.mainFrame() && !onSite(r.url())) { step(`Blocked navigation away from the target: ${r.url()}`, "warn"); return route.abort("blockedbyclient"); }
      return route.continue();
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
      fs.appendFileSync(path.join(inp.outDir, "network.jsonl"), JSON.stringify(e) + "\n"); // lets a viewer who reloads mid-run catch up
      // The shared HTTP rule (lane-http.ts): the same answer gives the same finding here and in the walk-through tabs.
      const found = httpFindingFor({ method: e.method, path: new URL(r.url()).pathname, status, type, failure, hasResponse: !!resp, guessed404: guessing });
      if (found) await defect({ ...found, detail: found.kind === "request_failed" ? failure ?? "" : (e.responseBody ?? "").slice(0, 500), requestId: e.id }, true, found.kind === "request_failed" ? undefined : lastClicked);
    };
    page.on("requestfinished", (r) => void record(r));
    page.on("requestfailed", (r) => void record(r, r.failure()?.errorText ?? "failed"));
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
    const open = async (url: string, label: string) => {
      await checkpoint();
      const t = Date.now();
      // Retries refused/reset connections, timeouts and waking hosts (502/503/504); a partly loaded page still counts.
      const g = await gotoResilient(page!, url, { attempts: guessing ? 1 : 3, isStopped: () => Date.now() > inp.deadline });
      for (const n of g.notes) step(`${label}: ${n}`, "info");
      if (g.error) step(`${label}: ${g.error.replace(/^page\.goto: /, "")}${guessing ? " (it was only a guess, so that is fine)" : ` (after ${g.attempts} attempts)`}`, guessing ? "info" : "fail");
      const r: Pick<Response, "status"> | null = g.error ? null : g.response ?? { status: () => 0 };
      const dom = Date.now() - t;
      const idle = await page!.waitForLoadState("networkidle", { timeout: 15_000 }).then(() => true, () => false);
      const settled = Date.now() - t;
      if (!r) return r;
      const asked = new URL(url).pathname, now = new URL(page!.url()).pathname;
      // A guessed page (/login, /cart) that does not exist is information, not a failure of the site.
      step(`${label}: ${asked}${now !== asked ? ` → redirected to ${now}` : ""} (HTTP ${r.status() || "?"}, page ready in ${(dom / 1000).toFixed(1)} s, ${idle ? `network settled in ${(settled / 1000).toFixed(1)} s` : "network still busy after 15 s"})${guessing && r.status() >= 400 ? " (it was only a guess)" : ""}`, r.status() >= 400 ? (guessing ? "info" : "fail") : "pass");
      await scanErrorUi(); // after the step, so reports list the navigation before the error it led to
      if (!idle || settled > SLOW_MS) {
        const slowest = net.filter((n) => Date.parse(n.startedAt) >= t).sort((a, b) => b.ms - a.ms)[0];
        await defect({ kind: "check_failed", title: `Slow page: ${now}`, requestId: slowest?.id,
          detail: `Opening ${url} took ${(settled / 1000).toFixed(1)} s until network requests settled (${idle ? "settled" : "still loading"}; limit ${SLOW_MS / 1000} s). Page ready (DOMContentLoaded) after ${(dom / 1000).toFixed(1)} s.${slowest ? ` Slowest request: ${slowest.method} ${slowest.url} (${(slowest.ms / 1000).toFixed(1)} s, HTTP ${slowest.status}).` : ""}` }, false);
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
    const actx: AgentContext = { page, target, onSite, credentials: inp.credentials, data: inp.data, onSecretTyped: () => { typedSecret = true; }, step, checkpoint, deadline: Math.min(inp.deadline, Date.now() + AGENT_BUDGET_MS), report: agent, lastTarget: (h) => { lastClicked = h; },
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
        const previousPages = K ? (await K.pages(inp.workspaceId ?? "", domain).catch(() => [])).map((x) => ({ path: x.path, pageId: x.pageId, fingerprint: x.fingerprint, inventory: x.inventory as import("./explore/survey.ts").PageInventory, results: x.results as Record<string, string> | undefined, since: x.updatedAt, runId: x.runId })) : [];
        if (previousPages.length) step(`Explore · ${previousPages.length} page(s) known from earlier runs: unchanged ones are reused, not inspected again`);
        const openContext = async (oc: { storageState?: unknown }) => {
          const c = await browser.newContext({ viewport: { width: inp.profile.width, height: inp.profile.height }, isMobile: inp.profile.mobile, hasTouch: inp.profile.mobile, locale: "en-US", timezoneId: "UTC", ...(oc.storageState ? { storageState: oc.storageState as never } : {}) });
          await c.addInitScript(NAME_SHIM);
          let lp: Page | undefined;
          await c.route("**/*", (route) => {
            const r = route.request(); let host = "";
            try { host = new URL(r.url()).hostname; } catch { return route.continue(); }
            if (/^(data|blob):/.test(r.url())) return route.continue();
            if (isPrivateHost(host) && !allowPrivate) return route.abort("blockedbyclient");
            if (r.isNavigationRequest() && r.frame() === lp?.mainFrame() && !onSite(r.url())) return route.abort("blockedbyclient");
            return route.continue();
          });
          lp = await c.newPage();
          // The walk-through lanes report HTTP errors too (4xx/5xx and dropped requests), not only the main window.
          // Successful API calls are kept (light, no bodies) as evidence of coverage: a fixed endpoint is resolved
          // only when a run called it again and it answered fine.
          recordLaneHttp(lp, {
            nextId: () => ++reqId, onSite, bodyLimit: BODY_LIMIT, scrub: (t) => scrubText(t, secrets)!, scrubHeaders: (h) => scrubHeaders(h, secrets) ?? {},
            onEntry: (e) => { net.push(e as NetEntry); inp.emit({ type: "net", entry: e as NetEntry }); fs.appendFileSync(path.join(inp.outDir, "network.jsonl"), JSON.stringify(e) + "\n"); },
            onDefect: (d) => defect(d, false),
          });
          return { page: lp, close: () => c.close() };
        };
        let lastWice = 0;
        const wice = (pg: import("./explore/graph.ts").ExploreGraph) => {
          if (Date.now() - lastWice < 1000) return; lastWice = Date.now();
          const m = pg.survey?.siteMap, res = pg.survey?.results ?? [], cs = pg.survey?.cases ?? [];
          inp.emit({ type: "wice", progress: { pages: m?.pages.length ?? 0, inspected: m?.pages.filter((p) => !p.light).length ?? 0, light: m?.pages.filter((p) => p.light).length ?? 0, reused: m?.pages.filter((p) => p.reused).length ?? 0,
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
        const lhPages = !chk.lighthouse || process.env.QA_LIGHTHOUSE === "0" ? 0 : Math.max(0, Math.min(10, Number(process.env.QA_LIGHTHOUSE_PAGES ?? prof.lighthousePages))), lhReserve = lhPages * (15_000 + 20_000 * Math.max(1, Math.min(5, Number(process.env.QA_LIGHTHOUSE_RUNS ?? 3))));
        const g = await exploreGraph(page, inp.target, {
          openContext, workers: Number(process.env.QA_WORKERS ?? prof.workers), previousPages, maxPages: Number(process.env.QA_SURVEY_MAX_PAGES ?? prof.maxPages), regressionDir: path.join(dir, "regression"),
          maxSteps: chk.functional ? prof.maxSteps : 0, maxDepth: prof.maxDepth, checks: { a11y: chk.a11y, functional: chk.functional },
          // Without functional testing: pages are checked as a visitor (no account, no journey, no orders).
          ...(chk.functional ? {} : { site: false as const }),
          onAgents: (a) => inp.emit({ type: "agents", agents: a }),
          // Lighthouse (QA_LIGHTHOUSE=0 turns it off) audits QA_LIGHTHOUSE_PAGES key pages before logging out: the
          // explore phase stops that much earlier (about 40 s a page) so the audits fit in the run's time.
          isStopped: () => stopped || Date.now() > inp.deadline - 60_000 - lhReserve - endReserve,
          maxMinutes: Math.max(2, Math.floor((inp.deadline - lhReserve - endReserve - Date.now()) / 60_000) - 2),
          ...(lhPages ? { lighthouse: { pages: lhPages, deadline: inp.deadline - 30_000 } } : {}),
          log: (l) => step(`Explore · ${l}`, /check\(s\) failed/.test(l) ? "fail" : "info"),
          classifier: knowledge?.classifier, survey: true,
          signIn: !chk.functional ? undefined : inp.credentials ? { mode: "account", email: inp.credentials.username, password: inp.credentials.password, name: inp.credentials.name, signup: inp.plan.signupFirst ? "first" : inp.plan.allowSignup ? "if_missing" : undefined } : { mode: "signup" },
          data: new TestData(), evidenceDir: path.join(dir, "evidence"),
          onProgress: (pg) => { wice(pg); try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "report.partial.md"), R.reportMarkdown(R.buildReport(pg))); } catch { /* best effort */ } }, orders: inp.plan.testPayments ? "auto" : inp.plan.allowPlaceOrder ? "cod" : "off",
        });
        fs.mkdirSync(dir, { recursive: true });
        const report = R.buildReport(g);
        fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report, null, 2));
        fs.writeFileSync(path.join(dir, "report.md"), R.reportMarkdown(report));
        fs.writeFileSync(path.join(dir, "decisions.jsonl"), R.decisions(g));
        fs.writeFileSync(path.join(dir, "graph.json"), JSON.stringify(g, null, 2));
        if (g.perf) fs.writeFileSync(path.join(dir, "lighthouse.json"), JSON.stringify(g.perf, null, 2));
        const { writeSurveyFiles } = await import("./explore/survey.ts");
        if (writeSurveyFiles(dir, g.survey).length) step(`Explore · walk-through: ${g.survey!.siteMap?.pages.length ?? 0} page(s) in the site map; ${g.survey!.results.filter((r) => r.result === "pass").length} of ${g.survey!.cases.length} test case(s) passed`, g.survey!.results.some((r) => r.result === "fail") ? "warn" : "pass");
        if (report.ledger) { const l = report.ledger; inp.emit({ type: "wice", progress: { pages: l.pages.discovered, inspected: l.pages.inspected, light: l.pages.light, reused: l.pages.reused, elements: l.elements.discovered, components: l.components.shared, cases: l.tests.planned, executed: l.tests.executed, passed: l.tests.passed, failed: l.tests.failed, skipped: l.tests.skipped, deferred: l.tests.deferred, a11y: l.accessibility.violations.critical + l.accessibility.violations.serious + l.accessibility.violations.moderate + l.accessibility.violations.minor, confirmed: l.findings.confirmed, suspected: l.findings.suspected, notReproduced: l.findings.not_reproduced, unverified: l.findings.unverified, regression: l.regression.written, ms: g.ms } }); }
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
        step(`Explore · done: ${c.elements.pass} element(s) passed, ${c.elements.fail} failed, ${c.elements.skipped} skipped; ${c.failedChecks} failed check(s), ${c.absent} missing; coverage ${c.coverage.percent}%${g.signIn ? `; ${g.signIn.note}` : ""}`, c.failedChecks ? "fail" : "pass");
      } catch (e) { step(`Explore stopped: ${(e as Error).message.split("\n")[0].slice(0, 200)}`, "warn"); }
      finally { clearInterval(poll); }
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
    const agentOk = () => !!model && !(agent!.note ?? "").startsWith("AI agent unavailable");
    let stop = false;
    const runOne = async (g: AgentGoal) => {
      if (stop || !agentOk()) return undefined;
      await checkpoint();
      step(g.id.startsWith("G-tester") ? `AI is now following your message${g.text.includes(" Then: ") ? "s" : ""}` : `AI ${g.kind === "task" ? "task" : "check"}: ${g.text}`);
      try { const r = await runGoal(actx, g); agent!.goals.push(r); return r; }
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
        const r = await runOne(g); if (!r) return;
        if (r.outcome === "replaced") { step(`AI check stopped: you sent new instructions`, "info"); await followTester(); return; }
        step(`AI check ${r.outcome}: "${g.text}" — ${r.reason}`, r.outcome === "pass" ? "pass" : r.outcome === "fail" ? "fail" : "warn");
        if (r.outcome === "fail") {
          const h = r.evidenceIndex ? await page!.locator(`[data-qa-i="${r.evidenceIndex}"]`).first().elementHandle().catch(() => null) : null;
          await defect({ kind: "expectation_failed", source: "ai", title: `${g.origin === "user" ? "Expectation" : "AI check"} not met: ${g.text.slice(0, 100)}`, detail: `${r.reason} (verdict by ${model}; review before filing)` }, true, h);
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
      for (const [i, t] of agent.plannedChecks.entries()) {
        await followTester();
        if (tookOver) { step(`Skipped the AI's own ${agent.plannedChecks.length - i} remaining check(s): you are directing the AI`, "info"); break; }
        await verify({ id: `G-plan-${i + 1}`, kind: "verify", origin: "plan", text: t });
      }
      await followTester();
    } else {
      if (loginGap || journeyGap || inp.plan.expected) step(`AI goals skipped: ${agent.note ?? "agent unavailable"}`, "info");
      if (loginGap && !defects.some((d) => d.title === "Login form not found")) await loginFormMissing(false);
    }

    // ---- SEO & quality (testing module): robots.txt, the sitemap and each inspected page's server HTML ----
    if (chk.seo && context) {
      stage("SEO and quality checks");
      await checkpoint();
      await runSeo(Math.min(inp.deadline - 20_000, Date.now() + 180_000));
    }

    // ---- UI review: the vision model's ideas for the pages reviewed above, run alongside the security check ----
    // (the model works from saved screenshots and ZAP runs in Docker, so neither waits for the other)
    stage(inp.plan.flows.includes("security") ? "Security check and UI review ideas" : "UI review ideas");
    let ideas: Promise<void> | undefined;
    if (uiPages.length && agentModel() && !(agent?.note ?? "").startsWith("AI agent unavailable")) {
      const until = Math.min(inp.deadline - 60_000, Date.now() + 300_000), ti = Date.now(), ag = agent;
      if (Date.now() < until) {
        step(`UI review · asking ${agentModel()} for improvement ideas on ${uiPages.length} page(s)${inp.plan.flows.includes("security") ? ", alongside the security check" : ""}`);
        ideas = (async () => {
          let n = 0;
          for (const p of uiPages) { if (Date.now() > until) break; const before = p.suggestions.length; await aiSuggestions(p, inp.outDir, secrets, until, { log: (ag.aiCalls ??= []), onAi: (e) => inp.emit({ type: "ai", ...e }) }); n += p.suggestions.length - before; }
          step(`UI review · ${n} AI suggestion(s) added (marked "AI suggestion, review" in the report)`, "info");
        })().catch(() => {}).finally(() => sideStage("UI review ideas (AI)", ti));
      }
    }

    // ---- SECURITY: OWASP ZAP baseline (passive) + header / cookie / traffic checks ----
    if (inp.plan.flows.includes("security")) {
      await checkpoint();
      step(`Security check · header, cookie and traffic checks${zapEarly ? ", and the OWASP ZAP scan that started with the run" : ""}`);
      const tokenKeys = await page.evaluate(() => { try { return Object.keys(localStorage).filter((k) => /token|jwt|auth|session|access/i.test(k)); } catch { return []; } }).catch(() => [] as string[]);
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
      const hi = sec.findings.filter((f) => f.risk === "High").length, med = sec.findings.filter((f) => f.risk === "Medium").length;
      step(`Security check done: ${sec.findings.length} finding(s) (${hi} high, ${med} medium). ${sec.zap.note}`, hi ? "fail" : med ? "warn" : "pass");
    }
    await followTester(); // messages sent during the security check
    if (ideas) await ideas;
    await followTester(); // ...and while the UI ideas were written
    if (inp.hints) {
      const all = (await actx.hints!().catch(() => [])).map(hintOf);
      unfollowed = all.slice(followed).map((h) => h.text);
      if (unfollowed.length) step(`Not carried out: ${unfollowed.length} message(s) came in when the AI could no longer act (${unfollowed.map((x) => `"${x.slice(0, 60)}"`).join(", ")}). Type "rerun" in the chat to start a new run that does them.`, "warn");
    }

    // ---- REPORT ----
    stage("Report");
    phase("report");
    if (agent.used) await summarize(agent, { host: target.host, pages: pages.size, requests: net.length, defects: defects.map((d) => ({ title: d.title, detail: d.detail.slice(0, 200) })) });
    await page.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
    await cdp.send("Page.stopScreencast").catch(() => {});
    return await finish(defects.length ? "defect_detected" : "completed");
  } catch (e) {
    // The time limit ends the run with what it found so far: a report, not a failure.
    if (e instanceof TimeUp) {
      step("Time limit reached: stopping here. Everything checked so far is in the report.", "warn");
      // The modules that run at the end still get a result (each bounded), instead of being reported as not tested.
      if ((chk.seo && !seoDone && context) || (inp.plan.flows.includes("security") && !sec)) extendRun(Date.now() + 240_000);
      if (chk.seo && !seoDone && context) { step("SEO checks · the time limit came first: running them now (up to 2 minutes)", "info"); await runSeo(Date.now() + 120_000).catch((x: Error) => step(`SEO checks could not run: ${x.message.slice(0, 120)}`, "warn")); }
      if (inp.plan.flows.includes("security") && !sec) {
        step("Security check · the time limit came first: collecting the OWASP ZAP scan and checking headers and cookies now (up to 2 minutes)", "info");
        const zap = zapEarly ? await Promise.race([zapEarly, new Promise<undefined>((r) => setTimeout(() => r(undefined), 90_000))]) : undefined;
        sec = await securityCheck(inp.target, inp.outDir, net, { tokenKeys: [], loginPostUrl: [...net].reverse().find((n) => n.method === "POST" && /login|signin|auth/i.test(n.url))?.url }, { zap: zap ? Promise.resolve(zap) : undefined }).catch(() => undefined);
        if (sec) step(`Security check done: ${sec.findings.length} finding(s). ${sec.zap.note}`, sec.findings.some((f) => f.risk === "High") ? "fail" : sec.findings.some((f) => f.risk === "Medium") ? "warn" : "pass");
      }
      await page?.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
      return await finish(defects.length ? "defect_detected" : "completed");
    }
    const cancelled = e instanceof Cancelled;
    step(cancelled ? "Run cancelled" : `Run stopped: ${(e as Error).message.split("\n")[0]}`, cancelled ? "warn" : "fail");
    await page?.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
    return await finish(cancelled ? "cancelled" : "failed", cancelled ? undefined : (e as Error).message.split("\n")[0]);
  }

  async function finish(outcome: RunSummary["outcome"], error?: string): Promise<RunSummary> {
    stage("Save evidence");
    zapStop.abort(); // a scan still going when the run stops (cancelled or failed) is removed
    // Playwright trace: kept only when no test-account or saved value was typed (the trace would store it in plain text).
    let trace: string | undefined, traceNote: string | undefined;
    if (context) {
      if (typedSecret) { await context.tracing.stop().catch(() => {}); traceNote = "not kept: this run typed test-account values, which a Playwright trace stores in plain text (use the HAR, screenshots and step log)"; }
      else if (await context.tracing.stop({ path: path.join(inp.outDir, "trace.zip") }).then(() => true, () => false)) trace = "trace.zip";
    }
    await context?.close().catch(() => {});
    // Console log file and DevTools-style Console / Network images for each defect.
    fs.writeFileSync(path.join(inp.outDir, "console.json"), JSON.stringify(consoleMsgs));
    fs.writeFileSync(path.join(inp.outDir, "ui.json"), JSON.stringify(uiPages, null, 2));
    fs.writeFileSync(path.join(inp.outDir, "console.log"), consoleMsgs.map((m) => `${m.at} [${m.type}] ${m.text}${m.source ? `  (${m.source})` : ""}`).join("\n") + "\n");
    for (const d of defects.slice(0, 15)) Object.assign(d, await renderPanels(browser, inp.outDir, d, consoleMsgs, net).catch(() => ({})));
    await browser.close().catch(() => {});
    let har: string | undefined;
    if (fs.existsSync(harTmp)) {
      const raw = JSON.parse(fs.readFileSync(harTmp, "utf8"));
      fs.writeFileSync(path.join(inp.outDir, "network.har"), JSON.stringify(scrubHar(raw, secrets)));
      fs.rmSync(harTmp); har = "network.har";
    }
    fs.writeFileSync(path.join(inp.outDir, "network.json"), JSON.stringify(net));
    fs.writeFileSync(path.join(inp.outDir, "defects.json"), JSON.stringify(defects, null, 2));
    for (const f of ["network.jsonl", "defects.jsonl"]) fs.rmSync(path.join(inp.outDir, f), { force: true });
    const s: RunSummary = {
      outcome, startedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, pages: [...pages].map((p) => scrubText(p, secrets)!),
      requests: net.length, failedRequests: net.filter((n) => n.status >= 400 || n.status === 0).length, defects: defects.length,
      har, final: fs.existsSync(path.join(inp.outDir, "final.png")) ? "final.png" : undefined, error, steps, login, profile: inp.profile.name, agent, scanProfile: scanProfile(inp.plan.scanProfile).name,
      browser: browserVersion || undefined, appBuild: appBuild || undefined, trace, traceNote, console: "console.log",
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
    fs.writeFileSync(path.join(inp.outDir, "summary.json"), JSON.stringify(s, null, 2));
    return s;
  }
}
