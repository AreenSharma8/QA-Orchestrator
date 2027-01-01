import type { Locator, Page, Response } from "playwright";

/**
 * Opening pages and acting on elements without one-off failures ending a test. Websites refuse a connection now and
 * then, cold-start hosts answer 502/503 for a few seconds, slow pages never fire "load", overlays and animations make a
 * click miss. Each helper retries what is worth retrying and falls back step by step. A fallback always acts on the
 * SAME element or URL that was already approved; it changes how, never what.
 */

/** Errors worth another try: the network or the server, not the request itself. */
const TRANSIENT = /ERR_CONNECTION_(REFUSED|RESET|CLOSED|ABORTED|TIMED_OUT)|ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE|ERR_EMPTY_RESPONSE|ERR_SOCKET_NOT_CONNECTED|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_HTTP2|ERR_QUIC|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|NS_ERROR_(NET|CONNECTION|UNKNOWN_HOST|PROXY)|Could not connect|Connection refused|Timeout \d+ms exceeded|timed out|net::ERR_FAILED/i;
const SLEEPY = new Set([502, 503, 504, 520, 521, 522, 523, 524]); // gateways while a host wakes up

/**
 * Tells when the computer slept (a closed lid): a timer that should fire every few seconds comes back far too late.
 * The gap must be a minute or more, so a busy computer is never taken for one that slept. Returns how to stop it.
 */
export function watchSleep(onSlept: (ms: number) => void, o: { everyMs?: number; atLeastMs?: number; now?: () => number } = {}): () => void {
  const every = o.everyMs ?? 5000, atLeast = o.atLeastMs ?? 60_000, now = o.now ?? Date.now;
  let last = now();
  const t = setInterval(() => { const at = now(), gap = at - last - every; last = at; if (gap >= atLeast) onSlept(gap); }, every);
  t.unref();
  return () => clearInterval(t);
}

export interface GotoOutcome { response: Response | null; attempts: number; partial: boolean; error?: string; notes: string[] }

/**
 * page.goto with retries: up to `attempts` tries for transient errors (2 s, 5 s, 9 s apart), one more try when a
 * sleeping host answers 502/503/504, and a last try that accepts a page which only started loading ("commit"). A
 * navigation that another navigation interrupted (a redirect, a client-side router) counts as opened.
 */
export async function gotoResilient(page: Page, url: string, o: { attempts?: number; timeout?: number; isStopped?: () => boolean } = {}): Promise<GotoOutcome> {
  const attempts = o.attempts ?? 3, timeout = o.timeout ?? 45_000, notes: string[] = [];
  let lastErr = "", gateway = false;
  for (let i = 1; i <= attempts + 1; i++) {
    if (o.isStopped?.()) break;
    const last = i > attempts;
    try {
      const response = await page.goto(url, { waitUntil: last ? "commit" : "domcontentloaded", timeout: last ? Math.min(timeout, 30_000) : timeout });
      if (response && SLEEPY.has(response.status()) && !gateway && !last) {
        gateway = true; notes.push(`HTTP ${response.status()} (the host may be waking up); trying again`);
        await page.waitForTimeout(4000); continue;
      }
      if (last) notes.push("the page only partly loaded; continuing with what is there");
      return { response, attempts: i, partial: last, notes };
    } catch (e) {
      lastErr = (e as Error).message.split("\n")[0];
      // Interrupted by the site's own redirect or router: opened. Interrupted by the browser's error page: failed.
      if (/interrupted by another navigation|navigation .* is interrupted/i.test(lastErr) && !/chrome-error:|about:neterror/i.test(lastErr)) { notes.push("the site redirected while loading"); await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {}); return { response: null, attempts: i, partial: false, notes }; }
      if (last) break;
      notes.push(`attempt ${i} failed (${lastErr.replace(/^page\.goto: /, "").slice(0, 90)}); ${TRANSIENT.test(lastErr) ? "retrying" : "trying a partial load"}`);
      if (!TRANSIENT.test(lastErr)) { i = attempts; continue; } // not a network problem: go straight to the partial-load try
      await page.waitForTimeout([2000, 5000, 9000][i - 1] ?? 9000);
    }
  }
  // The browser shows its own error page a moment later: wait for it, then go back to where the page was, so the
  // next navigation is not interrupted and an agent keeps its place instead of being stranded on an error page.
  // Each failed attempt can leave its own error-page load in flight: wait until the address stops changing.
  const settle = async () => { let prev = ""; for (let k = 0; k < 12; k++) { await page.waitForTimeout(400); const u = page.url(); if (u === prev) break; prev = u; } await page.waitForLoadState("load", { timeout: 5000 }).catch(() => {}); };
  await settle();
  if (/^(chrome-error|about:neterror)/.test(page.url())) { await page.goBack({ timeout: 10_000 }).catch(() => {}); await settle(); }
  return { response: null, attempts: attempts + 1, partial: false, error: lastErr || "the page could not be opened", notes };
}

/** Click: normal, then scrolled into view, then the click delivered to the element (DOM event, element.click()), then forced. */
export async function clickResilient(loc: Locator, timeout = 8000): Promise<{ ok: boolean; how?: string }> {
  const tries: [string, () => Promise<unknown>][] = [
    ["click", () => loc.click({ timeout })],
    ["scrolled into view", async () => { await loc.scrollIntoViewIfNeeded({ timeout: 4000 }); await loc.click({ timeout: 5000 }); }],
    // Something covers it (a banner, a transparent overlay): deliver the click to the element itself. A forced
    // mouse click would still land on whatever is on top, so it comes last.
    ["DOM click event", () => loc.dispatchEvent("click", undefined, { timeout: 3000 })],
    ["element.click()", () => loc.evaluate((el) => (el as HTMLElement).click(), undefined, { timeout: 3000 })],
    ["forced", () => loc.click({ timeout: 4000, force: true })],
  ];
  for (const [how, fn] of tries) if (await fn().then(() => true, () => false)) return { ok: true, how };
  return { ok: false };
}

/** Fill: normal, then click-and-type, then forced, then setting the value with input/change events (React/Vue see it). */
export async function fillResilient(loc: Locator, value: string, o: { slow?: boolean; timeout?: number } = {}): Promise<{ ok: boolean; how?: string }> {
  const timeout = o.timeout ?? 8000;
  const tries: [string, () => Promise<unknown>][] = [
    ["fill", () => (o.slow ? loc.fill("", { timeout }).then(() => loc.pressSequentially(value, { delay: 60 })) : loc.fill(value, { timeout }))],
    ["clicked and typed", async () => { await loc.scrollIntoViewIfNeeded({ timeout: 4000 }); await loc.click({ timeout: 4000 }); await loc.press("Control+A").catch(() => {}); await loc.pressSequentially(value, { delay: 20, timeout: 15_000 }); }],
    ["forced", () => loc.fill(value, { timeout: 4000, force: true })],
    ["set with input events", () => loc.evaluate((el, v) => {
      const input = el as HTMLInputElement, proto = Object.getPrototypeOf(input), setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter ? setter.call(input, v) : (input.value = v);
      input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true }));
    }, value, { timeout: 3000 })],
  ];
  for (const [how, fn] of tries) if (await fn().then(() => true, () => false)) {
    const got = await loc.inputValue({ timeout: 2000 }).catch(() => value);
    if (got === value || how !== "fill") return { ok: true, how };
  }
  return { ok: false };
}
