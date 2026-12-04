import fs from "node:fs";
import path from "node:path";
import { chromium, type Page, type Request } from "playwright";
import type { ExecutedCheck, QaConfig, RawFinding, RunnerResult, Step } from "@qa/core/types.ts";
import { assertInScope, resolveInScope } from "@qa/core/scope.ts";
import { redact } from "@qa/core/redact.ts";
import { evidenceDir, rel, slug, type RunnerCtx } from "./common.ts";
import { PANEL_JS } from "./panel.ts";
import { inspect } from "../discovery/inspect.ts";
import { isIrreversible, NAME_SHIM } from "../discovery/discover.ts";
import { locate, type ElementMemory, type Healing } from "../heal.ts";
import { agentModel, chatJson } from "../agent.ts";

interface NetRow { method: string; url: string; status: number; ms: number; n?: number }
interface Unit { console: string[]; pageErrors: string[]; bad: { url: string; status: number }[]; failed: string[]; rows: NetRow[]; blocked: string[] }
const newUnit = (): Unit => ({ console: [], pageErrors: [], bad: [], failed: [], rows: [], blocked: [] });
const shortUrl = (u: string) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return u.slice(0, 80); } }; // query strings dropped on purpose (may carry tokens)

/** ONE browser window with ONE tab for the whole run. Viewport changes (desktop/tablet/mobile) are done by resizing that tab;
 *  sessions are reset between test cases by clearing cookies and storage. In watch mode it is the real Chrome with a tester panel. */
