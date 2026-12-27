import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import type { ExecutedCheck, QaConfig, RawFinding, RunnerResult, VisualBrowser, VisualViewport } from "@qa/core/types.ts";
import { assertInScope } from "@qa/core/scope.ts";
import { evidenceDir, rel, slug, type RunnerCtx } from "./common.ts";
import { NAME_SHIM } from "../discovery/discover.ts";
import { gotoResilient } from "../resilient.ts";
import { baselineKey, findTarget, openTarget, type BrowserTarget, type OpenedTarget } from "../browsers/targets.ts";

/**
 * Cross-browser visual grid. Every configured route is opened in Chromium, Firefox and WebKit at desktop, tablet and
 * phone widths, made stable (frozen animations and transitions, fixed clock, seeded Math.random, masked dynamic areas),
 * screenshotted, checked for layout problems, and compared with its baseline for the same browser, OS and width.
 *
 * Phase 9: `visual.targets` can name any browser target instead (installed Chrome and Edge, a browser server on a VM,
 * BrowserStack / LambdaTest machines and real Android phones: see browsers/targets.ts). A phone target is captured
 * once per route at its own screen size.
 *
 * Baselines: <repo>/visual-baselines/<target>-<os>/<viewport>/<route>.png (approve a run's captures with
 * `qa visual approve`). Accepted differences: <repo>/visual-allowlist.json, e.g.
 *   [{ "route": "/", "browser": "webkit", "check": "pixel", "reason": "WebKit renders the hero font 1px wider" }]
 * Output: evidence/visual/{current,diff}/... and evidence/visual/index.html (the browser × route grid).
 */
export const VIEWPORTS: Record<VisualViewport, { width: number; height: number }> = { desktop: { width: 1440, height: 900 }, tablet: { width: 834, height: 1112 }, phone: { width: 390, height: 844 } };
const OS = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
// The clock stands still for steady captures, but on today's date: a site that asks another service for "the last weeks"
// gets an error for a day in the past, which is ours and not the site's.
const FIXED_TIME = new Date(new Date().toISOString().slice(0, 10));
const MAX_HEIGHT = 4000;
const STABLE_CSS = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";
const SEED = "(()=>{let s=123456789;Math.random=()=>{s|=0;s=s+0x6D2B79F5|0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};})();";

export type VisualCheck = "pixel" | "overflow" | "clipped" | "overlap" | "broken-image" | "style" | "console" | "network";
interface Allowed { route?: string; browser?: string; viewport?: VisualViewport; check: VisualCheck; reason?: string }
interface Layout {
  overflow: { scrollWidth: number; viewport: number; offenders: string[] };
  clipped: string[]; overlaps: string[]; brokenImages: string[];
  styles: Record<string, Record<string, string>>;
}
export interface Cell {
  route: string; browser: string; viewport: VisualViewport; current?: string; baseline?: string; diff?: string;
  status: "same" | "changed" | "new" | "size-changed" | "error"; diffRatio?: number; error?: string;
  layout?: Layout; consoleErrors: string[]; failedRequests: string[];
}

