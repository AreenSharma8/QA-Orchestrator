import type { Browser, BrowserContext, Page } from "playwright";

/**
 * Pages that work inside the app but break when they are refreshed or opened from a link. A single-page app changes the
 * address itself, without asking the server; when the server has no rule for that address, a refresh, a bookmark or a
 * shared link answers 404. Clicking through the app never shows it, so each address the app set by itself during the
 * run is opened here the way a refresh does. Only page loads (GET); nothing is clicked or submitted.
 */
export interface InAppRoute { url: string; /** same-site links the page showed */ links: string[]; /** the app itself said "not found" there */ notFound: boolean }
export interface RefreshResult { ran: boolean; note: string; checked: string[]; /** addresses the app itself opened, broken on a refresh */ broken: string[]; /** pages linked from those, broken the same way */ linked: string[] }

const NOT_FOUND = /\b404\b|not[ _-]found|(could|can)(no|n')t be found|page (does not|doesn't) exist/i;
const pathOf = (u: string) => { try { return new URL(u).pathname.replace(/(.)\/+$/, "$1"); } catch { return ""; } };

/** Records in `routes` the addresses the app sets by itself (no page request for them) on `page`. */
export function watchRoutes(page: Page, onSite: (u: string) => boolean, routes: Map<string, InAppRoute>): void {
  let asked = ""; // the last address the browser asked the server for
  page.on("request", (r) => { try { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) asked = pathOf(r.url()); } catch { /* a request without a frame yet */ } });
  page.on("framenavigated", (f) => {
    const url = f.url(), p = pathOf(url);
    if (f !== page.mainFrame() || !p || p === asked || routes.has(p) || !/^https?:/.test(url) || !onSite(url)) return;
    const route: InAppRoute = { url, links: [], notFound: false };
    routes.set(p, route);
    setTimeout(() => void page.evaluate(() => ({ path: location.pathname, head: `${document.title} ${document.body?.innerText.slice(0, 300) ?? ""}`, links: Array.from(document.querySelectorAll("a[href]")).map((a) => (a as HTMLAnchorElement).href).slice(0, 60) }))
      .then((s) => { if (pathOf(new URL(s.path, url).toString()) !== p) return; route.notFound = NOT_FOUND.test(s.head); route.links = s.links.filter(onSite); }).catch(() => {}), 1_200).unref();
  });
}

/** Broken on a direct open: the server says 404 and the visitor sees no page. Some hosts answer 404 and still start the app: that works for a visitor. Pure. */
export function brokenOnOpen(status: number | undefined, text: string): boolean {
  return status === 404 && (text.trim().length < 20 || NOT_FOUND.test(text.slice(0, 500)));
}

/** Opens each recorded address as a refresh does, in a new window with the run's own sign-in; a 404 is tried twice. */
export async function checkRefresh(browser: Browser, routes: Map<string, InAppRoute>, o: { storageState?: Awaited<ReturnType<BrowserContext["storageState"]>>; deadline: number; max?: number }): Promise<RefreshResult> {
  const out: RefreshResult = { ran: false, note: "", checked: [], broken: [], linked: [] };
  const own = [...routes].filter(([, r]) => !r.notFound).slice(0, o.max ?? 12);
  if (!own.length) return { ...out, note: "the app opened no address by itself, so there is nothing a refresh could break" };
  const ctx = await browser.newContext({ storageState: o.storageState });
  try {
    const page = await ctx.newPage();
    const broken = async (url: string): Promise<boolean | undefined> => {
      for (let i = 0; i < 2; i++) {
        if (Date.now() > o.deadline) return undefined;
        const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 }).catch(() => undefined);
        if (!res) return undefined;
        if (res.status() === 404) await page.waitForTimeout(1_000); // time for an app that starts from the 404 page
        if (!brokenOnOpen(res.status(), await page.evaluate(() => `${document.title} ${document.body?.innerText ?? ""}`).catch(() => ""))) return false;
      }
      return true;
    };
    for (const [p, r] of own) { const b = await broken(r.url); if (b === undefined) continue; out.checked.push(p); if (b) out.broken.push(p); }
    const seen = new Set(own.map(([p]) => p)), links = new Map<string, string>();
    for (const [p, r] of own) if (out.broken.includes(p)) for (const l of r.links) { const q = pathOf(l); if (q && !seen.has(q) && !/log-?out|sign-?out/i.test(q)) links.set(q, l); }
    for (const [p, l] of [...links].slice(0, 10)) if (await broken(l)) out.linked.push(p);
  } finally { await ctx.close().catch(() => {}); }
  out.ran = out.checked.length > 0; out.broken.sort(); out.linked.sort();
  out.note = !out.ran ? "no page could be opened again in time" : `${out.checked.length} page(s) the app opens by itself, opened again as a refresh does: ${out.broken.length ? `${out.broken.length} answer 404` : "all work"}`;
  return out;
}