export async function runPlaywright(cfg: QaConfig, ctx: RunnerCtx, opts: { locatorMemory?: Record<string, ElementMemory> } = {}): Promise<RunnerResult> {
  // Self-healing locators: what working selectors pointed at, from earlier runs (returned updated with the result).
  const locatorMemory: Record<string, ElementMemory> = { ...opts.locatorMemory }, healings: Healing[] = [];
  const healAi = agentModel() ? async (want: ElementMemory & { selector: string }, elements: string[]) => {
    const r = await chatJson<{ index: number }>("You match a remembered page element to the current page. Answer with the index of the one element that is the same control, or -1 if none is.",
      `Remembered element (selector "${want.selector}" no longer matches): ${JSON.stringify(want)}\nElements on the page now:\n${elements.join("\n")}`,
      { type: "object", properties: { index: { type: "integer" } }, required: ["index"] }, undefined, undefined, { kind: "locator healing", tier: "fast" });
    return r.index;
  } : undefined;
  const t0 = Date.now();
  const dir = evidenceDir(ctx, "playwright");
  const watch = !!process.env.QA_HEADED;
  const checks: ExecutedCheck[] = [];
  const findings: RawFinding[] = [];
  const raw: Record<string, unknown> = { routes: {}, workflows: {} };
  const networkLog: Record<string, NetRow[]> = {};
  const captures: { tc: string; tab: string; title: string; file: string }[] = [];
  const observations: { tc: string; unit: string; text: string }[] = [];
  const limitations = [
    "Browser checks cover only configured routes and workflows; no crawling.",
    "Accessibility is a DOM smoke check (alt text, labels, lang, title, viewport meta), not a WCAG audit.",
    "No visual-regression baseline is stored yet; layout checks are overflow-based.",
    "All checks run in one browser tab, resetting cookies/storage between test cases.",
  ];

  // ---- live tester-panel state ----
  const live = { show: watch, tab: "steps", tc: "", title: "", decision: "", steps: [] as { t: string; s: string }[], net: [] as NetRow[], con: [] as { t: string; m: string }[], bugs: [] as { sev: string; t: string }[] };
  let page!: Page;
  const sync = async () => { if (page) await page.evaluate((st) => { localStorage.setItem("__qa", JSON.stringify(st)); (window as unknown as { __qaRender?: () => void }).__qaRender?.(); }, live).catch(() => {}); };
  const origPush = findings.push.bind(findings);
  findings.push = (...fs_: RawFinding[]) => { for (const f of fs_) live.bugs.push({ sev: f.severity, t: f.summary.slice(0, 120) }); void sync(); return origPush(...fs_); };
  const push = (name: string, category: ExecutedCheck["category"], failed: boolean) => checks.push({ test_name: name, category, tool: "playwright_browser", status: failed ? "failed" : "passed" });

  const browser = await chromium.launch({
    ...(watch ? { channel: process.env.QA_BROWSER_CHANNEL ?? "chrome" } : {}),
    args: watch ? ["--window-size=1500,920", "--window-position=0,0", ...(process.env.QA_DEVTOOLS ? ["--auto-open-devtools-for-tabs"] : [])] : ["--no-sandbox"],
    headless: !watch, slowMo: watch ? 350 : 0,
    // In a sandbox all traffic goes through the run's egress proxy (Chromium still reaches loopback directly).
    ...(process.env.QA_EGRESS_PROXY_URL ? { proxy: { server: process.env.QA_EGRESS_PROXY_URL } } : {}),
  });
  const version = browser.version();
  const context = await browser.newContext({ viewport: watch ? null : { width: 1366, height: 850 }, serviceWorkers: "block", acceptDownloads: false, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce", recordVideo: { dir, size: { width: 1280, height: 720 } } });
  await context.addInitScript({ content: NAME_SHIM });
  let unit = newUnit();
  // Egress control: abort anything outside declared scope (incl. private hosts unless allowed).
  await context.route("**/*", (route) => {
    try { assertInScope(route.request().url(), ctx.scope); return route.continue(); }
    catch { unit.blocked.push(route.request().url()); return route.abort("blockedbyclient"); }
  });
  if (watch) await context.addInitScript({ content: PANEL_JS });
  else await context.addInitScript({ content: PANEL_JS }); // inert until live.show is true
  await context.tracing.start({ screenshots: true, snapshots: true });
  page = await context.newPage(); // the only tab
  context.on("page", (p) => { if (p !== page) { limitations.push("A popup/new tab was opened by the site and was closed to keep a single tab."); void p.close(); } });
  // real window size (watch mode, viewport: null) is measured once and restored after tablet/mobile checks
  const desktop = watch ? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => ({ width: 1500, height: 800 })) : { width: 1366, height: 850 };

  let secretValues: string[] = [];
  const scrub = (t: string) => secretValues.reduce((a, v) => a.split(v).join("[SECRET]"), redact(t));
  const starts = new WeakMap<Request, number>();
  page.on("request", (r) => starts.set(r, Date.now()));
  page.on("response", (r) => {
    const row: NetRow = { method: r.request().method(), url: shortUrl(r.url()), status: r.status(), ms: Date.now() - (starts.get(r.request()) ?? Date.now()) };
    unit.rows.push(row); live.net.push(row);
    if (r.status() >= 400) unit.bad.push({ url: r.url(), status: r.status() });
  });
  page.on("requestfailed", (r) => {
    const err = r.failure()?.errorText ?? "";
    const kind = /ERR_BLOCKED_BY_CLIENT/.test(err) ? -1 : /ERR_ABORTED/.test(err) ? -2 : 0; // -1 blocked by our scope filter, -2 cancelled when the test moved on
    const row: NetRow = { method: r.method(), url: shortUrl(r.url()), status: kind, ms: Date.now() - (starts.get(r) ?? Date.now()) };
    unit.rows.push(row); if (kind === 0) live.net.push(row);
    if (kind === 0) unit.failed.push(`${r.url()} ${err}`);
  });
  page.on("console", (m) => { if (/ERR_BLOCKED_BY_CLIENT/.test(m.text())) return; if (m.type() === "error" || m.type() === "warning") live.con.push({ t: m.type(), m: scrub(m.text()).slice(0, 220) }); if (m.type() === "error") unit.console.push(scrub(m.text())); });
  page.on("pageerror", (e) => { unit.pageErrors.push(scrub(e.message)); live.con.push({ t: "exception", m: scrub(e.message).slice(0, 220) }); });

  const setViewport = async (name: "desktop" | "tablet" | "mobile") => {
    await page.setViewportSize(name === "desktop" ? desktop : name === "tablet" ? { width: 768, height: 1024 } : { width: 375, height: 667 });
    await page.waitForTimeout(350);
  };
  const resetSession = async () => {
    await context.clearCookies();
    await page.evaluate(() => { const k = localStorage.getItem("__qa"); localStorage.clear(); sessionStorage.clear(); if (k) localStorage.setItem("__qa", k); }).catch(() => {});
    await page.goto("about:blank").catch(() => {});
  };
  const startUnit = async (title: string, tc: string) => {
    await resetSession();
    unit = newUnit(); live.net = []; live.con = []; live.steps = []; live.decision = ""; live.title = title; live.tc = tc; live.tab = "steps";
    await setViewport("desktop");
    await context.tracing.startChunk().catch(() => {});
  };
  const endUnit = async (tag: string, keepTrace: boolean): Promise<string | undefined> => {
    const tracePath = path.join(dir, `${tag}.trace.zip`);
    await context.tracing.stopChunk(keepTrace ? { path: tracePath } : {}).catch(() => {});
    const agg = new Map<string, NetRow & { n: number }>();
    for (const r of unit.rows) { const k = `${r.method} ${r.url} ${r.status}`; const e = agg.get(k); if (e) { e.n++; e.ms = Math.max(e.ms, r.ms); } else agg.set(k, { ...r, n: 1 }); }
    networkLog[tag] = [...agg.values()].sort((a, b) => Number(b.status === 0 || b.status >= 400) - Number(a.status === 0 || a.status >= 400)).slice(0, 80) as NetRow[];
    return keepTrace ? rel(ctx, tracePath) : undefined;
  };
  let capN = 0;
  const capturePanel = async (tab: string, tag: string): Promise<string> => {
    live.show = true; live.tab = tab; await sync(); await page.waitForTimeout(450);
    const file = path.join(dir, `cap-${tag}-${++capN}-${tab}.png`);
    await page.screenshot({ path: file, mask: [page.locator("input[type=password]")] }).catch(() => {});
    captures.push({ tc: live.tc, tab, title: live.title, file: rel(ctx, file) });
    if (!watch) { live.show = false; live.tab = "steps"; await sync(); }
    return rel(ctx, file);
  };
  /** If this unit saw errors, show Network then Console in the panel and screenshot both (evidence for every finding of the unit). */
  const autoCapture = async (tag: string, fromFinding: number) => {
    const realFailed = unit.failed.filter((f) => !/ERR_BLOCKED_BY_CLIENT/.test(f));
    if (!(unit.bad.length || unit.console.length || unit.pageErrors.length || realFailed.length)) return;
    const refs = [await capturePanel("network", tag), await capturePanel("console", tag)];
    for (const f of findings.slice(fromFinding)) for (const r of refs) if (!f.evidence_refs.includes(r)) f.evidence_refs.push(r);
  };

  const pageChecks = async (route: string, url: string, shotRef: string, tag: string, suffix: string, mark: { c: number; p: number; b: number }) => {
    const errs = [...unit.pageErrors.slice(mark.p), ...unit.console.slice(mark.c).filter((m) => !/Failed to load resource/.test(m))];
    push(`console-clean:${route}${suffix}`, "reliability", errs.length > 0);
    if (errs.length) findings.push({ tool: "playwright_browser", test_name: `console-clean:${route}${suffix}`, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `Console/page errors on ${route}`, expected: "no console errors on load", actual: errs.join(" | ").slice(0, 400), reproduction_steps: [`Open ${url}`, "Open the browser console"], location: { route }, evidence_refs: [shotRef], confidence: 0.9, exception: errs[0] });
    const bad = unit.bad.slice(mark.b).filter((r) => r.url !== url);
    push(`network-clean:${route}${suffix}`, "reliability", bad.length > 0);
    for (const b of bad) { const u = new URL(b.url); findings.push({ tool: "playwright_browser", test_name: `network-clean:${route}${suffix}`, status: "failed", severity: b.status >= 500 ? "high" : "low", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `Subresource ${u.pathname} returned HTTP ${b.status} on ${route}`, expected: "all subresources load (2xx/3xx)", actual: `HTTP ${b.status} for ${u.pathname}`, reproduction_steps: [`Open ${url}`, "Check the Network tab"], location: { route, endpoint: u.pathname, method: "GET" }, evidence_refs: [shotRef], confidence: 0.95, exception: `http ${b.status}` }); }
    const sample = () => page.evaluate(() => {
      const n = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      return { dcl: n ? Math.round(n.domContentLoadedEventEnd) : 0, load: n ? Math.round(n.loadEventEnd) : 0, bytes: Math.round(res.reduce((a, r) => a + (r.transferSize || 0), 0) / 1024), requests: res.length };
    });
    // three loads, median per metric: one slow load on a busy network no longer flips the result
    const samples = [await sample()];
    for (let i = 0; i < 2; i++) { await page.reload({ waitUntil: "load", timeout: 30000 }).catch(() => {}); await page.waitForTimeout(300); samples.push(await sample()); }
    const med = (k: "dcl" | "load" | "bytes" | "requests") => [...samples.map((x) => x[k])].sort((x, y) => x - y)[1];
    const perf = { dcl: med("dcl"), load: med("load"), bytes: med("bytes"), requests: med("requests"), samples: samples.map((x) => x.load) };
    (raw.routes as Record<string, unknown>)[`${tag}-perf`] = perf;
    const slow = perf.load > 3000 || perf.bytes > 3000;
    push(`perf-load:${route}${suffix}`, "reliability", slow);
    if (slow) findings.push({ tool: "playwright_browser", test_name: `perf-load:${route}${suffix}`, status: "failed", severity: "low", classification: "Potential", kind: "product_defect", category: "reliability", summary: `Slow or heavy page ${route}: load ${perf.load} ms, ${perf.bytes} KB over ${perf.requests} requests`, expected: "load event under 3000 ms and under 3000 KB transferred", actual: `median of 3 loads: load ${perf.load} ms (samples ${perf.samples.join("/")} ms), DOMContentLoaded ${perf.dcl} ms, ${perf.bytes} KB, ${perf.requests} requests`, reproduction_steps: [`Open ${url} on a cold cache`, "Check Performance/Network"], location: { route }, evidence_refs: [shotRef], confidence: 0.5, exception: "slow-load" });
    const a11y = await page.evaluate(() => {
      const out: string[] = [];
      if (!document.documentElement.getAttribute("lang")) out.push("<html> missing lang attribute");
      if (!document.title.trim()) out.push("document has no <title>");
      if (!document.querySelector('meta[name="viewport"]')) out.push("missing viewport meta tag");
      document.querySelectorAll("img").forEach((i) => { if (!i.hasAttribute("alt")) out.push(`img[src=${i.getAttribute("src")}] missing alt`); });
      document.querySelectorAll("input:not([type=hidden]):not([type=submit]):not([type=button]),select,textarea").forEach((el) => {
        const id = el.getAttribute("id");
        const labelled = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || (id && document.querySelector(`label[for="${id}"]`)) || el.closest("label");
        if (!labelled) out.push(`form control #${id ?? el.tagName.toLowerCase()} has no accessible label`);
      });
      return out;
    });
    push(`a11y-smoke:${route}${suffix}`, "uiux", a11y.length > 0);
    for (const msg of a11y) findings.push({ tool: "playwright_browser", test_name: `a11y-smoke:${route}${suffix}`, status: "failed", severity: "low", classification: "Confirmed", kind: "product_defect", category: "uiux", summary: `Accessibility smoke: ${msg}`, expected: "basic accessibility attributes present", actual: msg, reproduction_steps: [`Open ${url}`, "Inspect the DOM"], location: { route }, evidence_refs: [shotRef], confidence: 0.85, exception: msg.replace(/\[src=[^\]]*\]/, "") });

    // fit: the page must fit the window width at every size (no horizontal scrolling)
    for (const vp of ["desktop", "tablet", "mobile"] as const) {
      await setViewport(vp);
      const over = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
      const fail = over.sw > over.iw + 1;
      const name = vp === "mobile" ? `responsive-overflow:${route}${suffix}` : `responsive-overflow-${vp}:${route}${suffix}`;
      push(name, "uiux", fail);
      const vshot = path.join(dir, `${tag}-${vp}.png`); if (vp !== "desktop") await page.screenshot({ path: vshot, fullPage: true });
      live.steps.push({ t: `${vp} fit check: content ${over.sw}px vs window ${over.iw}px`, s: fail ? "fail" : "ok" }); await sync();
      if (fail) findings.push({ tool: "playwright_browser", test_name: name, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "uiux", summary: `Page does not fit the ${vp} window on ${route} (content ${over.sw}px > viewport ${over.iw}px)`, expected: `no horizontal scroll at ${vp} width`, actual: `scrollWidth=${over.sw}, viewport=${over.iw}`, reproduction_steps: [`Open ${url} at ${vp} size`], location: { route }, evidence_refs: [vp === "desktop" ? shotRef : rel(ctx, vshot)], confidence: 0.9, exception: `overflow-x ${vp}` });
      if (watch) await page.waitForTimeout(700);
    }
    await setViewport("desktop");
  };

  /** Fixed retry policy (cfg.retries): if any check of a page or flow failed, run it once more in a fresh session.
   *  Same result twice => that result. Different results => "flaky": reported by name and excluded from the score. */
  const withRetry = async (attempt: () => Promise<void>) => {
    const c0 = checks.length, f0 = findings.length;
    await attempt();
    if (!(cfg.retries ?? 0) || !checks.slice(c0).some((c) => c.status === "failed")) return;
    const first = checks.splice(c0);
    findings.splice(f0);
    await attempt();
    const second = new Map(checks.slice(c0).map((c) => [c.test_name, c]));
    const flaky = new Set<string>();
    for (const a of first) {
      const b = second.get(a.test_name);
      if (!b) { if (a.status === "failed") { checks.push({ ...a, status: "flaky", detail: `attempt 1: failed${a.detail ? ` (${a.detail})` : ""}; attempt 2: not reached` }); flaky.add(a.test_name); } continue; }
      if ((a.status === "failed") !== (b.status === "failed")) { b.detail = `attempt 1: ${a.status}${a.detail ? ` (${a.detail})` : ""}; attempt 2: ${b.status}${b.detail ? ` (${b.detail})` : ""}`; b.status = "flaky"; flaky.add(a.test_name); }
    }
    for (const [n, b] of second) if (!first.some((a) => a.test_name === n) && b.status === "failed") { b.status = "flaky"; b.detail = "attempt 1: not reached; attempt 2: failed"; flaky.add(n); }
    for (let i = findings.length - 1; i >= f0; i--) if (flaky.has(findings[i].test_name)) findings.splice(i, 1);
    for (const n of flaky) observations.push({ tc: "", unit: n, text: `FLAKY: ${n} gave different results on two attempts; it is reported and excluded from the score` });
  };

  try {
    // ================= route checks (desktop -> tablet -> mobile, same tab) =================
    const runRoute = async (route: string): Promise<void> => {
      const url = resolveInScope(cfg.baseUrl, route, ctx.scope);
      const tag = slug(route);
      await startUnit(`${route}: load, console, network, speed, a11y, layout`, "ROUTE CHECK");
      const startF = findings.length;
      live.steps = [{ t: `open ${route}`, s: "run" }]; await sync();
      let mainStatus = 0;
      try { mainStatus = (await page.goto(url, { waitUntil: "load", timeout: 20000 }))?.status() ?? 0; }
      catch (e) {
        findings.push({ tool: "playwright_browser", test_name: `route-load:${route}`, status: "error", severity: "medium", classification: "Needs Review", kind: "inconclusive", category: "reliability", summary: `Navigation to ${route} failed to complete`, expected: "page loads", actual: redact(String(e)), reproduction_steps: [`Open ${url}`], location: { route }, evidence_refs: [], confidence: 0.4, exception: String(e).split("\n")[0] });
        checks.push({ test_name: `route-load:${route}`, category: "functionality", tool: "playwright_browser", status: "error" });
        await endUnit(tag, false); return;
      }
      await page.waitForTimeout(watch ? 1200 : 400);
      const shot = path.join(dir, `${tag}-desktop.png`); await page.screenshot({ path: shot, fullPage: true });
      const shotRef = rel(ctx, shot);
      live.steps = [{ t: `open ${route}: HTTP ${mainStatus}`, s: mainStatus >= 400 ? "fail" : "ok" }]; await sync();

      const navFail = mainStatus >= 400;
      push(`route-load:${route}`, "functionality", navFail);
      if (navFail) findings.push({ tool: "playwright_browser", test_name: `route-load:${route}`, status: "failed", severity: "high", classification: "Confirmed", kind: "product_defect", category: "functionality", summary: `Route ${route} returns HTTP ${mainStatus}`, expected: "HTTP 200 for linked route", actual: `HTTP ${mainStatus}`, reproduction_steps: [`GET ${url}`], location: { route }, evidence_refs: [shotRef], confidence: 0.95, exception: `http ${mainStatus}` });
      else {
        await pageChecks(route, url, shotRef, tag, "", { c: 0, p: 0, b: 0 });
      }
      await autoCapture(`route-${tag}`, startF);
      const tr = await endUnit(`route-${tag}`, true);
      if (tr) for (const f of findings.slice(startF)) f.evidence_refs.push(tr);
      (raw.routes as Record<string, unknown>)[tag] = { url, status: mainStatus, console: unit.console, pageErrors: unit.pageErrors, badResponses: unit.bad, failedRequests: unit.failed, requests: unit.rows, blockedByScope: unit.blocked };
    };
    for (const route of cfg.routes) await withRetry(() => runRoute(route));

    // ================= workflows / test cases =================
    const runWorkflow = async (wf: QaConfig["workflows"][number]): Promise<void> => {
      const tag = `wf-${slug(wf.name)}`;
      const tcStatus: Record<string, "passed" | "failed" | "error"> = {};
      const tcDetail: Record<string, string> = {};
      const mem: Record<string, number> = {};
      const readNum = async (sel: string) => Number(((await page.locator(sel).first().innerText({ timeout: 3000 }).catch(() => "0")) || "0").replace(/\D/g, "") || 0);
      const envNames = (list: Step[]): string[] => list.flatMap((x) => (x.action === "fillEnv" ? [x.env] : x.action === "ifUrlContains" ? envNames(x.then) : []));
      const usesSecrets = envNames(wf.steps).length > 0;
      secretValues = envNames(wf.steps).map((n) => process.env[n] ?? "").filter((v) => v.length >= 3);
      await startUnit(wf.name, "");
      const startF = findings.length;
      const name = `workflow:${wf.name}`;
      let failure = undefined as { step: number; expected: string; actual: string } | undefined;
      let failShot: string | undefined;
      const steps: string[] = [];
      let n = 0;
      let navMark = { c: 0, p: 0, b: 0 }; // console/network position when the current page was opened
      const flowTs = String(Date.now()); // one value per flow: sign-up and the later login type the same {{ts}} email
      const sub = (v: string) => v.replace(/\{\{ts\}\}/g, flowTs);
      const describe = (s: Step) => (s.action === "fillEnv" ? JSON.stringify({ action: "fillEnv", selector: s.selector, env: s.env }) : s.action === "ifUrlContains" ? JSON.stringify({ action: "ifUrlContains", contains: s.contains, then: `${s.then.length} step(s)` }) : JSON.stringify(s));
      const find = (selector: string, frame: string | undefined, idx: number) =>
        locate(page, frame ? page.frameLocator(frame) : page, selector, `${wf.name}, step ${idx}`, { memory: locatorMemory, ai: frame ? undefined : healAi, onHeal: (h) => healings.push(h) });
      const runSteps = async (list: Step[]): Promise<void> => {
        for (const s of list) {
          if (failure) return;
          const idx = ++n;
          steps.push(`${idx}. ${describe(s)}${s.optional ? " (optional)" : ""}`);
          if (s.tc) live.tc = s.tc;
          const liveStep = { t: s.action + " " + ("selector" in s ? s.selector : "url" in s ? s.url : "contains" in s ? s.contains : "tab" in s ? s.tab : "").slice(0, 70), s: "run" }; live.steps.push(liveStep); await sync();
          try {
            if (s.action === "goto") { navMark = { c: unit.console.length, p: unit.pageErrors.length, b: unit.bad.length }; await page.goto(resolveInScope(cfg.baseUrl, s.url, ctx.scope), { waitUntil: "load", timeout: 20000 }); }
            else if (s.action === "gotoUnlessAt") {
              const here = new URL(page.url()).pathname;
              observations.push({ tc: live.tc, unit: wf.name, text: `after login the site landed on ${here}` });
              if (here !== s.url) { navMark = { c: unit.console.length, p: unit.pageErrors.length, b: unit.bad.length }; await page.goto(resolveInScope(cfg.baseUrl, s.url, ctx.scope), { waitUntil: "load", timeout: 20000 }); }
              else navMark = { c: 0, p: 0, b: 0 };
            }
            else if (s.action === "pageChecks") {
              const route = new URL(page.url()).pathname || "/";
              if (route.includes("/login")) { failure = { step: idx, expected: "a logged-in page to check", actual: "still on the login page (login did not succeed)" }; }
              else {
                await page.waitForTimeout(watch ? 1000 : 300);
                const shotF = path.join(dir, `${tag}-${slug(route)}-loggedin.png`); await page.screenshot({ path: shotF, fullPage: true, mask: [page.locator("input[type=password]")] });
                await pageChecks(route, page.url(), rel(ctx, shotF), `${tag}-${slug(route)}`, " (logged in)", navMark);
              }
            }
            else if (s.action === "fill") await (await find(s.selector, s.frame, idx)).fill(sub(s.value), { timeout: 5000 });
            else if (s.action === "click") {
              const loc = await find(s.selector, s.frame, idx);
              if (!s.allowIrreversible) { const label = await loc.evaluate((e) => `${(e as HTMLElement).innerText ?? ""} ${e.getAttribute("value") ?? ""} ${e.getAttribute("aria-label") ?? ""}`, undefined, { timeout: 5000 }).catch(() => ""); if (isIrreversible(label)) throw new Error(`safety policy: refused to click "${label.trim()}" (irreversible action)`); }
              if (s.waitFor) { // wait for the slow API call this click triggers and record its status, timing and (non-secret) message
                const limit = s.waitFor.timeoutMs ?? 30000, t1 = Date.now();
                const respP = page.waitForResponse((r) => r.url().includes(s.waitFor!.contains) && r.request().method() !== "OPTIONS", { timeout: limit }).catch(() => null);
                await loc.click({ timeout: 5000 });
                const resp = await respP, took = Date.now() - t1;
                if (!resp) failure = { step: idx, expected: `API call "${s.waitFor.contains}" responds within ${limit / 1000} s`, actual: `no response after ${took} ms` };
                else {
                  let note = ""; try { const j = await resp.json(); note = ` body: ${JSON.stringify({ success: j.success, message: typeof j.message === "string" ? j.message.slice(0, 140) : undefined })}`; } catch {}
                  observations.push({ tc: live.tc, unit: wf.name, text: `${resp.request().method()} ${shortUrl(resp.url())} -> HTTP ${resp.status()} in ${took} ms${note}` });
                  if (took > 5000) findings.push({ tool: "playwright_browser", test_name: `workflow-latency:${wf.name}`, status: "failed", severity: took > 8000 ? "high" : "medium", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `${resp.request().method()} ${shortUrl(resp.url())} took ${(took / 1000).toFixed(1)} s to respond (HTTP ${resp.status()})`, expected: "API responds within 5 s after the user submits", actual: `${took} ms, HTTP ${resp.status()}${note}`, reproduction_steps: steps, location: { endpoint: shortUrl(resp.url()), method: resp.request().method() }, evidence_refs: [], confidence: 0.9, exception: "slow-api " + shortUrl(resp.url()) });
                }
                await page.waitForTimeout(500);
              } else { await loc.click({ timeout: 5000 }); await page.waitForTimeout(300); }
            }
            else if (s.action === "fillEnv") {
              if (!/^QA_SECRET_[A-Z0-9_]+$/.test(s.env)) throw new Error(`env var ${s.env} not allowed (must match QA_SECRET_*)`);
              const v = process.env[s.env];
              if (v === undefined) throw new Error(`environment variable ${s.env} is not set`);
              await (await find(s.selector, s.frame, idx)).fill(sub(v), { timeout: 5000 });
            }
            else if (s.action === "wait") await page.waitForTimeout(Math.min(s.ms, 10000));
            else if (s.action === "expectUrlNot") { await page.waitForTimeout(1500); if (page.url().includes(s.contains)) failure = { step: idx, expected: `URL no longer contains "${s.contains}"`, actual: `still at ${new URL(page.url()).pathname}` }; }
            else if (s.action === "expectUrlContains") { await page.waitForTimeout(1500); if (!page.url().includes(s.contains)) failure = { step: idx, expected: `URL contains "${s.contains}"`, actual: `URL is ${new URL(page.url()).pathname}` }; }
            else if (s.action === "expectVisible") { const ok = await (await find(s.selector, undefined, idx)).isVisible({ timeout: 4000 }).catch(() => false); if (!ok) failure = { step: idx, expected: `${s.selector} is visible`, actual: "element not visible" }; }
            else if (s.action === "expectCount") {
              const count = await page.locator(s.selector).count();
              observations.push({ tc: live.tc, unit: wf.name, text: `${count} element(s) match ${s.selector} (expected at least ${s.min})` });
              liveStep.t += ` -> found ${count}`;
              if (count < s.min) failure = { step: idx, expected: `at least ${s.min} element(s) match ${s.selector}`, actual: `found ${count}` };
            }
            else if (s.action === "checkImages") {
              const info = await page.evaluate(() => { const imgs = Array.from(document.images); return { total: imgs.length, broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.currentSrc || i.src) }; });
              observations.push({ tc: live.tc, unit: wf.name, text: `images: ${info.total} total, ${info.broken.length} broken${info.broken.length ? " (" + info.broken.slice(0, 4).map(shortUrl).join(", ") + ")" : ""}` });
              if (info.broken.length) failure = { step: idx, expected: "every image loads", actual: `${info.broken.length} of ${info.total} images failed: ${info.broken.slice(0, 4).map(shortUrl).join(", ")}` };
            }
            else if (s.action === "capturePanel") await capturePanel(s.tab, tag);
            else if (s.action === "ifUrlContains") {
              if (page.url().includes(s.contains)) { steps.push(`   -> condition met (URL contains "${s.contains}"): running ${s.then.length} step(s)`); live.decision = `still on "${s.contains}" -> taking the fallback branch (${s.then.length} steps)`; await sync(); await runSteps(s.then); }
              else { steps.push(`   -> condition not met: skipped`); live.decision = `not on "${s.contains}" -> fallback branch skipped`; await sync(); }
            }
            else if (s.action === "scrollPage") {
              const r = await page.evaluate(async () => {
                const step = Math.max(200, window.innerHeight * 0.8); let n = 0;
                for (; n < 40 && window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 2; n++) { window.scrollBy(0, step); await new Promise((x) => setTimeout(x, 350)); }
                const h = document.documentElement.scrollHeight; window.scrollTo(0, 0); return { screens: n, height: h };
              });
              await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
              observations.push({ tc: live.tc, unit: wf.name, text: `scrolled the whole page: ${r.screens} screen(s), height ${r.height}px` });
              liveStep.t += ` -> ${r.screens} screens`;
            }
            else if (s.action === "clearSession") { await context.clearCookies(); await page.evaluate(() => { const k = localStorage.getItem("__qa"); localStorage.clear(); sessionStorage.clear(); if (k) localStorage.setItem("__qa", k); }).catch(() => {}); }
            else if (s.action === "expectValidation") {
              await page.waitForTimeout(1200);
              const v = (await page.evaluate(inspect, "validation")) as { invalid: string[]; alerts: string[] };
              const all = [...v.invalid, ...v.alerts];
              const body = s.text ? (await page.locator("body").innerText().catch(() => "")).toLowerCase() : "";
              const ok = s.native ? v.invalid.length > 0 : s.text ? all.some((m) => m.toLowerCase().includes(s.text!.toLowerCase())) || body.includes(s.text.toLowerCase()) : all.length > 0;
              observations.push({ tc: live.tc, unit: wf.name, text: `validation shown: ${all.join(" | ").slice(0, 200) || "none"}` });
              if (!ok) failure = { step: idx, expected: s.text ? `validation message "${s.text}"` : "a validation message or alert", actual: all.length ? `shown: ${all.join(" | ").slice(0, 160)}` : "no validation message or alert was shown" };
            }
            else if (s.action === "rememberNumber") mem[s.key] = await readNum(s.selector);
            else if (s.action === "expectNumber") {
              const want = (mem[s.key] ?? 0) + s.delta; let got = await readNum(s.selector);
              for (let i = 0; i < 10 && got !== want; i++) { await page.waitForTimeout(500); got = await readNum(s.selector); }
              liveStep.t += ` -> ${got}`;
              if (got !== want) failure = { step: idx, expected: `${s.selector} shows ${want} (was ${mem[s.key] ?? 0}, change ${s.delta >= 0 ? "+" : ""}${s.delta})`, actual: `shows ${got}` };
            }
            else if (s.action === "checkCartMath") {
              const t = (await page.evaluate(inspect, "totals")) as { subtotal?: number; shipping?: number; total?: number };
              observations.push({ tc: live.tc, unit: wf.name, text: `cart totals: subtotal ${t.subtotal}, shipping ${t.shipping ?? 0}, total ${t.total}` });
              if (t.subtotal === undefined || t.total === undefined) failure = { step: idx, expected: "subtotal and total are shown", actual: `subtotal ${t.subtotal}, total ${t.total}` };
              else if (Math.abs(t.subtotal + (t.shipping ?? 0) - t.total) > 0.01) failure = { step: idx, expected: `total = subtotal + shipping = ${t.subtotal + (t.shipping ?? 0)}`, actual: `total shown: ${t.total}` };
            }
            else if (s.action === "expectText") {
              const actual = (await (await find(s.selector, undefined, idx)).textContent({ timeout: 5000 }))?.trim() ?? "";
              if (!actual.includes(s.text)) failure = { step: idx, expected: `${s.selector} contains "${s.text}"`, actual: `${s.selector} text was "${actual}"` };
            }
          } catch (e) { failure = { step: idx, expected: `step ${idx} (${s.action}) succeeds`, actual: scrub(String(e).split(String.fromCharCode(10))[0]) }; }
          const optFailed = !!failure && !!s.optional;
          liveStep.s = failure ? (s.optional ? "warn" : "fail") : "ok";
          if (failure && s.tc && !tcDetail[s.tc]) tcDetail[s.tc] = `step ${failure.step}: expected ${failure.expected}; actual: ${failure.actual}`;
          if (s.tc) { const bad = failure ? (optFailed ? "error" : "failed") : "passed"; const prev = tcStatus[s.tc]; tcStatus[s.tc] = prev === "failed" || bad === "failed" ? "failed" : prev === "error" || bad === "error" ? "error" : "passed"; }
          await sync();
          if (failure && s.optional) { steps.push(`   -> optional step failed (${failure.actual}); continuing`); failure = undefined; }
          if (failure && s.soft) { // the case fails with evidence, but the flow goes on: later steps do not depend on this check
            const sf = path.join(dir, `${tag}-SOFTFAIL-step${failure.step}.png`);
            await page.screenshot({ path: sf, fullPage: true, mask: [page.locator("input[type=password]")] }).catch(() => {});
            findings.push({ tool: "playwright_browser", test_name: `tc:${s.tc ?? wf.name}`, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "functionality", summary: `"${wf.name}" step ${failure.step} (${s.tc ?? s.action}): ${failure.actual}`.slice(0, 300), expected: failure.expected, actual: failure.actual, reproduction_steps: [...steps], location: { route: new URL(page.url()).pathname }, evidence_refs: [rel(ctx, sf)], confidence: 0.9, exception: `${s.tc ?? s.action} ${failure.expected}` });
            steps.push(`   -> check failed (${failure.actual}); the case is failed, the flow continues`); failure = undefined;
          }
          if (failure && !failShot) { // screenshot the instant the failure is detected
            failShot = path.join(dir, `${tag}-FAILED-step${failure.step}.png`);
            await page.screenshot({ path: failShot, fullPage: true, mask: [page.locator("input[type=password]")] }).catch(() => {});
          }
        }
      };
      await runSteps(wf.steps);
      if (wf.negative) { // invalid-input cases: a 4xx rejection is the expected behaviour, recorded as an observation, not a bug
        for (const b of unit.bad.filter((x) => x.status < 500)) observations.push({ tc: live.tc, unit: wf.name, text: `expected rejection recorded: HTTP ${b.status} ${shortUrl(b.url)}` });
        unit.bad = unit.bad.filter((x) => x.status >= 500);
        unit.console = unit.console.filter((m) => !/Failed to load resource/.test(m));
      }
      const shot = path.join(dir, `${tag}.png`); await page.screenshot({ path: shot, fullPage: true, mask: [page.locator("input[type=password]")] });
      push(name, "functionality", !!failure);
      const realFailed = unit.failed.filter((f) => !/ERR_BLOCKED_BY_CLIENT/.test(f));
      const related = [...unit.pageErrors, ...unit.console];
      if (failure) findings.push({ tool: "playwright_browser", test_name: name, status: "failed", severity: "high", classification: "Confirmed", kind: "product_defect", category: "functionality", summary: `"${wf.name}" failed at step ${failure.step}${related.length ? `; page reported: ${related[0]}` : ""}`, expected: failure.expected, actual: failure.actual, reproduction_steps: steps, location: { route: new URL(cfg.baseUrl).pathname || "/" }, evidence_refs: [...(failShot ? [rel(ctx, failShot)] : []), rel(ctx, shot)], confidence: 0.9, exception: related[0] ?? failure.actual });
      const apiBad = unit.bad.map((b) => ({ ...b, path: shortUrl(b.url) }));
      push(`workflow-network:${wf.name}`, "reliability", apiBad.length > 0 || realFailed.length > 0);
      for (const b of apiBad) findings.push({ tool: "playwright_browser", test_name: `workflow-network:${wf.name}`, status: "failed", severity: b.status >= 500 ? "high" : "medium", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `During "${wf.name}", ${b.path} returned HTTP ${b.status}`, expected: "requests succeed (2xx/3xx)", actual: `HTTP ${b.status} for ${b.path}`, reproduction_steps: steps, location: { endpoint: b.path, method: "GET" }, evidence_refs: [rel(ctx, shot)], confidence: 0.9, exception: `${b.path} ${b.status}` });
      for (const f of realFailed) findings.push({ tool: "playwright_browser", test_name: `workflow-network:${wf.name}`, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `During "${wf.name}", a request failed: ${shortUrl(f.split(" ")[0])}`, expected: "requests complete", actual: scrub(f.slice(0, 200)), reproduction_steps: steps, location: { endpoint: shortUrl(f.split(" ")[0]) }, evidence_refs: [rel(ctx, shot)], confidence: 0.85, exception: shortUrl(f.split(" ")[0]) });
      if (related.length && !failure) findings.push({ tool: "playwright_browser", test_name: `workflow-console:${wf.name}`, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `Console errors during "${wf.name}": ${related[0].slice(0, 100)}`, expected: "no console errors", actual: related.join(" | ").slice(0, 400), reproduction_steps: steps, location: {}, evidence_refs: [rel(ctx, shot)], confidence: 0.85, exception: related[0] });
      await autoCapture(tag, startF);
      const tr = await endUnit(tag, !usesSecrets);
      if (tr) for (const f of findings.slice(startF)) f.evidence_refs.push(tr);
      (raw.workflows as Record<string, unknown>)[wf.name] = { steps, failure, console: unit.console, pageErrors: unit.pageErrors, requests: unit.rows, badResponses: unit.bad, failedRequests: unit.failed.map(scrub) };
      secretValues = [];
      for (const [id, st] of Object.entries(tcStatus)) checks.push({ test_name: `tc:${id}`, category: "functionality", tool: "playwright_browser", status: st, detail: tcDetail[id] });
    };
    for (const wf of cfg.workflows) await withRetry(() => runWorkflow(wf));
  } finally {
    const video = page.video();
    await context.close();
    try { const vp = await video?.path(); if (vp) fs.renameSync(vp, path.join(dir, "session.webm")); } catch {}
    await browser.close();
  }

  const blockedHosts = new Set<string>();
  for (const r of Object.values(raw.routes as Record<string, { blockedByScope?: string[] }>)) for (const b of r.blockedByScope ?? []) { try { blockedHosts.add(new URL(b).host); } catch {} }
  if (blockedHosts.size) limitations.push(`Requests to out-of-scope hosts were blocked by the egress filter and NOT tested: ${[...blockedHosts].join(", ")}. Re-run with --allow-hosts to include them.`);
  fs.writeFileSync(path.join(dir, "network-log.json"), JSON.stringify(networkLog, null, 1));
  fs.writeFileSync(path.join(dir, "captures.json"), JSON.stringify({ captures, observations }, null, 1));
  const rawPath = path.join(dir, "raw.json");
  fs.writeFileSync(rawPath, JSON.stringify(raw, null, 2));
  for (const f of findings) f.raw_output_ref = rel(ctx, rawPath);
  // Every healed locator is reported for a person to update the selector (Needs Review, severity info: no score penalty).
  for (const h of healings) findings.push({ tool: "playwright_browser", test_name: `locator-healed:${h.selector}`, status: "failed", severity: "info", classification: "Needs Review", kind: "test_failure", category: "reliability",
    summary: `Selector "${h.selector}" no longer matches; the step used ${h.found} instead (${h.strategy})`, expected: `"${h.selector}" matches the element`, actual: `healed by ${h.strategy}: ${h.found}`,
    reproduction_steps: [h.where], location: { selector: h.selector } as RawFinding["location"], evidence_refs: [], confidence: h.strategy === "ai" ? 0.5 : 0.8, exception: `locator-healed ${h.strategy}` });
  if (healings.length) limitations.push(`${healings.length} selector(s) no longer matched and were healed (see the locator-healed findings); update them in the config.`);
  return { tool: "playwright_browser", tool_version: `${watch ? "Google Chrome" : "chromium"} ${version} / playwright`, environment: "", checks, findings, raw_output_ref: rel(ctx, rawPath), limitations, duration_ms: Date.now() - t0, locatorMemory };
}