export async function layoutChecks(page: Page): Promise<Layout> {
  await page.evaluate(NAME_SHIM).catch(() => {});
  return page.evaluate(() => {
    const vis = (e: Element) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0; };
    const desc = (e: Element) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""}${typeof e.className === "string" && e.className.trim() ? `.${e.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""}${(e.textContent ?? "").trim() ? ` "${(e.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30)}"` : ""}`;
    const vw = document.documentElement.clientWidth, all = Array.from(document.querySelectorAll("body *"));
    const offenders = document.documentElement.scrollWidth > vw + 1 ? all.filter((e) => vis(e) && e.getBoundingClientRect().right > vw + 1 && !(e.parentElement && e.parentElement.getBoundingClientRect().right > vw + 1)).slice(0, 5).map(desc) : [];
    const clipped = all.filter((e) => {
      const cs = getComputedStyle(e);
      if (!vis(e) || !(cs.overflow === "hidden" || cs.overflowX === "hidden" || cs.overflowY === "hidden")) return false;
      // Shortened with "…" on purpose (one line, or a set number of lines): the reader sees that there is more.
      if (cs.textOverflow === "ellipsis" || Number(cs.getPropertyValue("-webkit-line-clamp")) > 0) return false;
      if (e.clientWidth <= 2 || e.clientHeight <= 2) return false; // text for screen readers only: squeezed to a pixel on purpose
      return !!(e as HTMLElement).innerText?.trim() && (e.scrollWidth > e.clientWidth + 2 || e.scrollHeight > e.clientHeight + 2) && e.children.length === 0;
    }).slice(0, 5).map(desc);
    // Only what a person sees: not hidden by a parent, not scrolled out of a panel; a link that wraps counts line by line.
    const shown = (e: Element) => { for (let x: Element | null = e; x; x = x.parentElement) { const cs = getComputedStyle(x); if (cs.visibility === "hidden" && x === e || cs.display === "none" || Number(cs.opacity) < 0.05) return false; } return true; };
    type Box = { l: number; t: number; r: number; b: number };
    const boxes = (e: Element): Box[] => {
      let c: Box = { l: -1e9, t: -1e9, r: 1e9, b: 1e9 };
      for (let x = getComputedStyle(e).position === "fixed" ? null : e.parentElement; x && x !== document.body && x !== document.documentElement; x = x.parentElement) {
        const cs = getComputedStyle(x), q = x.getBoundingClientRect();
        if (cs.overflowX !== "visible") c = { ...c, l: Math.max(c.l, q.left), r: Math.min(c.r, q.right) };
        if (cs.overflowY !== "visible") c = { ...c, t: Math.max(c.t, q.top), b: Math.min(c.b, q.bottom) };
        if (cs.position === "fixed") break;
      }
      return Array.from(e.getClientRects()).map((q) => ({ l: Math.max(q.left, c.l), t: Math.max(q.top, c.t), r: Math.min(q.right, c.r), b: Math.min(q.bottom, c.b) })).filter((q) => q.r - q.l > 1 && q.b - q.t > 1);
    };
    // A floating button passes over the page while it scrolls: what lies under it can be scrolled free.
    const floats = (e: Element) => { for (let x: Element | null = e; x; x = x.parentElement) if (/fixed|sticky/.test(getComputedStyle(x).position)) return true; return false; };
    const area = (q: Box) => Math.max(0, q.r - q.l) * Math.max(0, q.b - q.t);
    const covers = (a: Box, b: Box) => { const w = Math.min(a.r, b.r) - Math.max(a.l, b.l), h = Math.min(a.b, b.b) - Math.max(a.t, b.t); return w > 0 && h > 0 && w * h > 0.3 * Math.min(area(a), area(b)); };
    const ctrls = Array.from(document.querySelectorAll("a[href],button,input:not([type=hidden]),select,textarea,[role=button]")).filter((e) => vis(e) && shown(e)).slice(0, 150).map((e) => ({ e, q: boxes(e), f: floats(e) })).filter((x) => x.q.length);
    const overlaps: string[] = [];
    for (let i = 0; i < ctrls.length && overlaps.length < 5; i++) for (let j = i + 1; j < ctrls.length && overlaps.length < 5; j++) {
      const a = ctrls[i], b = ctrls[j];
      if (a.e.contains(b.e) || b.e.contains(a.e) || a.f !== b.f) continue;
      if (a.q.some((x) => b.q.some((y) => covers(x, y)))) overlaps.push(`${desc(a.e)} overlaps ${desc(b.e)}`);
    }
    const brokenImages = Array.from(document.images).filter((i) => vis(i) && i.complete && i.naturalWidth === 0).slice(0, 10).map((i) => i.currentSrc || i.src);
    const styles: Record<string, Record<string, string>> = {};
    for (const sel of ["body", "h1", "h2", "button", "a", "input"]) {
      const e = Array.from(document.querySelectorAll(sel)).find(vis); if (!e) continue;
      const cs = getComputedStyle(e);
      styles[sel] = { fontSize: cs.fontSize, fontWeight: cs.fontWeight, color: cs.color, display: cs.display, height: String(Math.round(e.getBoundingClientRect().height)) };
    }
    return { overflow: { scrollWidth: document.documentElement.scrollWidth, viewport: vw, offenders }, clipped, overlaps, brokenImages, styles };
  });
}

