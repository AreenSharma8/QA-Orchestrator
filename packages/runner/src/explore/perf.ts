import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { annotatedScreenshot } from "../annotate.ts";

/**
 * Page speed and SEO with Google Lighthouse (desktop settings): Core Web Vitals and the four category scores of a few
 * key pages. Lighthouse drives its own tab over CDP in a Chromium the run starts for it, carrying the run's signed-in
 * session (cookies and local storage, kept because storage reset is off). Read-only: it only loads pages.
 *
 * Measurements vary between loads (network, server, CPU), so a page under the "poor" thresholds is reported as a
 * *suspected* finding (measured once), never as a confirmed bug.
 */
export interface PerfPage {
  url: string; path: string; ms: number; error?: string; screenshot?: string;
  scores?: { performance: number; accessibility: number; bestPractices: number; seo: number };
  metrics?: { fcpMs: number; lcpMs: number; tbtMs: number; cls: number; speedIndexMs: number };
  /** Audits that failed in performance, best practices and SEO (title and value), worst first. */
  failed?: { id: string; title: string; value?: string }[];
  /** Lighthouse runs measured (the median run is reported), the spread of their performance scores, and the host's CPU benchmark. */
  runs?: number; spread?: number; benchmarkIndex?: number;
}
/** Core Web Vitals "poor" thresholds (web.dev) and the Lighthouse score below which a category is called poor. */
export const POOR = { lcpMs: 4000, cls: 0.25, tbtMs: 600, score: 0.5 };

