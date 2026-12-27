import type { BrowserContext, Page, Request } from "playwright";
import net from "node:net";
import { slowConnection, type PageTiming } from "@qa/core/latency-rules.ts";
import { NAME_SHIM } from "./discovery/discover.ts";

/**
 * The latency engine (spec 3.6): measures a page the run has just opened, from the browser's own timing APIs, instead
 * of judging it by Playwright's "network idle" (which an analytics connection or a polling widget never lets happen).
 *
 *   const t = trackRequests(page, host);   // before the navigation
 *   await gotoResilient(page, url);
 *   const timing = await measurePage(page, t, { where: "main", maxWaitMs: 15_000 });
 *
 * Paint timing needs frames: headless Chromium only paints when something asks for a frame, so without one FCP is
 * missing and LCP is the time of the next screenshot. A page nobody is watching (a walk-through tab) gets a tiny
 * screencast while it is measured (`frames: true`); the main window already streams its live view.
 *
 * Readiness: the load event fired and the site's own data requests (fetch/XHR, same site) have been quiet for 500 ms.
 * Websockets, event streams, beacons and other sites' requests never hold a page "not ready". The metrics are read
 * after readiness (or the wait limit), so LCP and CLS cover the loading phase. Never throws: what the browser does
 * not report stays undefined.
 */
const QUIET_MS = 500;
const LONG_LIVED = new Set(["websocket", "eventsource", "ping", "beacon", "media"]);

export interface RequestTracker { started: number; pending: () => string[]; lastChange: () => number; stop: () => void; count: () => number; /** Resolves when the frame source (if any) runs: await before navigating. */ ready: Promise<void>; /** Frames were flowing before the navigation, so paint times are real. */ paintTrusted: () => boolean }

/** Starts counting the site's own data requests on `page` (call before navigating). */
export function trackRequests(page: Page, host: string, o: { frames?: boolean } = {}): RequestTracker {
  const site = host.replace(/^www\./, ""), own = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return false; } };
  const open = new Map<Request, string>(); let last = Date.now(), seen = 0;
  const onReq = (r: Request) => {
    const t = r.resourceType();
    if (LONG_LIVED.has(t) || !(t === "fetch" || t === "xhr") || !own(r.url())) return;
    open.set(r, `${r.method()} ${new URL(r.url()).pathname}`); last = Date.now(); seen++;
  };
  const onDone = (r: Request) => { if (open.delete(r)) last = Date.now(); };
  page.on("request", onReq); page.on("requestfinished", onDone); page.on("requestfailed", onDone);
  // Frames for paint timing (Chromium's DevTools protocol; other engines are measured without paint metrics).
  // `ready` resolves at the first frame (at most 1.5 s): the compositor is producing frames before the page loads.
  let firstFrame: () => void = () => {}, framesOk = !o.frames;
  const framed = new Promise<void>((r) => { firstFrame = () => { framesOk = true; r(); }; setTimeout(r, 1500); });
  const cdp = o.frames ? page.context().newCDPSession(page).then(async (s) => {
    s.on("Page.screencastFrame", (f) => { if (!framesOk) firstFrame(); void s.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {}); });
    await s.send("Page.startScreencast", { format: "jpeg", quality: 10, maxWidth: 64, maxHeight: 64, everyNthFrame: 1 });
    // A blank tab has nothing to paint, so no frame comes: one invisible repaint starts them (the page is left as it was).
    await page.evaluate(() => { const e = document.documentElement; if (e) { const was = e.style.outline; e.style.outline = "1px solid transparent"; requestAnimationFrame(() => { e.style.outline = was; }); } }).catch(() => {});
    return s;
  }).catch(() => undefined) : Promise.resolve(undefined);
  return {
    paintTrusted: () => framesOk, started: Date.now(), pending: () => [...new Set(open.values())], lastChange: () => last, count: () => seen, ready: o.frames ? cdp.then(() => framed) : Promise.resolve(),
    stop: () => {
      page.off("request", onReq); page.off("requestfinished", onDone); page.off("requestfailed", onDone);
      void cdp.then((s) => s?.send("Page.stopScreencast").catch(() => {}).then(() => s.detach().catch(() => {})));
    },
  };
}