export function diffPng(current: string, baseline: string, out: string): { ratio: number; sizeChanged: boolean } {
  const a = PNG.sync.read(fs.readFileSync(current)), b = PNG.sync.read(fs.readFileSync(baseline));
  if (a.width !== b.width || a.height !== b.height) {
    // Compare the shared area; the size change itself is reported.
    const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
    const crop = (p: PNG) => { const c = new PNG({ width: w, height: h }); PNG.bitblt(p, c, 0, 0, w, h, 0, 0); return c; };
    const ca = crop(a), cb = crop(b), d = new PNG({ width: w, height: h });
    const n = pixelmatch(ca.data, cb.data, d.data, w, h, { threshold: 0.1 });
    fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, PNG.sync.write(d));
    return { ratio: Math.max(n / (w * h), Math.abs(a.width * a.height - b.width * b.height) / (b.width * b.height)), sizeChanged: true };
  }
  const d = new PNG({ width: a.width, height: a.height });
  const n = pixelmatch(a.data, b.data, d.data, a.width, a.height, { threshold: 0.1 });
  if (n) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, PNG.sync.write(d)); }
  return { ratio: n / (a.width * a.height), sizeChanged: false };
}

async function capture(opened: OpenedTarget, name: string, viewport: VisualViewport, route: string, cfg: QaConfig, ctx: RunnerCtx, file: string): Promise<Omit<Cell, "status">> {
  const cell: Omit<Cell, "status"> = { route, browser: name, viewport, consoleErrors: [], failedRequests: [] };
  const opts = { viewport: VIEWPORTS[viewport], deviceScaleFactor: 1, locale: "en-US", timezoneId: "UTC", colorScheme: "light" as const, reducedMotion: "reduce" as const, serviceWorkers: "block" as const };
  // a desktop browser gets a fresh context per capture; a phone has one browser context, kept and cleaned between captures
  const device = !opened.browser;
  const context: BrowserContext = device ? await opened.context!(opts) : await opened.browser!.newContext(opts);
  let page: Page | undefined;
  try {
    await context.addInitScript({ content: NAME_SHIM });
    await context.addInitScript({ content: SEED });
    await context.route("**/*", (r) => { try { assertInScope(r.request().url(), ctx.scope); return r.continue(); } catch { return r.abort("blockedbyclient"); } });
    page = await context.newPage();
    await page.clock.setFixedTime(FIXED_TIME);
    page.on("console", (m) => { if (m.type() === "error") cell.consoleErrors.push(m.text().slice(0, 200)); });
    page.on("pageerror", (e) => cell.consoleErrors.push(`${e.name}: ${e.message}`.slice(0, 200)));
    page.on("requestfailed", (r) => { if (!/blockedbyclient/i.test(r.failure()?.errorText ?? "")) cell.failedRequests.push(`${r.method()} ${r.url()} (${r.failure()?.errorText})`.slice(0, 200)); });
    page.on("response", (r) => { if (r.status() >= 400) cell.failedRequests.push(`${r.request().method()} ${r.url()} -> HTTP ${r.status()}`.slice(0, 200)); });
    const g = await gotoResilient(page, new URL(route, cfg.baseUrl).toString(), { attempts: 3, timeout: 45_000 });
    if (g.error) throw new Error(`the page did not open after ${g.attempts} attempts: ${g.error}`);
    await page.waitForLoadState("load", { timeout: 20_000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await page.addStyleTag({ content: STABLE_CSS });
    await page.evaluate(() => document.fonts?.ready).catch(() => {});
    await page.waitForTimeout(300);
    cell.layout = await layoutChecks(page);
    const full = cfg.visual?.fullPage !== false;
    const width = page.viewportSize()?.width ?? VIEWPORTS[viewport].width; // a phone has its own screen width
    const height = full ? Math.min(MAX_HEIGHT, await page.evaluate(() => document.documentElement.scrollHeight)) : page.viewportSize()?.height ?? VIEWPORTS[viewport].height;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const mask = [...(cfg.visual?.mask ?? []), "[data-qa-dynamic]", "video"].map((s) => page!.locator(s));
    await page.screenshot({ path: file, fullPage: full, clip: full ? { x: 0, y: 0, width, height } : undefined, mask, animations: "disabled", caret: "hide" });
    cell.current = file;
  } catch (e) { cell.error = (e as Error).message.split("\n")[0].slice(0, 200); }
  finally {
    if (device) { await page?.close().catch(() => {}); await context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {}); await context.clearCookies().catch(() => {}); }
    else await context.close().catch(() => {});
  }
  return cell;
}

export async function runVisualGrid(cfg: QaConfig, ctx: RunnerCtx): Promise<RunnerResult> {
  const t0 = Date.now(), v = cfg.visual ?? {};
  const routes = v.routes ?? cfg.routes, targets: string[] = v.targets ?? v.browsers ?? (["chromium", "firefox", "webkit"] as VisualBrowser[]), viewports = v.viewports ?? (["desktop", "tablet", "phone"] as VisualViewport[]);
  const maxRatio = v.maxDiffRatio ?? 0.002;
  const out = evidenceDir(ctx, "visual"), baseRoot = ctx.repoDir ? path.join(ctx.repoDir, "visual-baselines") : undefined;
  const allow: Allowed[] = (() => { try { return ctx.repoDir ? JSON.parse(fs.readFileSync(path.join(ctx.repoDir, "visual-allowlist.json"), "utf8")) : []; } catch { return []; } })();
  const allowed = (c: Pick<Cell, "route" | "browser" | "viewport">, check: VisualCheck) => allow.find((a) => a.check === check && (!a.route || a.route === c.route) && (!a.browser || a.browser === c.browser) && (!a.viewport || a.viewport === c.viewport));
  const cells: Cell[] = [], limitations: string[] = [], versions: string[] = [];
  const proxy = process.env.QA_EGRESS_PROXY_URL ? { proxy: { server: process.env.QA_EGRESS_PROXY_URL } } : {};
  const used: BrowserTarget[] = [];
  for (const b of targets) {
    let opened: OpenedTarget & { target: BrowserTarget };
    try {
      const f = findTarget(b);
      if (f.unsupported) { limitations.push(`${b} was skipped: ${f.unsupported}`); continue; }
      opened = await openTarget(b, { proxy: proxy.proxy?.server });
      versions.push(`${b} ${opened.version}`); used.push(opened.target);
    }
    catch (e) { limitations.push(`${b} could not start (${(e as Error).message.split("\n")[0].slice(0, 160)})${["chromium", "firefox", "webkit"].includes(b) ? `; install it with: npx playwright install ${b}` : ""}`); continue; }
    if (opened.target.kind === "server" || opened.target.kind === "cloud") limitations.push(`${b} runs on another machine: it reaches the site directly, not through this run's egress proxy (scope is still enforced on its requests), and the site must be reachable from there (a public URL, or the provider's tunnel for local sites).`);
    try {
      for (const vp of opened.target.device ? (["phone"] as VisualViewport[]) : viewports) for (const route of routes) {
        const key = path.join(baselineKey(opened.target), vp, `${slug(route)}.png`);
        const c = await capture(opened, b, vp, route, cfg, ctx, path.join(out, "current", key)) as Cell;
        const base = baseRoot ? path.join(baseRoot, key) : undefined;
        if (c.error || !c.current) c.status = "error";
        else if (!base || !fs.existsSync(base)) c.status = "new";
        else {
          c.baseline = base;
          const d = diffPng(c.current, base, path.join(out, "diff", key));
          c.diffRatio = d.ratio;
          c.status = d.sizeChanged ? "size-changed" : d.ratio > maxRatio ? "changed" : "same";
          if (c.status !== "same") c.diff = path.join(out, "diff", key);
        }
        cells.push(c);
      }
    } finally { await opened.close(); }
  }

  // ---- findings ----
  const findings: RawFinding[] = [], checks: ExecutedCheck[] = [], approved: string[] = [];
  const ev = (c: Cell) => [c.current, c.diff].filter((x): x is string => !!x).map((x) => rel(ctx, x));
  const where = (c: Cell) => `${c.route} in ${c.browser} at ${c.viewport} (${VIEWPORTS[c.viewport].width}px)`;
  const add = (c: Cell, check: VisualCheck, f: Omit<RawFinding, "tool" | "test_name" | "status" | "category" | "evidence_refs" | "reproduction_steps" | "location">) => {
    const a = allowed(c, check);
    if (a) { approved.push(`${check} on ${where(c)}: ${a.reason ?? "approved"}`); return; }
    findings.push({ tool: "visual_grid", test_name: `visual:${check}:${c.route}:${c.browser}:${c.viewport}`, status: "failed", category: "uiux", evidence_refs: ev(c),
      reproduction_steps: [`Open ${new URL(c.route, cfg.baseUrl)} in ${c.browser} with a ${VIEWPORTS[c.viewport].width}x${VIEWPORTS[c.viewport].height} window`], location: { url: c.route } as RawFinding["location"], ...f });
  };
  for (const c of cells) {
    const failed: string[] = [];
    if (c.status === "error") { add(c, "network", { severity: "medium", classification: "Confirmed", kind: "product_defect", summary: `${where(c)}: the page did not load`, expected: "the page loads", actual: c.error ?? "error", confidence: 0.8, exception: `visual-error ${c.browser}` }); checks.push({ test_name: `visual:${c.route}:${c.browser}:${c.viewport}`, category: "uiux", tool: "visual_grid", status: "error" }); continue; }
    if (c.status === "changed" || c.status === "size-changed") { failed.push("pixel"); add(c, "pixel", { severity: "medium", classification: "Needs Review", kind: "product_defect", summary: `${where(c)} looks different from its baseline (${(100 * (c.diffRatio ?? 0)).toFixed(2)} % of pixels${c.status === "size-changed" ? ", and the page size changed" : ""})`, expected: `at most ${(100 * maxRatio).toFixed(2)} % of pixels differ from the approved baseline`, actual: `${(100 * (c.diffRatio ?? 0)).toFixed(2)} % differ`, confidence: 0.7, exception: `visual-diff ${c.browser} ${c.viewport}` }); }
    const L = c.layout!;
    if (L.overflow.offenders.length || L.overflow.scrollWidth > L.overflow.viewport + 1) { failed.push("overflow"); add(c, "overflow", { severity: c.viewport === "phone" ? "high" : "medium", classification: "Confirmed", kind: "product_defect", summary: `${where(c)}: the page is wider than the screen (${L.overflow.scrollWidth}px in ${L.overflow.viewport}px)`, expected: "no horizontal scrolling", actual: `wider than the screen; sticking out: ${L.overflow.offenders.join("; ") || "(unknown)"}`, confidence: 0.9, exception: `visual-overflow ${c.viewport}` }); }
    if (L.clipped.length) { failed.push("clipped"); add(c, "clipped", { severity: "low", classification: "Potential", kind: "product_defect", summary: `${where(c)}: text is cut off in ${L.clipped.length} place(s)`, expected: "text fits its box", actual: L.clipped.join("; "), confidence: 0.6, exception: "visual-clipped" }); }
    if (L.overlaps.length) { failed.push("overlap"); add(c, "overlap", { severity: "medium", classification: "Potential", kind: "product_defect", summary: `${where(c)}: ${L.overlaps.length} pair(s) of controls overlap`, expected: "buttons and links do not cover each other", actual: L.overlaps.join("; "), confidence: 0.6, exception: "visual-overlap" }); }
    if (L.brokenImages.length) { failed.push("broken-image"); add(c, "broken-image", { severity: "medium", classification: "Confirmed", kind: "product_defect", summary: `${where(c)}: ${L.brokenImages.length} image(s) did not load`, expected: "every image loads", actual: L.brokenImages.join(", "), confidence: 0.9, exception: "visual-broken-image" }); }
    checks.push({ test_name: `visual:${c.route}:${c.browser}:${c.viewport}`, category: "uiux", tool: "visual_grid", status: failed.length ? "failed" : "passed" });
  }
  // Browser-specific behaviour: errors, and styles that differ between browsers on the same route and width.
  for (const vp of viewports) for (const route of routes) {
    const group = cells.filter((c) => c.route === route && c.viewport === vp && c.status !== "error");
    for (const c of group) {
      const others = group.filter((o) => o !== c);
      const onlyHere = c.consoleErrors.filter((e) => others.length && !others.some((o) => o.consoleErrors.includes(e)));
      if (onlyHere.length) add(c, "console", { severity: "medium", classification: "Confirmed", kind: "product_defect", summary: `${where(c)}: ${onlyHere.length} script error(s) only in ${c.browser}`, expected: "the same behaviour in every browser", actual: onlyHere.slice(0, 3).join(" | "), confidence: 0.85, exception: `visual-console ${c.browser}` });
      const netHere = [...new Set(c.failedRequests)].filter((e) => others.length && !others.some((o) => o.failedRequests.includes(e)));
      if (netHere.length) add(c, "network", { severity: "medium", classification: "Confirmed", kind: "product_defect", summary: `${where(c)}: ${netHere.length} request(s) failed only in ${c.browser}`, expected: "the same requests succeed in every browser", actual: netHere.slice(0, 3).join(" | "), confidence: 0.8, exception: `visual-network ${c.browser}` });
    }
    const ref = group.find((c) => c.browser === "chromium") ?? group.find((c) => findTarget(c.browser).target.engine === "chromium") ?? group[0];
    for (const c of group) {
      if (c === ref || !ref?.layout || !c.layout) continue;
      const diffs: string[] = [];
      for (const [sel, s] of Object.entries(ref.layout.styles)) {
        const o = c.layout.styles[sel]; if (!o) continue;
        for (const k of ["fontSize", "fontWeight", "color", "display"] as const) {
          if (s[k] === o[k]) continue;
          if (k === "fontSize" && Math.abs(parseFloat(s[k]) - parseFloat(o[k])) < 1) continue; // sub-pixel rounding between engines
          diffs.push(`${sel} ${k}: ${ref.browser} ${s[k]}, ${c.browser} ${o[k]}`);
        }
        const h1 = Number(s.height), h2 = Number(o.height);
        if (h1 > 0 && h2 > 0 && Math.abs(h1 - h2) / Math.max(h1, h2) > 0.25) diffs.push(`${sel} height: ${ref.browser} ${h1}px, ${c.browser} ${h2}px`);
      }
      if (diffs.length) add(c, "style", { severity: "low", classification: "Potential", kind: "product_defect", summary: `${where(c)}: ${diffs.length} style difference(s) from ${ref.browser}`, expected: `the same computed styles as ${ref.browser}`, actual: diffs.slice(0, 5).join("; "), confidence: 0.5, exception: `visual-style ${c.browser}` });
    }
  }

  const osLabel = [...new Set(used.map((t) => t.os))].join(", ") || OS;
  const report = writeGridReport(out, cells, ctx, { maxRatio, os: osLabel, versions, approved });
  const fresh = cells.filter((c) => c.status === "new").length;
  if (fresh) limitations.push(`${fresh} screenshot(s) have no baseline yet (first run, or a new route/browser/width): review evidence/visual/index.html, then approve them with: qa visual approve --repo <repo> --run <this run folder>`);
  if (approved.length) limitations.push(`${approved.length} known difference(s) accepted by visual-allowlist.json`);
  const raw = path.join(out, "raw.json");
  fs.writeFileSync(raw, JSON.stringify({ os: osLabel, versions, cells: cells.map((c) => ({ ...c, current: c.current && rel(ctx, c.current), baseline: c.baseline && path.relative(ctx.repoDir ?? "", c.baseline), diff: c.diff && rel(ctx, c.diff) })) }, null, 2));
  return { tool: "visual_grid", tool_version: `playwright / ${versions.join(", ")}`, environment: "", checks, findings: findings.map((f) => ({ ...f, raw_output_ref: rel(ctx, raw) })), raw_output_ref: rel(ctx, report), limitations, duration_ms: Date.now() - t0 };
}

/** A small copy of a PNG (box-averaged, 160 px wide, at most 240 px tall) as a data: URL, so the report shows its images anywhere. */
export function thumbnail(file: string, width = 160, maxHeight = 240): string {
  try {
    const src = PNG.sync.read(fs.readFileSync(file)), scale = src.width / width, height = Math.max(1, Math.min(maxHeight, Math.round(src.height / scale)));
    const out = new PNG({ width, height });
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * scale), x1 = Math.max(x0 + 1, Math.floor((x + 1) * scale)), y0 = Math.floor(y * scale), y1 = Math.max(y0 + 1, Math.floor((y + 1) * scale));
      const acc = [0, 0, 0, 0]; let n = 0;
      for (let yy = y0; yy < Math.min(y1, src.height); yy++) for (let xx = x0; xx < Math.min(x1, src.width); xx++) { const i = (yy * src.width + xx) * 4; for (let k = 0; k < 4; k++) acc[k] += src.data[i + k]; n++; }
      const o = (y * width + x) * 4; for (let k = 0; k < 4; k++) out.data[o + k] = n ? Math.round(acc[k] / n) : 255;
    }
    return `data:image/png;base64,${PNG.sync.write(out).toString("base64")}`;
  } catch { return ""; }
}
/** The browser × route grid for each width, with the current capture, baseline and diff side by side. */
function writeGridReport(out: string, cells: Cell[], ctx: RunnerCtx, o: { maxRatio: number; os: string; versions: string[]; approved: string[] }): string {
  const file = path.join(out, "index.html"), r = (p?: string) => (p ? path.relative(out, p).split(path.sep).join("/") : "");
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const baseCopy = (c: Cell) => { if (!c.baseline) return ""; const to = path.join(out, "baseline", path.relative(path.join(ctx.repoDir ?? "", "visual-baselines"), c.baseline)); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(c.baseline, to); return r(to); };
  const badge = (c: Cell) => ({ same: ["#065f46", "same"], changed: ["#92400e", `changed ${(100 * (c.diffRatio ?? 0)).toFixed(2)} %`], "size-changed": ["#92400e", "size changed"], new: ["#1e40af", "new (no baseline)"], error: ["#991b1b", "error"] } as const)[c.status];
  const viewports = [...new Set(cells.map((c) => c.viewport))], browsers = [...new Set(cells.map((c) => c.browser))], routes = [...new Set(cells.map((c) => c.route))];
  const sections = viewports.map((vp) => `<h2>${vp} (${VIEWPORTS[vp].width}×${VIEWPORTS[vp].height})</h2><table><tr><th>Route</th>${browsers.map((b) => `<th>${b}</th>`).join("")}</tr>${routes.map((route) => `<tr><td><code>${esc(route)}</code></td>${browsers.map((b) => {
    const c = cells.find((x) => x.viewport === vp && x.browser === b && x.route === route); if (!c) return "<td>-</td>";
    const [color, label] = badge(c), base = baseCopy(c);
    const notes = [...(c.layout?.overflow.offenders.length ? ["overflow"] : []), ...(c.layout?.clipped.length ? ["clipped text"] : []), ...(c.layout?.overlaps.length ? ["overlap"] : []), ...(c.layout?.brokenImages.length ? ["broken image"] : []), ...(c.consoleErrors.length ? [`${c.consoleErrors.length} console error(s)`] : [])];
    return `<td><span class="b" style="background:${color}">${label}</span>${notes.length ? `<div class="n">${notes.join(", ")}</div>` : ""}${c.error ? `<div class="n">${esc(c.error)}</div>` : ""}<div class="imgs">${c.current ? `<a href="${r(c.current)}"><img src="${thumbnail(c.current)}" alt="current" title="current (click for full size)"></a>` : ""}${base && c.status !== "same" ? `<a href="${base}"><img src="${thumbnail(c.baseline!)}" alt="baseline" title="baseline"></a>` : ""}${c.diff ? `<a href="${r(c.diff)}"><img src="${thumbnail(c.diff)}" alt="diff" title="diff (red = different)"></a>` : ""}</div></td>`;
  }).join("")}</tr>`).join("")}</table>`).join("");
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>Visual grid</title><style>body{font:14px system-ui;margin:20px;color:#0f172a}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:6px;vertical-align:top;text-align:left}.b{color:#fff;border-radius:4px;padding:1px 6px;font-size:12px;white-space:nowrap;display:inline-block}.n{color:#92400e;font-size:12px;margin-top:2px}.imgs{display:flex;gap:4px;margin-top:4px}.imgs{flex-wrap:wrap}.imgs img{width:120px;max-height:180px;object-fit:cover;object-position:top;border:1px solid #e2e8f0}</style>
<h1>Cross-browser visual grid</h1><p>${esc(o.versions.join(" · "))} on ${o.os}. A capture counts as changed when more than ${(100 * o.maxRatio).toFixed(2)} % of its pixels differ from its approved baseline. Images: current, baseline, diff (red = different).</p>${o.approved.length ? `<p>Accepted by visual-allowlist.json: ${o.approved.map(esc).join("; ")}</p>` : ""}${sections}`);
  return file;
}