type State = { cookies?: Parameters<BrowserContext["addCookies"]>[0]; origins?: { origin: string; localStorage: { name: string; value: string }[] }[] };
const freePort = () => new Promise<number>((res, rej) => { const s = net.createServer(); s.on("error", rej); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

/** Audits each URL in turn; never throws (a page that cannot be audited gets `error`). */
export async function lighthouseAudit(urls: string[], o: { outDir: string; storageState?: unknown; deadline?: number; say?: (s: string) => void; /** runs per page (median); default QA_LIGHTHOUSE_RUNS or 3 */ runs?: number }): Promise<PerfPage[]> {
  const out: PerfPage[] = [];
  if (!urls.length) return out;
  const { default: lighthouse } = await import("lighthouse");
  const { default: desktop } = await import("lighthouse/core/config/desktop-config.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-lh-")), port = await freePort();
  const ctx = await chromium.launchPersistentContext(dir, { headless: true, viewport: { width: 1350, height: 940 }, args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] });
  try {
    const st = (o.storageState ?? {}) as State;
    if (st.cookies?.length) await ctx.addCookies(st.cookies).catch(() => {});
    const ls = (st.origins ?? []).filter((x) => x.localStorage?.length);
    if (ls.length) await ctx.addInitScript((all: NonNullable<State["origins"]>) => {
      const mine = all.find((x) => x.origin === location.origin);
      if (mine) for (const { name, value } of mine.localStorage) { try { if (localStorage.getItem(name) === null) localStorage.setItem(name, value); } catch { /* storage blocked */ } }
    }, ls);
    fs.mkdirSync(o.outDir, { recursive: true });
    for (const [i, url] of urls.entries()) {
      if (o.deadline && Date.now() > o.deadline - 45_000) { out.push({ url, path: new URL(url).pathname, ms: 0, error: "skipped: the run's time is nearly up" }); continue; }
      const t0 = Date.now(), p: PerfPage = { url, path: new URL(url).pathname, ms: 0 };
      try {
        // Lab measurements vary from load to load (and with the machine's load): like Lighthouse CI, the page is measured
        // several times (QA_LIGHTHOUSE_RUNS, default 3) and the median run is reported, all metrics from that one run.
        const runs = Math.max(1, Math.min(5, Number(process.env.QA_LIGHTHOUSE_RUNS ?? o.runs ?? 3))), lhrs: NonNullable<Awaited<ReturnType<typeof lighthouse>>>["lhr"][] = [];
        for (let k = 0; k < runs; k++) {
          if (k && o.deadline && Date.now() > o.deadline - 30_000) break;
          const r = await lighthouse(url, { port, output: "json", logLevel: "error", disableStorageReset: true, onlyCategories: ["performance", "accessibility", "best-practices", "seo"], maxWaitForLoad: 35_000 }, desktop);
          if (r?.lhr && !r.lhr.runtimeError) lhrs.push(r.lhr); else if (!k) throw new Error(r?.lhr?.runtimeError?.message ?? "no result");
        }
        const perfOf = (x: (typeof lhrs)[number]) => x.categories.performance?.score ?? 0;
        const sorted = [...lhrs].sort((x, y) => perfOf(x) - perfOf(y)), lhr = sorted[Math.floor((sorted.length - 1) / 2)];
        p.runs = lhrs.length; p.spread = Math.round((perfOf(sorted.at(-1)!) - perfOf(sorted[0])) * 100);
        p.benchmarkIndex = Math.round((lhr.environment as { benchmarkIndex?: number } | undefined)?.benchmarkIndex ?? 0) || undefined;
        const c = lhr.categories, a = lhr.audits, num = (id: string) => Number(a[id]?.numericValue ?? NaN);
        p.scores = { performance: c.performance?.score ?? 0, accessibility: c.accessibility?.score ?? 0, bestPractices: c["best-practices"]?.score ?? 0, seo: c.seo?.score ?? 0 };
        p.metrics = { fcpMs: num("first-contentful-paint"), lcpMs: num("largest-contentful-paint"), tbtMs: num("total-blocking-time"), cls: num("cumulative-layout-shift"), speedIndexMs: num("speed-index") };
        const ids = new Set(["performance", "best-practices", "seo"].flatMap((k) => c[k]?.auditRefs?.map((x) => x.id) ?? []));
        p.failed = Object.values(a).filter((x) => ids.has(x.id) && x.score !== null && x.score < 0.5 && x.scoreDisplayMode !== "informative" && x.scoreDisplayMode !== "manual")
          .sort((x, y) => (x.score ?? 0) - (y.score ?? 0)).slice(0, 12).map((x) => ({ id: x.id, title: x.title, ...(x.displayValue ? { value: x.displayValue } : {}) }));
        // A screenshot of the page as loaded, with the scores written on it (the evidence for the PDF and the bug report).
        const page = await ctx.newPage();
        try {
          await page.goto(url, { waitUntil: "load", timeout: 30_000 }).catch(() => {});
          const f = path.join(o.outDir, `perf-${i + 1}.png`), s = p.scores, m = p.metrics;
          await annotatedScreenshot(page, f, `Lighthouse (desktop): performance ${Math.round(s.performance * 100)}, accessibility ${Math.round(s.accessibility * 100)}, best practices ${Math.round(s.bestPractices * 100)}, SEO ${Math.round(s.seo * 100)} · LCP ${(m.lcpMs / 1000).toFixed(1)} s, TBT ${Math.round(m.tbtMs)} ms, CLS ${m.cls.toFixed(2)}`);
          if (fs.existsSync(f)) p.screenshot = f;
        } finally { await page.close().catch(() => {}); }
      } catch (e) { p.error = (e as Error).message.split("\n")[0].slice(0, 200); }
      p.ms = Date.now() - t0;
      o.say?.(p.error ? `Lighthouse · ${p.path}: could not be audited (${p.error})` : `Lighthouse · ${p.path}: performance ${Math.round(p.scores!.performance * 100)}, accessibility ${Math.round(p.scores!.accessibility * 100)}, best practices ${Math.round(p.scores!.bestPractices * 100)}, SEO ${Math.round(p.scores!.seo * 100)}; LCP ${(p.metrics!.lcpMs / 1000).toFixed(1)} s (${(p.ms / 1000).toFixed(0)} s)`);
      out.push(p);
    }
  } finally {
    await ctx.close().catch(() => {});
    // On Windows the browser can hold its profile files a moment after closing (EPERM): retry, and never let the
    // clean-up of a temporary folder throw away the audits already measured.
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch { /* left for the OS to clear */ }
  }
  return out;
}

/** The pages under the "poor" thresholds, one finding each, with what made them poor. */
export function perfFindings(pages: PerfPage[]): { page: PerfPage; problems: string[] }[] {
  return pages.filter((p) => p.scores && p.metrics).map((p) => {
    const s = p.scores!, m = p.metrics!, problems: string[] = [];
    if (s.performance < POOR.score) problems.push(`performance score ${Math.round(s.performance * 100)} (below ${POOR.score * 100})`);
    if (m.lcpMs > POOR.lcpMs) problems.push(`Largest Contentful Paint ${(m.lcpMs / 1000).toFixed(1)} s (poor above ${POOR.lcpMs / 1000} s)`);
    if (m.cls > POOR.cls) problems.push(`Cumulative Layout Shift ${m.cls.toFixed(2)} (poor above ${POOR.cls})`);
    if (m.tbtMs > POOR.tbtMs) problems.push(`Total Blocking Time ${Math.round(m.tbtMs)} ms (poor above ${POOR.tbtMs} ms)`);
    if (s.seo < POOR.score) problems.push(`SEO score ${Math.round(s.seo * 100)}`);
    if (s.bestPractices < POOR.score) problems.push(`best-practices score ${Math.round(s.bestPractices * 100)}`);
    return { page: p, problems };
  }).filter((x) => x.problems.length);
}
