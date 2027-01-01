import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext } from "playwright";
import type { CdpBrowser } from "../isolation/run-browser.ts";

/**
 * A Chromium with a DevTools port, carrying the run's signed-in session, for the tools that drive a browser by
 * themselves (Lighthouse, Browser Use). In the run's sandbox when it has one (`cdp`), else on this computer.
 */
export type SessionState = { cookies?: Parameters<BrowserContext["addCookies"]>[0]; origins?: { origin: string; localStorage: { name: string; value: string }[] }[] };
export interface SessionBrowser { ctx: BrowserContext; port: number; close(): Promise<void> }

const freePort = () => new Promise<number>((res, rej) => { const s = net.createServer(); s.on("error", rej); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

async function local(viewport: { width: number; height: number }): Promise<SessionBrowser> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-cdp-")), port = await freePort();
  // On Windows the browser can hold its profile files a moment after closing (EPERM): retry, and never let the
  // clean-up of a temporary folder throw away the work already done.
  const clear = () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch { /* left for the OS to clear */ } };
  try {
    const ctx = await chromium.launchPersistentContext(dir, { headless: true, viewport, args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] });
    return { ctx, port, close: async () => { await ctx.close().catch(() => {}); clear(); } };
  } catch (e) { clear(); throw e; }
}
async function sandboxed(cdp: () => Promise<CdpBrowser>): Promise<SessionBrowser> {
  const b = await cdp();
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${b.port}`, { timeout: 60_000 });
    return { ctx: browser.contexts()[0], port: b.port, close: async () => { await browser.close().catch(() => {}); await b.close(); } };
  } catch (e) { await b.close(); throw e; }
}

export async function sessionBrowser(o: { state?: SessionState; viewport: { width: number; height: number }; cdp?: () => Promise<CdpBrowser> }): Promise<SessionBrowser> {
  const s = o.cdp ? await sandboxed(o.cdp) : await local(o.viewport);
  if (o.state?.cookies?.length) await s.ctx.addCookies(o.state.cookies).catch(() => {});
  const ls = (o.state?.origins ?? []).filter((x) => x.localStorage?.length);
  if (ls.length) await s.ctx.addInitScript((all: NonNullable<SessionState["origins"]>) => {
    const mine = all.find((x) => x.origin === location.origin);
    if (mine) for (const { name, value } of mine.localStorage) { try { if (localStorage.getItem(name) === null) localStorage.setItem(name, value); } catch { /* storage blocked */ } }
  }, ls);
  return s;
}