/** Waits until the page is ready (load + own requests quiet for 500 ms) or `maxWaitMs` after the tracker started. */
export async function waitReady(page: Page, t: RequestTracker, maxWaitMs: number): Promise<{ readyMs?: number; timeout: boolean }> {
  const deadline = t.started + maxWaitMs;
  const loaded = await page.waitForLoadState("load", { timeout: Math.max(1, deadline - Date.now()) }).then(() => true, () => false);
  while (Date.now() < deadline && !page.isClosed()) {
    const quietFor = Date.now() - t.lastChange();
    if (loaded && !t.pending().length && quietFor >= QUIET_MS) return { readyMs: Math.max(0, t.lastChange() - t.started), timeout: false };
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  // Reached the limit: ready only if the last change was long enough ago (and the page loaded).
  if (loaded && !t.pending().length && Date.now() - t.lastChange() >= QUIET_MS) return { readyMs: Math.max(0, t.lastChange() - t.started), timeout: false };
  return { timeout: true };
}

interface BrowserTiming { ttfbMs?: number; dnsMs?: number; connectMs?: number; tlsMs?: number; domContentLoadedMs?: number; loadMs?: number; fcpMs?: number; lcpMs?: number; cls?: number; transferKb?: number }
/** The browser's Navigation Timing, Paint, LCP and layout-shift entries for the current document. */
export async function readTiming(page: Page): Promise<BrowserTiming> {
  await page.evaluate(NAME_SHIM).catch(() => {});
  return page.evaluate(async () => {
    const pos = (x: number | undefined) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.round(x) : undefined);
    const buffered = <T,>(type: string) => new Promise<T[]>((res) => {
      try { const o = new PerformanceObserver((l) => { res(l.getEntries() as T[]); o.disconnect(); }); o.observe({ type, buffered: true } as PerformanceObserverInit); setTimeout(() => { o.disconnect(); res([]); }, 150); } catch { res([]); }
    });
    const n = performance.getEntriesByType("navigation")[0] as (PerformanceNavigationTiming & { activationStart?: number }) | undefined;
    const start = n?.activationStart ?? 0;
    const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
    // Buffered entries arrive in the first callback; an empty list never calls back, hence the short timeout (in parallel).
    const [lcp, shifts] = await Promise.all([buffered<{ startTime: number }>("largest-contentful-paint"), buffered<{ value: number; hadRecentInput: boolean }>("layout-shift")]);
    return {
      ttfbMs: n ? pos(n.responseStart - start) : undefined,
      dnsMs: n ? Math.round(Math.max(0, n.domainLookupEnd - n.domainLookupStart)) : undefined,
      connectMs: n ? Math.round(Math.max(0, n.connectEnd - n.connectStart)) : undefined,
      tlsMs: n && n.secureConnectionStart > 0 ? Math.round(Math.max(0, n.connectEnd - n.secureConnectionStart)) : undefined,
      domContentLoadedMs: n ? pos(n.domContentLoadedEventEnd - start) : undefined,
      loadMs: n ? pos(n.loadEventEnd - start) : undefined,
      fcpMs: pos((fcp ?? 0) - start),
      lcpMs: lcp.length ? pos(lcp[lcp.length - 1].startTime - start) : undefined,
      // Layout shifts are only reported by Chromium; elsewhere CLS stays unknown (not 0).
      cls: PerformanceObserver.supportedEntryTypes?.includes("layout-shift") ? Math.round(shifts.filter((s) => !s.hadRecentInput).reduce((a, s) => a + s.value, 0) * 1000) / 1000 : undefined,
      transferKb: n ? Math.round((n.transferSize ?? 0) / 102.4) / 10 : undefined,
    };
  }).catch(() => ({}));
}

/** Readiness wait, then the browser's measurements: one page's timing. Stops the tracker. */
export async function measurePage(page: Page, t: RequestTracker, o: { where: PageTiming["where"]; maxWaitMs: number; path?: string }): Promise<PageTiming> {
  const ready = await waitReady(page, t, o.maxWaitMs);
  const pending = t.pending();
  const b = await readTiming(page);
  t.stop();
  // Paint times are real only when frames flowed before the page loaded and the first contentful paint was reported;
  // otherwise LCP would be the time of some later frame. Then both stay unknown (INCONCLUSIVE), never a wrong number.
  const paintNote = !t.paintTrusted() ? "no frames were produced before the page loaded" : b.fcpMs === undefined ? "the browser reported no first contentful paint" : undefined;
  if (paintNote) { b.fcpMs = undefined; b.lcpMs = undefined; }
  const url = page.url();
  let p = o.path ?? "/"; try { p = o.path ?? new URL(url).pathname; } catch { /* keep */ }
  return {
    path: p, url, at: new Date().toISOString(), ...b,
    // Ready = the later of the load event and the last of the site's own requests (both from navigation start).
    ...(ready.timeout ? { readyTimeout: true, pending: pending.slice(0, 5) } : { readyMs: Math.max(ready.readyMs ?? 0, b.loadMs ?? 0) }),
    requests: t.count(), where: o.where, maxWaitMs: o.maxWaitMs, ...(paintNote ? { paintNote } : {}), ...(slowConnection(b) ? { unreliable: slowConnection(b) } : {}),
  };
}

/** The time of bare connections to the site, one after another: the line's round trip, without any work by the site. */
export async function roundTrips(url: string, n = 3, timeoutMs = 5000): Promise<(number | undefined)[]> {
  const u = new URL(url), port = Number(u.port) || (u.protocol === "https:" ? 443 : 80), host = u.hostname.replace(/^\[|\]$/g, ""), out: (number | undefined)[] = [];
  for (let i = 0; i <= n; i++) {
    const ms = await new Promise<number | undefined>((res) => {
      const t = performance.now(), s = net.connect({ host, port }), end = (v?: number) => { s.destroy(); res(v); };
      s.setTimeout(timeoutMs, () => end()); s.once("connect", () => end(performance.now() - t)); s.once("error", () => end());
    });
    if (i || ms === undefined) out.push(ms); // the first one also looked up the name: not counted when it worked
    if (out.length === n) break;
  }
  return out;
}

/** Opens a page again in tabs of its own (the run's page is left alone) until it is fast, at most `max` times. */
export async function measureAgain(ctx: BrowserContext, url: string, site: string, o: { isSlow: (t: PageTiming) => boolean; maxWaitMs: number; deadline: number; max?: number }): Promise<PageTiming[]> {
  const out: PageTiming[] = [];
  for (let i = 0; i < (o.max ?? 2) && Date.now() + o.maxWaitMs + 5000 < o.deadline; i++) {
    const p = await ctx.newPage().catch(() => undefined); if (!p) break;
    try {
      const t = trackRequests(p, site, { frames: true }); await t.ready; t.started = Date.now();
      const r = await p.goto(url, { waitUntil: "commit", timeout: o.maxWaitMs }).then((x) => x, () => null);
      if (r && r.status() >= 400) { t.stop(); break; } // refused or failing now: says nothing about speed
      out.push(await measurePage(p, t, { where: "main", maxWaitMs: o.maxWaitMs }));
    } catch { break; } finally { await p.close().catch(() => {}); }
    if (!o.isSlow(out.at(-1)!)) break;
  }
  return out;
}
